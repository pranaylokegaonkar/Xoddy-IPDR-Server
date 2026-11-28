# Replit → GitHub → Ubuntu update

## Email and system alerts

See [Email settings and system alerts](EMAIL.md) for Gmail/custom SMTP setup,
private credential storage, explicit test sends, bounded delivery retries and
development sending controls. Saving settings sends no test email; alerts
default to off.

## SSL and Domain settings

Administrators can open **API → SSL & Domain** to validate and save an existing
normal/wildcard PEM certificate, configure a concrete hostname and explicitly
apply HTTPS or domain redirects. Saving never activates a redirect. The Ubuntu
helper is inactive until a root administrator completes the safe one-time Nginx
opt-in in [SSL-DOMAIN.md](SSL-DOMAIN.md). Replit preview does not modify Ubuntu.
Private-key uploads require HTTPS or a localhost SSH tunnel; never upload a key
over public HTTP. See that guide for permissions, DNS, rollback and recovery.

## Dashboard performance and post-deletion maintenance

Administrators can use **Total Current Data Size → Reclaim Empty Table Space**.
The button requires confirmation and calls an admin-only endpoint. It takes an
immediate exclusive lock, checks for any records, and only truncates the already
empty table inside that transaction. If live rows or active table users exist,
cleanup is refused. The operation keeps the serial sequence, uses no CASCADE,
preserves archives/settings/users, and does not discard queued collector files.
Incoming inserts may briefly wait; operations have a five-second statement
deadline and a two-second connection-acquisition deadline. No automatic retry or
scheduled cleanup is enabled. An uncertain response requires checking the
refreshed storage figure before retrying. Physical allocation can remain above
zero due to table/index structures.

The dashboard summary reads NAS devices and unread alerts only. Rolling 24-hour
flow statistics and the oldest retained flow have their own request. They use the
existing `flow_records_start_idx`, a separate two-connection read-only pool,
a 2-second connection-acquisition deadline and 5-second per-statement deadline.
Simultaneous viewers share an in-flight flow request. Failures show **Unavailable**
with Retry, never a fabricated zero. No unbounded retained-row count, byte sum,
archive count or newest-end-time sort is performed on dashboard load.
The former “total retained” subtitle was removed rather than replaced with an
unlabelled estimate. Storage sizes load independently of flow-row queries.

After a bulk deletion, allocated table and index space may remain large while the
logical row count is zero. Normal PostgreSQL autovacuum reclaims dead rows for
reuse and updates planner statistics. Do not automatically run maintenance on
every page load, deletion, startup or update.

On Ubuntu, first confirm the database name matches the service's configured
database; the example below uses the existing `xoddy_ipdr` database. These
statistics are estimates, **not proof of remaining records or deletion success**:

```bash
cd /tmp
sudo -u postgres psql -d xoddy_ipdr -P pager=off -c "
SELECT relname, n_live_tup, n_dead_tup, last_autovacuum, last_autoanalyze
FROM pg_stat_user_tables WHERE relname='flow_records';"
```

If needed, a database administrator can run ordinary maintenance in a quieter
period, after active deletion/archive work has finished:

```bash
sudo -u postgres psql -v ON_ERROR_STOP=1 -d xoddy_ipdr <<'SQL'
SET lock_timeout = '2s';
SET statement_timeout = '5min';
VACUUM (ANALYZE) public.flow_records;
SQL
```

This is an explicit **manual** maintenance operation. It may add disk I/O and may
time out on a large table; inspect the outcome instead of repeatedly retrying.
Ordinary VACUUM permits normal reads/writes, but usually does not return all
allocated space to the operating system. Do **not** substitute `VACUUM FULL`,
`TRUNCATE` or `REINDEX` without a separate maintenance plan and approval.
No live-server maintenance is performed by these dashboard changes.

## Hourly archive policy

