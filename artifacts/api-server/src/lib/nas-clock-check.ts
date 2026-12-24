import { readFile } from "node:fs/promises";
import path from "node:path";
import { db, nasDevicesTable } from "@workspace/db";
import { atomicJson } from "./local-archive-files";
import { runtimeStateRoot } from "./runtime-state";
import { IST_OFFSET_MS } from "./archive-window";
import { normalizeIpAddress } from "./ip-address";
import { createSystemNotification } from "./system-notification";
import { logger } from "./logger";

// Once per IST day, from 10:00, compare each NAS clock (the export time in the
// NetFlow/IPFIX packet header) with the server's receipt time. Flow data is
// never changed; a mismatch only raises a notification.
export const CLOCK_TOLERANCE_MS = 5 * 60_000;
const CHECK_HOUR_IST = 10;
const FRESH_MS = 60 * 60_000; // Silent devices are covered by "no records".

type Sample = { offsetMs: number; receivedMs: number };
const samples = new Map<string, Sample>();

/** Positive offset: the device clock is ahead of the server. */
export function recordExporterClock(exporter: string, msg: Buffer, now = Date.now()) {
  if (msg.length < 16) return;
  const version = msg.readUInt16BE(0);
  const at = version === 10 ? 4 : version === 1 || version === 5 || version === 9 ? 8 : null;
  if (at === null) return;
  samples.set(exporter, { offsetMs: msg.readUInt32BE(at) * 1000 - now, receivedMs: now });
}

type Device = { id: number; name: string; enabled: boolean; ipAddress: string; ipv6Enabled: boolean; ipv6Address: string | null };
export type ClockState = { day: string; checked: number[] };
type Notify = typeof createSystemNotification;

const istText = (ms: number) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 19).replace("T", " ") + " IST";

/** Checks each NAS not yet checked today; returns the updated state. */
export async function checkNasClocks(devices: Device[], state: ClockState, notify: Notify, now = Date.now()): Promise<ClockState> {
  const ist = new Date(now + IST_OFFSET_MS);
  if (ist.getUTCHours() < CHECK_HOUR_IST) return state;
  const day = ist.toISOString().slice(0, 10);
  const checked = new Set(state.day === day ? state.checked : []);
  for (const nas of devices) {
    if (!nas.enabled || checked.has(nas.id)) continue;
    const addresses = [nas.ipAddress, nas.ipv6Enabled ? nas.ipv6Address : null];
    let latest: Sample | undefined;
    for (const address of addresses) {
      const sample = address ? samples.get(normalizeIpAddress(address)) : undefined;
      if (sample && (!latest || sample.receivedMs > latest.receivedMs)) latest = sample;
    }
    if (!latest || now - latest.receivedMs > FRESH_MS) continue;
    if (Math.abs(latest.offsetMs) > CLOCK_TOLERANCE_MS) {
      const minutes = Math.round(Math.abs(latest.offsetMs) / 60_000);
      await notify({
        type: "system",
        severity: "warning",
        title: `Wrong date/time on ${nas.name}`,
        message: `NAS "${nas.name}" (${nas.ipAddress}) clock is ${minutes} minute(s) ${latest.offsetMs > 0 ? "ahead" : "behind"}. Device time: ${istText(latest.receivedMs + latest.offsetMs)}; server time: ${istText(latest.receivedMs)}. Check the router's NTP and clock settings.`,
        nasId: nas.id,
      });
    }
    checked.add(nas.id);
  }
  return { day, checked: [...checked] };
}

let started = false;
export function startNasClockCheck() {
  if (started) return;
  started = true;
  const file = () => path.join(runtimeStateRoot(), "nas-clock-check.json");
  let state: ClockState | null = null;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      if (!state) {
        try { state = JSON.parse(await readFile(file(), "utf8")) as ClockState; }
        catch { state = { day: "", checked: [] }; }
      }
      const next = await checkNasClocks(await db.select().from(nasDevicesTable), state, createSystemNotification);
      if (next !== state && JSON.stringify(next) !== JSON.stringify(state)) await atomicJson(file(), next);
      state = next;
    } catch (err) {
      logger.warn({ err }, "NAS clock check failed; it will be retried");
    } finally { running = false; }
  };
  setInterval(() => void run(), 5 * 60_000).unref();
}
