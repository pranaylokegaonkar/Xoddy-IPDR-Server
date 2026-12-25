---
name: Historical archive search
description: User-requested separation between existing flow searches and temporary searches of archived data
---

**Search Flow** searches isolated temporary copies of explicitly selected archives. Never restore historical records into the live flow table merely to search them. Current Day Search was explicitly removed at the user's request.

**Why:** The user needs historical searches after original-flow retention cleanup, without permanently rebuilding the large live table or slowing collection.

**How to apply:** Temporary-workspace release and expiry remove only temporary data, never the original archives. Selected archives must remain protected against deletion for the workspace's lifetime.

Apply search size limits to the records kept after time/NAS filtering, not to source archive totals. The user approved a 30 GiB disk quota shared by all active workspaces, not reserved up front.

**Why:** A few busy hours of source archives exceeded small source-based limits even for a 10-minute search.

**How to apply:** Keep temporary data disk-backed, keep free-space headroom for the database and collector, and avoid holding per-record data in memory. Filtered searches still scan the whole workspace, so very large ones can outlast a reverse-proxy timeout.

Use the single **Search Flow** navigation entry, not a separate **Old Search** submenu.

**Why:** After removing Current Day Search, the user explicitly requested “mearge Old Search to Search Flow, show Search Flow not Old”.

**How to apply:** Do not reintroduce live table search when revising collection or archive search.

Keep **Clear Search** separate from releasing an active temporary workspace.

**Why:** Resetting filters should not discard prepared historical data or remove its archive-deletion protection.

**How to apply:** Clear filter inputs, results, errors and pagination without releasing the workspace; keep release as a separate confirmed action.

Place **Clear Search** beside **Find Archives** in Old Search.

**Why:** The user explicitly requested adjacent placement, rather than the card header.

Use flow **end time** for the archive-selection window and its exact timestamp boundaries, with IST displayed explicitly.

**Why:** Archives are bucketed by end time; using start time to select archive windows can omit the required files.

**How to apply:** Keep archive-window selection separate from the additional Filter Criteria used inside a prepared workspace. Do not treat a browser export request as proof that a file was saved; confirm release from workspace status.

Keep archive discovery and preparation consistent with half-open **[start, end)** windows.

**Why:** Including an archive beginning exactly at the requested end offers the following hour. Selecting those files can produce a completed but empty workspace despite records existing for the requested hour. The user confirmed archive search was working after the hour-window investigation; an empty workspace alone is not proof of lost archives.

**How to apply:** Require archive start < requested end and archive end > requested start; include flow end timestamps >= start and < end. Do not rewrite source archives to change selection semantics.