Current Day Search and direct live-flow search/export are not available.
Search Flows opens Old Search; the legacy `/flows` URL also opens Old Search.
Incoming records remain temporary collector storage until the completed IST
hour is successfully archived. Verified archive parts are registered before
their exact staged sources are removed. Legacy SQL originals still use one
archive-and-delete transaction. Failed or delayed archiving keeps originals for
safety, even if they become older than one hour; no hard age-only purge is used.
Removing the live search feature does not manually delete existing data or
remove archive search/export, NAS management, or Top Talkers.

New automatic archives use fixed IST clock hours, for example 10:00–11:00.
The direct-file scheduler checks every five seconds after each hour closes, with no extra
15-minute grace or 24-hour post-archive wait. Processing a large backlog may
take longer; the current hour remains in local hourly staging.

For legacy SQL originals, each bounded archive part is inserted, its saved database
gzip is read back and CRC-verified, and **only its exact frozen original IDs**
are deleted in the same transaction. Late arrivals are handled in
additional parts; they are never included in an earlier deletion predicate.
Archive files remain available for download and Old Search. The database payload
is a verified archive copy; Windows-share delivery continues through the existing
outbox, retaining that database copy until delivery succeeds.

Existing two-hour archive files are not rewritten or deleted. The old,
conservative cleanup routine remains only for legacy originals left by earlier
versions; the new hourly path does not depend on it or wait a day.

## Memory-safety release: first update on an existing Ubuntu server

The earlier SQL ingestion release added `collector_receipts`; these receipts
are still checked when replaying old pending packets, to avoid inserting the
same accepted data into the new pipeline twice. New decoded packets are staged
on **local disk**, not inserted into `flow_records`. Direct archive jobs stream at
most **100 MB (100,000,000 bytes)** of uncompressed staged input per compressed
part, rather than retaining the previous 5,000-record / 8 MiB archive cap.
Large hourly windows produce multiple uniquely named files; the IST alignment,
frozen-row-set atomicity, download format and Old Search compatibility stay intact.

## Per-NAS hourly folders and direct archives

New collection now follows this path:

```text
MikroTik → existing UDP collector port → decoded packet spool
  → staging/nas-ID/YYYY-MM-DD/HH-00_IST/
  → bounded gzip worker → verified local archive + PostgreSQL metadata/receipt
  → exact temporary source removal and empty hour-folder removal
  → optional verified Windows-share delivery and journaled local archive offload
```

All runtime paths are beneath `XODDY_STATE_DIR` (default
`/var/lib/xoddy-ipdr` in production). This must be a service-writable **local**
filesystem, not an SMB destination. The updater creates the private subdirectories.
Keep one API/collector service process per state directory.

- There is no new per-router port requirement. The existing source-IP NAS matching,
  NetFlow/IPFIX templates, and MikroTik export target continue unchanged.
  Routers behind one shared source/NAT IP still require distinct exporter identities;
  this release does not add per-port NAS identification.
- Each flow is bucketed by exporter **end time**, in fixed IST clock hours.
  The current hour is not archived early. Backlogs and failures may retain originals
  longer than one hour; unverified data is never purged by age.
- A worker thread performs streaming JSON-array assembly, gzip, read-back CRC and SHA-256
  verification away from the UDP/API event loop. One compression worker is active
  at a time, with round-robin NAS selection and bounded work per poll. Large
  NAS/hour windows create multiple uniquely named archive parts, not a huge
  in-memory hourly array. A corrupt source is retained and reported without
  stopping healthy NAS archives.
- The direct archive limit is **100 MB of uncompressed input**, not 100 MB of gzip.
  There is no 5,000-record cap. Individual staging reads remain capped at 8 MiB,
  and a part contains at most 16,384 source files to bound manifest memory.
  Parts can therefore be smaller than 100 MB; source files are not split merely
  to fill the remaining bytes. A five-minute worker watchdog retains originals
  on timeout. Old smaller archives and interrupted manifests remain compatible;
  existing archives are not automatically combined. The legacy SQL-only
  compatibility archiver retains its previous smaller batch limits.
