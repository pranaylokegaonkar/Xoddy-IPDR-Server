# Email settings and system alerts

Administrators use **API → Email**. This configures outbound SMTP only: it does
not create a mailbox, host a mail server, edit DNS or sign in with Google.
Saving settings does **not** send a test message. Alert emailing starts **off**.
No real provider emails were sent while developing this feature.

## Set up a sender

1. Install the feature with the normal Ubuntu updater. It applies the two
   additive email tables through the existing schema-push step; do not manually
   clear notifications or flow records.
2. Open the admin page over HTTPS. If HTTPS is not yet active, use a local SSH
   tunnel, for example `ssh -L 8081:127.0.0.1:80 user@your-server`, then open
   `http://localhost:8081`. Never submit an SMTP password over public HTTP.
   Keep the backend bound to loopback behind Nginx (`API_HOST=127.0.0.1`) and
   do not expose its internal API port to the Internet. Nginx must overwrite
   forwarded protocol and client-address headers, as in the SSL/domain setup.
3. Choose a provider:
   - **Gmail / Google Workspace:** `smtp.gmail.com`, port **587 STARTTLS** or
     **465 implicit TLS**. Enter the full Google account address as username.
     Use an app password where the account is eligible. Eligibility depends on
     two-step verification and account/Workspace administrator policy; ordinary
     account passwords may be rejected. See Google's
     [app-password guidance](https://support.google.com/accounts/answer/185833).
     Google OAuth is not implemented.
   - **Custom SMTP:** use the hostname/IP, port and TLS mode supplied by the
     mail provider or your own mail administrator. Authentication is optional
     only for a deliberately configured trusted relay. Do not create an open
     relay. IPv4 and IPv6 targets are supported.
4. Enter an allowed sender address, optional sender display name and up to
   **20** plain alert recipient addresses. A sender address must be permitted
   by the provider. For your own domain, arrange SPF/DKIM/DMARC with that
   provider; adding a sender here does not configure DNS or a mailbox.
5. Save. Passwords are write-only: a blank field keeps the existing password
   for the same SMTP host and username. Explicit **Remove stored password**
   clears it. Changing host or username requires a new password or explicit
   removal to prevent accidentally disclosing old credentials to a new target.
6. Choose a test recipient, click **Send test email**, review the confirmation,
   then confirm. Only this explicit action sends the test. Tests are limited to
   one attempt per 60 seconds and are never automatically retried.
7. After checking the recipient's inbox/spam folder, enable alert emails and
   confirm/save if desired. SMTP acceptance is not proof of inbox delivery.

Only TLS-protected SMTP is supported. STARTTLS is mandatory when selected;
the connection cannot silently downgrade to plaintext. Server certificates
are verified, with TLS 1.2 or newer. There is no certificate-bypass setting.

## Alerts, queue and failures

- Only **newly created in-app system notifications** are considered. Existing
  notifications are not backfilled. The currently implemented notification
  rule is an enabled NAS that has previously been seen but stops generating
  records for over an hour. Email does not add new alarm rules.
- Notification creation and recipient-specific outbox entries share a database
  transaction. A savepoint preserves the in-app notification if optional email
  queueing fails. Flow collection and archive work never wait on SMTP.
- The queue has at most **1,000 outstanding recipient deliveries**. Overflow
  skips email only, preserves the in-app alert, and records a visible dropped
  count. Closed delivery receipts are kept for at most seven days, capped at
  approximately the latest 1,000 (pruned each maintenance cycle).
- A single worker processes at most five messages per poll, with one SMTP
  submission at a time. An explicitly requested test may use one additional
  connection. Connection/greeting/socket timeouts and an absolute 30-second
  abort bound network operations.
- Definite transient rejections are retried with backoff: 1 minute, 5 minutes,
  15 minutes, then 1 hour; at most five attempts. Permanent rejections fail
  without retry. Unsent queued alerts expire after 24 hours.
- Each new notification/recipient pair has a unique receipt and stable
  Message-ID. SMTP cannot guarantee exactly-once inbox delivery. If the server
  may have accepted a message before a timeout/crash, status becomes
  **unknown**, not success or a blind retry. Abandoned `sending` receipts become
  unknown after two minutes. Check the recipient/provider before resending.
- Editing/saving SMTP settings creates a new revision and cancels older queued
  messages when the worker next checks them. Disabling alerts also cancels
  pending messages. A message already being submitted cannot be recalled.
- The admin page shows recent delivery states, last SMTP acceptance, safe
  errors and dropped count. A failed database-status query is shown as
  unavailable, never as a false zero. SMTP failure does not create another
  notification/email, preventing recursive alerts.
- Email contains a bounded system-alert title, severity and timestamp, plus an
  instruction to open Notifications. It does not include flow payloads,
  attachments, private keys, SMTP passwords or raw provider error responses.

## Ubuntu storage and runtime controls

Settings live under `XODDY_STATE_DIR/email/`, or
`/var/lib/xoddy-ipdr/email/` by default in production. The unprivileged
application user owns the directory (**0700**) and settings/last-test files
(**0600**). Atomic writes prevent partially saved credentials. The SMTP
password is not encrypted with a second application key: it is protected by
local OS permissions, is never returned to the browser, and must be treated
as a secret in server backups and access-control policy. These files are not
part of Git or web-served assets. No root TLS helper is needed for SMTP.

The queue and safe delivery receipts are stored in PostgreSQL; credentials are
not. Schema, runtime state and database must belong to the same installation.
Run one application service per runtime-state directory. A restart preserves
pending deliveries and test cooldown; it does not trigger historical backfill.

- Development/preview sending is paused by default, even if settings are saved.
  The page displays this explicitly. An operator may deliberately opt in with
  `XODDY_EMAIL_ALLOW_PREVIEW=true`; do not do this for automated tests.
- `XODDY_EMAIL_PAUSED=true` is an emergency outbound-mail pause in any
  environment. This stops SMTP network calls but does not delete settings or
  disable in-app notifications. Already submitted mail cannot be recalled.
- Production sending needs valid saved settings and the explicit alert switch,
  or a confirmed test action. Merely upgrading or saving disabled settings
  never sends a message.

## Verification without external email

From the repository root:

```sh
node node_modules/.pnpm/tsx@4.21.0/node_modules/tsx/dist/cli.mjs \
  --test artifacts/api-server/src/lib/email.test.ts
RUN_DB_INTEGRATION=1 node node_modules/.pnpm/tsx@4.21.0/node_modules/tsx/dist/cli.mjs \
  --test artifacts/api-server/src/lib/email-queue.integration.test.ts
```

The first suite injects a fake transport; it does not connect to a provider.
The integration suite creates an empty, uniquely named disposable schema in
the development database, copies **table definitions only**, and removes that
schema afterwards. It never reads or deletes application flow records or
existing application notifications. Do not run development tests against a
production database.
