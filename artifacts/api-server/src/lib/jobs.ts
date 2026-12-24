import { randomUUID } from "node:crypto";
import { ARCHIVE_BATCH_RECORDS } from "./archive-batch";
import { archiveAndDeleteOriginals } from "./archive-originals";
import { ARCHIVE_WINDOW_MS, IST_OFFSET_MS, windowStartUtcMs } from "./archive-window";
import { and, eq, lt, lte, gte, isNotNull } from "drizzle-orm";
import {
  db,
  flowRecordsTable,
  nasDevicesTable,
  notificationsTable,
} from "@workspace/db";
import { logger } from "./logger";
import { recordArchiveLog } from "./archive-log";
import {
  createArchiveStorageKey,
  isArchiveShareConfigured,
  syncPendingArchivesToShare,
} from "./archive-storage";
import { deleteExpiredArchivedFlowRows } from "./flow-retention";
import { archiveStagedHours, getDirectArchiveStatus } from "./direct-archive";
import { startPipelineMetrics, refreshPipelineMetrics } from "./pipeline-metrics";
import { createSystemNotification } from "./system-notification";
import { startEmailWorker } from "./email-worker";
import { startDiskDayAverage } from "./disk-day-average";
import { startNasClockCheck } from "./nas-clock-check";

const COMPRESSION_INTERVAL_MS = 1000 * 60;
const LEGACY_CLEANUP_INTERVAL_MS = 1000 * 60 * 15;
const COMPRESSION_STARTUP_DELAY_MS = 1000 * 60;
const NOTIFY_INTERVAL_MS = 1000 * 60 * 15;
const STALE_WINDOW_MS = 1000 * 60 * 60;

// Archives are bucketed into fixed hourly windows aligned to the IST wall clock
// (00:00–01:00, 01:00–02:00, … IST). Records are grouped by the window their
// end time falls into; only fully-elapsed windows are archived.
// No post-close grace or post-archive 24h wait for new hourly batches.
// Late exports are safely archived in additional parts on a subsequent check.
const ARCHIVE_GRACE_MS = 0;

// IST wall-clock date (YYYY-MM-DD) and time (HHMM) of a window boundary, used to
// build human-readable per-NAS archive filenames that match the IST windows.
function istDateTimeStamp(windowStartMs: number): { date: string; time: string } {
  const iso = new Date(windowStartMs + IST_OFFSET_MS).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16).replace(":", "") };
}

function sanitizeNasName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "nas";
}

// Each bounded part keeps its fixed IST window and has a unique suffix.
function archiveFileName(
  nasName: string,
  nasIp: string,
  windowStartMs: number,
): string {
  const { date, time } = istDateTimeStamp(windowStartMs);
  return `${sanitizeNasName(nasName)}_${nasIp}_${date}_${time}IST_${randomUUID()}.json.gz`;
}

export interface CompressionResult {
  fileName: string;
  nasName?: string | null;
  nasIp?: string | null;
  recordCount: number;
  originalBytes: number;
  compressedBytes: number;
  periodStart: Date;
  periodEnd: Date;
  createdAt: Date;
  id: number;
}

// Compress unarchived flow records into gzipped batches, one per fully-elapsed
// IST hour (00:00–01:00, 01:00–02:00, … IST), grouping each record by
// the window its end time falls into. The in-progress window is left untouched
// until it completes. Returns every archive created (newest window last), or an
// empty array when there is nothing to compress.
let compressionRunning = false;
let flowRetentionRunning = false;

// Live progress of the in-process compression run, surfaced to the UI so the
// operator can see which window is being compressed and roughly how long the
// backlog will take. Progress is measured by how far through the backlog's time
// span we've advanced (empty windows are skipped instantly), not by window
// count, so the ETA stays meaningful even with sparse data.
interface CompressionProgressState {
  running: boolean;
  startedAtMs: number | null;
  finishedAtMs: number | null;
  // Time span of the backlog captured when the run starts.
  backlogStartMs: number | null; // end_time of the earliest unarchived record
  backlogEndMs: number | null; // start of the current (still-open) window
  processedUptoMs: number | null; // end of the most recently archived window
  completedCount: number;
  currentFileName: string | null;
  currentPeriodStartMs: number | null;
  currentPeriodEndMs: number | null;
  lastError: string | null;
}

