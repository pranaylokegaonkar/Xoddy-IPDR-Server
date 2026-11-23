import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DiskSpool } from "./disk-spool";
import { interruptedDeletion, readDeletionCheckpoint, saveDeletionCheckpoint } from "./deletion-checkpoint";
import { ARCHIVE_BATCH_RECORDS, encodeArchiveBatch } from "./archive-batch";
import { gunzipSync } from "node:zlib";
import { ARCHIVE_WINDOW_MS, windowStartUtcMs } from "./archive-window";

test("hourly IST windows handle exact boundaries and midnight without a grace delay", () => {
  const window = (iso: string) => new Date(windowStartUtcMs(Date.parse(iso))).toISOString();
  assert.equal(ARCHIVE_WINDOW_MS, 3600000);
  assert.equal(window("2026-11-04T05:29:59.999Z"), "2026-11-04T04:30:00.000Z");
  assert.equal(window("2026-11-04T05:30:00.000Z"), "2026-11-04T05:30:00.000Z");
  assert.equal(window("2026-11-03T18:30:00.000Z"), "2026-11-03T18:30:00.000Z");
  assert.equal(window("2026-11-03T18:29:59.999Z"), "2026-11-03T17:30:00.000Z");
});

test("bounded archive parts retain the JSON gzip format and refuse oversized batches", async () => {
  const rows = [{ id: 1, startTime: new Date("2026-01-01T00:00:00Z") }];
  const encoded = await encodeArchiveBatch(rows);
  assert.deepEqual(JSON.parse(gunzipSync(encoded.compressed).toString()), JSON.parse(JSON.stringify(rows)));
  assert.equal(encoded.originalBytes, Buffer.byteLength(JSON.stringify(rows)));
  await assert.rejects(encodeArchiveBatch(new Array(ARCHIVE_BATCH_RECORDS + 1).fill({ id: 1 })), /batch/);
  await assert.rejects(encodeArchiveBatch([]), /batch/);
});

test("disk spool survives recreation and does not hold pending DB work in memory", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "xoddy-spool-"));
  try {
    const received: number[] = [];
    const writer = new DiskSpool<number>(directory, async () => { throw new Error("DB offline"); });
    for (let n = 0; n < 10; n++) writer.enqueue(n);
    await assert.rejects(writer.drain(), /DB offline/);
    assert.equal((await readdir(directory)).length, 10);
    const restarted = new DiskSpool<number>(directory, async (_id, value) => { received.push(value); });
    assert.equal(await restarted.drain(3), 3);
    assert.equal((await readdir(directory)).length, 7);
    await restarted.drain();
    assert.deepEqual(received.sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.equal((await readdir(directory)).length, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("concurrent drains cannot launch concurrent DB writers", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "xoddy-spool-"));
  try {
    let active = 0;
    let maximum = 0;
    const spool = new DiskSpool<number>(directory, async () => {
      active++; maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
    });
    for (let n = 0; n < 5; n++) spool.enqueue(n);
    await Promise.all([spool.drain(), spool.drain(), spool.drain()]);
    assert.equal(maximum, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("failed consumer can replay the SAME receipt id without deleting staged data", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "xoddy-spool-"));
  try {
    const receipts = new Set<string>();
    let inserts = 0;
    let simulateCrash = true;
    const consume = async (id: string) => {
      if (!receipts.has(id)) { receipts.add(id); inserts++; }
      if (simulateCrash) throw new Error("crash after commit");
    };
    const spool = new DiskSpool<number>(directory, consume, async (ids) => { ids.forEach((id) => receipts.delete(id)); });
    spool.enqueue(1);
    await assert.rejects(spool.drain(), /crash after commit/);
    simulateCrash = false;
    await new DiskSpool<number>(directory, consume, async (ids) => { ids.forEach((id) => receipts.delete(id)); }).drain();
    assert.equal(inserts, 1);
    assert.equal(receipts.size, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("checkpoint survives restart; unfinished deletion is NEVER reported as success", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "xoddy-state-"));
  const previous = process.env.XODDY_STATE_DIR;
  process.env.XODDY_STATE_DIR = directory;
  try {
    const state = { running: true, scope: "all", deletedCount: 10000, lastError: null };
    await saveDeletionCheckpoint(123, state);
    const saved = await readDeletionCheckpoint<typeof state>(123);
    assert.ok(saved);
    const interrupted = interruptedDeletion(saved);
    assert.equal(interrupted.running, false);
    assert.equal(interrupted.scope, "all");
    assert.equal(interrupted.deletedCount, 10000);
    assert.match(interrupted.lastError!, /interrupted/);
    const completed = { ...state, running: false };
    assert.deepEqual(interruptedDeletion(completed), completed);
    assert.equal(await readDeletionCheckpoint(456), null);
  } finally {
    if (previous === undefined) delete process.env.XODDY_STATE_DIR;
    else process.env.XODDY_STATE_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
