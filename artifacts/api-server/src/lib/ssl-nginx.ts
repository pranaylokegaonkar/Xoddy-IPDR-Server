import path from "node:path";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { validateCertificate, type CertificateInput } from "./ssl-certificate";

/** Only root-installed constants reach these paths in the production entrypoint. */
export interface TlsPaths { root: string; nginxFile: string; }
export const TLS_PATHS: TlsPaths = {
  root: "/etc/xoddy-ipdr/tls",
  nginxFile: "/etc/nginx/conf.d/xoddy-ipdr-tls.conf",
};
type Applied = {
  enabled: boolean; hostname: string; redirectToDomain: boolean;
  revision: string; appliedAt: string; fingerprint: string;
};
type Journal = { nginx: string | null; http: string | null; state: string | null };
export type TlsRequest = { action: "status" | "disable" | "recover" } |
  ({ action: "apply"; revision: string } & CertificateInput);
type Commands = {
  test: () => Promise<void>; reload: () => Promise<void>;
  verifyTls: (hostname: string, fingerprint: string) => Promise<void>;
};
const digest = (value: string | null) => createHash("sha256").update(value ?? "").digest("hex");

async function readOptional(file: string): Promise<string | null> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 100_000) throw new Error("Unsafe helper file.");
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function privateRootPath(file: string) {
  let current = path.parse(file).root;
  for (const segment of file.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const info = await lstat(current);
    if (info.isSymbolicLink() || info.uid !== 0 || (info.mode & 0o022)) {
      throw new Error("Helper configuration paths must be root-owned, non-symlink and not group/world writable.");
    }
  }
}

export async function durableWrite(file: string, contents: string) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try { await handle.writeFile(contents); await handle.sync(); } finally { await handle.close(); }
  await rename(temporary, file);
  const parent = await open(path.dirname(file), "r");
  try { await parent.sync(); } finally { await parent.close(); }
}

