import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdir, mkdtemp, rm, stat, readFile, writeFile, chmod } from "node:fs/promises";
import express, { type Request } from "express";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { EmailSettingsInput } from "@workspace/api-zod";
import {
  createEmailStore, validateEmailSettings, safeEmailConfig, emailAddress, smtpHost,
  EmailInputError, EmailCooldownError,
} from "./email-settings";
import { createEmailService } from "./email-service";
import { createSmtpSender, classifySmtpError, EmailSendFailure } from "./email-smtp";
import { createEmailWorker } from "./email-worker";
import type { EmailQueue } from "./email-queue";
import { createEmailRouter } from "../routes/email";

let root: string;
const fixture: EmailSettingsInput = {
  provider: "custom", host: "smtp.example.test", port: 587, security: "starttls",
  username: "fixture@example.test", password: "fixture-only-not-a-real-secret",
  fromEmail: "ipdr@example.test", fromName: "IPDR", alertRecipients: ["admin@example.test"], alertsEnabled: false,
};
function fakeQueue(): EmailQueue {
  return {
    persistNotification: async () => ({ id: 1, created_at: new Date(), emailError: null }),
    maintain: async () => {}, claim: async () => null, finish: async () => {}, noteError: async () => {},
    status: async () => ({ pending: 0, sending: 0, sent: 0, failed: 0, unknown: 0, cancelled: 0,
      dropped: 0, lastSentAt: null, lastFailure: null, recent: [] }),
  };
}
const makeStore = () => createEmailStore(path.join(root, `case-${Math.random().toString(36).slice(2)}`));
before(async () => {
  await mkdir(path.resolve("generated-artifacts"), { recursive: true });
  root = await mkdtemp(path.resolve("generated-artifacts/email-tests-"));
});
after(async () => { await rm(root, { recursive: true, force: true }); });

test("email addresses and SMTP targets reject headers/URLs; custom IPv4/IPv6 are supported", () => {
  assert.equal(emailAddress(" Admin@Example.TEST "), "Admin@example.test");
  assert.equal(smtpHost("::1"), "::1");
  assert.equal(smtpHost("192.0.2.4"), "192.0.2.4");
  for (const value of ["a@example.test\r\nBcc: x@example.test", "Name <a@example.test>", "a@bad", "a..b@example.test", "a,b@example.test"]) {
    assert.throws(() => emailAddress(value), EmailInputError);
  }
  for (const value of ["https://smtp.example.test", "smtp.example.test:587", "smtp.example.test/path", "x\nhost"]) {
    assert.throws(() => smtpHost(value), EmailInputError);
  }
});

test("Gmail, TLS, recipients, and explicit credential-removal rules are enforced", () => {
  assert.throws(() => validateEmailSettings({ ...fixture, provider: "gmail" }, null), /Gmail uses/);
  const gmail = validateEmailSettings({ ...fixture, provider: "gmail", host: "smtp.gmail.com" }, null);
  assert.equal(gmail.security, "starttls");
  assert.throws(() => validateEmailSettings({ ...fixture, security: "plain" as "tls" }, null));
  assert.throws(() => validateEmailSettings({ ...fixture, password: "", alertsEnabled: true }, null), /password/);
  assert.throws(() => validateEmailSettings({ ...fixture, alertsEnabled: true, alertRecipients: [] }, null), /recipients/);
  assert.throws(() => validateEmailSettings({ ...fixture, removePassword: true }, null), /not both/);
  assert.throws(() => validateEmailSettings({ ...fixture, fromName: "IPDR\r\nBcc: bad" }, null), /control characters/);
  const recipients = validateEmailSettings({ ...fixture, alertRecipients: ["Admin@example.test", "admin@example.test"] }, null);
  assert.equal(recipients.alertRecipients.length, 1);
});

