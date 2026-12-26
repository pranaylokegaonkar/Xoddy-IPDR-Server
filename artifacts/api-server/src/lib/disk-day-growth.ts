import { statfs, readFile } from "node:fs/promises";
import path from "node:path";
import { atomicJson } from "./local-archive-files";
import { runtimeStateRoot } from "./runtime-state";
import { IST_OFFSET_MS } from "./archive-window";
import { logger } from "./logger";

// How much used disk space changed in each IST day (00:00-24:00): latest sample
// minus the first one. Only real samples count: downtime is never filled in.
type DayState = { day: string; start: number; last: number; since: string; yesterday: number | null };
let state: DayState | null = null;
const file = () => path.join(runtimeStateRoot(), "disk-day-growth.json");
const istDay = (ms: number) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);

export function recordDiskSample(used: number, now = Date.now()) {
  const day = istDay(now);
  if (!state || state.day !== day) {
    const yesterday = state?.day === istDay(now - 86_400_000) ? state.last - state.start : null;
    state = { day, start: used, last: used, since: new Date(now).toISOString(), yesterday };
  } else state.last = used;
  return state;
}

export function getDiskDayGrowth(now = Date.now()) {
  if (!state || state.day !== istDay(now)) return null;
  return { increase: state.last - state.start, since: state.since, yesterday: state.yesterday };
}

async function sample() {
  const s = await statfs(process.cwd());
  await atomicJson(file(), recordDiskSample((s.blocks - s.bfree) * s.bsize));
}

let started = false;
export async function startDiskDayGrowth() {
  if (started) return;
  started = true;
  try {
    const saved = JSON.parse(await readFile(file(), "utf8")) as DayState;
    if (Number.isFinite(saved.start) && Number.isFinite(saved.last)) state = saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      logger.warn({ err: error }, "Saved disk growth unreadable; starting a new one");
    }
  }
  const run = () => void sample().catch(err => logger.warn({ err }, "Disk usage sample failed"));
  run();
  setInterval(run, 60_000).unref();
}
