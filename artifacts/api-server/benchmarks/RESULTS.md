# Dashboard after large deletions: benchmark results

## Scope and environment

Measured 2026-11-27 using disposable local PostgreSQL 16.15, Node 24.22.3,
Linux, 8 available CPUs, 16 GB RAM, 128 MB PostgreSQL shared buffers, and
autovacuum disabled for controlled comparisons. No customer records,
application database, live Ubuntu server, browser, running app workflow,
background job, or UDP receiver was used.

The fixture contained **3,000,000 synthetic flow rows** with production-shaped
columns and all seven flow-table indexes. Half had start times 12 hours ago,
half 36 hours ago. Each scenario ran a 12-second ingest-only baseline followed
by 12 seconds of the same ingest plus **20 concurrent viewers**, each polling
flow metrics, NAS/alerts, and storage every 250 ms. The actual dashboard route
handlers and collector `persistPackets` database-write path were exercised.

This is a synthetic regression result, **not a certification of Ubuntu
production capacity**. See [README.md](README.md) for execution and limitations.

## First request after each transition

These HTTP measurements were taken **before** any manual visibility/count
probe could warm or prune dead index entries.

| Starting state | Allocated bytes | First flow HTTP | Oldest SQL within it | Count SQL within it |
| --- | ---: | ---: | ---: | ---: |
| 3 million retained rows | 610,140,160 | 62.93 ms | 2.05 ms | 30.03 ms |
| Empty, not vacuumed after DELETE | 615,260,160 | **1,533.94 ms** | **1,531.44 ms** | Skipped |
| Empty after ordinary VACUUM (ANALYZE) | 189,644,800 | **2.18 ms** | 0.39 ms | Skipped |

Both empty states correctly returned `flows24h: 0` and `oldestFlowAt: null`.
The empty-but-bloated state had an estimated 3,024,200 dead rows: the original
3 million plus the prior scenario's 24,200 collector writes.

Immediately following the first HTTP request, independent oldest/count probes
took 0.43/24.81 ms retained, 7.85/6.55 ms empty-but-bloated, and 0.18/0.26 ms
vacuumed. This demonstrates why measuring only a later warm request would miss
the deletion-related first-request cost.

Ordinary VACUUM emptied the heap but left about 190 MB of allocated index
storage. Allocated storage is **not** evidence of surviving flow rows, and this
result does not authorize `TRUNCATE`, `VACUUM FULL`, or any live maintenance.

## Concurrent workload

Times below are milliseconds. “Empty” describes the scenario's starting state;
ingest then added rows. First-request costs above are separate from these warm
concurrent samples.

| Starting state | Flow HTTP p50 / p95 / max | Oldest SQL p95 | Count SQL p95 | NAS/alerts HTTP p95 | Storage HTTP p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Retained | 30.60 / 39.90 / 103.78 | 4.07 | 29.88 | 21.45 | 22.55 |
| Empty-but-bloated | 14.38 / 19.56 / 42.96 | 5.92 | 7.83 | 14.97 | 15.08 |
| Vacuumed | 12.62 / 18.89 / 47.11 | 3.41 | 6.54 | 18.51 | 18.30 |

All **8,100 normal workload HTTP requests** returned 200:
860, 920, and 920 requests **per route** across the three states.

| Starting state | Ingest-only flows/sec | With viewers flows/sec | Ingest batch p95 baseline / loaded | Loaded batch max |
| --- | ---: | ---: | ---: | ---: |
| Retained | 1,003.50 | 995.72 | 19.93 / 24.58 | 42.57 |
| Empty-but-bloated | 1,004.02 | 989.50 | 16.41 / 19.64 | 24.95 |
| Vacuumed | 1,004.01 | 996.58 | 16.49 / 23.44 | 26.57 |

The paced writer targeted 1,000 flows/sec (100 flows per batch); these figures
are achieved rates, **not maximum throughput**. Batch p95 increased about
20–42% with viewers, but remained below the 100 ms pacing interval. Each
baseline and loaded workload committed 12,100 rows. Final exact 24-hour counts
were **1,524,200**, **24,200**, and **24,200** respectively: every synthetic
collector write was accounted for without duplicates.

### Connection and queue bounds

- Flow metrics used **1 of 2** allowed connections during normal workloads,
  with **zero observed acquisition waiters**.
- 860 / 920 / 920 flow HTTP requests needed just **50 / 50 / 74** flow-pool
  acquisitions: concurrent viewers shared in-flight work.
- The collector/summary/storage pool reached its configured maximum of **10**
  connections. It had transient observed waiting peaks of **51 / 50 / 51**
  during synchronized request bursts. This pool's waiting queue is **not a
  hard-bounded queue**; connection isolation for flow metrics does not remove
  shared-pool contention from the other routes.
- Peaks were sampled every 5 ms; sub-sample transients can be missed. The
  separate administrative pool had a configured maximum of 2.

## Fault injection and recovery

Each fault sent 20 simultaneous flow-metrics requests. All 60 returned
**503 with an error**, never a false zero. The actual PostgreSQL errors, not
mock exceptions, were checked.

| Fault | Expected protection | Observed flow response |
| --- | --- | --- |
| Exclusive table lock | 1-second lock timeout, SQLSTATE `55P03` | About 1.006 seconds |
| Statement blocked past its deadline | 5-second statement timeout, SQLSTATE `57014` | About 5.004 seconds |
| Both flow connections held | 2-second acquisition timeout | About 2 seconds |

The statement-timeout test temporarily raised only the disposable flow
sessions' lock timeout, so the unchanged 5-second statement deadline could be
reached. The production pool configuration was not edited.

NAS/alert summary continued returning 200 during every fault. Flow metrics
returned 200 again after each fault was removed. The pool stayed within its
two-connection maximum, including the deliberately held connections.

### Finding: storage still waits on an exclusive table lock

The storage request **did not finish during a 1.5-second observation** while
either table-lock fault remained active. It returned 200 immediately after
the lock was released. Under pool-acquisition exhaustion alone, storage
remained available.

`pg_total_relation_size('flow_records')` avoids scanning flow rows, but still
needs a relation lock. The storage route uses the shared pool without the flow
pool's deadlines. Consequently, separate HTTP requests alone do not guarantee
bounded storage responses or protect collector connections from repeated
storage waiters. This is a measured limitation, not a passing isolation claim;
bounding and isolating storage reads is separate follow-up work.

## Verification and limits

- The disposable benchmark's row-count, status, query-skip, timeout,
  connection-bound, and recovery assertions passed.
- Existing dashboard-flow unit tests: **7 passed**.
- Both new JavaScript entrypoints passed `node --check`.
- No runtime application code, API contract, or production database was changed.
- The synthetic cluster was stopped and removed after the run.

The first post-delete lookup, warm concurrency, and ingest-only baselines are
distinct phases. This run does **not** establish collector performance while
that first cold lookup is occurring, nor UDP/spool behavior, burst capacity,
auth/browser performance, or contention on Ubuntu disks. Seed values are
deliberately repetitive and do not reproduce every production index/cache
distribution. There is one recorded completed run, not a statistical capacity
study; do not extrapolate its absolute latencies or throughput to production.

Raw measurements are generated locally at
`generated-artifacts/dashboard-benchmark/results.json` (ignored by Git and
deployment). Reproduce with the command in README; no live-server access is
required.
