import test from "node:test";
import assert from "node:assert/strict";
import { checkNasClocks, recordExporterClock } from "./nas-clock-check";

test("a wrong NAS clock notifies once per IST day; a correct clock does not", async () => {
  const now = Date.parse("2026-12-24T11:00:00+05:30");
  const packet = (version: number, at: number, ms: number) => {
    const msg = Buffer.alloc(20);
    msg.writeUInt16BE(version, 0);
    msg.writeUInt32BE(ms / 1000, at);
    return msg;
  };
  recordExporterClock("192.0.2.1", packet(9, 8, now - 3_600_000), now);
  recordExporterClock("192.0.2.2", packet(10, 4, now + 1000), now);
  const nas = (id: number) => ({ id, name: `n${id}`, enabled: true, ipAddress: `192.0.2.${id}`, ipv6Enabled: false, ipv6Address: null });
  const sent: string[] = [];
  const notify = async (input: { message: string }) => { sent.push(input.message); return {} as never; };
  const devices = [nas(1), nas(2), nas(3)];
  const early = { day: "", checked: [] };
  assert.equal(await checkNasClocks(devices, early, notify, now - 2 * 3_600_000), early);
  const state = await checkNasClocks(devices, early, notify, now);
  assert.deepEqual(state.checked, [1, 2], "a silent NAS stays unchecked");
  await checkNasClocks(devices, state, notify, now);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /60 minute\(s\) behind/);
});
