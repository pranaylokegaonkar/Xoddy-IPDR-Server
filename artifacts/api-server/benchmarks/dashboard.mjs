import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import os from "node:os";
import pg from "pg";
import express from "express";
import { pool } from "@workspace/db";
import dashboard from "../src/routes/dashboard";
import { persistPackets } from "../src/lib/collector";
import {
  dashboardFlowPool, FLOW_COUNT_SQL, OLDEST_FLOW_SQL, flowWindow,
} from "../src/lib/dashboard-flows";

const rows = Number(process.env.BENCH_ROWS ?? 3_000_000);
const duration = Number(process.env.BENCH_SECONDS ?? 12) * 1000;
const viewers = Number(process.env.BENCH_VIEWERS ?? 20);
assert.ok(Number.isSafeInteger(rows) && rows >= 1_000_000 && rows <= 10_000_000);
assert.ok(duration >= 3000 && duration <= 60000);
assert.ok(Number.isSafeInteger(viewers) && viewers >= 2 && viewers <= 100);
const url = new URL(process.env.DATABASE_URL);
assert.equal(url.searchParams.get("host"), process.env.BENCH_DISPOSABLE_SOCKET);
assert.match(process.env.BENCH_DISPOSABLE_SOCKET, /^\/tmp\/xoddy-bench-[a-zA-Z0-9]+$/);
assert.equal(url.username, "benchmark");
assert.equal(url.pathname, "/postgres");
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const report = {
  generatedAt: new Date().toISOString(),
  environment: { postgres: (await admin.query("SELECT version() AS version")).rows[0].version,
    node: process.version, platform: os.platform(), cpus: os.availableParallelism(),
    ramBytes: os.totalmem(), sharedBuffers: "128MB", autovacuum: false,
    rows, durationMs: duration, viewers, ingestBatch: 100, ingestIntervalMs: 100,
    scope: "Disposable local PostgreSQL; synthetic data only; no UDP/browser/live-server operations" },
  scenarios: [], faults: [],
};
const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? null;
  return { samples: sorted.length, p50: at(.5), p95: at(.95), max: sorted.at(-1) ?? null };
};
async function measure(fn) {
  const start = performance.now();
  const value = await fn();
  return { ms: performance.now() - start, value };
}
async function physical() {
  return (await admin.query(`SELECT pg_relation_size('flow_records')::float8 AS heap_bytes,
    pg_indexes_size('flow_records')::float8 AS index_bytes,
    pg_total_relation_size('flow_records')::float8 AS total_bytes,
    (SELECT n_dead_tup::float8 FROM pg_stat_user_tables WHERE relname='flow_records') AS estimated_dead_rows`)).rows[0];
}
const queryTimes = { oldest: [], count: [] };
let acquisitions = 0;
dashboardFlowPool.on("connect", (client) => {
  const original = client.query.bind(client);
  client.query = (...args) => {
    const kind = args[0] === OLDEST_FLOW_SQL ? "oldest" : args[0] === FLOW_COUNT_SQL ? "count" : null;
    if (!kind) return original(...args);
    const start = performance.now();
    return original(...args).finally(() => queryTimes[kind].push(performance.now() - start));
  };
});
dashboardFlowPool.on("acquire", () => { acquisitions++; });
const app = express();
const warnings = [];
app.use((req, _res, next) => {
  req.log = { warn({ err }) { warnings.push({ code: err.code ?? null, message: err.message }); } };
  next();
});
app.use(dashboard);
app.use((err, _req, res, _next) => { res.status(500).json({ error: err.message }); });
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
async function request(path) {
  const start = performance.now();
  const response = await fetch(`${base}/dashboard/${path}`, { signal: AbortSignal.timeout(15000) });
  const body = await response.json();
  return { ms: performance.now() - start, status: response.status, body };
}
let packetId = 0;
async function ingest() {
  const t = Date.now();
  const flow = {
    srcIp: "192.0.2.2", dstIp: "198.51.100.1", srcNatIp: null, dstNatIp: null,
    srcPort: 10000, dstPort: 443, protocol: 6, bytes: 1500, packets: 1,
    flowVersion: "v5", startTime: t, endTime: t,
  };
  await persistPackets([{ id: `synthetic-${++packetId}`,
    value: { srcAddress: "192.0.2.1", flows: Array.from({ length: 100 }, () => ({ ...flow })) } }]);
  // Matches the spool's receipt cleanup after a committed write.
  await pool.query("DELETE FROM collector_receipts WHERE id=$1", [`synthetic-${packetId}`]);
}
async function load(withViewers) {
  queryTimes.oldest.length = queryTimes.count.length = 0;
  const before = acquisitions;
  const samples = { ingest: [], flows: [], summary: [], storage: [] };
  const statuses = {};
  const peak = { flowTotal: 0, flowWaiting: 0, mainTotal: 0, mainWaiting: 0 };
  const monitor = setInterval(() => {
    peak.flowTotal = Math.max(peak.flowTotal, dashboardFlowPool.totalCount);
    peak.flowWaiting = Math.max(peak.flowWaiting, dashboardFlowPool.waitingCount);
    peak.mainTotal = Math.max(peak.mainTotal, pool.totalCount);
    peak.mainWaiting = Math.max(peak.mainWaiting, pool.waitingCount);
  }, 5);
  const start = performance.now();
  const writer = async () => {
    while (performance.now() - start < duration) {
      const result = await measure(ingest);
      samples.ingest.push(result.ms);
      await sleep(Math.max(0, 100 - result.ms));
    }
  };
  const viewer = async () => {
    while (performance.now() - start < duration) {
      await Promise.all(["flows", "summary", "storage"].map(async (path) => {
        const result = await request(path);
        samples[path].push(result.ms);
        statuses[`${path}:${result.status}`] = (statuses[`${path}:${result.status}`] ?? 0) + 1;
        if (result.status === 200 && path === "flows") {
          assert.ok(result.body.flows24h >= 0);
          assert.ok(result.body.oldestFlowAt);
        } else assert.equal(result.status, 200, JSON.stringify(result));
      }));
      await sleep(250);
    }
  };
  try {
    await Promise.all([writer(), ...Array.from({ length: withViewers ? viewers : 0 }, viewer)]);
  } finally { clearInterval(monitor); }
  const elapsedMs = performance.now() - start;
  assert.ok(peak.flowTotal <= 2);
  assert.ok(peak.mainTotal <= pool.options.max);
  assert.equal(peak.flowWaiting, 0, "coalesced flow reads must not queue pool acquisitions");
  return { elapsedMs, committedRows: samples.ingest.length * 100,
    rowsPerSecond: samples.ingest.length * 100 / (elapsedMs / 1000),
    latencyMs: Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, stats(v)])),
    sqlLatencyMs: { oldest: stats(queryTimes.oldest), count: stats(queryTimes.count) },
    flowAcquisitions: acquisitions - before, statuses, peak };
}
async function probes() {
  const client = await dashboardFlowPool.connect();
  try {
    const oldest = await measure(() => client.query(OLDEST_FLOW_SQL));
    const window = flowWindow();
    const count = await measure(() => client.query(FLOW_COUNT_SQL, Object.values(window)));
    return { oldestMs: oldest.ms, countMs: count.ms,
      oldest: oldest.value.rows[0]?.start_time.toISOString() ?? null,
      count: Number(count.value.rows[0].count) };
  } finally { client.release(); }
}
async function scenario(name, expectedRows) {
  console.log(`Measuring ${name}`);
  const entry = { name, before: await physical() };
  queryTimes.oldest.length = queryTimes.count.length = 0;
  const first = await request("flows");
  assert.equal(first.status, 200);
  assert.equal(first.body.flows24h, expectedRows);
  if (expectedRows === 0) assert.equal(first.body.oldestFlowAt, null);
  entry.firstHttpMs = first.ms;
  entry.firstHttpSqlMs = { oldest: [...queryTimes.oldest], count: [...queryTimes.count] };
  if (expectedRows === 0) assert.equal(queryTimes.count.length, 0, "empty HTTP request skips COUNT");
  entry.firstSql = await probes();
  assert.equal(entry.firstSql.count, expectedRows);
  entry.baseline = await load(false);
  entry.concurrent = await load(true);
  const expected = expectedRows + entry.baseline.committedRows + entry.concurrent.committedRows;
  const final = await request("flows");
  assert.equal(final.status, 200);
  assert.equal(final.body.flows24h, expected, "no collector writes lost or duplicated");
  entry.verifiedFinalCount = expected;
  entry.after = await physical();
  entry.ingestP95Ratio = entry.concurrent.latencyMs.ingest.p95 / entry.baseline.latencyMs.ingest.p95;
  report.scenarios.push(entry);
  await writeReport();
}
async function fault(name, setup, cleanup, expectedCode, minMs, maxMs) {
  const client = await admin.connect();
  const warningStart = warnings.length;
  let storage;
  let entry;
  try {
    await setup(client);
    const results = await Promise.all(Array.from({ length: viewers }, () => request("flows")));
    for (const result of results) {
      assert.equal(result.status, 503);
      assert.equal(typeof result.body.error, "string");
      assert.equal(result.body.flows24h, undefined, "failure must never look like zero");
      assert.ok(result.ms >= minMs && result.ms <= maxMs, `${name}: ${result.ms}ms outside bounds`);
    }
    const summary = await request("summary");
    assert.equal(summary.status, 200);
    storage = request("storage");
    // Relation-size metadata also takes a relation lock. Observe rather than
    // incorrectly claiming that a separate HTTP request guarantees independence.
    const storageDuringFault = await Promise.race([
      storage.then((result) => ({ completed: true, ...result })),
      sleep(1500).then(() => ({ completed: false, observedForMs: 1500 })),
    ]);
    const errors = warnings.slice(warningStart);
    assert.ok(errors.some((w) => expectedCode ? w.code === expectedCode : /timeout/i.test(w.message)), JSON.stringify(errors));
    entry = { name, latencyMs: stats(results.map((r) => r.ms)), statuses: results.map((r) => r.status),
      warnings: errors, summary, storageDuringFault,
      flowTotal: dashboardFlowPool.totalCount, flowWaiting: dashboardFlowPool.waitingCount };
    report.faults.push(entry);
  } finally { await cleanup(client); client.release(); }
  entry.storageAfterRelease = await storage;
  assert.equal(entry.storageAfterRelease.status, 200);
  const recovered = await request("flows");
  assert.equal(recovered.status, 200);
  report.faults.at(-1).recoveryMs = recovered.ms;
  await writeReport();
}
async function writeReport() {
  await writeFile(`${process.env.BENCH_OUTPUT}/results.json`, JSON.stringify(report, null, 2) + "\n");
}
try {
  await admin.query(await readFile("artifacts/api-server/benchmarks/fixture.sql", "utf8"));
  console.log(`Seeding ${rows.toLocaleString()} synthetic flow records`);
  const seeded = await measure(() => admin.query(`INSERT INTO flow_records
    (nas_id,src_ip,dst_ip,src_port,dst_port,protocol,bytes,packets,flow_version,start_time,end_time,flow_date)
    SELECT 1, '192.0.2.' || (g % 250 + 1), '198.51.100.' || (g % 250 + 1),
      10000,443,6,1500,1,'v5',
      CASE WHEN g % 2 = 0 THEN now() - interval '12 hours' ELSE now() - interval '36 hours' END,
      CASE WHEN g % 2 = 0 THEN now() - interval '12 hours' ELSE now() - interval '36 hours' END,
      current_date FROM generate_series(1,$1::int) g`, [rows]));
  report.seedMs = seeded.ms;
  await admin.query("ANALYZE flow_records");
  // Seed times are away from both 24h edges, keeping correctness checks stable.
  await admin.query("VACUUM (ANALYZE) flow_records");
  await scenario("retained", Math.floor(rows / 2));
  await admin.query("DELETE FROM flow_records");
  // No ANALYZE or VACUUM here: preserve real post-delete planner/index state.
  await scenario("empty-but-bloated", 0);
  await admin.query("DELETE FROM flow_records");
  await admin.query("VACUUM (ANALYZE) flow_records");
  await scenario("vacuumed", 0);

  await fault("table-lock deadline",
    async (c) => { await c.query("BEGIN"); await c.query("LOCK flow_records IN ACCESS EXCLUSIVE MODE"); },
    (c) => c.query("ROLLBACK"), "55P03", 800, 3000);
  // Raise lock_timeout only on these disposable pool sessions to reach
  // the unchanged production 5s statement deadline.
  const clients = await Promise.all([dashboardFlowPool.connect(), dashboardFlowPool.connect()]);
  for (const c of clients) await c.query("SET lock_timeout='10s'");
  clients.forEach((c) => c.release());
  await fault("statement deadline",
    async (c) => { await c.query("BEGIN"); await c.query("LOCK flow_records IN ACCESS EXCLUSIVE MODE"); },
    async (c) => {
      await c.query("ROLLBACK");
      const held = await Promise.all([dashboardFlowPool.connect(), dashboardFlowPool.connect()]);
      for (const h of held) await h.query("SET lock_timeout='1s'");
      held.forEach((h) => h.release());
    }, "57014", 4500, 7500);
  let held;
  await fault("pool acquisition deadline",
    async () => { held = await Promise.all([dashboardFlowPool.connect(), dashboardFlowPool.connect()]); },
    async () => { held.forEach((c) => c.release()); }, null, 1700, 4000);
  report.completed = true;
  await writeReport();
  console.log(`All assertions passed. Results: ${process.env.BENCH_OUTPUT}/results.json`);
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  await writeReport();
  throw error;
} finally {
  await new Promise((resolve) => server.close(resolve));
  await Promise.all([admin.end(), pool.end(), dashboardFlowPool.end()]);
}
