import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { db, pool, flowRecordsTable, flowArchivesTable, nasDevicesTable } from "@workspace/db";
import { archiveAndDeleteOriginals } from "./archive-originals";
import { ARCHIVE_WINDOW_MS, windowStartUtcMs } from "./archive-window";

test("hourly archives delete only verified frozen rows and roll back safely on failure", {
  skip: process.env.RUN_DB_INTEGRATION !== "1", timeout: 30000,
}, async () => {
  const rollback = new Error("rollback test fixtures");
  try {
    await assert.rejects(db.transaction(async (tx) => {
      const [nas] = await tx.insert(nasDevicesTable).values({
        name: `hourly-test-${randomUUID()}`, ipAddress: randomUUID(), enabled: false,
      }).returning();
      const start = new Date(windowStartUtcMs(Date.now()) - ARCHIVE_WINDOW_MS);
      const end = new Date(start.getTime() + ARCHIVE_WINDOW_MS);
      const row = {
        nasId: nas!.id, srcIp: "192.0.2.1", dstIp: "198.51.100.1",
        srcPort: 1234, dstPort: 443, protocol: 6, bytes: 1000, packets: 2,
        flowVersion: "v9", startTime: start, endTime: new Date(start.getTime() + 1000),
        flowDate: start.toISOString().slice(0, 10),
      };
      const selected = await tx.insert(flowRecordsTable).values(row).returning();
      // Same-window arrival after the frozen selection must survive deletion.
      const [late] = await tx.insert(flowRecordsTable).values(row).returning();
      const [current] = await tx.insert(flowRecordsTable).values({
        ...row, startTime: end, endTime: end,
      }).returning();
      const metadata = {
        nasId: nas!.id, nasName: nas!.name, nasIp: nas!.ipAddress,
        fileName: `${randomUUID()}.json.gz`, storageKey: null,
        periodStart: start, periodEnd: end,
      };
      const originals = () => tx.select().from(flowRecordsTable).where(eq(flowRecordsTable.nasId, nas!.id));
      const archives = () => tx.select().from(flowArchivesTable).where(eq(flowArchivesTable.nasId, nas!.id));
      await assert.rejects(tx.transaction(async (savepoint) => {
        await archiveAndDeleteOriginals(savepoint, selected, metadata, async () => false);
      }), /verification/);
      assert.equal((await originals()).length, 3);
      assert.equal((await archives()).length, 0);
      await assert.rejects(tx.transaction(async (savepoint) => {
        await archiveAndDeleteOriginals(savepoint, selected, metadata);
        throw new Error("simulated failure before transaction commit");
      }), /before transaction commit/);
      assert.equal((await originals()).length, 3);
      assert.equal((await archives()).length, 0);
      await assert.rejects(tx.transaction(async (savepoint) => {
        await archiveAndDeleteOriginals(savepoint, [current!], metadata);
      }), /half-open/);
      await archiveAndDeleteOriginals(tx, selected, metadata);
      assert.deepEqual((await originals()).map((item) => item.id).sort(), [late!.id, current!.id].sort());
      const [archive] = await archives();
      assert.equal(archive!.recordCount, 1);
      const payload = JSON.parse(gunzipSync(Buffer.from(archive!.payload!, "base64")).toString());
      assert.deepEqual(payload.map((item: { id: number }) => item.id), [selected[0]!.id]);
      throw rollback; // No fixtures or archive payloads escape the test transaction.
    }), (error: unknown) => error === rollback);
  } finally { await pool.end(); }
});