const compressionProgress: CompressionProgressState = {
  running: false,
  startedAtMs: null,
  finishedAtMs: null,
  backlogStartMs: null,
  backlogEndMs: null,
  processedUptoMs: null,
  completedCount: 0,
  currentFileName: null,
  currentPeriodStartMs: null,
  currentPeriodEndMs: null,
  lastError: null,
};

export interface CompressionStatus {
  running: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  currentFileName: string | null;
  currentNasName?: string | null;
  currentNasIp?: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  completedCount: number;
  progressPercent: number | null;
  elapsedSeconds: number | null;
  etaSeconds: number | null;
  lastError: string | null;
}

// Snapshot the current progress, computing elapsed/percent/ETA on read.
export function getCompressionStatus(): CompressionStatus {
  const p = compressionProgress;
  const direct = getDirectArchiveStatus();
  if (direct.running || (!p.running && direct.lastError) ||
      (!p.running && direct.completedCount > 0 && p.completedCount === 0)) return direct;
  const now = Date.now();

  let progressPercent: number | null = null;
  let etaSeconds: number | null = null;
  let elapsedSeconds: number | null = null;

  if (p.startedAtMs != null) {
    const endRef = p.running ? now : (p.finishedAtMs ?? now);
    elapsedSeconds = Math.max(0, Math.round((endRef - p.startedAtMs) / 1000));
  }

  if (
    p.backlogStartMs != null &&
    p.backlogEndMs != null &&
    p.backlogEndMs > p.backlogStartMs
  ) {
    const processed = p.processedUptoMs ?? p.backlogStartMs;
    const frac = Math.min(
      1,
      Math.max(0, (processed - p.backlogStartMs) / (p.backlogEndMs - p.backlogStartMs)),
    );
    progressPercent = Math.round(frac * 1000) / 10;
    if (p.running && elapsedSeconds != null && frac > 0.005) {
      etaSeconds = Math.max(0, Math.round((elapsedSeconds * (1 - frac)) / frac));
    }
  }

  return {
    running: p.running,
    startedAt: p.startedAtMs != null ? new Date(p.startedAtMs).toISOString() : null,
    finishedAt: p.finishedAtMs != null ? new Date(p.finishedAtMs).toISOString() : null,
    currentFileName: p.currentFileName,
    currentPeriodStart:
      p.currentPeriodStartMs != null ? new Date(p.currentPeriodStartMs).toISOString() : null,
    currentPeriodEnd:
      p.currentPeriodEndMs != null ? new Date(p.currentPeriodEndMs).toISOString() : null,
    completedCount: p.completedCount,
    progressPercent,
    elapsedSeconds,
    etaSeconds,
    lastError: p.lastError,
  };
}

// Public entry point: serialize compression runs within this process so an
// impatient double-click on "Compress Now", or an overlap with the scheduled
// hourly job, can't launch two heavy backlog passes at once (which would duplicate
// archives and waste DB/CPU). Single service process, so an in-process flag is
// sufficient.
export async function runCompression(options: { retryFailed?: boolean } = {}): Promise<CompressionResult[]> {
  if (compressionRunning) {
    logger.info("Compression already in progress; skipping overlapping run");
    return [];
  }
  while (flowRetentionRunning) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (compressionRunning) {
    logger.info("Compression already in progress; skipping overlapping run");
    return [];
  }
  compressionRunning = true;
  // Reset progress for this run.
  compressionProgress.running = true;
  compressionProgress.startedAtMs = Date.now();
  compressionProgress.finishedAtMs = null;
  compressionProgress.backlogStartMs = null;
  compressionProgress.backlogEndMs = null;
  compressionProgress.processedUptoMs = null;
  compressionProgress.completedCount = 0;
  compressionProgress.currentFileName = null;
  compressionProgress.currentPeriodStartMs = null;
  compressionProgress.currentPeriodEndMs = null;
  compressionProgress.lastError = null;
  try {
    const directResults = await archiveStagedHours(Date.now(), options);
    void refreshPipelineMetrics();
    const results = [...directResults, ...await compressBacklog()];
    await syncPendingArchivesToShare();
    if (results.length > 0) {
      await recordArchiveLog(
        "info",
        "compression.complete",
        `Compression run complete: ${results.length} archive file(s) created`,
      );
    }
    return results;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    compressionProgress.lastError = message;
    await recordArchiveLog(
      "error",
      "compression.error",
      "Compression run failed",
      message,
    );
    throw err;
  } finally {
    compressionRunning = false;
    compressionProgress.running = false;
    compressionProgress.finishedAtMs = Date.now();
    compressionProgress.currentFileName = null;
    compressionProgress.currentPeriodStartMs = null;
    compressionProgress.currentPeriodEndMs = null;
  }
}

