import {
  pgTable,
  serial,
  text,
  integer,
  bigint,
  boolean,
  index,
  uniqueIndex,
  timestamp,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const flowArchivesTable = pgTable("flow_archives", {
  id: serial("id").primaryKey(),
  fileName: text("file_name").notNull(),
  // NAS this archive belongs to. Nullable for backward compatibility with
  // pre-existing archives that bundled all NAS devices into one window file.
  nasId: integer("nas_id"),
  nasName: text("nas_name"),
  nasIp: text("nas_ip"),
  ipVersion: text("ip_version").notNull().default("ipv4"),
  recordCount: integer("record_count").notNull(),
  originalBytes: bigint("original_bytes", { mode: "number" }).notNull(),
  compressedBytes: bigint("compressed_bytes", { mode: "number" }).notNull(),
  payload: text("payload"),
  // Imported backups are searchable but are never evidence for deleting live rows.
  isImported: boolean("is_imported").notNull().default(false),
  // Relative filename on the configured Windows SMB share. Older archive rows
  // keep a null storageKey and continue to use their database payload.
  storageKey: text("storage_key"),
  // New direct archives are local files; old DB/share archives remain valid.
  localStorageKey: text("local_storage_key"),
  sourceBatchId: text("source_batch_id"),
  shareSyncedAt: timestamp("share_synced_at", { withTimezone: true }),
  periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
  periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
}, (t) => [
  uniqueIndex("flow_archives_source_batch_idx").on(t.sourceBatchId),
  index("flow_archives_local_share_pending_idx").on(t.id)
    .where(sql`${t.storageKey} IS NOT NULL AND ${t.localStorageKey} IS NOT NULL AND ${t.shareSyncedAt} IS NULL`),
  // Only new archive rows awaiting delivery to the share are indexed.
  index("flow_archives_share_pending_idx")
    .on(t.id)
    .where(sql`${t.storageKey} IS NOT NULL AND ${t.payload} IS NOT NULL`),
  index("flow_archives_period_start_idx").on(t.periodStart),
]);

export type FlowArchiveRow = typeof flowArchivesTable.$inferSelect;
export type InsertFlowArchive = typeof flowArchivesTable.$inferInsert;
