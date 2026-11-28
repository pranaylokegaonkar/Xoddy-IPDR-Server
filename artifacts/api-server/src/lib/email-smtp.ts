import { createTransport, type SMTPTransportOptions, type SendMailOptions } from "nodemailer";
import { isIP } from "node:net";
import type { StoredEmailConfig } from "./email-settings";

export type EmailFailureKind = "retry" | "failed" | "unknown";
export class EmailSendFailure extends Error {
  constructor(public kind: EmailFailureKind, message: string) { super(message); }
}
export interface OutgoingEmail { recipient: string; subject: string; text: string; messageId: string; }
export function classifySmtpError(error: unknown): EmailSendFailure {
  if (error instanceof EmailSendFailure) return error;
  const value = error as { code?: string; responseCode?: number; command?: string };
  if (value.responseCode && value.responseCode >= 400 && value.responseCode < 500) {
    return new EmailSendFailure("retry", "SMTP temporarily rejected the message. A bounded retry is scheduled.");
  }
  if (value.code === "EAUTH" || value.command === "AUTH") return new EmailSendFailure("failed", "SMTP authentication failed. Check username, app-password eligibility and provider policy.");
  if (value.responseCode && value.responseCode >= 500) return new EmailSendFailure("failed", "SMTP rejected the sender, recipient or message. Check provider policy and permitted sender addresses.");
  if (["EDNS", "ENOTFOUND", "ECONNREFUSED", "EAI_AGAIN"].includes(value.code ?? "")) {
    return new EmailSendFailure("retry", "SMTP server could not be reached. Check hostname, port, DNS and firewall.");
  }
  if (["ETLS", "ESOCKET"].includes(value.code ?? "") && /^(CONN|STARTTLS)$/.test(value.command ?? "")) {
    return new EmailSendFailure("failed", "SMTP TLS connection failed. Check the port, TLS mode and server certificate.");
  }
  if (/^(CONN|EHLO|HELO|STARTTLS|MAIL FROM|RCPT TO)$/.test(value.command ?? "")) {
    return new EmailSendFailure("retry", "SMTP connection failed before message submission. Check connectivity and TLS settings.");
  }
  // The server may have accepted DATA before a connection loss, timeout or crash.
  return new EmailSendFailure("unknown", "SMTP delivery outcome is unknown. It will not be automatically resent; check the recipient/provider before sending again.");
}

export type EmailSender = (config: StoredEmailConfig, mail: OutgoingEmail) => Promise<void>;
type SmtpTransport = {
  sendMail: (mail: SendMailOptions) => Promise<{ accepted?: string[] }>;
  close: () => void;
};
export function createSmtpSender(factory: (options: SMTPTransportOptions) => SmtpTransport = createTransport): EmailSender {
  return async (config, mail) => {
  if (config.username && !config.password) throw new EmailSendFailure("failed", "A stored SMTP password is required for this username.");
  const transport = factory({
    host: config.host, port: config.port, secure: config.security === "tls",
    requireTLS: config.security === "starttls", ignoreTLS: false,
    ...(config.username ? { auth: { user: config.username, pass: config.password } } : {}),
    tls: { rejectUnauthorized: true, minVersion: "TLSv1.2", ...(isIP(config.host) ? {} : { servername: config.host }) },
    connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 10000,
    dnsTimeout: 5000, logger: false, debug: false, disableFileAccess: true, disableUrlAccess: true,
  });
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 30_000);
  try {
    const info = await transport.sendMail({
      from: { name: config.fromName, address: config.fromEmail }, to: mail.recipient,
      subject: mail.subject, text: mail.text, messageId: mail.messageId,
      signal: abort.signal, disableFileAccess: true, disableUrlAccess: true,
    });
    if (!info.accepted?.some(address => String(address).toLowerCase() === mail.recipient.toLowerCase())) {
      throw new EmailSendFailure("failed", "SMTP did not accept the recipient.");
    }
  } catch (error) { throw classifySmtpError(error); }
  finally { clearTimeout(timer); transport.close(); }
  };
}
export const sendSmtpEmail = createSmtpSender();
