import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type pg from "pg";
import { dashboardFlowPool, flowWindow, readFlowMetrics, FLOW_COUNT_SQL, OLDEST_FLOW_SQL } from "./dashboard-flows";

const now = new Date("2026-11-27T12:30:00Z");
function fakeClient(responses: Array<unknown[] | Error>) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = { async query(sql: string, params?: unknown[]) {
    calls.push({ sql, params });
    if (sql.startsWith("BEGIN") || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
    const next = responses.shift();
    if (next instanceof Error) throw next;
    assert.ok(next, "Unexpected database query");
    return { rows: next };
  } };
  return { client: client as unknown as Pick<pg.PoolClient, "query">, calls };
}

test("24-hour window crosses midnight without using a UTC calendar-day count", () => {
  assert.deepEqual(flowWindow(now), {
    windowStart: "2026-11-26T12:30:00.000Z",
    windowEnd: "2026-11-27T12:30:00.000Z",
  });
});

test("empty table returns real zero and skips the count scan", async () => {
  const { client, calls } = fakeClient([[]]);
  const result = await readFlowMetrics(client, now);
  assert.equal(result.flows24h, 0);
  assert.equal(result.oldestFlowAt, null);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].sql, OLDEST_FLOW_SQL);
  assert.equal(calls[2].sql, "COMMIT");
});

test("non-empty table uses a parameterized indexed time window in a single snapshot", async () => {
  const oldest = new Date("2026-10-28T12:00:00Z");
  const { client, calls } = fakeClient([[{ start_time: oldest }], [{ count: "123456" }]]);
  const result = await readFlowMetrics(client, now);
  assert.equal(result.flows24h, 123456);
  assert.equal(result.oldestFlowAt, oldest.toISOString());
  assert.match(calls[0].sql, /READ ONLY.*REPEATABLE READ/);
  assert.equal(calls[2].sql, FLOW_COUNT_SQL);
  assert.deepEqual(calls[2].params, Object.values(flowWindow(now)));
  assert.match(FLOW_COUNT_SQL, /start_time >= \$1/);
  assert.match(FLOW_COUNT_SQL, /start_time < \$2/);
});

test("historical-only rows retain their oldest date but correctly return zero for 24 hours", async () => {
  const oldest = new Date("2026-10-28T12:00:00Z");
  const { client } = fakeClient([[{ start_time: oldest }], [{ count: "0" }]]);
  const result = await readFlowMetrics(client, now);
  assert.equal(result.flows24h, 0);
  assert.equal(result.oldestFlowAt, oldest.toISOString());
});

test("database timeout rolls back and throws instead of reporting a false zero", async () => {
  const failure = new Error("statement timeout");
  const { client, calls } = fakeClient([[{ start_time: now }], failure]);
  await assert.rejects(readFlowMetrics(client, now), failure);
  assert.equal(calls.at(-1)?.sql, "ROLLBACK");
  assert.ok(!calls.some(({ sql }) => sql === "COMMIT"));
});

test("flow pool is isolated, bounded, and read-only", () => {
  assert.equal(dashboardFlowPool.options.max, 2);
  assert.equal(dashboardFlowPool.options.connectionTimeoutMillis, 2000);
  assert.match(dashboardFlowPool.options.options!, /statement_timeout=5000/);
  assert.match(dashboardFlowPool.options.options!, /default_transaction_read_only=on/);
});

test("summary and storage requests never query flow rows", async () => {
  const routes = await readFile(new URL("../routes/dashboard.ts", import.meta.url), "utf8");
  const summary = routes.slice(routes.indexOf('router.get("/dashboard/summary"'), routes.indexOf("// Read accurate memory"));
  const storage = routes.slice(routes.indexOf('router.get("/dashboard/storage"'), routes.indexOf('router.get("/dashboard/flows"'));
  assert.doesNotMatch(summary, /flowRecordsTable|sum\(|lastFlow/);
  assert.doesNotMatch(storage, /flowRecordsTable/);
  assert.match(storage, /pg_total_relation_size/);
});
