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

The user approved a **100 MB uncompressed-input limit per direct archive part**
and streaming compression, replacing the small part policy after seeing many
parts for one hour.

**Why:** The user explicitly chose “Implement 100 MB archives” after being told
that changing bytes alone would leave the record/file-count caps and worker
memory problem unresolved.

**How to apply:** Treat 100 MB as an upper bound on uncompressed input, not the
gzip size or a promise of exactly one file per hour. Preserve bounded staging
reads, backpressure, verified read-back, and exact cleanup. Do not combine or
rewrite existing archives merely because the part-size policy changes.

Known failed archive retries must yield to fresh work from healthy NAS devices,
not merely have individual cooldowns. A timeout must wait for worker termination
before recovery can reuse its output destination.

**Why:** Ubuntu worker timeouts exposed a scheduling failure: several slow
failures can outlast each other's cooldowns and monopolize successive polls.
Termination is asynchronous, so rejecting immediately can allow an old worker
to overlap a replacement writing the same temporary output.

**How to apply:** Prioritize healthy work ahead of known failed retries, retain
the frozen batch identity, and keep timeout diagnostics visible while waiting
for termination. Cooldown state is only a scheduling hint; a restart never
changes the verification requirements or authorizes cleanup.
