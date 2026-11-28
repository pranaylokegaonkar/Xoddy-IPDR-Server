import { emailStore } from "./email-settings";
import { emailQueue, type SystemNotificationInput } from "./email-queue";
import { logger } from "./logger";

/** All newly generated in-app system alerts should use this entrypoint. */
export async function createSystemNotification(input: SystemNotificationInput) {
  let config = null;
  try { config = await emailStore.read(); }
  catch { logger.warn("Email settings unavailable; generating in-app notification without email."); }
  const result = await emailQueue.persistNotification(input, config ? {
    revision: config.revision, alertsEnabled: config.alertsEnabled, alertRecipients: config.alertRecipients,
  } : null);
  if (result.emailError) logger.warn(result.emailError);
  return result;
}