- Routing markers preserve the NAS accepted for a packet across restarts and
  configuration changes. No hourly group is published until all packet groups
  are staged and raw packet removal is durable. Frozen archive manifests and
  transactional receipts recover uncertain registration/source-cleanup outcomes
  without re-archiving already committed parts or resurrecting a user-deleted archive.
- PostgreSQL holds archive metadata and short-lived archive receipts for new
  collection, not millions of new live-flow rows or new compressed payloads.
  Existing SQL originals, old database-backed archives, share-only archives,
  uploads and Old Search remain compatible; there is no automatic historical migration.
- New flow IDs are stable `packet-UUID:record-offset` strings. Numeric IDs in
  existing archives remain supported. External JSON/export consumers must accept both.
- Local `.json.gz` files remain the archive copy when no Windows share is
  configured. When configured, delivery verifies the share copy before changing
  metadata and removing the local compressed copy. A cleanup journal survives a
  restart during offload. Missing/unavailable storage is an error, not an empty result.
- Dashboard **Pending New Flows** and NAS **Staged Flows** are background-refreshed
  staging counts; unrouted packets are shown separately. Legacy database 24-hour
  counts remain separately labeled. **Total Current Data Size** is staged/queued
  file bytes plus allocated legacy flow-table storage; **Total Archive Data Size**
  counts registered compressed archives once. Empty-table reclamation still affects
  only the empty legacy SQL table, not staged records or queued packets.
- Explicit NAS flow deletion freezes the old staged directory, keeps archives
  and queued/new packets, and then handles the selected legacy SQL scope. It
  refuses unsafe overlapping routing/archive recovery. Interrupted destructive
  deletions remain uncertain and are not automatically restarted; frozen files
  in `pending-deletions` are retained for investigation, not silently discarded.
- On-demand Top Talkers reads archives, ready staging and unarchived legacy rows
  using one SQL snapshot. Imported backups are excluded to avoid counting copies
  as new traffic. Analysis is bounded to 20 seconds, 100,000 source IPs, 10,000
  archives and 256 MiB compressed / 2 GiB expanded archive data. It returns an
  explicit error rather than partial or false-zero totals if those limits are
  exceeded. It is not a continuous full-dataset analytics job.

Before upgrading, finish active deletions/uploads/Old Search workspaces and back
up the database plus the entire state directory together. Do not downgrade to an
older SQL-only collector while new staging or local archives exist. Deployment
still requires an explicit Git push and running `sudo xoddy-ipdr-update` on Ubuntu.
No MikroTik reconfiguration is needed for NAS devices with distinct source IPs.
This design bounds processing memory, not disk usage or UDP loss; monitor queue
age, archive errors and free space, and load-test the real exporter rates before
assuming a throughput improvement.

An older installed updater does not prepare the new state directory. For this
first update, fetch the new updater before running it (stop if Git reports local
changes or any command fails):

```bash
sudo git -C /opt/xoddy-ipdr pull --ff-only origin main &&
sudo bash /opt/xoddy-ipdr/deploy/install-xoddy-ipdr-update.sh &&
sudo xoddy-ipdr-update
```

The new updater prepares `/var/lib/xoddy-ipdr` for the systemd service user before
restarting. A custom `XODDY_STATE_DIR` must be an absolute **local** path in the
service's environment. Never use the Windows/SMB archive destination for it.
If the service uses a systemd write-path sandbox, allow this directory as well.
Runtime state contains IPDR data: keep its owner-only permissions and do not
delete it to free disk space. Monitor available disk space and backlog growth.
This is a bounded local spool, not a throughput guarantee or protection against
UDP packets lost before receipt, disk failure, or filesystem power-loss.

Checkpoints retain the last known deletion scope/count across process restarts.
An interrupted deletion is reported as interrupted and is **not automatically
restarted**. Counts are checkpoints, not proof of the exact remaining row count.
Older, pre-checkpoint jobs report unknown rather than a false success.
The browser remembers the monitored NAS within its tab session, including reloads.

