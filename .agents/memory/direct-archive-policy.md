---
name: Per-NAS direct archive policy
description: User-approved collection change and the distinction between safe archive recovery and uncertain bulk deletion.
---

The user approved executing the previously deferred per-NAS hourly-folder,
direct-to-archive design. New collection should not rebuild a large live SQL
flow table merely to compress and delete it later.

**Why:** The user requested per-MikroTik hourly processing folders and removal of
temporary originals after archiving, following repeated ingestion/deletion and
database-storage performance problems.

**How to apply:** Keep original routing/staging on service-writable local disk,
grouped by NAS and exporter end-time IST hour. Register verified archive copies
before removing exact frozen sources. Existing SQL-backed and share-backed
archives must remain readable without forced historical migration. Local
compressed copies are an outbox when Windows offload is configured, not an
unbounded second archive store after verified delivery.

Safe automatic archive recovery is permitted only when stable routing/batch
identity and verified output prove what can be cleaned up. This does not authorize
automatically restarting an uncertain operator-requested bulk deletion.

**Why:** Replaying an archive transaction with its exact receipt can be idempotent;
repeating a moving deletion predicate can erase new arrivals.

**How to apply:** Preserve accepted NAS identity across configuration changes,
never publish a partial packet, never select frozen failed sources under a new
batch identity, and never resurrect an archive the user deleted. Keep compression
and analysis bounded; surface unavailable metrics or analysis limits explicitly.
Do not downgrade to a SQL-only collector while new staged data/local archives exist.