async function compressBacklog(): Promise<CompressionResult[]> {
  const now = Date.now();
  // Start of the current, still-in-progress window. Any record ending before
  // this belongs to a window that has fully elapsed and is safe to archive.
  const currentWindowStart = new Date(windowStartUtcMs(now));
  const results: CompressionResult[] = [];
  // Upper bound of the backlog's time span for progress reporting; the lower
  // bound (earliest unarchived record) is captured on the first iteration.
  compressionProgress.backlogEndMs = currentWindowStart.getTime();

  // NAS name/IP for filenames. Loaded once per run; a NAS added mid-run falls
  // back to a synthetic name and is corrected on the next run.
  const nasRows = await db
    .select({
      id: nasDevicesTable.id,
      name: nasDevicesTable.name,
      ipAddress: nasDevicesTable.ipAddress,
    })
    .from(nasDevicesTable);
  const nasMap = new Map(nasRows.map((n) => [n.id, n]));

  // Process one bounded part of a fully-elapsed window per transaction, oldest first. This keeps a
  // large first-time backlog from (a) loading every unarchived record into
  // memory at once and (b) holding a single long-running transaction — either of
  // which can exhaust memory or exceed a reverse-proxy timeout. Each window's
  // payload + exact original-row deletion commit atomically over a frozen row set.
  for (;;) {
    const [earliest] = await db
      .select({ endTime: flowRecordsTable.endTime })
      .from(flowRecordsTable)
      .where(
        and(
          eq(flowRecordsTable.archived, 0),
          lt(flowRecordsTable.endTime, currentWindowStart),
        ),
      )
      .orderBy(flowRecordsTable.endTime)
      .limit(1);

    if (!earliest) break;

    // Capture the backlog's lower bound the first time we find work, so the
    // progress fraction has a stable denominator for the whole run.
    if (compressionProgress.backlogStartMs == null) {
      compressionProgress.backlogStartMs = earliest.endTime.getTime();
    }

    const windowStartMs = windowStartUtcMs(earliest.endTime.getTime());
    const windowEndMs = windowStartMs + ARCHIVE_WINDOW_MS;
    // The oldest remaining window is still inside its post-close grace, so every
    // remaining (newer) window is too — nothing else is ready yet.
    if (windowEndMs + ARCHIVE_GRACE_MS > now) break;

    const periodStart = new Date(windowStartMs);
    const periodEnd = new Date(windowEndMs);

    // Publish which window is being worked on right now (per-file name is set as
    // each NAS file within the window is compressed, below).
    compressionProgress.currentPeriodStartMs = windowStartMs;
    compressionProgress.currentPeriodEndMs = windowEndMs;

    const windowResults = await db.transaction(async (tx) => {
      // Re-select a bounded part inside the transaction so the payload and the
      // original rows we remove always match, even if new eligible rows arrive
      // concurrently. A late record that lands after this read stays unarchived
      // and produces a second (harmless) archive on a later run — never dropped.
      const windowRows = await tx
        .select()
        .from(flowRecordsTable)
        .where(
          and(
            eq(flowRecordsTable.archived, 0),
            gte(flowRecordsTable.endTime, periodStart),
            lt(flowRecordsTable.endTime, periodEnd),
          ),
        )
        .limit(ARCHIVE_BATCH_RECORDS);

      if (windowRows.length === 0) return null;

      // One archive file per NAS within this window, so each file carries a
      // single NAS's records under a filename with that NAS's name, IP and the
      // window's IST date/time. All files + exact source deletions commit in
      // this one transaction over the frozen row set.
      const byNas = new Map<number, typeof windowRows>();
      for (const r of windowRows) {
        const arr = byNas.get(r.nasId);
        if (arr) arr.push(r);
        else byNas.set(r.nasId, [r]);
      }

      const created: CompressionResult[] = [];

      for (const [nasId, rows] of byNas) {
        const nas = nasMap.get(nasId);
        const nasName = nas?.name ?? `nas-${nasId}`;
        const nasIp = nas?.ipAddress ?? "unknown";
        const fileName = archiveFileName(nasName, nasIp, windowStartMs);
        compressionProgress.currentFileName = fileName;

        const archive = await archiveAndDeleteOriginals(tx, rows, {
            fileName,
            nasId,
            nasName,
            nasIp,
            storageKey: isArchiveShareConfigured()
              ? createArchiveStorageKey(fileName)
              : null,
            periodStart,
            periodEnd,
          });

        logger.info(
          { fileName, nasId, records: rows.length, compressedBytes: archive.compressedBytes },
          "Verified archive and removed its original flow rows",
        );

        created.push({ ...archive, nasName, nasIp });
      }

      return created;
    });

    // Window emptied out between the scan and the transaction (a concurrent run
    // grabbed it). Stop here; any remaining work is picked up on the next run.
    if (!windowResults) break;
    results.push(...windowResults);

    // Advance progress to the end of the window we just archived.
    compressionProgress.processedUptoMs = windowEndMs;
    compressionProgress.completedCount += windowResults.length;

    const windowRecordCount = windowResults.reduce(
      (sum, r) => sum + r.recordCount,
      0,
    );
    const nasSummary = [...new Map(
      windowResults.map((archive) => [
        `${archive.nasName ?? "Unknown NAS"}\u0000${archive.nasIp ?? "IP unavailable"}`,
        `${archive.nasName ?? "Unknown NAS"} (${archive.nasIp ?? "IP unavailable"})`,
      ]),
    ).values()].join("; ");
    const { date, time } = istDateTimeStamp(windowStartMs);
    await recordArchiveLog(
      "info",
      "compression.window",
      `Archived ${date} ${time} IST window: ${windowResults.length} file(s), ${windowRecordCount} record(s). NAS: ${nasSummary}`,
    );
  }

  return results;
}

