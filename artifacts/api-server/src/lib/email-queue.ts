import { randomUUID } from "node:crypto";
import { pool } from "@workspace/db";
import type { Pool, PoolClient } from "pg";
import type { EmailQueueStatus } from "@workspace/api-zod";
import type { StoredEmailConfig } from "./email-settings";
import type { EmailFailureKind } from "./email-smtp";

export const EMAIL_QUEUE_LIMIT = 1000;
export const EMAIL_HISTORY_LIMIT = 1000;
export interface SystemNotificationInput {
  type: string; severity: string; title: string; message: string; nasId?: number | null;
}
export interface QueuedEmail {
  id: string; recipient: string; config_revision: string; subject: string; body: string;
  attempts: number; created_at: Date;
}
type MailScope = Pick<StoredEmailConfig, "revision" | "alertsEnabled" | "alertRecipients">;
const cleanTitle = (value: string) => value.replace(/[\r\n\0]/g, " ").slice(0, 200);
const iso = (date: Date | string | null) => date ? new Date(date).toISOString() : null;

export function createEmailQueue(database: Pick<Pool, "connect" | "query"> = pool) {
  const transaction = async <T>(work: (client: PoolClient) => Promise<T>): Promise<T> => {
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL statement_timeout = '5s'");
      await client.query("SET LOCAL lock_timeout = '2s'");
      const value = await work(client);
      await client.query("COMMIT");
      return value;
    } catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; }
    finally { client.release(); }
  };
  const recordError = async (client: PoolClient, error: string, dropped = 0) => {
    await client.query(`INSERT INTO email_delivery_state(id,dropped,last_error) VALUES(1,$1,$2)
      ON CONFLICT(id) DO UPDATE SET dropped=email_delivery_state.dropped+$1,last_error=$2,updated_at=now()`, [dropped, error]);
  };
  const trim = async (client: PoolClient) => {
    await client.query(`DELETE FROM email_deliveries WHERE state NOT IN ('pending','sending') AND
      (created_at < now()-interval '7 days' OR id IN (
        SELECT id FROM email_deliveries WHERE state NOT IN ('pending','sending')
        ORDER BY created_at DESC OFFSET $1))`, [EMAIL_HISTORY_LIMIT]);
  };
  return {
    // Notification and outbox commit together. A savepoint preserves the in-app
    // notification even if the optional email tables are missing/unavailable.
    persistNotification: (notification: SystemNotificationInput, scope: MailScope | null) => transaction(async client => {
      const result = await client.query<{ id: number; created_at: Date }>(
        `INSERT INTO notifications(type,severity,title,message,nas_id) VALUES($1,$2,$3,$4,$5) RETURNING id,created_at`,
        [notification.type, notification.severity, notification.title, notification.message, notification.nasId ?? null],
      );
      const created = result.rows[0]!;
      let emailError: string | null = null;
      if (scope?.alertsEnabled && scope.alertRecipients.length) {
        await client.query("SAVEPOINT email_outbox");
        try {
          await client.query("SELECT pg_advisory_xact_lock(78002341)");
          await trim(client);
          const count = await client.query<{ count: string }>("SELECT count(*) FROM email_deliveries WHERE state IN ('pending','sending')");
          const room = Math.max(0, EMAIL_QUEUE_LIMIT - Number(count.rows[0]!.count));
          const recipients = scope.alertRecipients.slice(0, room);
          for (const recipient of recipients) {
            await client.query(`INSERT INTO email_deliveries
              (id,notification_id,recipient,config_revision,subject,body)
              VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(notification_id,recipient) DO NOTHING`,
            [randomUUID(), created.id, recipient, scope.revision,
              `[Xoddy IPDR] ${cleanTitle(notification.title)}`,
              `Xoddy IPDR system alert\n\n${cleanTitle(notification.title)}\nSeverity: ${cleanTitle(notification.severity)}\nTime: ${created.created_at.toISOString()}\n\nOpen Notifications in your IPDR console for details.\nThis email contains no flow records or credentials.`]);
          }
          const dropped = scope.alertRecipients.length - recipients.length;
          if (dropped) {
            emailError = "Alert email queue is full. New email deliveries were skipped; in-app notifications are preserved.";
            await recordError(client, emailError, dropped);
          }
          await client.query("RELEASE SAVEPOINT email_outbox");
        } catch {
          await client.query("ROLLBACK TO SAVEPOINT email_outbox");
          emailError = "Alert email could not be queued. In-app notification was preserved. Check email database schema and availability.";
          // Preserve a safe dropped/error receipt when the small state table is
          // still available. If it too is unavailable, never sacrifice the alert.
          try { await recordError(client, emailError, scope.alertRecipients.length); }
          catch { await client.query("ROLLBACK TO SAVEPOINT email_outbox"); }
          await client.query("RELEASE SAVEPOINT email_outbox");
        }
      }
      return { ...created, emailError };
    }),
    maintain: (revision: string | null, enabled: boolean) => transaction(async client => {
      const interrupted = await client.query(`UPDATE email_deliveries SET state='unknown',last_error=$1,updated_at=now()
        WHERE state='sending' AND updated_at < now()-interval '2 minutes'`,
      ["Service stopped during SMTP sending; delivery is unknown and will not be automatically resent."]);
      if (interrupted.rowCount) await recordError(client, "Interrupted SMTP sending has an unknown outcome. These emails will not be automatically resent.");
      await client.query(`UPDATE email_deliveries SET state='cancelled',last_error=$1,updated_at=now()
        WHERE state='pending' AND ($2::boolean=false OR config_revision<>$3)`,
      ["Cancelled because alerts were disabled or saved SMTP settings changed.", enabled, revision ?? ""]);
      const expired = await client.query(`UPDATE email_deliveries SET state='failed',last_error=$1,updated_at=now()
        WHERE state='pending' AND created_at < now()-interval '24 hours'`,
      ["Alert expired after 24 hours without confirmed SMTP acceptance."]);
      if (expired.rowCount) await recordError(client, "Alert email expired after 24 hours without confirmed SMTP acceptance.");
      await trim(client);
    }),
    claim: (revision: string) => transaction<QueuedEmail | null>(async client => {
      const result = await client.query<QueuedEmail>(`UPDATE email_deliveries
        SET state='sending',attempts=attempts+1,updated_at=now()
        WHERE id=(SELECT id FROM email_deliveries WHERE state='pending' AND config_revision=$1
          AND next_attempt_at<=now() ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING id,recipient,config_revision,subject,body,attempts,created_at`, [revision]);
      return result.rows[0] ?? null;
    }),
    finish: (job: QueuedEmail, failure?: { kind: EmailFailureKind; message: string }) => transaction(async client => {
      const delaySeconds = [60, 300, 900, 3600][Math.min(job.attempts - 1, 3)]!;
      const state = !failure ? "sent" :
        failure.kind === "retry" && job.attempts < 5 ? "pending" :
          failure.kind === "unknown" ? "unknown" : "failed";
      await client.query(`UPDATE email_deliveries SET state=$2,last_error=$3,
        next_attempt_at=now()+($4::integer*interval '1 second'),updated_at=now() WHERE id=$1 AND state='sending'`,
      [job.id, state, failure?.message ?? null, delaySeconds]);
      if (failure) await recordError(client, failure.message);
      else await client.query(`INSERT INTO email_delivery_state(id,last_sent_at) VALUES(1,now())
        ON CONFLICT(id) DO UPDATE SET last_sent_at=now(),updated_at=now()`);
    }),
    noteError: (message: string) => transaction(client => recordError(client, message)),
    status: () => transaction(async (client): Promise<EmailQueueStatus> => {
      const counts = await client.query<{ state: string; count: string }>("SELECT state,count(*) FROM email_deliveries GROUP BY state");
      const state = await client.query<{ dropped: number; last_error: string | null; last_sent_at: Date | null }>(
        "SELECT dropped,last_error,last_sent_at FROM email_delivery_state WHERE id=1",
      );
      const recent = await client.query<{ id: string; recipient: string; state: string; attempts: number; created_at: Date; last_error: string | null }>(
        "SELECT id,recipient,state,attempts,created_at,last_error FROM email_deliveries ORDER BY created_at DESC,id DESC LIMIT 20",
      );
      const get = (key: string) => Number(counts.rows.find(row => row.state === key)?.count ?? 0);
      return {
        pending: get("pending"), sending: get("sending"), sent: get("sent"), failed: get("failed"), unknown: get("unknown"), cancelled: get("cancelled"),
        dropped: state.rows[0]?.dropped ?? 0, lastSentAt: iso(state.rows[0]?.last_sent_at ?? null),
        lastFailure: state.rows[0]?.last_error ?? null,
        recent: recent.rows.map(row => ({ id: row.id, recipient: row.recipient, state: row.state, attempts: row.attempts,
          createdAt: iso(row.created_at)!, lastError: row.last_error })),
      };
    }),
  };
}
export const emailQueue = createEmailQueue();
export type EmailQueue = ReturnType<typeof createEmailQueue>;
