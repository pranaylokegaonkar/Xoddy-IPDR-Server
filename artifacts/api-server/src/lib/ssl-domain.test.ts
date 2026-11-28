import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import express from "express";
import {
  normalizeHostname, validateCertificate, SslInputError, type CertificateInput,
} from "./ssl-certificate";
import { createSslSettingsService, SslConflict, SslApplyError, type HelperStatus } from "./ssl-domain-settings";
import { createNginxManager, privateRootPath } from "./ssl-nginx";
import { createSslDomainRouter } from "../routes/ssl-domain";

let root: string, input: CertificateInput;
const unavailable: HelperStatus = { supported: false, message: "Unavailable in test preview", applied: null };
const openssl = (args: string[]) => execFileSync("openssl", args, { stdio: "ignore", timeout: 15000 });
before(async () => {
  const generated = path.resolve("generated-artifacts");
  await mkdir(generated, { recursive: true });
  root = await mkdtemp(path.join(generated, "ssl-tests-"));
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(root, "ca.key"),
    "-out", path.join(root, "ca.pem"), "-subj", "/CN=Test CA", "-days", "3",
    "-addext", "basicConstraints=critical,CA:TRUE"]);
  openssl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(root, "leaf.key"),
    "-out", path.join(root, "leaf.csr"), "-subj", "/CN=*.example.test"]);
  await writeFile(path.join(root, "ext"), "subjectAltName=DNS:*.example.test,DNS:example.test\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n");
  openssl(["x509", "-req", "-in", path.join(root, "leaf.csr"), "-CA", path.join(root, "ca.pem"),
    "-CAkey", path.join(root, "ca.key"), "-CAcreateserial", "-days", "2",
    "-extfile", path.join(root, "ext"), "-out", path.join(root, "leaf.pem")]);
  input = { hostname: "ipdr.example.test", certificateType: "wildcard", redirectToDomain: false,
    certificatePem: await readFile(path.join(root, "leaf.pem"), "utf8") + await readFile(path.join(root, "ca.pem"), "utf8"),
    privateKeyPem: await readFile(path.join(root, "leaf.key"), "utf8") };
  for (const [name, sans] of [["normal", "DNS:ipdr.example.test"], ["wildcard-only", "DNS:*.example.test"]]) {
    await writeFile(path.join(root, "ext"), `subjectAltName=${sans}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
    openssl(["x509", "-req", "-in", path.join(root, "leaf.csr"), "-CA", path.join(root, "ca.pem"),
      "-CAkey", path.join(root, "ca.key"), "-CAcreateserial", "-days", "2",
      "-extfile", path.join(root, "ext"), "-out", path.join(root, `${name}.pem`)]);
  }
});
after(async () => { if (root) await rm(root, { recursive: true, force: true }); });

test("hostnames reject Nginx injection, IPs, wildcard targets, schemes and invalid labels", () => {
  for (const hostname of ["example.test; return 200", "https://example.test", "*.example.test", "example.test:443",
    "example.test/path", "127.0.0.1", "example..test", "-bad.example.test", "example.test\nssl_certificate /tmp/key;", "example.test."]) {
    assert.throws(() => normalizeHostname(hostname), SslInputError);
  }
  assert.equal(normalizeHostname(" IPDR.Example.Test "), "ipdr.example.test");
});

test("valid wildcard and explicit apex SAN validate without exposing the key in metadata", () => {
  const validated = validateCertificate(input);
  assert.equal(validated.certificate.chainLength, 2);
  assert.equal(validated.hostname, "ipdr.example.test");
  assert.ok(!JSON.stringify(validated.certificate).includes("PRIVATE KEY"));
  assert.equal(validateCertificate({ ...input, hostname: "example.test" }).hostname, "example.test");
});

test("wildcards cannot cover deeper labels, unrelated names or unlisted apex", () => {
  for (const hostname of ["deep.ipdr.example.test", "unrelated.test", "test"]) {
    assert.throws(() => validateCertificate({ ...input, hostname }), SslInputError);
  }
});

test("normal SAN certificate works and wildcard-only certificate cannot cover the apex", async () => {
  const certificatePem = await readFile(path.join(root, "normal.pem"), "utf8");
  assert.equal(validateCertificate({ ...input, certificateType: "normal", certificatePem }).hostname, input.hostname);
  assert.throws(() => validateCertificate({ ...input, certificatePem }), /Wildcard mode/);
  const wildcardOnly = await readFile(path.join(root, "wildcard-only.pem"), "utf8");
  assert.throws(() => validateCertificate({ ...input, hostname: "example.test", certificatePem: wildcardOnly }), /do not cover/);
});

test("expiry/not-yet-valid, mismatched key, malformed chain and key are rejected safely", async () => {
  assert.throws(() => validateCertificate(input, Date.now() + 5 * 86400000), /expired/);
  assert.throws(() => validateCertificate(input, Date.now() - 5 * 86400000), /not yet/);
  assert.throws(() => validateCertificate({ ...input, privateKeyPem: "PRIVATE SECRET INVALID" }), (e: Error) => !e.message.includes("SECRET"));
  assert.throws(() => validateCertificate({ ...input, privateKeyPem: execFileSync("openssl", ["genrsa", "2048"]).toString() }), /does not match/);
  assert.throws(() => validateCertificate({ ...input, certificatePem: input.certificatePem + "\nnot a certificate" }), SslInputError);
  assert.throws(() => validateCertificate({ ...input, certificatePem: input.certificatePem + input.certificatePem }), /invalid|out of order/);
  assert.throws(() => validateCertificate({ ...input, certificatePem: "A".repeat(65537) }), /64 KiB/);
});

test("saved settings are private, persistent, secret-free on GET and never activate on save", async () => {
  const dir = path.join(root, "settings");
  const calls: string[] = [];
  const helper = async (request: Record<string, unknown>) => { calls.push(String(request.action)); return unavailable; };
  const service = createSslSettingsService(dir, helper);
  assert.equal((await service.status()).configured, false);
  const result = await service.save(input);
  assert.equal(result.configured, true);
  assert.equal(result.applySupported, false);
  assert.ok(calls.every(action => action === "status"));
  assert.ok(!JSON.stringify(result).includes("PRIVATE KEY"));
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(dir, "settings.json"))).mode & 0o777, 0o600);
  const reloaded = createSslSettingsService(dir, helper);
  assert.equal((await reloaded.status()).config?.revision, result.config?.revision);
  const changed = await service.save({ hostname: "example.test", certificateType: "normal", redirectToDomain: true });
  assert.equal(changed.config?.hostname, "example.test");
  assert.notEqual(changed.config?.revision, result.config?.revision);
  await assert.rejects(service.apply(result.config!.revision), SslConflict);
  await assert.rejects(service.save({ ...input, privateKeyPem: undefined }), /both/);
});

test("apply reports unknown failures honestly and concurrent settings writes are refused", async () => {
  let release!: () => void;
  const service = createSslSettingsService(path.join(root, "concurrent"), async request => {
    if (request.action === "apply") {
      await new Promise<void>(resolve => { release = resolve; });
      throw new SslApplyError("Outcome unknown; check before retry.");
    }
    return unavailable;
  });
  const saved = await service.save(input);
  const pending = service.apply(saved.config!.revision);
  while (!release) await new Promise(resolve => setTimeout(resolve, 1));
  await assert.rejects(service.save(input), SslConflict);
  release();
  await assert.rejects(pending, /Outcome unknown/);
  assert.match((await service.status()).lastError!, /unknown/);
});

async function fixture(name: string, controls?: { failTest?: number; failReload?: boolean; failProbe?: boolean }) {
  const folder = path.join(root, name), config = path.join(folder, "tls");
  const nginx = path.join(folder, "nginx");
  await mkdir(config, { recursive: true });
  await mkdir(path.join(nginx, "sites-available"), { recursive: true });
  await mkdir(path.join(nginx, "conf.d"));
  const httpServerFile = path.join(nginx, "sites-available", "ipdr");
  await writeFile(httpServerFile, `server { listen 80; include ${config}/http.inc; include ${config}/locations.conf; }`);
  await writeFile(path.join(config, "setup.json"), JSON.stringify({ enabled: true, httpServerFile }));
  await writeFile(path.join(config, "locations.conf"), "client_max_body_size 64m;\nlocation /api { proxy_pass http://127.0.0.1:5000; }\n");
  await writeFile(path.join(config, "http.inc"), "# Managed redirect disabled.\n");
  let tests = 0, reloads = 0, probes = 0;
  const nginxFile = path.join(nginx, "conf.d", "xoddy-ipdr-tls.conf");
  const manager = createNginxManager({ root: config, nginxFile }, {
    test: async () => { tests++; if (tests === controls?.failTest) throw new Error("test failed"); },
    reload: async () => { reloads++; if (controls?.failReload) throw new Error("reload failed"); },
    verifyTls: async () => { probes++; if (controls?.failProbe) throw new Error("probe failed"); },
  }, async () => {});
  return { config, nginxFile, httpServerFile, manager, counts: () => ({ tests, reloads, probes }) };
}

test("helper activates explicit revision only, probes the cert and preserves common Nginx locations", async () => {
  const f = await fixture("apply");
  assert.equal((await f.manager.status()).applied, null);
  const revision = randomUUID();
  const result = await f.manager.execute({ action: "apply", ...input, redirectToDomain: true, revision });
  assert.equal(result.applied?.revision, revision);
  assert.equal(result.applied?.enabled, true);
  assert.equal(f.counts().probes, 1);
  assert.match(await readFile(f.nginxFile, "utf8"), /ssl_protocols TLSv1.2 TLSv1.3/);
  assert.match(await readFile(f.nginxFile, "utf8"), /locations.conf/);
  assert.match(await readFile(path.join(f.config, "http.inc"), "utf8"), /return 307 https:\/\/ipdr.example.test\$request_uri/);
  assert.match(await readFile(path.join(f.config, "locations.conf"), "utf8"), /client_max_body_size 64m/);
  assert.equal((await stat(f.nginxFile)).mode & 0o777, 0o600);
  const disabled = await f.manager.execute({ action: "disable" });
  assert.equal(disabled.applied?.enabled, false);
  assert.doesNotMatch(await readFile(path.join(f.config, "http.inc"), "utf8"), /return/);
  assert.doesNotMatch(await readFile(f.nginxFile, "utf8"), /listen/);
});

for (const [name, controls] of [
  ["config validation", { failTest: 2 }], ["reload", { failReload: true }], ["TLS fingerprint", { failProbe: true }],
] as const) {
  test(`helper ${name} failure restores previous files, never claims success`, async () => {
    const f = await fixture(`failure-${name.replaceAll(" ", "-")}`, controls);
    await assert.rejects(f.manager.execute({ action: "apply", ...input, revision: randomUUID() }), /restored|unknown/);
    await assert.rejects(readFile(f.nginxFile), { code: "ENOENT" });
    assert.equal(await readFile(path.join(f.config, "http.inc"), "utf8"), "# Managed redirect disabled.\n");
    if (controls.failReload) {
      assert.equal((await f.manager.status()).supported, false);
      assert.equal((await f.manager.status()).applied, null);
    } else assert.equal((await f.manager.status()).applied, null);
  });
}

test("helper refuses unowned configuration, edited managed config, unprepared server and concurrent lock", async () => {
  const f = await fixture("safety");
  await writeFile(f.nginxFile, "server { listen 443; }");
  await assert.rejects(f.manager.execute({ action: "apply", ...input, revision: randomUUID() }), /not managed/);
  await rm(f.nginxFile);
  await f.manager.execute({ action: "apply", ...input, revision: randomUUID() });
  await writeFile(f.nginxFile, "# external edit");
  await assert.rejects(f.manager.execute({ action: "disable" }), /changed outside/);
  const g = await fixture("lock");
  await writeFile(path.join(g.config, "operation.lock"), "");
  await assert.rejects(g.manager.execute({ action: "disable" }), /active|interrupted/);
  const h = await fixture("unprepared");
  await writeFile(h.httpServerFile, "server { listen 80; }");
  await assert.rejects(h.manager.execute({ action: "disable" }), /not prepared/);
});

test("interrupted operation reports unknown and explicit recovery restores the snapshot", async () => {
  const f = await fixture("recovery");
  await writeFile(path.join(f.config, "pending.json"), JSON.stringify({
    nginx: null, http: "# Managed redirect disabled.\n", state: null,
  }));
  await writeFile(f.nginxFile, "uncommitted");
  assert.equal((await f.manager.status()).supported, false);
  await assert.rejects(f.manager.execute({ action: "disable" }), /requires root recovery/);
  await f.manager.execute({ action: "recover" });
  assert.equal((await f.manager.status()).applied, null);
});

test("root path protection rejects service-owned or writable configuration", async () => {
  await assert.rejects(privateRootPath(root));
});

test("route authorization, confirmations, transport and safe output", async () => {
  const service = createSslSettingsService(path.join(root, "route-settings"), async () => unavailable);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const role = req.get("x-test-role");
    if (role) (req as any).session = { user: { id: 1, userType: role } };
    next();
  });
  app.use(createSslDomainRouter(service, async () => {}));
  const server: Server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as any).port}/settings/ssl-domain`;
  try {
    assert.equal((await fetch(base)).status, 401);
    for (const role of ["viewer", "operator"]) {
      for (const [suffix, method] of [["", "GET"], ["", "PUT"], ["/apply", "POST"], ["/disable", "POST"]]) {
        assert.equal((await fetch(base + suffix, { method, headers: { "x-test-role": role! } })).status, 403);
      }
    }
    const headers = { "x-test-role": "admin", "Content-Type": "application/json" };
    assert.equal((await fetch(base + "/apply", { method: "POST", headers, body: "{}" })).status, 400);
    assert.equal((await fetch(base + "/disable", { method: "POST", headers, body: '{"confirm":false}' })).status, 400);
    assert.equal((await fetch(base, { method: "PUT", headers: { ...headers, origin: "https://attacker.test" }, body: JSON.stringify(input) })).status, 403);
    const publicHttpSave = (body: CertificateInput) => new Promise<number>((resolve, reject) => {
      const request = httpRequest(base, {
        method: "PUT", headers: { ...headers, host: "public.example.test", origin: "http://public.example.test" },
      }, response => { response.resume(); resolve(response.statusCode!); });
      request.once("error", reject);
      request.end(JSON.stringify(body));
    });
    assert.equal(await publicHttpSave(input), 200);
    assert.equal(await publicHttpSave({ ...input, privateKeyPem: "invalid key" }), 400);
    const response = await fetch(base, { method: "PUT", headers, body: JSON.stringify(input) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.ok(!(await response.text()).includes("PRIVATE KEY"));
    const get = await fetch(base, { headers });
    assert.equal(get.status, 200);
    assert.ok(!(await get.text()).includes("PRIVATE KEY"));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