test("private local settings survive reload; blank retains, explicit removal clears, identity changes cannot reuse secrets", async () => {
  const directory = path.join(root, "persistence"), store = createEmailStore(directory);
  assert.equal(await store.read(), null);
  const initial = validateEmailSettings(fixture, null);
  await store.save(initial);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(directory, "settings.json"))).mode & 0o777, 0o600);
  const loaded = await createEmailStore(directory).read();
  assert.equal(loaded?.password, fixture.password);
  assert.equal(validateEmailSettings({ ...fixture, password: "" }, loaded).password, fixture.password);
  assert.equal(validateEmailSettings({ ...fixture, password: "", removePassword: true }, loaded).password, "");
  assert.throws(() => validateEmailSettings({ ...fixture, host: "other.example.test", password: "" }, loaded), /requires a new password/);
  assert.ok(!JSON.stringify(safeEmailConfig(loaded!)).includes(fixture.password!));
  await chmod(path.join(directory, "settings.json"), 0o644);
  await assert.rejects(store.read, /cannot be read safely/);
});

test("saving never sends mail; test uses chosen recipient and is rate limited across store reload", async () => {
  const store = makeStore(), queue = fakeQueue();
  const calls: string[] = [];
  const send = async (_config: unknown, mail: { recipient: string }) => { calls.push(mail.recipient); };
  const service = createEmailService(store, queue, send, () => false);
  const saved = await service.save(fixture);
  assert.equal(saved.config?.alertsEnabled, false);
  assert.equal(calls.length, 0);
  assert.ok(!JSON.stringify(saved).includes(fixture.password!));
  assert.equal((await service.test("chosen@example.test", saved.config!.revision)).state, "accepted");
  assert.deepEqual(calls, ["chosen@example.test"]);
  await assert.rejects(createEmailService(store, queue, send, () => false).test("chosen@example.test", saved.config!.revision), EmailCooldownError);
  assert.equal(calls.length, 1);
  assert.equal((await service.status()).lastTest?.state, "accepted");
});

test("paused instance never sends; missing queue status is explicit, not fabricated zero", async () => {
  const store = makeStore(), queue = fakeQueue();
  queue.status = async () => { throw new Error("fixture database error containing private data"); };
  let calls = 0;
  const service = createEmailService(store, queue, async () => { calls++; }, () => true);
  const saved = await service.save(fixture);
  assert.equal(saved.sendingPaused, true);
  assert.equal(saved.queue, null);
  assert.match(saved.queueError!, /unavailable/);
  await assert.rejects(service.test("chosen@example.test", saved.config!.revision), /paused/);
  assert.equal(calls, 0);
});

test("SMTP failures are sanitized; ambiguous DATA/abort is never classified safe-to-retry", async () => {
  assert.equal(classifySmtpError({ responseCode: 451, response: fixture.password }).kind, "retry");
  assert.equal(classifySmtpError({ responseCode: 550 }).kind, "failed");
  assert.equal(classifySmtpError({ code: "EAUTH", response: fixture.password }).kind, "failed");
  assert.equal(classifySmtpError({ code: "ECONNREFUSED", command: "CONN" }).kind, "retry");
  assert.equal(classifySmtpError({ code: "ECONNRESET", command: "DATA" }).kind, "unknown");
  assert.equal(classifySmtpError({ code: "EABORT" }).kind, "unknown");
  const store = makeStore();
  const service = createEmailService(store, fakeQueue(), async () => { throw { responseCode: 451, response: fixture.password }; }, () => false);
  const saved = await service.save(fixture);
  const result = await service.test("chosen@example.test", saved.config!.revision);
  assert.equal(result.state, "failed");
  assert.match(result.message, /No automatic retry/);
  assert.doesNotMatch(JSON.stringify(result), /fixture-only/);
});

test("fake SMTP transport confirms required TLS, verified certificates, bounded abort and no attachments/URLs", async () => {
  let closed = 0;
  const config = validateEmailSettings(fixture, null);
  const send = createSmtpSender(options => {
    assert.equal(options.host, fixture.host);
    assert.equal(options.secure, false);
    assert.equal(options.requireTLS, true);
    assert.equal(options.tls?.rejectUnauthorized, true);
    assert.equal(options.tls?.minVersion, "TLSv1.2");
    assert.equal(options.debug, false);
    return {
      sendMail: async data => {
        assert.equal(data.disableFileAccess, true);
        assert.equal(data.disableUrlAccess, true);
        assert.ok(data.signal instanceof AbortSignal);
        assert.equal(data.to, "chosen@example.test");
        assert.equal(data.cc, undefined);
        assert.equal(data.bcc, undefined);
        return { accepted: ["chosen@example.test"] };
      },
      close: () => { closed++; },
    };
  });
  await send(config, { recipient: "chosen@example.test", subject: "Fixture", text: "No secrets", messageId: "<fixture@localhost>" });
  assert.equal(closed, 1);
  const reject = createSmtpSender(() => ({ sendMail: async () => ({ accepted: [] }), close: () => {} }));
  await assert.rejects(reject(config, { recipient: "chosen@example.test", subject: "Fixture", text: "No secrets", messageId: "<fixture@localhost>" }), EmailSendFailure);
});

