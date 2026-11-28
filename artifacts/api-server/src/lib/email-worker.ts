import { emailStore, emailSendingPaused, type createEmailStore } from "./email-settings";
import { emailQueue, type EmailQueue } from "./email-queue";
import { sendSmtpEmail, classifySmtpError, type EmailSender } from "./email-smtp";
import { logger } from "./logger";

export function createEmailWorker(
  store: ReturnType<typeof createEmailStore> = emailStore, queue: EmailQueue = emailQueue,
  sender: EmailSender = sendSmtpEmail, paused = emailSendingPaused,
) {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      const config = await store.read();
      if (!config) return;
      // Pausing prevents network calls, not expiry/recovery/cancellation housekeeping.
      await queue.maintain(config.revision, config.alertsEnabled);
      if (paused() || !config.alertsEnabled) return;
      // At most one SMTP connection per worker and at most five jobs per poll.
      for (let n = 0; n < 5; n++) {
        const current = await store.read();
        if (paused() || !current?.alertsEnabled || current.revision !== config.revision) break;
        const job = await queue.claim(config.revision);
        if (!job) break;
        try {
          await sender(current, { recipient: job.recipient, subject: job.subject, text: job.body,
            messageId: `<xoddy-alert-${job.id}@localhost>` });
        } catch (error) {
          await queue.finish(job, classifySmtpError(error));
          continue;
        }
        // If this database write fails after SMTP acceptance, leave 'sending':
        // restart recovery marks it UNKNOWN, never automatically resends it.
        await queue.finish(job);
      }
    } finally { running = false; }
  };
}
let started = false;
export function startEmailWorker() {
  if (started) return;
  started = true;
  const run = createEmailWorker();
  let lastLogged = 0;
  const poll = () => void run().catch(() => {
    if (Date.now() - lastLogged > 60_000) {
      logger.warn("Email worker unavailable. Check API → Email; in-app alerts and flow collection continue.");
      lastLogged = Date.now();
    }
  });
  setTimeout(poll, 5000).unref();
  setInterval(poll, 10000).unref();
}
