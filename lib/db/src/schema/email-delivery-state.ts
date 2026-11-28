import { pgTable, integer, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";

export const emailDeliveryStateTable = pgTable("email_delivery_state", {
  id: integer("id").primaryKey(),
  dropped: integer("dropped").notNull().default(0),
  lastError: text("last_error"),
  lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
export const insertEmailDeliveryStateSchema = createInsertSchema(emailDeliveryStateTable);
export type EmailDeliveryState = typeof emailDeliveryStateTable.$inferSelect;
