# Dashboard after large deletions

This opt-in benchmark runs **only against a new local PostgreSQL cluster** with
synthetic data. It never uses the app's configured database, starts background
jobs, sends UDP, or opens a browser. Do not point it at an existing database or
run it on a customer/live server without permission.

## Run

Prerequisites: installed workspace dependencies and PostgreSQL binaries (16 was
used for the recorded run). No additional packages or database permissions on
the application database are needed.

From the repository root:

```sh
BENCH_PG_BIN=/absolute/path/to/postgresql/bin \
  node artifacts/api-server/benchmarks/run-dashboard.mjs
```

Defaults: 3,000,000 retained synthetic rows, 20 simultaneous dashboard viewers,
and 12 seconds per workload. Optional `BENCH_ROWS` (1–10 million),
`BENCH_VIEWERS` (2–100), and `BENCH_SECONDS` (3–60) set workload size. Allow several
minutes and approximately 1 GB of temporary disk space for the default run.

The runner initializes a unique cluster with TCP disabled, a unique Unix socket,
30 maximum database connections, 128 MB shared buffers, and autovacuum disabled
to preserve the post-delete state. It overrides `DATABASE_URL` **only in its
child process**. A second safety check verifies the generated socket, username,
and database before the harness executes SQL.

JSON measurements and the compiled harness go under the Git- and deploy-ignored
`generated-artifacts/dashboard-benchmark/` directory. Normal completion or a
child-process failure stops and removes the synthetic cluster. A machine crash
or forcibly killing the runner can prevent cleanup; inspect only its generated
cluster directory and stop that specific instance before removing it. Never
delete a PostgreSQL directory belonging to the app.

## What is measured

- Full flow row shape and all seven production indexes, plus synthetic NAS,
  notification, archive-size, and collector-receipt fixtures. The fixture is
  deliberately not an application migration.
- The actual `GET /dashboard/flows`, `/summary`, and `/storage` route handlers in
  a loopback-only HTTP harness. No authentication change is made to the app;
  authentication itself is outside this benchmark.
- Production `persistPackets`, including receipt, NAS lookup/update, flow insert
  transaction, and post-commit receipt cleanup. One paced writer attempts 100
  flows every 100 ms (1,000 flows/sec target); missed pacing slows the writer,
  rather than creating an unbounded queue.
- Three successive states: retained data (half within 24 hours), logically empty
  immediately after `DELETE`, and logically empty after ordinary
  `VACUUM (ANALYZE)`. Seed timestamps use two instants 12 and 36 hours ago to
  keep the expected counts stable. No `TRUNCATE`, `VACUUM FULL`, customer rows,
  or application database connection is used.
- First post-transition HTTP latency **before any visibility/count probe**,
  including instrumented oldest/count SQL durations. Empty HTTP reads must skip
  the count SQL and return real zero/null, even while storage remains allocated.
- Independent oldest/count query probes, then an ingest-only baseline followed
  by ingest with 20 viewers polling all three routes every 250 ms. Writers add
  rows, so “empty” describes the state before ingest, not the whole workload.
- SQL and HTTP p50/p95/max, committed flows/sec and batch latency, observed
  connection/waiter high-water marks (sampled every 5 ms), and coalesced flow
  pool acquisitions. The main pool remains production-default max 10, isolated
  flow pool max 2, and administrative pool max 2.
- Exact final count equals seed rows in-window plus every committed insert, so
  a fast dashboard cannot hide failed or duplicate synthetic collector writes.
- Real PostgreSQL table-lock timeout (~1s), statement timeout (~5s), and pool
  acquisition timeout (~2s), with 20 concurrent flow requests per fault. Each
  must return 503 with an error, never a false zero; summary stays available
  and flow reads recover after the fault is removed. Storage's response is
  observed for 1.5 seconds while the fault remains, then awaited after release:
  a separate request does not prevent `pg_total_relation_size` from waiting on
  an exclusive relation lock. The statement
  timeout test temporarily raises only the disposable sessions' lock timeout
  to reach the unchanged production statement timeout.

## Interpretation

See [RESULTS.md](RESULTS.md) for the measured run. This is a bounded synthetic
regression benchmark, **not an Ubuntu capacity certification**. The local
machine, cache, WAL/filesystem, row-value distribution, ingestion rate, and
concurrent workload differ from production. It does not measure UDP packet
loss, spool growth/replay, shared-server contention, TLS/auth overhead, browser
rendering, top-talkers/trend requests, or production disk/CPU utilization.
The baseline precedes load on the same table, so small latency differences
should not be treated as statistically significant.

Dead-row counts are PostgreSQL estimates and can lag; relation allocation and
the known DELETE transition are the evidence of bloat. A low row count does
not imply low allocated bytes, and ordinary VACUUM does not guarantee shrinking
every index file. Neither slow queries nor physical allocation alone authorize
live-server maintenance.
