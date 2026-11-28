import { randomUUID } from "node:crypto";
import type { EmailSettingsInput, EmailTestResult, EmailQueueStatus } from "@workspace/api-zod";
import {
  createEmailStore, emailStore, emailAddress, emailSendingPaused, safeEmailConfig, validateEmailSettings,
  EmailInputError, EmailBusyError, EmailCooldownError,
} from "./email-settings";
import { emailQueue, type EmailQueue } from "./email-queue";
import { sendSmtpEmail, classifySmtpError, type EmailSender } from "./email-smtp";

export function createEmailService(
  store = emailStore, queue: EmailQueue = emailQueue, sender: EmailSender = sendSmtpEmail,
  paused = emailSendingPaused,
) {
  let busy = false;
  const exclusive = async <T>(work: () => Promise<T>) => {
    if (busy) throw new EmailBusyError("Another email operation is running.");
    busy = true;
    try { return await work(); } finally { busy = false; }
  };
  const status = async () => {
    const config = await store.read();
    let result: EmailQueueStatus | null = null, queueError: string | null = null;
    try { result = await queue.status(); } catch { queueError = "Email delivery status is unavailable. Check database availability and apply the email schema with the normal Ubuntu updater."; }
    return { configured: !!config, config: config ? safeEmailConfig(config) : null,
      queue: result, queueError, lastTest: await store.readTest(), sendingPaused: paused() };
  };
  return {
    store, status,
    save: (input: EmailSettingsInput) => exclusive(async () => {
      const config = validateEmailSettings(input, await store.read());
      await store.save(config);
      // Sending is not part of Save. Older pending revisions are cancelled by
      // worker/maintenance; an SMTP submission already in flight cannot be recalled.
      return status();
    }),
    test: (recipientInput: string, revision: string) => exclusive(async () => {
      if (paused()) throw new EmailInputError("Email sending is paused on this instance. Settings can be saved, but no test or alert email is sent.");
      const recipient = emailAddress(recipientInput);
      const config = await store.read();
      if (!config || config.revision !== revision) throw new EmailBusyError("Saved SMTP settings changed. Refresh and review them before sending.");
      const previous = await store.readTest();
      if (previous && Date.now() - Date.parse(previous.checkedAt) < 60_000) throw new EmailCooldownError("Wait 60 seconds between test email attempts.");
      // Persist cooldown before networking, so restart is not a blind resend.
      await store.saveTest({ state: "unknown", checkedAt: new Date().toISOString(),
        message: "A test email was started. Until its result is recorded, delivery is unconfirmed; do not assume it is safe to resend." });
      let result: EmailTestResult;
      try {
        await sender(config, { recipient, subject: "Xoddy IPDR SMTP test",
          text: "This test email was explicitly requested from API → Email. SMTP acceptance does not guarantee inbox delivery. No flow data or credentials are included.",
          messageId: `<xoddy-test-${randomUUID()}@localhost>` });
        result = { state: "accepted", message: "SMTP accepted the test email. This does not guarantee inbox delivery; check the recipient's inbox and spam folder.", checkedAt: new Date().toISOString() };
      } catch (error) {
        const failure = classifySmtpError(error);
        result = { state: failure.kind === "unknown" ? "unknown" : "failed",
          message: failure.kind === "retry" ? `${failure.message.replace("A bounded retry is scheduled.", "")} No automatic retry is made for test emails.` : failure.message,
          checkedAt: new Date().toISOString() };
      }
      await store.saveTest(result);
      return result;
    }),
  };
}
export const emailService = createEmailService();
