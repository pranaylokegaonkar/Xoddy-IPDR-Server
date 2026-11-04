import { pgTable, text, timestamp, index } from "drizzle-orm/pg-core";

// Commit this receipt in the SAME transaction as the flow inserts. A staged
// packet replayed after a process crash must never create duplicate flows.
export const collectorReceiptsTable = pgTable("collector_receipts", {
  id: text("id").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("collector_receipts_created_idx").on(table.createdAt)]);
