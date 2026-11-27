---
name: Hourly archive policy
description: User-confirmed IST archive cadence and deletion rules, including historical compatibility.
---

Archive every one hour in fixed IST clock windows (for example 10:00–11:00).
After successfully saving and verifying an archive, remove only its exact
original flow records. There is no 24-hour wait for these new batches.

**Why:** The user explicitly replaced the earlier two-hour archive cadence and
one-day post-archive wait: “archive every 1 hr, after that delete current flow.”
Originals must remain if the archive cannot be saved and verified.

The user also confirmed: “yes remove current day search & delete live data after
archive.” Search should use archives through Old Search, not expose a separate
Current Day Search feature.

**Why:** The user wants temporary live storage only for preparing verified hourly
archives, not a second live-search workflow. This is not permission to discard
unarchived data when processing is delayed or fails.

**How to apply:** Bucket by exporter `end_time`, not receipt time, with half-open
windows `[start, end)`. The current hour stays staged locally. Late arrivals produce
additional uniquely named parts; never impose a unique window constraint or
delete by a repeated time predicate. Keep archive creation and exact-ID deletion
atomic for legacy SQL originals. New local originals require verified files and
an idempotent metadata receipt before exact source cleanup. Keep both bounded in
memory and recoverable on failure.

Existing two-hour archives must remain searchable and must not be rewritten
merely to adopt the new schedule. Legacy originals left by older versions use
their conservative compatibility cleanup, separate from new hourly transactions.
Windows-share delivery keeps the verified local or legacy database copy until
delivery succeeds.
