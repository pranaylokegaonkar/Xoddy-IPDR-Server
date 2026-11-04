---
name: Collector backpressure and restart safety
description: Why ingestion uses a local disk spool rather than unlimited asynchronous database work.
---

Keep collector memory bounded when the database slows. Pending ingestion must
survive application restarts on local disk, not be accumulated as an unlimited
array of promises or staged on the Windows archive share.

**Why:** Ubuntu logs showed repeated JavaScript heap exhaustion even with host
RAM available, interrupting deletions and erasing in-memory progress. UDP senders
cannot be backpressured like an HTTP upload; slow database writes must not make
the receive-side JS backlog grow without limit.

**How to apply:** Preserve the transactional replay receipt with the flow inserts;
only remove a staged item after commit, then remove its receipt. Do not substitute
an in-memory overload queue or silently discard work. A disk spool does not protect
against pre-receipt UDP loss, disk exhaustion or power failure; capacity testing
and local-disk monitoring remain necessary. Treat interrupted destructive jobs
as uncertain, never completed, and do not automatically repeat them.
