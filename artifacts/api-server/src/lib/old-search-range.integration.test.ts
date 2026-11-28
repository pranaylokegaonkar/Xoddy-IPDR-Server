import { after, test } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { db, pool } from "@workspace/db";
import { archiveRangeWhere } from "./old-search";

after(async () => { await pool.end(); });

test("archive discovery excludes both adjacent hours and preserves NAS/legacy matching", {
  skip: process.env.RUN_DB_INTEGRATION !== "1",
}, async () => {
  // Read-only CTE fixtures shadow the table name for this SELECT only.
  // No application archives, payloads or flow records are read or modified.
  const query = async (startAt: string, endAt: string, nasId?: number) => {
    const result = await db.execute<{ id: number }>(sql`
      WITH flow_archives(id,nas_id,period_start,period_end) AS (VALUES
        (1,1,TIMESTAMPTZ '2026-11-27 21:00:00+05:30',TIMESTAMPTZ '2026-11-27 22:00:00+05:30'),
        (2,1,TIMESTAMPTZ '2026-11-27 22:00:00+05:30',TIMESTAMPTZ '2026-11-27 23:00:00+05:30'),
        (3,1,TIMESTAMPTZ '2026-11-27 23:00:00+05:30',TIMESTAMPTZ '2026-11-28 00:00:00+05:30'),
        (4,2,TIMESTAMPTZ '2026-11-27 22:00:00+05:30',TIMESTAMPTZ '2026-11-27 23:00:00+05:30'),
        (5,NULL,TIMESTAMPTZ '2026-11-27 22:00:00+05:30',TIMESTAMPTZ '2026-11-27 23:00:00+05:30'),
        (6,1,TIMESTAMPTZ '2026-11-27 22:30:00+05:30',TIMESTAMPTZ '2026-11-27 23:30:00+05:30')
      )
      SELECT id FROM flow_archives WHERE ${archiveRangeWhere({ startAt: new Date(startAt), endAt: new Date(endAt), nasId })}
      ORDER BY id
    `);
    return result.rows.map(row => row.id);
  };
  const from = "2026-11-27T22:00:00+05:30", to = "2026-11-27T23:00:00+05:30";
  assert.deepEqual(await query(from, to, 1), [2, 5, 6]);
  assert.deepEqual(await query(from, to), [2, 4, 5, 6]);
  assert.deepEqual(await query(to, "2026-11-28T00:00:00+05:30", 1), [3, 6]);
});