test("worker does not overlap; failed mail is isolated and disabling before claim prevents sending", async () => {
  const store = makeStore(), config = validateEmailSettings({ ...fixture, alertsEnabled: true }, null);
  await store.save(config);
  const queue = fakeQueue();
  let claims = 0, sent = 0, finished = 0, release: () => void = () => {};
  const blocked = new Promise<void>(resolve => { release = resolve; });
  queue.claim = async () => claims++ === 0 ? { id: "fixture", recipient: "a@example.test", subject: "fixture", body: "no flow records",
    config_revision: config.revision, attempts: 1, created_at: new Date() } : null;
  queue.finish = async (_job, failure) => { assert.equal(failure?.kind, "unknown"); finished++; };
  const worker = createEmailWorker(store, queue, async () => { sent++; await blocked; throw { command: "DATA", code: "ECONNRESET" }; }, () => false);
  const running = worker();
  while (!sent) await new Promise(resolve => setTimeout(resolve, 5));
  await worker();
  release(); await running;
  assert.equal(sent, 1); assert.equal(finished, 1);
  await store.save({ ...config, alertsEnabled: false });
  await worker();
  assert.equal(sent, 1);
});

test("admin API enforces role, confirmation, no-store, safe replies and HTTP password protection", async () => {
  const store = makeStore();
  let sent = 0;
  const service = createEmailService(store, fakeQueue(), async () => { sent++; }, () => false);
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use((req, _res, next) => {
    const role = req.get("x-fixture-role");
    req.session = { user: role ? { id: 1, username: "fixture", userType: role } : undefined } as Request["session"];
    next();
  });
  app.use("/api", createEmailRouter(service, async () => {}));
  const server: Server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/api/settings/email`;
  const headers = { "content-type": "application/json", "x-fixture-role": "admin" };
  try {
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { "x-fixture-role": "user" } })).status, 403);
    const get = await fetch(url, { headers });
    assert.equal(get.headers.get("cache-control"), "no-store");
    const origin = await fetch(url, { method: "PUT", headers: { ...headers, origin: "https://wrong.example.test" }, body: JSON.stringify(fixture) });
    assert.equal(origin.status, 403);
    const requestStatus = (extra: Record<string, string>) => new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(url, { method: "PUT", headers: { ...headers, ...extra } }, response => {
        response.resume(); resolve(response.statusCode);
      });
      request.on("error", reject); request.end(JSON.stringify(fixture));
    });
    assert.equal(await requestStatus({ host: "public.example.test" }), 400);
    assert.equal(await requestStatus({ host: "localhost", "x-forwarded-for": "198.51.100.6" }), 400);
    const saved = await fetch(url, { method: "PUT", headers, body: JSON.stringify(fixture) });
    assert.equal(saved.status, 200);
    const text = await saved.text();
    assert.ok(!text.includes(fixture.password!));
    const revision = JSON.parse(text).config.revision;
    assert.equal(sent, 0);
    for (const confirm of [undefined, false]) {
      assert.equal((await fetch(`${url}/test`, { method: "POST", headers, body: JSON.stringify({ recipient: "a@example.test", revision, confirm }) })).status, 400);
    }
    assert.equal(sent, 0);
    const stale = await fetch(`${url}/test`, { method: "POST", headers, body: JSON.stringify({ recipient: "a@example.test", revision: "11111111-1111-4111-8111-111111111111", confirm: true }) });
    assert.equal(stale.status, 409);
    const good = await fetch(`${url}/test`, { method: "POST", headers, body: JSON.stringify({ recipient: "a@example.test", revision, confirm: true }) });
    assert.equal(good.status, 200);
    assert.equal((await good.json() as { state: string }).state, "accepted");
    assert.equal(sent, 1);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
