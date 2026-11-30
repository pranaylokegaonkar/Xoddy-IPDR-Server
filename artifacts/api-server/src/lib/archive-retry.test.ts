import assert from "node:assert/strict";
import { test } from "node:test";
import { ArchiveRetryState } from "./archive-retry";

test("failed frozen batches cool down; manual retries do not change their identity", () => {
  let now = 0;
  const state = new ArchiveRetryState(() => now);
  assert.equal(state.ready("batch"), true);
  state.fail("batch", "NAS 1: worker timeout; sources retained");
  assert.equal(state.has("batch"), true);
  assert.equal(state.ready("batch"), false);
  assert.equal(state.ready("batch", true), true);
  assert.equal(state.ready("other"), true);
  assert.match(state.messages()[0], /sources retained.*Automatic retry after/);
  now = 60_000;
  assert.equal(state.ready("batch"), true);
  state.fail("batch", "second failure");
  now += 60_000;
  assert.equal(state.ready("batch"), false);
  now += 60_000;
  assert.equal(state.ready("batch"), true);
  state.clear("batch");
  assert.deepEqual(state.messages(), []);
});

test("cooldowns are capped and obsolete scheduling entries are discarded", () => {
  let now = 0;
  const state = new ArchiveRetryState(() => now);
  for (let n = 0; n < 20; n++) state.fail("retained", "retained failure");
  state.fail("removed", "removed failure");
  now = 15 * 60_000 - 1;
  assert.equal(state.ready("retained"), false);
  now++;
  assert.equal(state.ready("retained"), true);
  state.retain(new Set(["retained"]));
  assert.equal(state.has("removed"), false);
  assert.equal(state.messages().length, 1);
});