// Check each enabled NAS: if it has been seen before but has produced no
// records recently, raise a "no_records" notification (deduplicated).
export async function checkRecordGeneration(): Promise<void> {
  const staleCutoff = new Date(Date.now() - STALE_WINDOW_MS);
  const enabled = await db
    .select()
    .from(nasDevicesTable)
    .where(
      and(
        eq(nasDevicesTable.enabled, true),
        isNotNull(nasDevicesTable.lastSeenAt),
        lte(nasDevicesTable.lastSeenAt, staleCutoff),
      ),
    );

  for (const nas of enabled) {
    const [existing] = await db
      .select({ id: notificationsTable.id })
      .from(notificationsTable)
      .where(
        and(
          eq(notificationsTable.type, "no_records"),
          eq(notificationsTable.nasId, nas.id),
          eq(notificationsTable.read, false),
        ),
      );
    if (existing) continue;

    await createSystemNotification({
      type: "no_records",
      severity: "warning",
      title: `No records from ${nas.name}`,
      message: `NAS "${nas.name}" (${nas.ipAddress}) has not generated any flow records for over an hour. Verify the router's traffic-flow target configuration.`,
      nasId: nas.id,
    });
    logger.warn({ nasId: nas.id }, "Raised no_records notification");
  }
}

// Cheap, indexed pre-check: is there at least one fully-elapsed (past its grace)
// window with unarchived records ready to compress? Mirrors compressBacklog's
// readiness test (earliest unarchived record before the current window + the
// post-close grace) so the scheduler only calls runCompression when there is
// real work — avoiding no-op runs that would briefly flash the progress banner.
// Backed by flow_records_archived_end_idx (archived, end_time), so it stays fast
// even on a large hot table.
async function hasCompressibleBacklog(): Promise<boolean> {
  const now = Date.now();
  const currentWindowStart = new Date(windowStartUtcMs(now));
  const [earliest] = await db
    .select({ endTime: flowRecordsTable.endTime })
    .from(flowRecordsTable)
    .where(
      and(
        eq(flowRecordsTable.archived, 0),
        lt(flowRecordsTable.endTime, currentWindowStart),
      ),
    )
    .orderBy(flowRecordsTable.endTime)
    .limit(1);
  if (!earliest) return false;
  const windowEndMs =
    windowStartUtcMs(earliest.endTime.getTime()) + ARCHIVE_WINDOW_MS;
  return windowEndMs + ARCHIVE_GRACE_MS <= now;
}

