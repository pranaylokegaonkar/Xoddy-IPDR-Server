# SSL & Domain on Ubuntu

**API → SSL & Domain** is administrator-only. It uploads an existing PEM leaf
certificate/full chain and its **unencrypted PEM private key**, validates them,
and saves the pair privately. Save never changes Nginx or enables redirects.
Only an explicitly confirmed **Apply HTTPS** activates the saved revision.
**Disable HTTPS** disables this feature's HTTPS virtual host and HTTP redirect,
while retaining the saved certificate and the original HTTP virtual host.

This does not issue/renew certificates, host DNS, register a domain, or change
MikroTik's UDP collector port. It does not reach another server from Replit.
Replit preview can save/validate but cannot activate an external Ubuntu Nginx.
Email is separate work; no email credentials are used by SSL settings.

## Supported deployment boundary

The helper requires Ubuntu, Node.js 20+ at `/usr/bin/node`, Nginx at `/usr/sbin/nginx`,
systemd, sudo/visudo, a dedicated **non-root** API user and one dedicated HTTP
virtual host. It supports a manually reviewed common locations include shared by
the original HTTP server and the generated HTTPS server. Multi-site files,
externally managed HTTPS files or unprepared servers are refused, not replaced.

The updater installs **inactive capability only**:

- `/usr/local/sbin/xoddy-ipdr-tls`: root-owned fixed launcher, no arguments.
- `/usr/local/libexec/xoddy-ipdr-tls.mjs`: root-owned bundled implementation.
- `/etc/sudoers.d/xoddy-ipdr-tls`: only the API service user may invoke that
  exact launcher without arguments or environment overrides.
- `/etc/xoddy-ipdr/tls/`: root-only helper settings and certificate releases.

The API stays unprivileged. The helper accepts bounded JSON on stdin, revalidates
the domain/key/certificate itself, and accepts **no file paths, shell commands,
Nginx directives, upstream addresses or executable names from requests**.
Files from uploads are never placed in the web root or in Git. Nothing calls
Certbot or runs an arbitrary command provided by the browser.

Root ownership and non-writable/non-symlink paths are required. A systemd
`NoNewPrivileges=true` or incompatible sandbox can prevent sudo: the UI will
report activation unavailable. Do not weaken a service sandbox casually; have
the server administrator review how to enable this limited capability.

## One-time explicit Nginx opt-in

Perform during a maintenance window with SSH access retained. Back up the
existing working Nginx configuration first. These instructions require a server
administrator to review their actual virtual host; **do not overwrite it with a
generic example**, and do not run this on a shared multi-site server blindly.

1. Run the normal updater after the code has been explicitly pushed and fetched.
   It builds and installs the helper, but does not opt in or change a virtual host.
   To reinstall just the built helper:

   ```bash
   sudo bash /opt/xoddy-ipdr/deploy/install-xoddy-ipdr-tls.sh
   ```

2. Prepare `/etc/xoddy-ipdr/tls/locations.conf`, owned by root, mode `0600`.
   Move your **existing application's common server directives and location
   blocks** there, preserving frontend root/SPA fallback, `/api` proxy, archive
   upload limits such as `client_max_body_size 64m`, timeouts and forwarding
   headers. Keep `listen`, `server_name`, TLS directives and domain redirects
   **outside** this include. Do not duplicate location blocks.

   The API proxy must overwrite incoming forwarding headers:

   ```nginx
   proxy_set_header Host $http_host;
   proxy_set_header X-Real-IP $remote_addr;
   proxy_set_header X-Forwarded-For $remote_addr;
   proxy_set_header X-Forwarded-Proto $scheme;
   ```

   Nginx should proxy directly to the locally bound API, not an externally
   reachable port or an HTTP virtual host that redirects back to HTTPS. The API
   trusts one proxy hop. Never pass the client's untrusted
   `$http_x_forwarded_proto` through. Cookie security adapts to the trusted
   request protocol: HTTPS cookies are Secure; self-hosted HTTP remains Lax.
   Existing Replit cross-iframe cookie/bearer behavior is preserved.
   Preserve the incoming Host port (`$http_host`, not `$host`) for same-origin
   checks through a localhost SSH tunnel. Set `API_HOST=127.0.0.1` in the Ubuntu
   service environment and restart the API during this maintenance window; do
   not expose its HTTP port publicly. The default bind remains unchanged for
   Replit's managed preview. A public API port could bypass the trusted proxy.

3. In the **one dedicated existing HTTP `server { ... }` block**, retain its
   original `listen` and `server_name` and include these two files:

   ```nginx
   include /etc/xoddy-ipdr/tls/http.inc;
   include /etc/xoddy-ipdr/tls/locations.conf;
   ```

   `http.inc` is initially a comment, so HTTP continues to serve normally.
   Use a real root-owned file under `/etc/nginx/sites-available/` or `conf.d/`,
   not a symlink path, in the next step. A `sites-enabled` symlink to that real
   file may remain as part of normal Nginx operation.

4. Confirm `/etc/nginx/nginx.conf` includes `/etc/nginx/conf.d/*.conf` in its
   `http` block, and that no other service uses the reserved file
   `/etc/nginx/conf.d/xoddy-ipdr-tls.conf`. Existing unrelated TLS sites are not
   changed. Verify the original HTTP host remains the intended host for IP
   access; this feature does not take over another site's default virtual host.

5. Validate and reload the reviewed baseline **before** opting in:

   ```bash
   sudo nginx -t && sudo systemctl reload nginx
   ```

