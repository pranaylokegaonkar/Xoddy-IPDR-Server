---
name: Empty flow storage cleanup policy
description: User-approved limits for manually reclaiming allocated flow-table space.
---

Only offer manual reclamation when no live flow rows remain. Refuse non-empty
or busy tables; never reinterpret a zero dashboard count as permission to delete
originals. Preserve archives, NAS settings, users, staged collector files and the
monotonic record ID sequence.

**Why:** After deleting records, allocated PostgreSQL space remained visible.
The user explicitly approved “Add empty-table cleanup only,” not deleting
new arrivals or shrinking occupied tables.

**How to apply:** Keep the emptiness check and reclamation protected by the same
database lock and transaction. Require explicit confirmation and administrator
access. Never schedule this action after each archive or retry automatically
after an uncertain response.
