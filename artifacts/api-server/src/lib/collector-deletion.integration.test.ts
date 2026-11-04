import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { eq, inArray, sql } from "drizzle-orm";
import { db, pool, nasDevicesTable, flowRecordsTable, collectorReceiptsTable } from "@workspace/db";
import { persistPackets } from "./collector";
import { startNasFlowDeletion, getNasFlowDeletionStatus } from "./nas-flow-deletion";
import { runtimeStateRoot } from "./runtime-state";

test("real DB: replay protection and Everything deletes only the test NAS's originals", {
  skip: process.env.RUN_DB_INTEGRATION !== "1",
  timeout: 30000,
}, async () => {
  const ids = [randomUUID(), randomUUID()];
  let nasId: number | undefined;
  try {
    const [nas] = await db.insert(nasDevicesTable).values({
      name: `memory-safety-test-${randomUUID()}`,
      ipAddress: `integration-${randomUUID()}`,
      enabled: true,
    }).returning();
    nasId = nas!.id;
    const makePacket = (id: string) => ({ id, value: {
      srcAddress: nas!.ipAddress,
      flows: [{
        srcIp: "192.0.2.1", dstIp: "198.51.100.1", srcNatIp: null, dstNatIp: null,
        srcPort: 12345, dstPort: 443, protocol: 6, bytes: 1000, packets: 2,
        flowVersion: "v9", startTime: new Date(), endTime: new Date(),
      }],
    } });
    const packets = ids.map(makePacket);
    await persistPackets(packets);
    await persistPackets(packets);
    const count = async () => (await db.select({ c: sql<number>`count(*)::int` })
      .from(flowRecordsTable).where(eq(flowRecordsTable.nasId, nasId!)))[0]!.c;
    assert.equal(await count(), 2, "replay must not duplicate original rows");

    // Include both scopes in the fixture, proving Everything really handles
    // archived originals as well as unarchived ones.
    const [first] = await db.select({ id: flowRecordsTable.id }).from(flowRecordsTable)
      .where(eq(flowRecordsTable.nasId, nasId));
    await db.update(flowRecordsTable).set({ archived: 1 }).where(eq(flowRecordsTable.id, first!.id));
    assert.equal(await startNasFlowDeletion(nasId, nas!.name, "all"), true);
    let status = await getNasFlowDeletionStatus(nasId);
    for (let attempt = 0; status.running && attempt < 100; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      status = await getNasFlowDeletionStatus(nasId);
    }
    assert.equal(status.running, false);
    assert.equal(status.scope, "all");
    assert.equal(status.lastError, null);
    assert.equal(status.deletedCount, 2);
    assert.equal(await count(), 0);
    const unknown = await getNasFlowDeletionStatus(2147483647);
    assert.ok(unknown.lastError, "missing status must not look like success");
  } finally {
    if (nasId !== undefined) {
      await db.delete(flowRecordsTable).where(eq(flowRecordsTable.nasId, nasId));
      await db.delete(nasDevicesTable).where(eq(nasDevicesTable.id, nasId));
      await rm(path.join(runtimeStateRoot(), "nas-deletions", `${nasId}.json`), { force: true });
    }
    await db.delete(collectorReceiptsTable).where(inArray(collectorReceiptsTable.id, ids));
    await pool.end();
  }
});
