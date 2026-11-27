import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool } from "@workspace/db";
import { FlowStorageConflict, reclaimEmptyFlowTable, reclaimPool } from "./reclaim-flow-storage";

test("real PostgreSQL: refuse live rows and concurrent writers, reclaim only empty fixture storage, preserve serial IDs", {
  skip: process.env.RUN_DB_INTEGRATION !== "1",
  timeout: 30000,
}, async () => {
  // Never call TRUNCATE on public.flow_records in tests. All operations target
  // an isolated uniquely named schema that this test creates and removes.
  const schema = `reclaim_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const relation = `${schema}.flow_records`;
  const a = await pool.connect();
  const b = await pool.connect();
  let created = false;
  try {
    await a.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    await a.query(`CREATE TABLE ${relation} (id serial PRIMARY KEY, payload text)`);
    await a.query(`CREATE TABLE ${schema}.archives (payload text)`);
    await a.query(`INSERT INTO ${schema}.archives VALUES ('preserve this archive')`);
    await a.query(`INSERT INTO ${relation} (payload) SELECT repeat('x',512) FROM generate_series(1,1000)`);
    await assert.rejects(reclaimEmptyFlowTable(a, relation), FlowStorageConflict);
    assert.equal((await a.query(`SELECT count(*)::int AS count FROM ${relation}`)).rows[0].count, 1000);

    // An uncommitted insertion must prevent the maintenance lock, not get
    // erased between the emptiness check and TRUNCATE.
    await b.query("BEGIN");
    await b.query(`INSERT INTO ${relation} (payload) VALUES ('in-flight record')`);
    await assert.rejects(reclaimEmptyFlowTable(a, relation), (error: unknown) =>
      (error as { code?: string }).code === "55P03");
    await b.query("COMMIT");
    assert.equal((await a.query(`SELECT count(*)::int AS count FROM ${relation}`)).rows[0].count, 1001);
    await a.query(`DELETE FROM ${relation}`);
    const result = await reclaimEmptyFlowTable(a, relation);
    assert.ok(result.beforeBytes > result.afterBytes, "empty fixture allocation should shrink");
    assert.equal(result.reclaimedBytes, result.beforeBytes - result.afterBytes);
    assert.equal((await a.query(`SELECT count(*)::int AS count FROM ${relation}`)).rows[0].count, 0);
    assert.equal((await a.query(`SELECT payload FROM ${schema}.archives`)).rows[0].payload, "preserve this archive");
    const next = await a.query(`INSERT INTO ${relation} (payload) VALUES ('new arrival') RETURNING id`);
    assert.ok(next.rows[0].id > 1001, "never reset IDs used by ingestion/deletion checkpoints");
  } finally {
    await a.query("ROLLBACK").catch(() => {});
    await b.query("ROLLBACK").catch(() => {});
    if (created) await a.query(`DROP SCHEMA "${schema}" CASCADE`);
    a.release();
    b.release();
    await pool.end();
    await reclaimPool.end();
  }
});
