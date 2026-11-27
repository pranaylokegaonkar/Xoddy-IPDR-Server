import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, unlink } from "node:fs/promises";
import { stagingRoot, walkFiles, finalizeStagedPackets, type PartInfo } from "./direct-stage";
import { withPipelineFiles } from "./direct-archive";
import { runtimeStateRoot } from "./runtime-state";
import { withRoutingFiles } from "./routing-lock";
import { setTimeout as delay } from "node:timers/promises";

// Called only by the existing, explicitly confirmed NAS flow-deletion action.
// Rename freezes the old directory. New arrivals get a new directory and are
// never picked up by the deletion loop.
export async function deletePendingNasFiles(nasId: number, checkpoint: (directory: string, count: number) => Promise<void>) {
  return withPipelineFiles(() => withRoutingFiles(async () => {
    for (let attempt = 0; ; attempt++) {
      await finalizeStagedPackets();
      let busy = false;
      for await (const marker of walkFiles(path.join(runtimeStateRoot(), "routing"))) {
        if (!marker.endsWith(".json")) continue;
        const routed = JSON.parse(await readFile(marker, "utf8")) as { nas: { id: number } };
        if (routed.nas.id === nasId) busy = true;
      }
      if (!busy) break;
      if (attempt >= 20) throw new Error("Packet routing for this NAS is still completing; no staged data was deleted. Retry shortly.");
      await delay(100);
    }
    for await (const file of walkFiles(path.join(runtimeStateRoot(), "direct-manifests"))) {
      if (!file.endsWith(".json")) continue;
      const manifest = JSON.parse(await readFile(file, "utf8"));
      if (manifest.sources?.some((source: PartInfo) => source.nasId === nasId)) {
        throw new Error("This NAS has an unfinished archive recovery. Temporary files were not deleted; resolve the archive error first.");
      }
    }
    const directory = path.join(runtimeStateRoot(), "pending-deletions", `nas-${nasId}-${randomUUID()}`);
    await mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
    await checkpoint(directory, 0); // Record the exact authorized target before its rename.
    try { await rename(path.join(stagingRoot(), `nas-${nasId}`), directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; throw error; }
    let count = 0;
    for await (const file of walkFiles(directory)) {
      if (file.endsWith(".meta.json")) count += (JSON.parse(await readFile(file, "utf8")) as PartInfo).recordCount;
    }
    await checkpoint(directory, count);
    for await (const file of walkFiles(directory)) await unlink(file);
    await rm(directory, { recursive: true });
    return count;
  }));
}
