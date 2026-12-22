import { stat, readFile } from "node:fs/promises";
import path from "node:path";
import { stagingRoot, walkFiles, type PartInfo } from "./direct-stage";
import { runtimeStateRoot } from "./runtime-state";
import { getDirectArchiveStatus } from "./direct-archive";
import { logger } from "./logger";
import { createPipelineMetricsCache } from "./pipeline-metrics-cache";

type Snapshot = {
  stagedFlows: number; stagedBytes: number; queuedPackets: number; queuedPacketBytes: number;
  oldestStagedAt: string | null; updatedAt: string;
  nasCounts: Array<{ nasId: number; count: number }>;
};
// Read-only statistics must never acquire withPipelineFiles or block archiving.
// Concurrent archive cleanup / NAS deletion can unlink files mid-scan, so every
// read/stat treats ENOENT as a skipped entry rather than a scan failure.
async function readSnapshot(): Promise<Snapshot> {
  const counts = new Map<number, number>();
  let stagedFlows = 0, stagedBytes = 0, queuedPackets = 0, queuedPacketBytes = 0;
  let oldestStagedAt: string | null = null;
  for await (const meta of walkFiles(stagingRoot())) {
    if (!meta.endsWith(".meta.json") && !meta.endsWith(".meta.pending")) continue;
    let raw: string;
    try { raw = await readFile(meta, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    const part = JSON.parse(raw) as PartInfo;
    stagedFlows += part.recordCount;
    stagedBytes += part.dataBytes + Buffer.byteLength(raw);
    counts.set(part.nasId, (counts.get(part.nasId) ?? 0) + part.recordCount);
    if (!oldestStagedAt || part.oldestStart < oldestStagedAt) oldestStagedAt = part.oldestStart;
  }
  for await (const file of walkFiles(path.join(runtimeStateRoot(), "collector"))) {
    if (!file.endsWith(".json")) continue;
    try { queuedPacketBytes += (await stat(file)).size; queuedPackets++; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  // Interrupted, explicitly authorized NAS deletions retain their frozen
  // files for investigation rather than silently reporting their bytes gone.
  for await (const file of walkFiles(path.join(runtimeStateRoot(), "pending-deletions"))) {
    try { stagedBytes += (await stat(file)).size; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  for (const directory of ["routing", "direct-manifests"]) {
    for await (const file of walkFiles(path.join(runtimeStateRoot(), directory))) {
      try { stagedBytes += (await stat(file)).size; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }
  return { stagedFlows, stagedBytes, queuedPackets, queuedPacketBytes, oldestStagedAt,
    updatedAt: new Date().toISOString(), nasCounts: [...counts].map(([nasId, count]) => ({ nasId, count })) };
}
const cache = createPipelineMetricsCache(readSnapshot,
  error => logger.warn({ err: error }, "Staging metrics unavailable; counts will not be reported as zero"));
export const refreshPipelineMetrics = cache.refresh;
export async function getPipelineMetrics() {
  const snapshot = cache.get();
  const archive = getDirectArchiveStatus();
  return { ...snapshot, archiveRunning: archive.running, archiveError: archive.lastError };
}
let started = false;
export function startPipelineMetrics() {
  if (started) return;
  started = true;
  void refreshPipelineMetrics();
  setInterval(() => { void refreshPipelineMetrics(); }, 15_000).unref();
}
