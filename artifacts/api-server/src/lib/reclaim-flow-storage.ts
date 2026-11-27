import pg from "pg";
import { logger } from "./logger";

// Separate from collector/auth connections. Never automatically retry this
// maintenance mutation, particularly if the commit response is lost.
export const reclaimPool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 1,
  connectionTimeoutMillis: 2000,
  idleTimeoutMillis: 10000,
  options: "-c statement_timeout=5000 -c lock_timeout=1000 -c idle_in_transaction_session_timeout=10000",
});
reclaimPool.on("error", (err) => logger.warn({ err }, "Idle storage maintenance connection failed"));

export class FlowStorageConflict extends Error {}

/**
 * relation is internal only (allows isolated fixture tables in DB tests).
 * HTTP callers cannot supply a table name. Never CASCADE or restart identity:
 * ingestion/deletion checkpoints rely on increasing IDs.
 */
export async function reclaimEmptyFlowTable(
  client: Pick<pg.PoolClient, "query">,
  relation = "public.flow_records",
) {
  const parts = relation.split(".");
  if (parts.length !== 2 || parts.some(part => !/^[a-z_][a-z0-9_]*$/.test(part))) {
    throw new Error("Invalid internal maintenance relation");
  }
  const table = parts.map(pg.escapeIdentifier).join(".");
  await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  try {
    // NOWAIT avoids queuing an exclusive lock behind active reads/ingestion,
    // which could otherwise queue and stall other collector writes.
    await client.query(`LOCK TABLE ONLY ${table} IN ACCESS EXCLUSIVE MODE NOWAIT`);
    const check = await client.query<{ has_rows: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM ${table} LIMIT 1) AS has_rows`,
    );
    if (check.rows[0]?.has_rows !== false) {
      throw new FlowStorageConflict("Cleanup refused: flow records remain. Archive them before reclaiming space.");
    }
    const size = async () => Number((await client.query<{ bytes: string }>(
      "SELECT pg_total_relation_size($1::regclass)::text AS bytes", [relation],
    )).rows[0].bytes);
    const beforeBytes = await size();
    await client.query(`TRUNCATE TABLE ONLY ${table} CONTINUE IDENTITY RESTRICT`);
    const afterBytes = await size();
    await client.query("COMMIT");
    return { beforeBytes, afterBytes, reclaimedBytes: Math.max(0, beforeBytes - afterBytes) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

export async function reclaimFlowStorage() {
  const client = await reclaimPool.connect();
  try {
    return await reclaimEmptyFlowTable(client);
  } finally {
    client.release();
  }
}
