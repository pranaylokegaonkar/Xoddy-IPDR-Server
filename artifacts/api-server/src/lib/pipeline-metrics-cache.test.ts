import assert from "node:assert/strict";
import { test } from "node:test";
import { createPipelineMetricsCache } from "./pipeline-metrics-cache";

test("initialization is explicit; a successful empty snapshot is a real zero", async () => {
  let calls = 0;
  const cache = createPipelineMetricsCache(async () => {
    calls++;
    return { updatedAt: new Date(0).toISOString(), count: 0 };
  }, () => {}, () => 0);
  assert.throws(() => cache.get(), /initializing or unavailable/);
  await cache.refresh();
  assert.equal(calls, 1);
  assert.equal(cache.get().count, 0);
  assert.equal(cache.get().stale, false);
  assert.equal(cache.get().metricsError, null);
});

test("a slow archive refresh never blocks reads or queues duplicate scans", async () => {
  let now = 0, calls = 0;
  let release!: (value: { updatedAt: string; count: number }) => void;
  const cache = createPipelineMetricsCache(() => {
    calls++;
    return calls === 1
      ? Promise.resolve({ updatedAt: new Date(now).toISOString(), count: 42 })
      : new Promise<{ updatedAt: string; count: number }>(resolve => { release = resolve; });
  }, () => {}, () => now);
  await cache.refresh();
  now = 60_000;
  const lastKnown = cache.get();
  assert.equal(lastKnown.stale, true);
  assert.equal(lastKnown.count, 42);
  assert.equal(lastKnown.updatedAt, new Date(0).toISOString());
  assert.match(lastKnown.metricsError!, /last successful snapshot/);
  for (let n = 0; n < 20; n++) assert.equal(cache.get().count, 42);
  const pending = cache.refresh();
  assert.equal(cache.refresh(), pending);
  await Promise.resolve();
  assert.equal(calls, 2);
  release({ updatedAt: new Date(now).toISOString(), count: 17 });
  await pending;
  assert.equal(cache.get().stale, false);
  assert.equal(cache.get().count, 17);
});

test("failed refreshes retain their timestamp and recover without exposing internal errors", async () => {
  let fail = false, now = 0, errors = 0;
  const cache = createPipelineMetricsCache(async () => {
    if (fail) throw new Error("internal path or diagnostic detail");
    return { updatedAt: new Date(now).toISOString(), count: 9 };
  }, () => { errors++; }, () => now);
  await cache.refresh();
  fail = true;
  await cache.refresh();
  const stale = cache.get();
  assert.equal(stale.stale, true);
  assert.equal(stale.count, 9);
  assert.equal(stale.updatedAt, new Date(0).toISOString());
  assert.doesNotMatch(stale.metricsError!, /internal path/);
  fail = false;
  now = 1000;
  await cache.refresh();
  assert.equal(cache.get().stale, false);
  assert.equal(cache.get().metricsError, null);
  assert.equal(errors, 1);
});

test("an initial scan failure never fabricates an empty snapshot", async () => {
  let errors = 0;
  const cache = createPipelineMetricsCache(async (): Promise<{ updatedAt: string }> => {
    throw new Error("disk read failed");
  }, () => { errors++; });
  await cache.refresh();
  assert.equal(errors, 1);
  assert.throws(() => cache.get(), /unavailable/);
  await cache.refresh();
});
