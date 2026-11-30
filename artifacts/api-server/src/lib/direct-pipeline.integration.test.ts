import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, rm, access, rename } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, pool, nasDevicesTable, flowRecordsTable, flowArchivesTable, directArchiveReceiptsTable } from "@workspace/db";
import { DiskSpool } from "./disk-spool";
import { stageCollectorPackets, stagedParts, finalizeStagedPackets, walkFiles, type PacketFlows, type PartFile } from "./direct-stage";
import { archiveStagedHours, getDirectArchiveStatus } from "./direct-archive";
import { windowStartUtcMs, ARCHIVE_WINDOW_MS } from "./archive-window";
import { localArchivePath, atomicJson, deleteLocalArchive } from "./local-archive-files";
import { openArchiveStream, isArchiveDurable } from "./archive-storage";
import { normalizeArchivedFlow, consumeArchive } from "./old-search-records";
import { inspectArchiveUpload } from "./archive-import";
import { prepareOldSession, oldSessionStatus, useOldWorkspace, scanOldWorkspace, releaseOldSession } from "./old-search";
import { refreshPipelineMetrics, getPipelineMetrics } from "./pipeline-metrics";
import { buildText } from "./export";
import { analyzePipelineTalkers, analysisPool } from "./pipeline-top-talkers";
import { deletePendingNasFiles } from "./direct-stage-deletion";
import { prepareArchiveOffload, cleanupArchiveOffloads } from "./archive-local-cleanup";
import { DIRECT_ARCHIVE_LIMITS } from "./direct-archive-limits";