6. Create root-only `/etc/xoddy-ipdr/tls/setup.json` using your **actual** HTTP
   configuration filename (the following is an example, not autodetected):

   ```json
   {"enabled":true,"httpServerFile":"/etc/nginx/sites-available/xoddy-ipdr"}
   ```

   Ownership: `root:root`; mode `0600`. The containing TLS directory must remain
   `0700`. The API service must not own or be able to modify this directory,
   helper executable, setup file, shared include or Nginx configuration.

7. Refresh API → SSL & Domain. It should now report that the local Ubuntu helper
   is ready. No HTTPS virtual host or redirect is activated until confirmation.

The initial generated TLS listener is **IPv4 port 443**. Point the domain's A
record to this server and open TCP 443. Do not publish an AAAA record unless an
administrator has separately provided a working IPv6 HTTPS route. Ensure the
certificate is publicly trusted on your clients and has a complete intermediate
chain. The app checks syntax, validity dates, domain coverage, chain ordering/
issuer signatures and key match; it does not promise browser/public-CA trust,
revocation checks, DNS correctness or automatic renewal.

## Upload, save and apply

- Certificate upload and Paste PEM are allowed over HTTP as well as HTTPS.
  **Warning:** saving over public HTTP sends the private key without encryption;
  someone monitoring the connection could steal it. The UI shows a non-blocking
  warning. Admin authentication, same-origin checks and certificate validation
  still apply. Prefer existing HTTPS or a local SSH tunnel for initial setup:

  ```bash
  ssh -N -L 8088:127.0.0.1:80 YOUR_SSH_USER@YOUR_SERVER
  ```

  Open `http://localhost:8088` locally. Ensure the correct HTTP virtual host
  serves that tunneled request. Do not expose this tunnel publicly.
- Hostname must be concrete, such as `ipdr.example.com`, with no scheme, port,
  path or wildcard. File limits: certificate/full chain **64 KiB**, key **16 KiB**,
  at most 12 certificates, leaf first.
- A wildcard `*.example.com` covers `ipdr.example.com`, not
  `a.ipdr.example.com` or the apex `example.com`. An apex works only if it is
  explicitly covered by an additional certificate SAN.
- Upload both files together or use Paste PEM for both. On later saves, leave both blank to retain the
  saved pair. Changing hostname revalidates the existing pair against the new name.
  The API never returns the private key. It stores the pair under the service's
  private `XODDY_STATE_DIR/ssl-domain` (directory `0700`, file `0600`).
- Saving a new revision does not replace the currently serving root-owned pair.
  Confirm **Apply HTTPS** only once DNS/firewall and SSH recovery are ready.
- Redirect OFF adds HTTPS while preserving HTTP. Redirect ON sends the original
  HTTP virtual host to the fixed HTTPS hostname using **307** (keeps methods,
  avoids permanent browser caching). Noncanonical Host requests reaching the
  managed HTTPS host use **308** to the fixed hostname. Existing other virtual
  hosts are not taken over.
- Apply uses only the saved reviewed revision, tests Nginx, reloads it, then
  verifies a local TLS handshake serves that certificate's SHA-256 fingerprint.
  Original frontend/API locations remain in the common include.
- Enabling a redirect while using the server's IP may interrupt the API response.
  The app does not navigate automatically. Open the displayed HTTPS link and
  check status; a lost response is not proof of success **or** failure.
- Disable HTTPS restores original HTTP access and does not delete saved key
  material or alter other TLS sites. Do not enable HSTS during this bootstrap
  flow; manually configured HSTS/browser state can prevent falling back to HTTP.
- “Configured” means the helper last confirmed an apply and its managed files
  still match; it is not an external continuous availability monitor.

## Rollback and interrupted operations

Before replacing managed configuration, the helper journals the prior managed
HTTP include, HTTPS block and applied status. A failed validation, reload or
certificate probe restores those files, retests and reloads the old configuration.
If rollback itself cannot be confirmed, the pending journal remains and the UI
reports unconfirmed state. Do not repeatedly click Apply or erase pending files.

A crash/power loss can leave `/etc/xoddy-ipdr/tls/operation.lock` or `pending.json`.
Keep SSH access, inspect `sudo nginx -t`, `sudo systemctl status nginx` and
`sudo journalctl -u nginx`, and confirm **no old TLS helper is still running**.
Then use an actual root shell (not the API service account):

```bash
sudo -i
pgrep -af xoddy-ipdr-tls
# Only proceed when there is no old helper still running:
unset SUDO_USER
printf '%s' '{"action":"recover","acknowledgeNoRunningHelper":true}' |
  /usr/local/sbin/xoddy-ipdr-tls
```

Recovery restores the journal snapshot, tests/reloads it and clears the journal
only after confirmation. It never reapplies the failed new configuration.
Service-account sudo calls cannot perform recovery. If recovery fails, restore
the reviewed Nginx backup manually and test it before reload. Never delete
private certificate releases while a managed configuration or recovery snapshot
still references them. Restrict backups of the state and TLS directories because
they contain private keys. Certificates are not automatically pruned or renewed.

## Verification boundary

Automated tests use generated disposable certificates, isolated files and fake
Nginx/reload/probe callbacks. They cover hostname/certificate/key validation,
authorization, transport protection, persistence/redaction, explicit confirmation,
concurrent operations, failed apply/rollback and interrupted recovery. They do not
change this project's host Nginx or the user's Ubuntu server. Real DNS/firewall,
Nginx opt-in and end-to-end public HTTPS need operator verification on that server.
