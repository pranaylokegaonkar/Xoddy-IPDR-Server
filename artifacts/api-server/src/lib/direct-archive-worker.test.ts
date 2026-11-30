import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile, readFile, rm, access, open } from "node:fs/promises";
import path from "node:path";
import { DIRECT_ARCHIVE_LIMITS } from "./direct-archive-limits";
import { waitForArchiveWorker, type ArchiveWorkerProgress } from "./archive-worker-client";
import { gunzipSync } from "node:zlib";

type Source = {
  file: string; dataBytes: number; recordCount: number; sha256: string;
  nasId: number; periodStart: number; periodEnd: number;
};
function run(sources: Source[], destination: string,
  overrides: Partial<Record<keyof typeof DIRECT_ARCHIVE_LIMITS, number>> = {},
  onProgress?: (progress: ArchiveWorkerProgress) => void) {
    const worker = new Worker(new URL("./direct-archive-worker.mjs", import.meta.url), {
      workerData: { sources, destination, limits: { ...DIRECT_ARCHIVE_LIMITS, ...overrides } },
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    return waitForArchiveWorker(worker, 15000, onProgress).then(
      result => ({ result, error: undefined }), error => ({ result: undefined, error: (error as Error).message }),
    );
}

test("streaming worker fails closed and removes partial gzip files without changing sources", async () => {
  await mkdir("generated-artifacts", { recursive: true });
  const root = await mkdtemp(path.resolve("generated-artifacts", "archive-stream-"));
  try {
    assert.equal(DIRECT_ARCHIVE_LIMITS.inputBytes, 100_000_000);
    const bytes = Buffer.from(JSON.stringify([{
      id: 1, nasId: 1, bytes: 10, packets: 1, srcPort: 1, dstPort: 443, protocol: 6,
      startTime: "2026-11-27T00:00:00Z", endTime: "2026-11-27T00:00:01Z",
    }]));
    const source = async (name: string): Promise<Source> => {
      const file = path.join(root, name);
      await writeFile(file, bytes);
      return { file, dataBytes: bytes.length, recordCount: 1,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        nasId: 1, periodStart: Date.parse("2026-11-27T00:00:00Z"), periodEnd: Date.parse("2026-11-27T01:00:00Z") };
    };
    const first = await source("first.json"), second = await source("second.json");
    const updates: ArchiveWorkerProgress[] = [];
    const destination = path.join(root, "success.json.gz");
    const success = await run([first, second], destination, {}, p => updates.push(p));
    assert.equal(success.error, undefined);
    assert.equal(success.result?.recordCount, 2);
    const decoded = gunzipSync(await readFile(destination));
    assert.equal(createHash("sha256").update(decoded).digest("hex"), success.result?.digest);
    assert.equal(JSON.parse(decoded.toString()).length, 2);
    assert.equal(updates[0].processedSourceFiles, 0);
    assert.equal(updates.at(-1)?.processedSourceFiles, 2);
    assert.equal(updates.at(-1)?.percent, 99);
    assert.ok(updates.some(p => p.phase === "verifying compressed archive"));
    assert.deepEqual(await readFile(first.file), bytes);
    assert.deepEqual(await readFile(second.file), bytes);
    const cases = [
      { sources: [first, { ...second, sha256: "invalid" }], limits: {}, error: /checksum mismatch/ },
      { sources: [first, second], limits: { inputBytes: bytes.length * 2 - 1 }, error: /byte limit/ },
      { sources: [first, second], limits: { sourceFiles: 1 }, error: /source count/ },
      { sources: [{ ...first, recordCount: 2 }], limits: {}, error: /count mismatch/ },
      { sources: [first, { ...second, file: path.join(root, "missing.json") }], limits: {}, error: /ENOENT/ },
    ];
    for (const [index, check] of cases.entries()) {
      const destination = path.join(root, `failure-${index}.json.gz`);
      const outcome = await run(check.sources, destination, check.limits);
      assert.match(outcome.error ?? "", check.error);
      await assert.rejects(access(destination));
      await assert.rejects(access(destination + ".tmp"));
      assert.deepEqual(await readFile(first.file), bytes);
      assert.deepEqual(await readFile(second.file), bytes);
    }
    const large = await source("too-large.json");
    const handle = await open(large.file, "r+");
    try { await handle.truncate(DIRECT_ARCHIVE_LIMITS.sourceBytes + 1); } finally { await handle.close(); }
    const outcome = await run([large], path.join(root, "large.json.gz"));
    assert.match(outcome.error ?? "", /byte limit/);
    await access(large.file);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
