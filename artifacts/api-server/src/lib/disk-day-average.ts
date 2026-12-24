import { statfs, readFile } from "node:fs/promises";
import path from "node:path";
import { atomicJson } from "./local-archive-files";
import { runtimeStateRoot } from "./runtime-state";
import { IST_OFFSET_MS } from "./archive-window";
import { logger } from "./logger";

// Average used disk space for the current IST day (00:00-24:00), from one
// sample per minute. Only real samples count: downtime is never filled in.
type DayState = { day: string; sum: number; count: number; since: string };
let state: DayState | null = null;
const file = () => path.join(runtimeStateRoot(), "disk-day-average.json");
const istDay = (ms: number) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);

export function getDiskDayAverage(now = Date.now()) {
  if (!state || state.day !== istDay(now) || !state.count) return null;
  return { used: Math.round(state.sum / state.count), since: state.since };
}

async function sample(now = Date.now()) {
  const s = await statfs(process.cwd());
  const day = istDay(now);
  if (!state || state.day !== day) state = { day, sum: 0, count: 0, since: new Date(now).toISOString() };
  state.sum += (s.blocks - s.bfree) * s.bsize;
  state.count += 1;
  await atomicJson(file(), state);
}

let started = false;
export async function startDiskDayAverage() {
  if (started) return;
  started = true;
  try {
    const saved = JSON.parse(await readFile(file(), "utf8")) as DayState;
    if (Number.isFinite(saved.sum) && saved.count > 0) state = saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      logger.warn({ err: error }, "Saved disk average unreadable; starting a new one");
    }
  }
  const run = () => void sample().catch(err => logger.warn({ err }, "Disk usage sample failed"));
  run();
  setInterval(run, 60_000).unref();
}
