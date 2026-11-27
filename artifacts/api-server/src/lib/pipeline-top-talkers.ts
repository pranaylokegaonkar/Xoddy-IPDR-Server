import pg from "pg";
import { withPipelineFiles, pipelineFilesBusy } from "./direct-archive";
import { stagedParts } from "./direct-stage";
import { readFile } from "node:fs/promises";
import { consumeArchive, normalizeArchivedFlow } from "./old-search-records";
import { openArchiveStream } from "./archive-storage";
import { ARCHIVE_LOCK_NAMESPACE } from "./archive-locks";
import { logger } from "./logger";

export const analysisPool = new pg.Pool({
  connectionString: process.env.DATABASE_URL, max: 1,
  connectionTimeoutMillis: 2000, idleTimeoutMillis: 10000,
  options: "-c statement_timeout=5000 -c lock_timeout=1000 -c idle_in_transaction_session_timeout=30000",
});
analysisPool.on("error", error => logger.warn({ err: error }, "Idle traffic-analysis database connection failed"));
let analyzing = false;

export async function analyzePipelineTalkers(now = Date.now(), nasId?: number) {
  if (analyzing) throw new Error("Another traffic analysis is running. Please wait.");
  if (pipelineFilesBusy()) throw new Error("Archive/file maintenance is running. Retry analysis shortly.");
  analyzing = true;
  try {
    return await withPipelineFiles(async () => {
      const client = await analysisPool.connect();
      const connectionAbort = new AbortController();
      const onConnectionError = (error: Error) => connectionAbort.abort(error);
      client.on("error", onConnectionError);
      const signal = AbortSignal.any([AbortSignal.timeout(20000), connectionAbort.signal]);
      const from = now - 86400000;
      const totals = new Map<string, { ip: string; count: number; bytes: number }>();
      const add = (ip: string, count: number, bytes: number) => {
        signal.throwIfAborted();
        if (!totals.has(ip) && totals.size >= 100000) throw new Error("Analysis exceeds 100,000 source IPs. No partial results were returned.");
        const previous = totals.get(ip) ?? { ip, count: 0, bytes: 0 };
        previous.count += count; previous.bytes += bytes; totals.set(ip, previous);
      };
      const addFlow = (value: unknown) => {
        const row = normalizeArchivedFlow(value, "");
        const start = Date.parse(row.startTime);
        if (start >= from && start < now) add(row.srcIp, 1, row.bytes);
      };
      try {
        // One snapshot avoids double-counting legacy originals if their archive
        // commits between the original-flow aggregate and archive selection.
        await client.query("BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
        const legacy = await client.query<{ ip: string; count: string; bytes: string }>(`
          SELECT src_ip AS ip, count(*)::text AS count, sum(bytes)::text AS bytes
          FROM flow_records WHERE archived=0 AND start_time >= $1 AND start_time < $2
          AND ($3::int IS NULL OR nas_id=$3)
          GROUP BY src_ip LIMIT 100001`, [new Date(from), new Date(now), nasId ?? null]);
        for (const row of legacy.rows) add(row.ip, Number(row.count), Number(row.bytes));
        const archives = await client.query<{
          id: number; compressed_bytes: string; original_bytes: string;
          record_count: number; storage_key: string | null; local_storage_key: string | null;
        }>(`SELECT id, compressed_bytes, original_bytes, record_count, storage_key, local_storage_key
          FROM flow_archives WHERE NOT is_imported AND period_end > $1 AND period_start < $2
          AND ($3::int IS NULL OR nas_id=$3)
          ORDER BY id LIMIT 10001`, [new Date(from), new Date(now), nasId ?? null]);
        if (archives.rows.length > 10000 ||
            archives.rows.reduce((n, row) => n + Number(row.compressed_bytes), 0) > 256 * 1024 * 1024 ||
            archives.rows.reduce((n, row) => n + Number(row.original_bytes), 0) > 2 * 1024 ** 3) {
          throw new Error("The last 24 hours exceed the safe on-demand analysis limit (256 MiB compressed / 2 GiB expanded). No partial results were returned.");
        }
        // Shared advisory locks also protect share-only/legacy archives from
        // deletion until this analysis releases its database transaction.
        for (const archive of archives.rows) {
          signal.throwIfAborted();
          const locks = await client.query<{ locked: boolean }>(
            "SELECT pg_try_advisory_xact_lock_shared($1::int,$2::int) AS locked", [ARCHIVE_LOCK_NAMESPACE, archive.id]);
          if (!locks.rows[0]?.locked) throw new Error("An archive is being deleted. Retry analysis after deletion completes.");
          const payload = await client.query<{ payload: string | null }>("SELECT payload FROM flow_archives WHERE id=$1", [archive.id]);
          const source = await openArchiveStream({
            payload: payload.rows[0].payload, storageKey: archive.storage_key, localStorageKey: archive.local_storage_key,
          });
          let count = 0;
          await consumeArchive(source, 512 * 1024 * 1024, signal, async value => { addFlow(value); count++; });
          if (count !== archive.record_count) throw new Error("An archive count differs from its metadata; analysis stopped.");
        }
        for await (const part of stagedParts(nasId)) {
          signal.throwIfAborted();
          if (Date.parse(part.newestStart) < from || Date.parse(part.oldestStart) >= now) continue;
          for (const row of JSON.parse(await readFile(part.file, "utf8")) as unknown[]) addFlow(row);
        }
        await client.query("COMMIT");
        return [...totals.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 10);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally { client.removeListener("error", onConnectionError); client.release(connectionAbort.signal.aborted); }
    });
  } finally { analyzing = false; }
}
