import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Worker } from "node:worker_threads";
import { waitForArchiveWorker } from "./archive-worker-client";

test("progress is not a result, and timeout waits for termination before recovery", async () => {
  const fake = new EventEmitter();
  let begin!: () => void, end!: () => void;
  const stopping = new Promise<void>(resolve => { begin = resolve; });
  const stopped = new Promise<void>(resolve => { end = resolve; });
  Object.assign(fake, { terminate: async () => {
    begin(); await stopped; fake.emit("exit", 1); return 1;
  } });
  let settled = false, updates = 0, timeoutReported = false;
  const result = waitForArchiveWorker(fake as unknown as Worker, 10, () => { updates++; },
    () => { timeoutReported = true; });
  const outcome = result.then(
    () => { settled = true; throw new Error("must not succeed"); },
    error => { settled = true; return error as Error; },
  );
  fake.emit("message", { progress: {
    phase: "verifying compressed archive", processedSourceFiles: 2, totalSourceFiles: 2,
    inputBytes: 200, totalInputBytes: 200, percent: 90,
  } });
  assert.equal(updates, 1);
  assert.equal(settled, false);
  await stopping;
  assert.equal(timeoutReported, true, "a stuck termination must remain visible to operators");
  assert.equal(settled, false, "the source lock must remain held until termination finishes");
  fake.emit("message", { result: { recordCount: 1, originalBytes: 200, compressedBytes: 20, digest: "0".repeat(64) } });
  assert.equal(settled, false, "late results cannot turn a timed-out operation into success");
  end();
  assert.match((await outcome).message, /exceeded 10 ms during verifying compressed archive.*2\/2 files.*sources retained/);
});

test("an exit without a verified result cannot authorize source cleanup", async () => {
  const fake = new EventEmitter();
  const result = waitForArchiveWorker(fake as unknown as Worker, 1000);
  fake.emit("exit", 0);
  await assert.rejects(result, /without returning a result; sources retained/);
});

test("malformed worker output fails closed", async () => {
  const fake = new EventEmitter();
  Object.assign(fake, { terminate: async () => { fake.emit("exit", 1); return 1; } });
  const result = waitForArchiveWorker(fake as unknown as Worker, 1000);
  fake.emit("message", { result: { recordCount: 0 } });
  await assert.rejects(result, /Invalid archive worker result/);
});

test("a diagnostic callback failure cannot prevent timed-out worker termination", async () => {
  const fake = new EventEmitter();
  let terminated = false;
  Object.assign(fake, { terminate: async () => {
    terminated = true; fake.emit("exit", 1); return 1;
  } });
  const result = waitForArchiveWorker(fake as unknown as Worker, 10, undefined,
    () => { throw new Error("diagnostic failure"); });
  await assert.rejects(result, /sources retained; timeout reporting failed/);
  assert.equal(terminated, true);
});
