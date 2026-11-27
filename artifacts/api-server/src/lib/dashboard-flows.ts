import pg from "pg";

// Isolate expensive reads from collector/auth connections. Both acquisition and
// execution are bounded; timing out must never masquerade as zero flow records.
export const dashboardFlowPool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 2,
  connectionTimeoutMillis: 2000,
  idleTimeoutMillis: 10000,
  options: "-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=1000",
});

export function flowWindow(now = new Date()) {
  return {
    windowStart: new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString(),
    windowEnd: now.toISOString(),
  };
}

// start_time has an existing B-tree index. No all-history COUNT, byte SUM,
// archive COUNT, or latest-end-time sort belongs in the dashboard request.
export const FLOW_COUNT_SQL = `
  SELECT count(*)::text AS count FROM flow_records
  WHERE start_time >= $1::timestamptz AND start_time < $2::timestamptz`;
export const OLDEST_FLOW_SQL = `
  SELECT start_time FROM flow_records ORDER BY start_time ASC LIMIT 1`;

export async function readFlowMetrics(client: Pick<pg.PoolClient, "query">, now = new Date()) {
  const window = flowWindow(now);
  try {
    // One snapshot keeps the count and oldest date mutually consistent.
    await client.query("BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
    const oldest = await client.query<{ start_time: Date }>(OLDEST_FLOW_SQL);
    // If the indexed oldest-row probe found no visible records, don't scan an
    // empty but still physically allocated table a second time to count zero.
    const count = oldest.rows.length
      ? await client.query<{ count: string }>(FLOW_COUNT_SQL, [window.windowStart, window.windowEnd])
      : null;
    await client.query("COMMIT");
    return {
      flows24h: count ? Number(count.rows[0].count) : 0,
      oldestFlowAt: oldest.rows[0]?.start_time.toISOString() ?? null,
      ...window,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function loadFlowMetrics() {
  const client = await dashboardFlowPool.connect();
  try {
    return await readFlowMetrics(client);
  } finally {
    client.release();
  }
}

// Share only an in-flight request, not cached results that could outlive a
// deletion. Multiple dashboard viewers must not queue duplicate table scans.
let pending: ReturnType<typeof loadFlowMetrics> | undefined;
export function getDashboardFlowMetrics() {
  return pending ??= loadFlowMetrics().finally(() => { pending = undefined; });
}