Do not update during a healthy active upload, deletion, or Old Search workspace.
For a crash-looping collector, arrange a maintenance window. Service restart
creates a UDP collection gap while it is down; NetFlow/IPFIX templates must be
sent again by exporters after restart. Do not delete pending spool files or
restart PostgreSQL as a workaround.

## Publish source changes from Replit

Review and commit the intended changes in Replit's **Git** pane, then use **Push**.
Alternatively, after committing and confirming the working tree is clean, run:

```bash
bash deploy/push-xoddy-ipdr.sh
```

This only pushes committed changes on `main`; it does not create commits or force-push.

Use pnpm 10.26.0 or later. Build approvals use `allowBuilds`, supported by
pnpm 10.26+ and newer major versions. The old `onlyBuiltDependencies` setting
is not supported by pnpm 11+. With that old setting, a new pnpm installation
can append approval placeholders to the workspace file, making the checkout
dirty and blocking the next update. Do not repeatedly stash these generated
placeholders or bypass the clean-checkout guard; use the committed policy.

## Include the updater during a new Ubuntu installation

After cloning the repository to `/opt/xoddy-ipdr` and configuring the root
account's read-only SSH deploy key for the GitHub repository, install the
command as part of the Ubuntu server setup:

```bash
sudo bash /opt/xoddy-ipdr/deploy/install-xoddy-ipdr-update.sh
```

That installs `/usr/local/sbin/xoddy-ipdr-update`. Each later release is:

```bash
sudo xoddy-ipdr-update
```

The command fetches and fast-forwards `main`, installs dependencies, typechecks
and builds the libraries/API/web app, applies database schema changes, restarts
the `xoddy-ipdr` systemd service, and validates/reloads Nginx. It refuses to
update when the server checkout contains local changes or Git cannot fetch.
Database schema changes are applied by `drizzle-kit push`; review the schema
change and maintain a database backup as part of production release practice.
Dependency-install failures, including unapproved build scripts, stop the
update. Only the explicitly listed packages may run dependency build scripts.

The updater uses the systemd service's `EnvironmentFile`, so updates connect to
the same database as the running application. If no service environment is
configured, it uses `/opt/xoddy-ipdr/.env`, falling back to
`/etc/xoddy-ipdr/xoddy-ipdr.env`. Multiple service environment files require an
explicit override. To select a file explicitly:

```bash
sudo env ENV_FILE=/opt/xoddy-ipdr/.env xoddy-ipdr-update
```

A bounded, read-only database connection check runs before building or pushing
the schema. It reports error codes without printing the connection URL or
password. A missing database is an error, never a reason to create a new empty
database automatically.

Remove any revoked GitHub token from local environment files; Git fetch
authentication is taken from the configured Git remote instead.

### Archive file uploads

Data Archives accepts **only `.json.gz`** backups in Xoddy's JSON-array flow format:
64 MiB compressed, 512 MiB expanded, and 1,000,000 records per file. Validation
and saving run in the background. Uploads use the existing database payload and,
when configured, the same Windows-share delivery queue as automatic archives.
Existing archive files are not overwritten and live flow records are not restored.
Imported files are marked separately and cannot qualify original flow rows for
the automatic one-day retention cleanup. The normal updater applies the new
`flow_archives.is_imported` metadata column; existing archives default to false.

If Ubuntu Nginx returns **413 Request Entity Too Large**, add this directive
inside the application's existing `server` or API `location` block:

```nginx
client_max_body_size 64m;
```

Then validate and reload the configuration:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

Do not replace your entire Nginx configuration. An uploaded historical archive
may be outside today's default filters: select its date/NAS and click **Show Data**,
or use **Old Search**. If progress disappears after a server restart, check the
archive list before retrying; missing progress is not proof that nothing was saved.
