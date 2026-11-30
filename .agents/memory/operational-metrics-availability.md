---
name: Operational metrics availability
description: Keep NAS configuration available when staging statistics are delayed or fail.
---

Device configuration must remain readable when staging counts are unknown. Unknown counts are not zero. Last-known statistics must retain their original successful timestamp and be explicitly labelled stale.

**Why:** On the Ubuntu installation, unavailable staging statistics caused NAS requests to return errors even while authentication, storage, and other APIs were healthy. Long archive operations can delay the shared statistics scan; this must not turn a monitoring problem into an administration outage.

**How to apply:** Keep configuration reads independent from statistics freshness. Preserve explicit unavailable states and distinguish cached snapshots from live counts. Do not weaken archive locking or source-cleanup guarantees merely to make monitoring respond.
