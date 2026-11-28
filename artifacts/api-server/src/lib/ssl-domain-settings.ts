import path from "node:path";
import { mkdir, open, readFile, rename, chmod, lstat, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { runtimeStateRoot } from "./runtime-state";
import { syncDirectory } from "./local-archive-files";
import { SslInputError, validateCertificate } from "./ssl-certificate";
import type { SslDomainInput, SslDomainApplied } from "@workspace/api-zod";

type Saved = ReturnType<typeof validateCertificate> & { revision: string; savedAt: string };
export class SslConflict extends Error {}
export class SslApplyError extends Error {}
export interface HelperStatus {
  supported: boolean; message: string; applied: SslDomainApplied | null;
}
const unavailable = (): HelperStatus => ({
  supported: false,
  message: "HTTPS activation is unavailable here. Install and opt in to the Ubuntu Nginx helper; Replit preview only saves and validates settings.",
  applied: null,
});

/** No shell, arbitrary arguments, environment-controlled executable or user paths. */
export async function callTlsHelper(request: Record<string, unknown>): Promise<HelperStatus> {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/sudo", ["-n", "--", "/usr/local/sbin/xoddy-ipdr-tls"], {
      stdio: ["pipe", "pipe", "ignore"], env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" },
    });
    let output = "", settled = false;
    const finish = (error?: Error, result?: HelperStatus) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) reject(error); else resolve(result ?? unavailable());
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      // Killing sudo is not proof that its child stopped. Report an unknown outcome, never auto-retry.
      finish(new SslApplyError("HTTPS operation timed out; its outcome is unknown. Check Nginx and helper status before retrying."));
    }, 90_000);
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.length > 32768) { child.kill("SIGTERM"); finish(new SslApplyError("HTTPS helper returned an invalid response; check server status.")); }
    });
    child.stdin.on("error", () => {});
    child.on("error", () => {
      if (request.action === "status") finish(undefined, unavailable());
      else finish(new SslApplyError("Ubuntu HTTPS helper is unavailable. No successful apply was confirmed."));
    });
    child.on("close", (code) => {
      if (settled) return;
      try {
        const data = JSON.parse(output) as HelperStatus & { error?: string };
        if (request.action === "status" && code !== 0 && typeof data.message === "string") {
          finish(undefined, { supported: false, message: data.message, applied: null });
          return;
        }
        if (code !== 0 || data.error) throw new Error();
        if (typeof data.supported !== "boolean" || typeof data.message !== "string") throw new Error();
        finish(undefined, data);
      } catch {
        if (request.action === "status") finish(undefined, unavailable());
        else finish(new SslApplyError("HTTPS change was not confirmed. The helper rejected the request or failed; check API → SSL & Domain status and server recovery instructions before retrying."));
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

export function createSslSettingsService(
  directory = path.join(runtimeStateRoot(), "ssl-domain"),
  helper: typeof callTlsHelper = callTlsHelper,
) {
  const configPath = path.join(directory, "settings.json");
  let busy = false;
  let lastError: string | null = null;
  const exclusive = async <T>(work: () => Promise<T>): Promise<T> => {
    if (busy) throw new SslConflict("Another SSL settings operation is running.");
    busy = true;
    try { return await work(); } finally { busy = false; }
  };
  const readSaved = async (): Promise<Saved | null> => {
    try {
      const info = await lstat(configPath);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 100_000 || (info.mode & 0o077)) {
        throw new Error("Unsafe settings file");
      }
      return JSON.parse(await readFile(configPath, "utf8")) as Saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new SslApplyError("Stored SSL settings cannot be read safely. Check private storage permissions; do not overwrite them blindly.");
    }
  };
  const status = async (known?: HelperStatus) => {
    const saved = await readSaved();
    const support = known ?? await helper({ action: "status" });
    return {
      configured: !!saved,
      config: saved ? {
        hostname: saved.hostname, certificateType: saved.certificateType, redirectToDomain: saved.redirectToDomain,
        revision: saved.revision, savedAt: saved.savedAt, certificate: saved.certificate,
      } : null,
      applySupported: support.supported, supportMessage: support.message, applied: support.applied, lastError,
    };
  };
  return {
    status,
    save: (input: SslDomainInput) => exclusive(async () => {
      const old = await readSaved();
      if (!!input.certificatePem !== !!input.privateKeyPem) throw new SslInputError("Upload both the certificate chain and its private key together.");
      const validated = validateCertificate({
        ...input,
        certificatePem: input.certificatePem ?? old?.certificatePem ?? "",
        privateKeyPem: input.privateKeyPem ?? old?.privateKeyPem ?? "",
      });
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new SslApplyError("SSL storage must be a private local directory.");
      await chmod(directory, 0o700);
      const saved: Saved = { ...validated, revision: randomUUID(), savedAt: new Date().toISOString() };
      const temp = path.join(directory, `.save-${randomUUID()}`);
      try {
        const handle = await open(temp, "wx", 0o600);
        try { await handle.writeFile(JSON.stringify(saved)); await handle.sync(); } finally { await handle.close(); }
        await rename(temp, configPath); await syncDirectory(directory);
      } finally { await rm(temp, { force: true }); }
      lastError = null;
      return status();
    }),
    apply: (revision: string) => exclusive(async () => {
      const saved = await readSaved();
      if (!saved || saved.revision !== revision) throw new SslConflict("Saved settings changed. Refresh and review before applying.");
      const valid = validateCertificate(saved); // Recheck expiry at activation time.
      try {
        const result = await helper({ action: "apply", ...valid, revision: saved.revision });
        lastError = null;
        return await status(result);
      } catch (error) {
        lastError = error instanceof SslApplyError ? error.message : "HTTPS application could not be confirmed.";
        throw new SslApplyError(lastError);
      }
    }),
    disable: () => exclusive(async () => {
      try {
        const result = await helper({ action: "disable" });
        lastError = null;
        return await status(result);
      } catch (error) {
        lastError = error instanceof SslApplyError ? error.message : "Disabling HTTPS could not be confirmed.";
        throw new SslApplyError(lastError);
      }
    }),
  };
}

export const sslSettings = createSslSettingsService();
