import { pgTable, text, integer, timestamp } from "drizzle-orm/pg-core";

// One short-lived receipt per archive part, not per flow. Kept until its exact
// staged sources and manifest are removed, including across process restarts.
// No FK: deleting an archive must not erase proof it was previously committed.
export const directArchiveReceiptsTable = pgTable("direct_archive_receipts", {
  id: text("id").primaryKey(),
  archiveId: integer("archive_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
