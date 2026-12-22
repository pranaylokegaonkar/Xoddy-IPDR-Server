---
name: Operational metrics availability
description: Keep NAS configuration available when staging statistics are delayed or fail.
---

Device configuration must remain readable when staging counts are unknown. Unknown counts are not zero. Last-known statistics must retain their original successful timestamp and be explicitly labelled stale.

**Why:** On the Ubuntu installation, unavailable staging statistics caused NAS requests to return errors even while authentication, storage, and other APIs were healthy. Long archive operations can delay the shared statistics scan; this must not turn a monitoring problem into an administration outage.

**How to apply:** Keep configuration reads independent from statistics freshness. Preserve explicit unavailable states and distinguish cached snapshots from live counts. Read-only statistics scans must not acquire the archive file mutex (tolerating ENOENT on files unlinked concurrently), because a large staging backlog causes the scan to hold the lock for tens of minutes and starve archiving into a runaway backlog spiral. Do not weaken archive verification or receipt-backed source cleanup.
