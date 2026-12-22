import path from "node:path";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { mkdir, readFile, rm, opendir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, flowArchivesTable, directArchiveReceiptsTable, type FlowArchiveRow } from "@workspace/db";
import { atomicJson, localArchivePath, localArchiveRoot, syncDirectory } from "./local-archive-files";
import { stagingRoot, stagedParts, removeStagedParts, walkFiles, finalizeStagedPackets, type PartFile } from "./direct-stage";
import { runtimeStateRoot } from "./runtime-state";
import { createArchiveStorageKey, isArchiveShareConfigured, isArchiveDurable } from "./archive-storage";
import { windowStartUtcMs, IST_OFFSET_MS } from "./archive-window";
import { logger } from "./logger";
import { DIRECT_ARCHIVE_LIMITS } from "./direct-archive-limits";
import { waitForArchiveWorker } from "./archive-worker-client";
import { ArchiveRetryState } from "./archive-retry";

type Manifest = { id: string; key: string; sources: PartFile[] };
const manifestsRoot = () => path.join(runtimeStateRoot(), "direct-manifests");
let tail: Promise<unknown> = Promise.resolve();
let fileOperations = 0;
export function pipelineFilesBusy() { return fileOperations > 0; }
// Serializes file-source snapshots/finalization with staging-aware deletion
// and on-demand analysis. Incoming packet writes are not blocked by this lock.
export async function withPipelineFiles<T>(work: () => Promise<T>): Promise<T> {
  fileOperations++;
  const previous = tail;
  let release!: () => void;
  tail = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try { return await work(); } finally { fileOperations--; release(); }
}
function compress(manifest: Manifest) {
    const worker = new Worker(new URL("./direct-archive-worker.mjs", import.meta.url), {
      workerData: { sources: manifest.sources, destination: localArchivePath(manifest.key), limits: DIRECT_ARCHIVE_LIMITS },
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    return waitForArchiveWorker(worker, DIRECT_ARCHIVE_LIMITS.timeoutMs, update => {
      progress.progressPercent = update.percent;
    }, error => {
      progress.lastError = `${error.message}. Waiting for worker termination before recovery.`;
      logger.error({ err: error, batchId: manifest.id },
        "Archive part retained for recovery; timeout detected, waiting for worker termination");
    });
}

async function finish(manifest: Manifest) {
  let savedArchive: FlowArchiveRow | undefined;
  const [receipt] = await db.select().from(directArchiveReceiptsTable)
    .where(eq(directArchiveReceiptsTable.id, manifest.id));
  if (!receipt) {
    const result = await compress(manifest);
    const first = manifest.sources[0];
    if (!first) throw new Error("Invalid archive manifest");
    const archive = { payload: null, storageKey: null, localStorageKey: manifest.key, compressedBytes: result.compressedBytes };
    if (!(await isArchiveDurable(archive))) throw new Error("Local archive verification failed; originals retained");
    await db.transaction(async tx => {
      const fileName = `${path.basename(manifest.key)}`;
      const ipVersion = first.ipFamily === "ipv6" ? "ipv6" : "ipv4";
      const [saved] = await tx.insert(flowArchivesTable).values({
        fileName, nasId: first.nasId, nasName: first.nasName, nasIp: first.nasIp,
        ipVersion,
        periodStart: new Date(first.periodStart), periodEnd: new Date(first.periodEnd),
        recordCount: result.recordCount, originalBytes: result.originalBytes, compressedBytes: result.compressedBytes,
        payload: null, localStorageKey: manifest.key, sourceBatchId: manifest.id,
        storageKey: isArchiveShareConfigured() ? createArchiveStorageKey(fileName) : null,
      }).returning();
      savedArchive = saved;
      await tx.insert(directArchiveReceiptsTable).values({ id: manifest.id, archiveId: saved.id });
    });
  } else {
    const [saved] = await db.select().from(flowArchivesTable).where(eq(flowArchivesTable.id, receipt.archiveId));
    savedArchive = saved;
    // An absent metadata row after receipt commit means the user subsequently
    // deleted that archive; never resurrect it from a pending cleanup manifest.
    if (saved && !(await isArchiveDurable(saved))) throw new Error("Committed archive is unavailable; staged sources retained");
  }
  for (const source of manifest.sources) {
    if (!source.file.startsWith(stagingRoot() + path.sep) || source.meta !== source.file.slice(0, -5) + ".meta.json") {
      throw new Error("Invalid staged cleanup path");
    }
    try {
      if ((await stat(source.file)).size !== source.dataBytes) throw new Error("Frozen staged source size changed; refusing cleanup");
      // On crash-recovery (receipt already existed), re-verify sha256 since the
      // worker did not just hash these files in this run.
      if (receipt) {
        const bytes = await readFile(source.file);
        if (createHash("sha256").update(bytes).digest("hex") !== source.sha256) throw new Error("Frozen staged source changed; refusing cleanup");
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  await removeStagedParts(manifest.sources);
  await rm(path.join(manifestsRoot(), `${manifest.id}.json`));
  await syncDirectory(manifestsRoot());
  await db.delete(directArchiveReceiptsTable).where(eq(directArchiveReceiptsTable.id, manifest.id));
  return savedArchive;
}

let running = false;
let lastNasId = 0;
const retries = new ArchiveRetryState();
const progress = {
  running: false, startedAt: null as string | null, finishedAt: null as string | null,
  currentFileName: null as string | null, currentNasName: null as string | null, currentNasIp: null as string | null,
  currentPeriodStart: null as string | null, currentPeriodEnd: null as string | null,
  completedCount: 0, progressPercent: null as number | null, elapsedSeconds: null as number | null,
  etaSeconds: null as number | null, lastError: null as string | null,
};
export function getDirectArchiveStatus() {
  return { ...progress, elapsedSeconds: progress.startedAt
    ? Math.max(0, Math.round(((progress.running ? Date.now() : Date.parse(progress.finishedAt!)) - Date.parse(progress.startedAt)) / 1000))
    : null };
}
export async function archiveStagedHours(now = Date.now(), options: { retryFailed?: boolean } = {}) {
  if (running) return [];
  running = true;
  let didWork = false;
  const results: FlowArchiveRow[] = [];
  const errors: string[] = [];
  const blockedNas = new Set<number>();
  const failed = (manifest: Manifest, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    blockedNas.add(manifest.sources[0].nasId);
    retries.fail(manifest.id, `NAS ${manifest.sources[0].nasId}: ${message}`);
    progress.lastError = [...errors, ...retries.messages()].slice(0, 3).join("; ");
    logger.error({ err: error, batchId: manifest.id }, "Archive part retained for recovery; other NAS devices may continue");
  };
  const finishWithProgress = async (manifest: Manifest) => {
    if (!didWork) {
      didWork = true;
      Object.assign(progress, { startedAt: new Date().toISOString(), finishedAt: null, completedCount: 0, lastError: null });
    }
    Object.assign(progress, { running: true, currentFileName: path.basename(manifest.key),
      currentNasName: manifest.sources[0].nasName,
      currentNasIp: manifest.sources[0].nasIp,
      progressPercent: 0,
      currentPeriodStart: new Date(manifest.sources[0].periodStart).toISOString(),
      currentPeriodEnd: new Date(manifest.sources[0].periodEnd).toISOString() });
    const saved = await finish(manifest);
    retries.clear(manifest.id);
    if (saved) results.push(saved);
    progress.completedCount++;
    progress.progressPercent = 100;
  };
  try {
    return await withPipelineFiles(async () => {
      await mkdir(manifestsRoot(), { recursive: true, mode: 0o700 });
      await mkdir(localArchiveRoot(), { recursive: true, mode: 0o700 });
      const routing = await finalizeStagedPackets();
      errors.push(...routing.issues);
      for (const nas of routing.blockedNas) blockedNas.add(nas);
      // Freeze the NAS identities of all interrupted work before selecting any
      // fresh sources. An unavailable/corrupt part must not be selected again
      // under a different batch ID or stop healthy NAS devices from archiving.
      const pending: Manifest[] = [];
      for await (const file of walkFiles(manifestsRoot())) {
        if (!file.endsWith(".json")) continue;
        const manifest = JSON.parse(await readFile(file, "utf8")) as Manifest;
        pending.push(manifest);
        blockedNas.add(manifest.sources[0].nasId);
      }
      retries.retain(new Set(pending.map(manifest => manifest.id)));
      const deadline = Date.now() + 30_000;
      const attempted = new Set<string>();
      const recover = async (manifest: Manifest) => {
        attempted.add(manifest.id);
        try {
          await finishWithProgress(manifest);
          if (!pending.some(other => other !== manifest && other.sources[0].nasId === manifest.sources[0].nasId)) blockedNas.delete(manifest.sources[0].nasId);
        } catch (error) { failed(manifest, error); }
      };
      for (const manifest of pending) {
        // Recover unseen crash leftovers first. Known failures wait until after
        // fresh work, otherwise several five-minute failures can starve every
        // healthy NAS even when their individual cooldowns have elapsed.
        if (retries.has(manifest.id) && !options.retryFailed) continue;
        if (Date.now() >= deadline) break;
        await recover(manifest);
      }
      // Limit each poll's work; a busy exporter cannot hold this run forever.
      for (let batch = 0; batch < 200 && Date.now() < deadline; batch++) {
        const sources: PartFile[] = [];
        let size = 0;
        let nasIds: number[] = [];
        try {
          const directories = await opendir(stagingRoot());
          for await (const dir of directories) {
            if (dir.isDirectory() && /^nas-\d+$/.test(dir.name)) nasIds.push(Number(dir.name.slice(4)));
          }
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        nasIds.sort((a, b) => a - b);
        nasIds = [...nasIds.filter(id => id > lastNasId), ...nasIds.filter(id => id <= lastNasId)];
        for (const nasId of nasIds.filter(id => !blockedNas.has(id))) {
        for await (const part of stagedParts(nasId, windowStartUtcMs(now))) {
          if (part.periodEnd > windowStartUtcMs(now)) continue;
          const partFamily = part.ipFamily === "ipv6" ? "ipv6" : "ipv4";
          const firstFamily = sources[0]?.ipFamily === "ipv6" ? "ipv6" : "ipv4";
          // Hour directories are walked in ascending chronological order; once
          // we move past the selected hour, stop scanning remaining hours.
          if (sources.length && part.periodStart !== sources[0].periodStart) break;
          if (sources.length && (part.nasId !== sources[0].nasId || partFamily !== firstFamily)) continue;
          if (!Number.isSafeInteger(part.dataBytes) || part.dataBytes < 2 ||
              part.dataBytes > DIRECT_ARCHIVE_LIMITS.sourceBytes ||
              !Number.isSafeInteger(part.recordCount) || part.recordCount <= 0) {
            throw new Error("Invalid or oversized staged source; sources retained");
          }
          if (size + part.dataBytes > DIRECT_ARCHIVE_LIMITS.inputBytes) break;
          sources.push(part); size += part.dataBytes;
          if (sources.length >= DIRECT_ARCHIVE_LIMITS.sourceFiles) break;
        }
        if (sources.length) break;
        }
        if (!sources.length) break;
        const id = randomUUID(), first = sources[0];
        const familyTag = first.ipFamily === "ipv6" ? "IPv6" : "IPv4";
        lastNasId = first.nasId;
        const ist = new Date(first.periodStart + IST_OFFSET_MS).toISOString();
        const name = `${first.nasName.slice(0, 64)}_${first.nasIp.slice(0, 64)}_${familyTag}_${ist.slice(0, 10)}_${ist.slice(11, 13)}00IST_${id}`
          .replace(/[^A-Za-z0-9._-]/g, "_");
        const key = `nas-${first.nasId}/${ist.slice(0, 10)}/${ist.slice(11, 13)}-00_IST/${name}.json.gz`;
        const manifest: Manifest = { id, key, sources };
        await atomicJson(path.join(manifestsRoot(), `${id}.json`), manifest);
        try { await finishWithProgress(manifest); }
        catch (error) { failed(manifest, error); }
      }
      for (const manifest of pending) {
        if (Date.now() >= deadline) break;
        if (attempted.has(manifest.id) || !retries.has(manifest.id) ||
            !retries.ready(manifest.id, options.retryFailed)) continue;
        await recover(manifest);
      }
      const allErrors = [...errors, ...retries.messages()];
      progress.lastError = allErrors.length ? allErrors.slice(0, 3).join("; ") : null;
      return results;
    });
  } catch (error) {
    progress.lastError = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    running = false;
    if (didWork) Object.assign(progress, { running: false, finishedAt: new Date().toISOString() });
  }
}