export function createNginxManager(paths: TlsPaths, commands: Commands, checkPath = privateRootPath) {
  const file = (name: string) => path.join(paths.root, name);
  const httpFile = file("http.inc"), stateFile = file("applied.json"), journalFile = file("pending.json");
  const lockFile = file("operation.lock");
  const inspect = async () => {
    await checkPath(paths.root);
    await checkPath(path.dirname(paths.nginxFile));
    const setup = JSON.parse(await readOptional(file("setup.json")) ?? "{}") as { enabled?: boolean; httpServerFile?: string };
    await checkPath(file("setup.json"));
    const nginxRoot = path.dirname(path.dirname(paths.nginxFile));
    if (setup.enabled !== true || typeof setup.httpServerFile !== "string" ||
        !["sites-available", "sites-enabled", "conf.d"].some(dir => path.dirname(setup.httpServerFile!) === path.join(nginxRoot, dir)) ||
        !/^[a-zA-Z0-9_.-]+$/.test(path.basename(setup.httpServerFile))) {
      throw new Error("Ubuntu TLS helper is installed but has not been opted in by the server administrator.");
    }
    await checkPath(setup.httpServerFile);
    await checkPath(file("locations.conf"));
    await checkPath(httpFile);
    const source = await readOptional(setup.httpServerFile) ?? "";
    // The operator explicitly prepares one dedicated HTTP virtual host, not a shared multi-site config.
    const clean = source.replace(/#.*$/gm, "");
    if ((clean.match(/\bserver\s*\{/g) ?? []).length !== 1 ||
        !clean.includes(`include ${httpFile};`) || !clean.includes(`include ${file("locations.conf")};`) ||
        /\blisten\s+[^;]*(?:443|ssl)\b/.test(clean)) {
      throw new Error("Dedicated HTTP server configuration is not prepared for the managed includes. Follow the Ubuntu TLS setup instructions.");
    }
    return setup;
  };
  const getApplied = async (): Promise<Applied | null> => {
    const raw = await readOptional(stateFile);
    if (!raw) {
      const existing = await readOptional(paths.nginxFile);
      if (existing !== null && existing !== "# Managed HTTPS disabled.\n") {
        throw new Error("Existing TLS configuration is not managed by this helper. Refusing to overwrite it.");
      }
      const http = await readOptional(httpFile);
      if (http?.replace(/#.*$/gm, "").trim()) throw new Error("Existing HTTP redirect has no managed state. Inspect it before continuing.");
      return null;
    }
    const state = JSON.parse(raw) as { applied: Applied; nginxHash: string; httpHash: string };
    if (!state.applied || typeof state.applied.enabled !== "boolean" ||
        state.nginxHash !== digest(await readOptional(paths.nginxFile)) ||
        state.httpHash !== digest(await readOptional(httpFile))) {
      throw new Error("Managed HTTPS files changed outside the helper. Current applied state is unknown; inspect the server before further changes.");
    }
    return state.applied;
  };
  const status = async () => {
    try {
      await inspect();
      if (await readOptional(journalFile)) {
        return { supported: false, message: "An HTTPS operation is running or was interrupted. Active state is unconfirmed. If no helper is running, follow the documented root recovery procedure.", applied: null };
      }
      return { supported: true, message: "Ubuntu Nginx helper is ready. Saving settings does not activate HTTPS.", applied: await getApplied() };
    } catch (error) {
      // Only fixed messages generated here are exposed by the entrypoint, not file/OS errors.
      throw error;
    }
  };
  const restore = async (journal: Journal) => {
    for (const [target, contents] of [[paths.nginxFile, journal.nginx], [httpFile, journal.http], [stateFile, journal.state]] as const) {
      if (contents === null) await rm(target, { force: true });
      else await durableWrite(target, contents);
    }
    await commands.test();
    await commands.reload();
    const previous = journal.state ? JSON.parse(journal.state).applied as Applied | undefined : null;
    if (previous?.enabled) await commands.verifyTls(previous.hostname, previous.fingerprint);
    await rm(journalFile);
  };
  return {
    status,
    execute: async (request: TlsRequest) => {
      if (request.action === "status") return status();
      await inspect();
      // A crash leaves a lock file. Only explicit root recovery may remove it (entrypoint restricts recover).
      let lock;
      try { lock = await open(lockFile, "wx", 0o600); } catch {
        throw new Error("Another HTTPS operation is active or was interrupted. Check the root recovery instructions.");
      }
      try {
        if (request.action === "recover") {
          const journal = await readOptional(journalFile);
          if (journal) await restore(JSON.parse(journal) as Journal);
          return status();
        }
        if (await readOptional(journalFile)) throw new Error("Interrupted HTTPS change requires root recovery.");
        await getApplied(); // Refuse to overwrite externally edited managed config.
        await commands.test(); // Never try to fix unrelated broken server configuration.
        const journal: Journal = {
          nginx: await readOptional(paths.nginxFile), http: await readOptional(httpFile), state: await readOptional(stateFile),
        };
        let https = "# Managed HTTPS disabled.\n", http = "# Managed redirect disabled.\n";
        let applied: Applied;
        if (request.action === "apply") {
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request.revision)) {
            throw new Error("Invalid saved-settings revision.");
          }
          const valid = validateCertificate(request);
          const releases = file("releases");
          await mkdir(releases, { recursive: true, mode: 0o700 });
          await checkPath(releases);
          const release = path.join(releases, randomUUID());
          await mkdir(release, { mode: 0o700 });
          await durableWrite(path.join(release, "fullchain.pem"), valid.certificatePem);
          await durableWrite(path.join(release, "privkey.pem"), valid.privateKeyPem);
          const canonical = valid.redirectToDomain
            ? `  if ($host != ${valid.hostname}) { return 308 https://${valid.hostname}$request_uri; }\n` : "";
          https = `# Managed by Xoddy; edit the shared locations include, not this file.\nserver {\n  listen 443 ssl;\n  server_name ${valid.hostname};\n  ssl_certificate ${release}/fullchain.pem;\n  ssl_certificate_key ${release}/privkey.pem;\n  ssl_protocols TLSv1.2 TLSv1.3;\n${canonical}  include ${file("locations.conf")};\n}\n`;
          if (valid.redirectToDomain) http = `# Temporary redirect avoids permanent browser caching during domain changes.\nreturn 307 https://${valid.hostname}$request_uri;\n`;
          applied = { enabled: true, hostname: valid.hostname, redirectToDomain: valid.redirectToDomain,
            revision: request.revision, fingerprint: valid.certificate.fingerprint, appliedAt: new Date().toISOString() };
        } else {
          const previous = await getApplied();
          applied = { enabled: false, hostname: previous?.hostname ?? "", redirectToDomain: false,
            revision: previous?.revision ?? "", fingerprint: previous?.fingerprint ?? "", appliedAt: new Date().toISOString() };
        }
        await durableWrite(journalFile, JSON.stringify(journal));
        try {
          await durableWrite(paths.nginxFile, https);
          await durableWrite(httpFile, http);
          await commands.test();
          await commands.reload();
          if (applied.enabled) await commands.verifyTls(applied.hostname, applied.fingerprint);
          await durableWrite(stateFile, JSON.stringify({
            applied, nginxHash: digest(https), httpHash: digest(http),
          }));
          await rm(journalFile);
        } catch {
          try { await restore(journal); }
          catch { throw new Error("HTTPS change failed and rollback could not be confirmed. State is unknown; keep SSH access and run root recovery."); }
          throw new Error("HTTPS change failed. Previous configuration was restored and reloaded.");
        }
        return status();
      } finally {
        await lock.close();
        await rm(lockFile, { force: true });
      }
    },
  };
}
