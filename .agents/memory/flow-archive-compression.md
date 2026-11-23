---
name: Flow archive atomicity
description: Why archiving and original-row removal must use one frozen row set.
---

Persist an archive, verify the saved gzip, and remove its exact original row IDs
in one transaction. Never replace the frozen ID set with a time-window predicate.

**Why:** A late record may commit between the archive SELECT and a repeated
predicate-based DELETE. It would then be removed without ever being included in
the archive, permanently losing an IPDR record.

**How to apply:** Keep parts and ID statements bounded; archive and removal
must roll back together on verification or transaction failure. Group by NAS and
retain hourly IST boundaries. Archive payloads remain downloadable/searchable;
imports are not proof that any live rows can be deleted. See archive-windowing.md
for the user's retention policy and historical archive compatibility.
