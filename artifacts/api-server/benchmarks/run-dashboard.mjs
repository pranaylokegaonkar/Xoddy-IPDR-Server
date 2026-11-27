// Starts a brand-new, socket-only PostgreSQL cluster. Never reads DATABASE_URL.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "../../..");
const output = join(root, "generated-artifacts/dashboard-benchmark");
mkdirSync(output, { recursive: true });
const dir = mkdtempSync(join(output, "cluster-"));
const bin = process.env.BENCH_PG_BIN;
if (!bin || !existsSync(join(bin, "initdb"))) {
  rmSync(dir, { recursive: true });
  throw new Error("Set BENCH_PG_BIN to a PostgreSQL bin directory (initdb, pg_ctl, postgres).");
}
// Unix socket paths must fit PostgreSQL's 107-byte limit.
const socket = mkdtempSync("/tmp/xoddy-bench-");
const pg = (command, args) => execFileSync(join(bin, command), args, { encoding: "utf8", stdio: "pipe" });
let started = false;
try {
  pg("initdb", ["-D", dir, "-U", "benchmark", "--auth=trust", "--no-locale", "--encoding=UTF8"]);
  pg("pg_ctl", ["-D", dir, "-l", join(dir, "postgres.log"), "-o",
    `-h '' -k ${socket} -p 55439 -c shared_buffers=128MB -c max_connections=30 -c autovacuum=off`, "-w", "start"]);
  started = true;
  const bundle = join(output, "benchmark.mjs");
  await build({
    entryPoints: [join(import.meta.dirname, "dashboard.mjs")],
    outfile: bundle, bundle: true, platform: "node", format: "esm",
    external: ["pg", "pg-native", "express", "pino", "pino-pretty"],
    // Resolve external packages from the API workspace, not generated-artifacts.
    banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(join(root, "artifacts/api-server/package.json"))});` },
  });
  // ESM external imports also need the workspace node_modules search location.
  const localBundle = join(import.meta.dirname, ".dashboard-benchmark.mjs");
  const { copyFileSync } = await import("node:fs");
  copyFileSync(bundle, localBundle);
  try {
    const run = spawnSync(process.execPath, [localBundle], {
      cwd: root, stdio: "inherit", timeout: 600000,
      env: {
        ...process.env,
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://benchmark@localhost/postgres?host=${encodeURIComponent(socket)}&port=55439`,
        BENCH_DISPOSABLE_SOCKET: socket,
        BENCH_OUTPUT: output,
      },
    });
    if (run.error) throw run.error;
    if (run.status !== 0) throw new Error(`Benchmark exited with status ${run.status}`);
  } finally {
    rmSync(localBundle, { force: true });
  }
} finally {
  if (started) pg("pg_ctl", ["-D", dir, "-m", "immediate", "-w", "stop"]);
  rmSync(dir, { recursive: true, force: true });
  rmSync(socket, { recursive: true, force: true });
}