export function startJobs(): void {
  void startDiskDayAverage();
  startNasClockCheck();
  startPipelineMetrics();
  startEmailWorker();
  // Direct staging does not need a database aggregate to discover closed hours.
  // A short poll recovers closed windows even on frequently restarted hosts.
  const runDirect = () => void archiveStagedHours().then(async results => {
    if (results.length) {
      const nasGroups = new Map<string, { name: string; ip: string }>();
      for (const archive of results) {
        const name = archive.nasName ?? `NAS ${archive.nasId ?? "unknown"}`;
        const ip = archive.nasIp ?? "IP unavailable";
        nasGroups.set(`${name}\u0000${ip}`, { name, ip });
      }
      const nasSummary = [...nasGroups.values()]
        .map(({ name, ip }) => `${name} (${ip})`)
        .join("; ");
      await recordArchiveLog(
        "info",
        "compression.direct.complete",
        `Processed ${results.length} direct archive part(s); verified source cleanup completed. NAS: ${nasSummary}`,
      );
      void refreshPipelineMetrics();
      setTimeout(runDirect, 50).unref();
    }
  }).catch(err => {
    logger.error({ err }, "Direct archive maintenance failed; inspect archive status before retrying. Sources are removed only after verified registration.");
  });
  setTimeout(runDirect, 5000).unref();
  setInterval(runDirect, 5000).unref();
  const runCompressionIfDue = async () => {
    try {
      if (await hasCompressibleBacklog()) await runCompression();
    } catch (err) {
      logger.error({ err }, "Compression job failed");
    }
  };
  const runFlowRetentionCleanup = async () => {
    if (compressionRunning || flowRetentionRunning) return;
    flowRetentionRunning = true;
    try {
      const deleted = await deleteExpiredArchivedFlowRows();
      if (deleted > 0) {
        logger.info(
          { deleted },
          "Completed automatic archived-flow retention cleanup",
        );
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logger.error({ err }, "Automatic archived-flow retention cleanup failed");
      await recordArchiveLog(
        "error",
        "flow.cleanup.failed",
        "Automatic cleanup of original archived flows failed",
        detail,
      );
    } finally {
      flowRetentionRunning = false;
    }
  };
  const runMaintenance = async () => {
    await runCompressionIfDue();
    await syncPendingArchivesToShare();
  };

  // Run a check shortly after startup so a freshly (re)started service archives
  // any windows that closed while it was down, rather than waiting a whole
  // interval. Delayed a minute so it doesn't compete with boot/collector init.
  setTimeout(() => void runMaintenance(), COMPRESSION_STARTUP_DELAY_MS);

  // Check every minute so a completed IST hour can be archived promptly.
  // Late exports create additional parts; never extend a previous deletion
  // predicate to include records that weren't in its frozen gzip payload.
  setInterval(() => void runMaintenance(), COMPRESSION_INTERVAL_MS);
  // Compatibility only: old releases left archived originals in the hot table.
  // New hourly batches delete their exact originals in the archive transaction.
  setInterval(() => void runFlowRetentionCleanup(), LEGACY_CLEANUP_INTERVAL_MS);

  setInterval(() => {
    void checkRecordGeneration().catch((err) =>
      logger.error({ err }, "Record-generation check failed"),
    );
  }, NOTIFY_INTERVAL_MS);

  logger.info(
    "Background jobs scheduled (hourly IST archives checked every minute, originals removed after verification; legacy cleanup 15m, notify 15m)",
  );
}
