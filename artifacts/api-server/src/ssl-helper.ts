/**
 * Separate root-owned executable. Never imported by the API.
 * It receives only bounded JSON on stdin, not command arguments or paths.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { rm, lstat } from "node:fs/promises";
import path from "node:path";
import { connect } from "node:tls";
import { createNginxManager, privateRootPath, TLS_PATHS, type TlsRequest } from "./lib/ssl-nginx";

const exec = promisify(execFile);
const output = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
const command = async (file: string, args: string[]) => {
  await exec(file, args, { timeout: 20_000, maxBuffer: 65536,
    env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" } });
};

async function main() {
  if (process.getuid?.() !== 0 || process.argv.length !== 2) throw new Error("Unsupported helper invocation.");
  let text = "";
  const timeout = setTimeout(() => process.exit(1), 10_000);
  for await (const chunk of process.stdin) {
    text += chunk;
    if (Buffer.byteLength(text) > 96 * 1024) throw new Error("Request is too large.");
  }
  clearTimeout(timeout);
  const data: unknown = JSON.parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid helper request.");
  const action = (data as { action?: string }).action;
  if (!["status", "apply", "disable", "recover"].includes(action ?? "")) throw new Error("Unsupported helper action.");
  const manager = createNginxManager(TLS_PATHS, {
    test: () => command("/usr/sbin/nginx", ["-t"]),
    reload: () => command("/usr/bin/systemctl", ["reload", "nginx"]),
    verifyTls: async (hostname, fingerprint) => {
      // Nginx reload can return before new workers accept connections.
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          await new Promise<void>((resolve, reject) => {
            const socket = connect({
              host: "127.0.0.1", port: 443, servername: hostname,
              // Public CA trust is explicitly not asserted by this feature.
              rejectUnauthorized: false,
            });
            socket.setTimeout(1000, () => socket.destroy(new Error("TLS probe timeout")));
            socket.once("error", reject);
            socket.once("secureConnect", () => {
              const matches = socket.getPeerCertificate().fingerprint256 === fingerprint;
              socket.destroy();
              if (matches) resolve(); else reject(new Error("TLS fingerprint mismatch"));
            });
          });
          return;
        } catch {
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
      throw new Error("Local HTTPS fingerprint verification failed.");
    },
  });
  if (action === "recover") {
    // sudoers permits the service to invoke this helper, but never root recovery.
    if (process.env.SUDO_USER && process.env.SUDO_USER !== "root") throw new Error("Recovery requires a root administrator shell.");
    await privateRootPath(TLS_PATHS.root);
    // A lock may only be cleared after an operator confirms no old helper is running.
    // Recovery uses a separate manual acknowledgement, not the normal API request.
    if ((data as { acknowledgeNoRunningHelper?: boolean }).acknowledgeNoRunningHelper !== true) {
      throw new Error("Recovery needs explicit no-running-helper acknowledgement.");
    }
    await rm(path.join(TLS_PATHS.root, "operation.lock"), { force: true });
  }
  // Prevent a malicious service user from replacing fixed managed files with symlinks.
  for (const name of ["http.inc", "setup.json", "locations.conf", "pending.json", "applied.json", "operation.lock"]) {
    const file = path.join(TLS_PATHS.root, name);
    try { await lstat(file); await privateRootPath(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  try { await lstat(TLS_PATHS.nginxFile); await privateRootPath(TLS_PATHS.nginxFile); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  return manager.execute(data as TlsRequest);
}

try { output(await main()); }
catch {
  // Never echo OpenSSL, filesystem, stdin/private key or Nginx diagnostics through HTTP.
  output({ supported: false, applied: null,
    message: "HTTPS helper needs administrator inspection. Check setup, Nginx validation, and pending recovery state. No successful change is confirmed.",
    error: "HTTPS operation was not confirmed." });
  process.exitCode = 1;
}
