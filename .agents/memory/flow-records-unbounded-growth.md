---
name: flow_records unbounded growth & dashboard query cost
description: Why dashboard/list aggregates over flow_records must be time-scoped + indexed, not all-time.
---

Older releases left archived originals in the hot table. New hourly archives
remove their exact originals atomically, but legacy rows and a failed archiving
backlog can still leave a very large live table. Never assume retention makes
unbounded dashboard scans cheap.

**Rule:** any dashboard or list aggregate over `flow_records` (`count(*)`, `sum(bytes)`,
`GROUP BY nas_id/src_ip`, etc.) must be time-scoped to a recent window and backed by an index, or it
becomes a full scan that times out behind nginx as data accumulates.

**Why:** symptom seen in production — every data widget stuck on a loading skeleton while the same
code returned instantly on a few thousand dev rows. The discriminator between dev and prod was table
size, not a code bug. Builds + typechecks were clean; the queries were just unindexed full scans on
millions of rows.

**How to apply:** Keep indexed, recent-window flow calculations independent of lightweight
NAS/alert and storage requests. Bound database reads and show an explicit unavailable state on
failure, never a false zero or an unlabelled estimate. After large deletions, an empty logical
table can retain substantial physical storage and dead index entries: allocated bytes are not
evidence of surviving records. Recommend inspection and ordinary maintenance, not automatic
VACUUM FULL or TRUNCATE. On a huge production table, plan new indexes using
`CREATE INDEX CONCURRENTLY` rather than blocking collector inserts through a normal schema push.
