import { pgTable, text, integer, timestamp, uniqueIndex, index } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";

// No FK: an in-app notification being removed must not erase delivery receipts.
export const emailDeliveriesTable = pgTable("email_deliveries", {
  id: text("id").primaryKey(),
  notificationId: integer("notification_id").notNull(),
  recipient: text("recipient").notNull(),
  configRevision: text("config_revision").notNull(),
  subject: text("subject").notNull(),
  body: text("body").notNull(),
  state: text("state").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  lastError: text("last_error"),
}, table => [
  uniqueIndex("email_delivery_notification_recipient_idx").on(table.notificationId, table.recipient),
  index("email_delivery_due_idx").on(table.state, table.nextAttemptAt),
]);
export const insertEmailDeliverySchema = createInsertSchema(emailDeliveriesTable);
export type EmailDeliveryRow = typeof emailDeliveriesTable.$inferSelect;
export type InsertEmailDelivery = typeof emailDeliveriesTable.$inferInsert;
