import { stat, readFile } from "node:fs/promises";
import path from "node:path";
import { stagedParts, walkFiles } from "./direct-stage";
import { runtimeStateRoot } from "./runtime-state";
import { withPipelineFiles, getDirectArchiveStatus } from "./direct-archive";
import { logger } from "./logger";

type Snapshot = {
  stagedFlows: number; stagedBytes: number; queuedPackets: number; queuedPacketBytes: number;
  oldestStagedAt: string | null; updatedAt: string;
  nasCounts: Array<{ nasId: number; count: number }>;
};
let snapshot: Snapshot | undefined;
let failure: unknown;
let refreshing: Promise<void> | undefined;
export function refreshPipelineMetrics() {
  return refreshing ??= withPipelineFiles(async () => {
    const counts = new Map<number, number>();
    let stagedFlows = 0, stagedBytes = 0, queuedPackets = 0, queuedPacketBytes = 0;
    let oldestStagedAt: string | null = null;
    for await (const part of stagedParts(undefined, undefined, true)) {
      stagedFlows += part.recordCount;
      stagedBytes += part.dataBytes + (await stat(part.meta)).size;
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
      stagedBytes += (await stat(file)).size;
    }
    for (const directory of ["routing", "direct-manifests"]) {
      for await (const file of walkFiles(path.join(runtimeStateRoot(), directory))) {
        try { stagedBytes += (await stat(file)).size; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
    }
    snapshot = { stagedFlows, stagedBytes, queuedPackets, queuedPacketBytes, oldestStagedAt,
      updatedAt: new Date().toISOString(), nasCounts: [...counts].map(([nasId, count]) => ({ nasId, count })) };
    failure = undefined;
  }).catch(error => { failure = error; logger.warn({ err: error }, "Staging metrics unavailable; counts will not be reported as zero"); })
    .finally(() => { refreshing = undefined; });
}
export async function getPipelineMetrics() {
  if (!snapshot) void refreshPipelineMetrics();
  if (!snapshot || failure || Date.now() - Date.parse(snapshot.updatedAt) > 30000) {
    void refreshPipelineMetrics();
    throw new Error("Staging statistics are initializing, stale, or unavailable");
  }
  const archive = getDirectArchiveStatus();
  return { ...snapshot, archiveRunning: archive.running, archiveError: archive.lastError };
}
let started = false;
export function startPipelineMetrics() {
  if (started) return;
  started = true;
  void refreshPipelineMetrics();
  setInterval(() => { void refreshPipelineMetrics(); }, 5000).unref();
}
