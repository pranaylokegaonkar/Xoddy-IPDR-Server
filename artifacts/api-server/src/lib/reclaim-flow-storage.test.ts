import test from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { FlowStorageConflict, reclaimEmptyFlowTable } from "./reclaim-flow-storage";

function clientFor(hasRows: boolean, failOn?: string) {
  const calls: string[] = [];
  let sizes = 0;
  const client = { async query(text: string) {
    calls.push(text);
    if (failOn === "AFTER_TRUNCATE" && text.includes("pg_total_relation_size") && sizes === 1) {
      throw new Error("simulated statement failure");
    }
    if (failOn && text.includes(failOn)) throw new Error("simulated statement failure");
    if (text.includes("SELECT EXISTS")) return { rows: [{ has_rows: hasRows }] };
    if (text.includes("pg_total_relation_size")) return { rows: [{ bytes: ++sizes === 1 ? "90000" : "8192" }] };
    return { rows: [] };
  } };
  return { client: client as unknown as Pick<pg.PoolClient, "query">, calls };
}

test("exclusive NOWAIT lock precedes emptiness check; empty cleanup preserves IDs and forbids cascade", async () => {
  const { client, calls } = clientFor(false);
  const result = await reclaimEmptyFlowTable(client);
  assert.deepEqual(result, { beforeBytes: 90000, afterBytes: 8192, reclaimedBytes: 81808 });
  assert.match(calls[0], /READ COMMITTED/);
  assert.match(calls[1], /LOCK TABLE ONLY "public"."flow_records" IN ACCESS EXCLUSIVE MODE NOWAIT/);
  assert.match(calls[2], /SELECT EXISTS/);
  assert.match(calls.find(call => call.startsWith("TRUNCATE"))!, /CONTINUE IDENTITY RESTRICT$/);
  assert.ok(!calls.some(call => /CASCADE|RESTART IDENTITY/.test(call)));
  assert.equal(calls.at(-1), "COMMIT");
});

test("non-empty table rolls back without truncating any records", async () => {
  const { client, calls } = clientFor(true);
  await assert.rejects(reclaimEmptyFlowTable(client), FlowStorageConflict);
  assert.equal(calls.at(-1), "ROLLBACK");
  assert.ok(!calls.some(call => /^(TRUNCATE|COMMIT)\b/.test(call)));
});

test("busy lock and post-truncate failures roll back and do not claim success", async () => {
  for (const failure of ["LOCK TABLE", "pg_total_relation_size", "AFTER_TRUNCATE"]) {
    const { client, calls } = clientFor(false, failure);
    await assert.rejects(reclaimEmptyFlowTable(client), /simulated/);
    assert.equal(calls.at(-1), "ROLLBACK");
    assert.ok(!calls.includes("COMMIT"));
  }
});

test("arbitrary SQL cannot be passed as an internal fixture relation", async () => {
  const { client, calls } = clientFor(false);
  await assert.rejects(reclaimEmptyFlowTable(client, "public.flow_records;DROP TABLE users"), /Invalid/);
  assert.equal(calls.length, 0);
});