test("direct pipeline: isolated NAS fixtures, restart recovery, file-backed search and safe cleanup", {
  skip: process.env.RUN_DB_INTEGRATION !== "1", timeout: 120000,
}, async t => {
  await mkdir("generated-artifacts", { recursive: true });
  const root = await mkdtemp(path.resolve("generated-artifacts", "direct-pipeline-"));
  const previousRoot = process.env.XODDY_STATE_DIR;
  const previousShare = process.env.ARCHIVE_STORAGE_DIR;
  process.env.XODDY_STATE_DIR = root;
  delete process.env.ARCHIVE_STORAGE_DIR; // No real network share is touched by these tests.
  const nasIds: number[] = [], archiveIds: number[] = [];
  let workspace: string | undefined;
  const owner = 1900000000;
  const now = Date.now(), currentHour = windowStartUtcMs(now);
  const closed = currentHour - 1000;
  const current = Math.max(currentHour + 1, now - 10);
  const nas = async () => {
    const [device] = await db.insert(nasDevicesTable).values({
      name: `direct-test-${randomUUID()}`, ipAddress: `fixture-${randomUUID()}`, enabled: true,
    }).returning();
    nasIds.push(device.id);
    return device;
  };
  const flow = (end: number, bytes = 1000) => ({
    srcIp: "192.0.2.171", dstIp: "198.51.100.1", srcNatIp: null, dstNatIp: null,
    srcPort: 12345, dstPort: 443, protocol: 6, bytes, packets: 2, flowVersion: "v9",
    startTime: new Date(end - 1), endTime: new Date(end),
  });
  const spool = new DiskSpool<PacketFlows>(path.join(root, "collector"),
    async (id, value) => stageCollectorPackets([{ id, value }]), undefined, stageCollectorPackets);
  const parts = async (id?: number) => {
    const result: PartFile[] = [];
    for await (const part of stagedParts(id)) result.push(part);
    return result;
  };
  const rowsFor = (id: number) => db.select().from(flowArchivesTable).where(eq(flowArchivesTable.nasId, id));
  try {
    const a = await nas(), b = await nas();
    const packet = { srcAddress: a.ipAddress, flows: [flow(closed), flow(current, 2000)] };
    const packetId = spool.enqueue(packet);
    await t.test("partial routing/replay never archives sources while their raw packet remains", async () => {
      await stageCollectorPackets([{ id: packetId, value: packet }]);
      await stageCollectorPackets([{ id: packetId, value: packet }]);
      assert.equal((await archiveStagedHours(now)).length, 0);
      assert.equal((await parts()).length, 0);
      assert.equal(await spool.drain(), 1);
      await finalizeStagedPackets();
      assert.equal((await parts(a.id)).length, 2);
      const [count] = await db.select({ c: sql<number>`count(*)::int` }).from(flowRecordsTable).where(eq(flowRecordsTable.nasId, a.id));
      assert.equal(count.c, 0, "new collector records must never enter the hot SQL table");
    });
    const originals = (await parts(a.id)).filter(p => p.periodEnd <= currentHour);
    let archive: Awaited<ReturnType<typeof rowsFor>>[number];
    await t.test("only a closed IST hour is archived; gzip is verified before exact source cleanup", async () => {
      const result = await archiveStagedHours(now);
      assert.equal(result.length, 1);
      archive = (await rowsFor(a.id))[0];
      archiveIds.push(archive.id);
      assert.equal(archive.payload, null);
      assert.ok(archive.localStorageKey);
      assert.equal(archive.recordCount, 1);
      assert.equal(archive.periodEnd.getTime(), currentHour);
      assert.equal(await isArchiveDurable(archive), true);
      assert.equal((await parts(a.id)).length, 1, "current hour survives");
      for (const source of originals) await assert.rejects(access(source.file));
      await assert.rejects(access(path.dirname(originals[0].file)), "empty hourly staging folder should be removed");
      const read: unknown[] = [];
      await consumeArchive(await openArchiveStream(archive), 1024 * 1024, new AbortController().signal, async value => { read.push(value); });
      assert.equal(normalizeArchivedFlow(read[0], a.name).id, `${packetId}:0`);
    });
    await t.test("a late arrival creates a new part without rewriting an existing archive", async () => {
      const before = await readFile(localArchivePath(archive.localStorageKey!));
      spool.enqueue({ srcAddress: a.ipAddress, flows: [flow(closed - 100, 3000)] });
      await spool.drain();
      assert.equal((await archiveStagedHours(now)).length, 1);
      assert.equal((await rowsFor(a.id)).length, 2);
      assert.deepEqual(await readFile(localArchivePath(archive.localStorageKey!)), before);
    });
    await t.test("Old Search, duplicate detection and text export accept stable direct record IDs", async () => {
      const bytes = await readFile(localArchivePath(archive.localStorageKey!));
      assert.equal((await inspectArchiveUpload(bytes, new AbortController().signal)).recordCount, 1);
      const [imported] = await db.insert(flowArchivesTable).values({
        fileName: "fixture-import.json.gz", nasId: a.id, nasName: a.name, nasIp: a.ipAddress,
        recordCount: 1, originalBytes: archive.originalBytes, compressedBytes: bytes.length,
        payload: bytes.toString("base64"), isImported: true,
        periodStart: archive.periodStart, periodEnd: archive.periodEnd,
      }).returning();
      archiveIds.push(imported.id);
      const prepared = await prepareOldSession(owner, {
        archiveIds: [archive.id, imported.id], startAt: archive.periodStart,
        endAt: archive.periodEnd, nasId: a.id,
      });
      workspace = prepared.id;
      let status = await oldSessionStatus(owner, prepared.id);
      for (let i = 0; status.state === "preparing" && i < 100; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
        status = await oldSessionStatus(owner, prepared.id);
      }
      assert.equal(status.state, "ready", status.error ?? undefined);
      const result = await useOldWorkspace(owner, prepared.id, s => scanOldWorkspace(s, {}));
      assert.equal(result.total, 1, "uploading a duplicate does not duplicate prepared search records");
      const exported = buildText(result.records.map(row => ({ ...row, startTime: new Date(row.startTime), endTime: new Date(row.endTime) })));
      assert.ok(exported.includes(`${packetId}:0`));
      await releaseOldSession(owner, prepared.id); workspace = undefined;
    });
    await t.test("staging metrics and on-demand analysis combine staged and archived flows, not imported backups", async () => {
      await refreshPipelineMetrics();
      const metrics = await getPipelineMetrics();
      assert.equal(metrics.nasCounts.find(n => n.nasId === a.id)?.count, 1);
      assert.ok(metrics.stagedBytes > 0);
      const talkers = await analyzePipelineTalkers(now, a.id);
      assert.equal(talkers[0].bytes, 6000);
      assert.equal(talkers[0].count, 3);
    });
    await t.test("a corrupt NAS source is retained without preventing a healthy NAS archive", async () => {
      spool.enqueue({ srcAddress: a.ipAddress, flows: [flow(closed - 500, 4000)] });
      spool.enqueue({ srcAddress: b.ipAddress, flows: [flow(closed - 500, 5000)] });
      await spool.drain(); await finalizeStagedPackets();
      const damaged = (await parts(a.id)).find(part => part.periodEnd <= currentHour)!;
      const saved = await readFile(damaged.file);
      await writeFile(damaged.file, Buffer.alloc(saved.length, 32));
      await archiveStagedHours(now);
      assert.ok(getDirectArchiveStatus().lastError?.includes("checksum"));
      assert.equal((await rowsFor(b.id)).length, 1);
      await access(damaged.file);
      await writeFile(damaged.file, saved);
      const pending: Array<{ id: string; sources: PartFile[] }> = [];
      for await (const file of walkFiles(path.join(root, "direct-manifests"))) {
        if (file.endsWith(".json")) pending.push(JSON.parse(await readFile(file, "utf8")));
      }
      const frozen = pending.find(manifest => manifest.sources[0].nasId === a.id)!;
      assert.ok(frozen);
      await archiveStagedHours(now);
      await access(damaged.file);
      assert.match(getDirectArchiveStatus().lastError ?? "", /Automatic retry after/);
      // A new closed-hour source from a healthy NAS must run while the failed
      // NAS is cooling down; the failed sources must not get a new batch ID.
      spool.enqueue({ srcAddress: b.ipAddress, flows: [flow(closed - 600, 5000)] });
      await spool.drain(); await finalizeStagedPackets();
      await archiveStagedHours(now);
      assert.equal((await rowsFor(b.id)).length, 2);
      await access(damaged.file);
      await archiveStagedHours(now, { retryFailed: true });
      assert.equal(getDirectArchiveStatus().lastError, null);
      assert.equal((await rowsFor(a.id)).filter(row => !row.isImported).length, 3);
      assert.ok((await rowsFor(a.id)).some(row => row.sourceBatchId === frozen.id));
    });
    await t.test("expired failed retries follow fresh healthy NAS work rather than monopolizing the next poll", async () => {
      spool.enqueue({ srcAddress: a.ipAddress, flows: [flow(closed - 700, 6001)] });
      await spool.drain(); await finalizeStagedPackets();
      const damaged = (await parts(a.id)).find(part => part.periodEnd <= currentHour)!;
      const original = await readFile(damaged.file);
      await writeFile(damaged.file, Buffer.alloc(original.length, 32));
      await archiveStagedHours(now);
      assert.match(getDirectArchiveStatus().lastError ?? "", /checksum/);
      await writeFile(damaged.file, original);
      spool.enqueue({ srcAddress: b.ipAddress, flows: [flow(closed - 800, 6002)] });
      await spool.drain(); await finalizeStagedPackets();
      const afterCooldown = Date.now() + 61_000;
      const clock = t.mock.method(Date, "now", () => afterCooldown);
      try {
        const completed = await archiveStagedHours(now);
        assert.deepEqual(completed.map(archive => archive.nasId), [b.id, a.id]);
        assert.equal(getDirectArchiveStatus().lastError, null);
      } finally { clock.mock.restore(); }
    });
    await t.test("a committed receipt recovers missing source files without creating another archive", async () => {
      const before = (await rowsFor(a.id)).length;
      await db.insert(directArchiveReceiptsTable).values({ id: archive.sourceBatchId!, archiveId: archive.id });
      await atomicJson(path.join(root, "direct-manifests", `${archive.sourceBatchId}.json`), {
        id: archive.sourceBatchId, key: archive.localStorageKey, sources: originals,
      });
      await archiveStagedHours(now);
      assert.equal((await rowsFor(a.id)).length, before);
      const receipts = await db.select().from(directArchiveReceiptsTable).where(eq(directArchiveReceiptsTable.id, archive.sourceBatchId!));
      assert.equal(receipts.length, 0);
    });
    await t.test("NAS deletion freezes old staged files and preserves archives plus queued/new arrivals", async () => {
      const beforeArchives = (await rowsFor(a.id)).length;
      let nextPacket: string | undefined;
      const deleted = await deletePendingNasFiles(a.id, async (_directory, count) => {
        if (count === 0 && !nextPacket) nextPacket = spool.enqueue({ srcAddress: a.ipAddress, flows: [flow(current, 7000)] });
      });
      assert.equal(deleted, 1);
      assert.equal((await rowsFor(a.id)).length, beforeArchives);
      assert.equal((await parts(a.id)).length, 0);
      await access(path.join(root, "collector", `${nextPacket}.json`));
      await spool.drain(); await finalizeStagedPackets();
      assert.equal((await parts(a.id)).length, 1);
    });
    await t.test("share-offload journal retains a local copy unless remote durability is confirmed", async () => {
      const key = archive.localStorageKey!;
      await prepareArchiveOffload(archive.id, key);
      await db.update(flowArchivesTable).set({ localStorageKey: null, storageKey: "fixture-remote.json.gz" }).where(eq(flowArchivesTable.id, archive.id));
      await cleanupArchiveOffloads(async () => false);
      await access(localArchivePath(key));
      // A test-only durability proof stands in for an actual SMB mount; no
      // production share is configured or contacted by this fixture.
      await cleanupArchiveOffloads(async candidate => candidate.id === archive.id);
      await assert.rejects(access(localArchivePath(key)));
      assert.equal((await rowsFor(a.id)).some(row => row.id === archive.id), true);
    });
    await t.test("an archive deleted after registration is not resurrected by interrupted source cleanup", async () => {
      await db.insert(directArchiveReceiptsTable).values({ id: archive.sourceBatchId!, archiveId: archive.id });
      await atomicJson(path.join(root, "direct-manifests", `${archive.sourceBatchId}.json`), {
        id: archive.sourceBatchId, key: archive.localStorageKey, sources: originals,
      });
      await db.delete(flowArchivesTable).where(eq(flowArchivesTable.id, archive.id));
      await archiveStagedHours(now);
      assert.equal((await rowsFor(a.id)).some(row => row.id === archive.id), false);
      assert.equal(getDirectArchiveStatus().lastError, null);
    });
    const c = await nas();
    await t.test("routing resumes with its accepted NAS identity even if configuration changes after a crash", async () => {
      const value = { srcAddress: c.ipAddress, flows: [flow(closed, 8000), flow(current, 9000)] };
      const id = spool.enqueue(value);
      await stageCollectorPackets([{ id, value }]);
      const markerFile = path.join(root, "routing", `${id}.json`);
      const marker = JSON.parse(await readFile(markerFile, "utf8"));
      marker.phase = "routing";
      await atomicJson(markerFile, marker);
      await rm(marker.references[0].file);
      await rm(marker.references[0].pending);
      await db.update(nasDevicesTable).set({ enabled: false }).where(eq(nasDevicesTable.id, c.id));
      await spool.drain();
      await archiveStagedHours(now);
      assert.equal((await rowsFor(c.id)).length, 1);
      assert.equal((await parts(c.id)).length, 1);
      await db.update(nasDevicesTable).set({ enabled: true }).where(eq(nasDevicesTable.id, c.id));
    });
    await t.test("a failed archive destination keeps all originals until a successful retry", async () => {
      spool.enqueue({ srcAddress: c.ipAddress, flows: [flow(closed - 50, 10000)] });
      await spool.drain(); await finalizeStagedPackets();
      const frozen = (await parts(c.id)).filter(part => part.periodEnd <= currentHour);
      await rename(path.join(root, "archives"), path.join(root, "archives-kept"));
      await writeFile(path.join(root, "archives"), "not a directory");
      try {
        await assert.rejects(archiveStagedHours(now));
        for (const source of frozen) await access(source.file);
      } finally {
        await rm(path.join(root, "archives"));
        await rename(path.join(root, "archives-kept"), path.join(root, "archives"));
      }
      await archiveStagedHours(now);
      assert.equal((await rowsFor(c.id)).length, 2);
    });
    await t.test("one streamed archive accepts over 5,000 records and over 256 source files", async () => {
      spool.enqueue({ srcAddress: c.ipAddress, flows: Array.from({ length: 5001 }, () => flow(closed - 100, 1)) });
      for (let i = 0; i < 300; i++) spool.enqueue({ srcAddress: c.ipAddress, flows: [flow(closed - 100, 1)] });
      while (await spool.drain()) { /* Drain all packet batches before closing the hour. */ }
      const result = await archiveStagedHours(now);
      const own = result.filter(row => row.nasId === c.id);
      assert.equal(own.length, 1);
      assert.equal(own[0].recordCount, 5301);
    });
    await t.test("100 MB is streamed under the 128 MiB worker heap; excess input becomes another verified part", async () => {
      // Isolated fixture files only. Padding stays below the archive search's
      // per-record guard; no giant record or complete 100 MB buffer is built.
      spool.enqueue({ srcAddress: c.ipAddress, flows: [flow(closed - 100, 1)] });
      await spool.drain();
      await finalizeStagedPackets();
      const template = (await parts(c.id)).find(part => part.periodEnd <= currentHour)!;
      const [base] = JSON.parse(await readFile(template.file, "utf8"));
      const { file: _file, meta: _meta, ...info } = template;
      const originals = [template.file];
      for (let i = 0; i < 25; i++) {
        const packetId = randomUUID();
        const records = Array.from({ length: 100 }, (_, index) => ({
          ...base, id: `${packetId}:${index}`, padding: "",
        }));
        const remaining = 4_000_000 - Buffer.byteLength(JSON.stringify(records));
        const padding = "x".repeat(Math.floor(remaining / records.length));
        for (const row of records) row.padding = padding;
        records[0].padding += "x".repeat(remaining % records.length);
        const bytes = Buffer.from(JSON.stringify(records));
        assert.equal(bytes.length, 4_000_000);
        const file = path.join(path.dirname(template.file), `${packetId}-0.json`);
        await atomicJson(file, records);
        await atomicJson(file.slice(0, -5) + ".meta.json", {
          ...info, packetId, recordCount: records.length,
          dataBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
        });
        originals.push(file);
      }
      const own: Awaited<ReturnType<typeof archiveStagedHours>> = [];
      for (let attempt = 0; attempt < 4 && (await parts(c.id)).some(part => part.periodEnd <= currentHour); attempt++) {
        own.push(...(await archiveStagedHours(now)).filter(row => row.nasId === c.id));
      }
      assert.equal(getDirectArchiveStatus().lastError, null);
      assert.equal(own.length, 2, "100,000,000 input bytes plus one extra source must split");
      assert.equal(own.reduce((n, row) => n + row.recordCount, 0), 2501);
      assert.ok(own.some(row => row.originalBytes > 90_000_000), "archive must exceed the old 8 MiB cap");
      for (const archive of own) {
        assert.ok(archive.originalBytes <= DIRECT_ARCHIVE_LIMITS.inputBytes);
        assert.equal(await isArchiveDurable(archive), true);
        let readCount = 0;
        await consumeArchive(await openArchiveStream(archive), DIRECT_ARCHIVE_LIMITS.inputBytes,
          AbortSignal.timeout(30000), async value => {
            const record = normalizeArchivedFlow(value, c.name);
            assert.equal(record.nasId, c.id);
            readCount++;
          });
        assert.equal(readCount, archive.recordCount, "Old Search's streaming parser must read every record");
      }
      for (const file of originals) await assert.rejects(access(file));
      assert.equal((await parts(c.id)).filter(part => part.periodEnd <= currentHour).length, 0);
      assert.equal((await parts(c.id)).filter(part => part.periodEnd > currentHour).length, 1, "current-hour source is preserved");
    });
  } finally {
    if (workspace) await releaseOldSession(owner, workspace).catch(() => {});
    const ownArchives = nasIds.length ? await db.select({ id: flowArchivesTable.id }).from(flowArchivesTable).where(inArray(flowArchivesTable.nasId, nasIds)) : [];
    const allIds = [...new Set([...archiveIds, ...ownArchives.map(row => row.id)])];
    if (allIds.length) await db.delete(directArchiveReceiptsTable).where(inArray(directArchiveReceiptsTable.archiveId, allIds));
    if (nasIds.length) {
      await db.delete(flowArchivesTable).where(inArray(flowArchivesTable.nasId, nasIds));
      await db.delete(flowRecordsTable).where(inArray(flowRecordsTable.nasId, nasIds));
      await db.delete(nasDevicesTable).where(inArray(nasDevicesTable.id, nasIds));
    }
    await rm(root, { recursive: true, force: true });
    if (previousRoot === undefined) delete process.env.XODDY_STATE_DIR; else process.env.XODDY_STATE_DIR = previousRoot;
    if (previousShare === undefined) delete process.env.ARCHIVE_STORAGE_DIR; else process.env.ARCHIVE_STORAGE_DIR = previousShare;
    await analysisPool.end();
    await pool.end();
  }
});
