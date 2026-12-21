import path from "node:path";
import { mkdir, open, readFile, rename, rm, lstat, chmod } from "node:fs/promises";
import { isIP } from "node:net";
import { randomUUID } from "node:crypto";
import { domainToASCII } from "node:url";
import type { EmailSettingsInput, EmailSettingsConfig, EmailTestResult } from "@workspace/api-zod";
import { runtimeStateRoot } from "./runtime-state";
import { syncDirectory } from "./local-archive-files";

export class EmailInputError extends Error {}
export class EmailBusyError extends Error {}
export class EmailCooldownError extends Error {}
export interface StoredEmailConfig extends Omit<EmailSettingsConfig, "hasPassword"> { password: string; }

export function emailAddress(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length > 254 || /[\r\n\0]/.test(trimmed)) throw new EmailInputError("Enter one valid email address, without display names or headers.");
  const [local, domain, extra] = trimmed.split("@");
  const host = domain ? domainToASCII(domain.toLowerCase()) : "";
  if (!local || local.length > 64 || extra !== undefined || local.startsWith(".") || local.endsWith(".") ||
      local.includes("..") || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local) ||
      !host.includes(".") || !host.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) {
    throw new EmailInputError("Enter one valid email address, without display names or headers.");
  }
  return `${local}@${host}`;
}
export function smtpHost(value: string): string {
  const raw = value.trim().toLowerCase();
  if (/[\/\\@?#\s\x00-\x1f\x7f]/.test(raw)) throw new EmailInputError("Enter an SMTP hostname or IP, not a URL or path.");
  const host = isIP(raw) ? raw : domainToASCII(raw);
  if (!host || host.length > 253 || /[\/\\@?#\s]/.test(host) ||
      (!isIP(host) && !host.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)))) {
    throw new EmailInputError("Enter an SMTP hostname or IP, not a URL or path.");
  }
  return host;
}
export function validateEmailSettings(input: EmailSettingsInput, old: StoredEmailConfig | null): StoredEmailConfig {
  if (!["gmail", "custom"].includes(input.provider) || !["tls", "starttls"].includes(input.security) ||
      !Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    throw new EmailInputError("Select Gmail or custom SMTP, a valid port, and implicit TLS or STARTTLS.");
  }
  const host = smtpHost(input.host);
  if (input.provider === "gmail" && (host !== "smtp.gmail.com" ||
      !((input.port === 465 && input.security === "tls") || (input.port === 587 && input.security === "starttls")))) {
    throw new EmailInputError("Gmail uses smtp.gmail.com with port 465/TLS or 587/STARTTLS.");
  }
  if (/[\r\n\0]/.test(input.username + input.fromName + (input.password ?? ""))) {
    throw new EmailInputError("SMTP identity and credentials cannot contain control characters.");
  }
  if (input.removePassword && input.password) throw new EmailInputError("Choose either a new password or Remove stored password, not both.");
  const password = input.removePassword ? "" : (input.password || old?.password || "");
  const username = input.username.trim();
  if (old?.password && (old.host !== host || old.username !== username) && !input.password && !input.removePassword) {
    throw new EmailInputError("Changing SMTP host or username requires a new password or explicit removal. Blank retains the password only for the unchanged SMTP identity.");
  }
  const recipients = [...new Map(input.alertRecipients.map(value => {
    const address = emailAddress(value);
    return [address.toLowerCase(), address];
  })).values()];
  if (recipients.length > 20) throw new EmailInputError("Use at most 20 alert recipients.");
  if (input.alertsEnabled && (!recipients.length || (username && !password))) {
    throw new EmailInputError("Enabled alerts require recipients and a password when SMTP authentication is configured.");
  }
  if (input.provider === "gmail" && !username) throw new EmailInputError("Gmail requires your full account email as the SMTP username.");
  return {
    provider: input.provider, host, port: input.port, security: input.security, username, password,
    fromEmail: emailAddress(input.fromEmail), fromName: input.fromName.trim(), alertRecipients: recipients,
    alertsEnabled: input.alertsEnabled, revision: randomUUID(), savedAt: new Date().toISOString(),
  };
}
export function safeEmailConfig(config: StoredEmailConfig): EmailSettingsConfig {
  return { provider: config.provider, host: config.host, port: config.port, security: config.security,
    username: config.username, fromEmail: config.fromEmail, fromName: config.fromName,
    alertRecipients: config.alertRecipients, alertsEnabled: config.alertsEnabled,
    hasPassword: !!config.password, revision: config.revision, savedAt: config.savedAt };
}
export function emailSendingPaused() {
  if (process.env.XODDY_EMAIL_PAUSED === "true") return true;
  if (process.env.NODE_ENV === "production") return false;
  if (process.env.XODDY_EMAIL_ALLOW_PREVIEW === "true") return false;
  const until = Number(process.env.XODDY_EMAIL_ALLOW_PREVIEW_UNTIL);
  if (Number.isFinite(until) && Date.now() < until) return false;
  return true;
}

export function createEmailStore(directory = path.join(runtimeStateRoot(), "email")) {
  const file = path.join(directory, "settings.json"), testFile = path.join(directory, "last-test.json");
  const read = async <T>(target: string): Promise<T | null> => {
    try {
      const info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 32768 || (info.mode & 0o077)) throw new Error();
      return JSON.parse(await readFile(target, "utf8")) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new EmailInputError("Email settings cannot be read safely. Check private state storage and permissions.");
    }
  };
  const write = async (target: string, value: unknown) => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new EmailInputError("Email storage must be a private local directory.");
    await chmod(directory, 0o700);
    const temporary = path.join(directory, `.${randomUUID()}.tmp`);
    try {
      const handle = await open(temporary, "wx", 0o600);
      try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); } finally { await handle.close(); }
      await rename(temporary, target); await syncDirectory(directory);
    } finally { await rm(temporary, { force: true }); }
  };
  return {
    read: () => read<StoredEmailConfig>(file),
    save: (input: StoredEmailConfig) => write(file, input),
    readTest: () => read<EmailTestResult>(testFile),
    saveTest: (result: EmailTestResult) => write(testFile, result),
  };
}
export const emailStore = createEmailStore();
