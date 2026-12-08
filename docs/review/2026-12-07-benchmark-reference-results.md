# Benchmark reference results

Measured results for the benchmarks in [Testing](../workflows/testing.md#checks-for-specific-areas). They were in that guide until 2026-12-07 and are copied here unchanged. Each one describes the code on its own date.

## Generation notifications

The Task 14f rerun on 2026-08-10 passed 4/4 cases.
Its 20-sample notification-to-frame evidence measured 3.930 ms minimum, 5.557
ms median, 7.680 ms p95, and 8.513 ms maximum, well inside the 500 ms budget;
23 authoritative job reads covered initial/reconciliation plus delivered
transitions without restoring the retired 350 ms polling loop.

## Worker concurrency

Task 12's reference C0 run on 2026-08-04 produced:

| Story concurrency | Throughput mean / median (jobs/s) | CV | Duration median (ms) | Queue median / p95 (ms) | DB peak / active | Story peak | Illustration / Chronicle / asset peak |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 27.224131 / 27.315826 | 2.6361% | 439.306 | 211.630 / 433.688 | 5 / 5 | 1 | 1 / 1 / 1 |
| 2 | 50.264285 / 50.297259 | 4.8323% | 238.582 | 111.903 / 226.472 | 6 / 6 | 2 | 1 / 1 / 1 |
| 4 | 83.736372 / 85.421612 | 7.6185% | 140.479 | 60.035 / 136.239 | 8 / 8 | 4 | 1 / 1 / 1 |

Concurrency `1` and `2` stayed below the 5% rerun threshold. Concurrency `4` measured 7.6185% in its first batch, so the benchmark ran three batches and selected batch `0` by median throughput; the selected batch's CV remaining above 5% is reported rather than concealed. Every selected batch completed 360 generation jobs and 90 jobs in each optional lane, respected the configured provider and lane limits, and passed the duplicate-turn guard. These numbers are a regression reference for the stated fixture, not a universal production capacity promise; repeat the benchmark against the intended deployment provider and database before raising concurrency there.

The Task 14f C0 rerun on 2026-08-10 used Node 24.19.0, PostgreSQL 18.4,
2 vCPU, 4 GiB, and the same 5/30 fixture. Throughput was
27.759385/51.782043/91.014247 jobs/s at concurrency 1/2/4; queue p95 was
417.061/227.380/112.584 ms; coefficient of variation was
2.8478%/4.6603%/4.2923%. Every point completed 360 story jobs and 90 jobs in
each optional lane, preserved lane peaks of 1, and passed the duplicate-turn
guard.

## Play-loop reads

Task 13b's paired C0 reference runs on 2026-08-04 used Node 24.19.0 and
PostgreSQL 18.4. The baseline retained the original sync and history-fingerprint
queries; the post-change run used the one-query unchanged-sync fast path and the
bounded latest-ID fingerprint lookup. Both used the same migrated fixture and
5/30 warmup/sample configuration:

| Route | Baseline p50 / p95 (ms) | Post p50 / p95 (ms) | Post CV | Response p50 / p95 (bytes) | Post SQL queries |
| --- | ---: | ---: | ---: | ---: | ---: |
| Campaign list | 2.649 / 4.119 | 2.905 / 3.818 | 13.7793% | 2,625 / 2,625 | 1 |
| Dashboard | 2.757 / 3.510 | 3.012 / 5.099 | 31.9089% | 1,007 / 1,007 | 2 |
| Sync — replacement | 10.017 / 13.466 | 6.652 / 9.272 | 19.6069% | 33,912 / 33,912 | 6 |
| Sync — unchanged | 7.568 / 9.556 | 3.861 / 6.710 | 28.1190% | 2,947 / 2,947 | 1 (baseline: 6) |
| History — first | 5.866 / 7.409 | 3.313 / 5.863 | 35.1030% | 30,971 / 30,971 | 5 |
| History — middle | 3.859 / 6.666 | 3.468 / 5.459 | 22.1075% | 30,971 / 30,971 | 5 |
| History — last | 5.745 / 7.288 | 5.256 / 6.008 | 18.4909% | 30,186 / 30,186 | 5 |
| Generation poll | 0.944 / 1.501 | 1.245 / 1.611 | 16.6915% | 760 / 760 | 1 |
| Generation result | 2.101 / 2.609 | 2.590 / 3.049 | 10.2181% | 961 / 961 | 2 |
| Initial hydration | 11.013 / 13.197 | 10.375 / 13.897 | 18.5190% | 36,537 / 36,537 | 7 |

The changed hot paths clear the 10% regression guardrail: replacement sync p95
improved 31.1%, unchanged sync p95 improved 29.8% while eliminating five SQL
statements, and first/middle/last history p95 improved 20.9%/18.1%/17.6%.
Unchanged route payloads remain byte-for-byte stable because B4b freezes the
public projections. Dashboard and generation-result p95 moved by more than 10%
in this paired run even though neither query changed; their reported CV and a
second post-change run (3.896 ms and 3.630 ms p95 respectively) show host-level
variance rather than a hidden query-count or payload regression. Treat those
absolute numbers as evidence to repeat, not as proof that an unrelated route
became slower. The approved deterministic targets are the query counts in the
table, zero errors, the recorded response bounds, and no greater than 10%
regression for a route whose implementation changes in a future patch.

The long fixture returned exactly 50 turns for first, middle, last, and initial
sync windows; the first page had a cursor and the last did not. No hot route had
a network-level N+1 query count. The generation result intentionally performs a
second, batched reported-cost query. The measured service tree contains 100
`initialOwnerId(` call sites; the lookup now coalesces in-flight and sequential
reads per actual pool/client object, while rejected lookups are evicted and
separate pools/databases remain isolated.

The summarized plans did not justify migration 0053. The history fingerprint
removed the all-ID aggregate sort: execution moved from 1.028 ms and 330 shared
hit blocks to 0.584 ms and 251 shared hit blocks, with zero shared reads/writes
and zero temporary blocks. The post-change sync-status statement completed in
0.356 ms with 164 shared hit blocks and no physical or temporary I/O; its added
bounded latest-turn/recovery checks use the existing turn ordering index. The
campaign-list and history-page plans completed in 1.728 ms and 0.320 ms. Adding
another turn or generation-job index at these cardinalities would impose write
amplification on every accepted turn/job without removing a demonstrated slow
scan. Consequently no index or rollback migration was added; rerun this profile
against production-scale cardinalities before revisiting that decision.

The Task 14f C0 rerun on 2026-08-10 used Node 24.19.0 and PostgreSQL 18.4
with the same 5/30 small/200/2,000-turn fixtures. All routes had zero errors;
first, middle, last, and initial-sync windows remained bounded at 50 turns.
Current post-B5 application-composition query counts are 3 campaign-list, 4
dashboard, 8 replacement-sync, 3 unchanged-sync, 5 per history page, 1
generation poll, 2 generation result, and 11 initial hydration; the executable
performance regression asserts these counts. Corresponding p95 values were
3.542, 4.898, 13.864, 5.364, 3.738/4.933/3.631, 0.585, 1.160, and 10.786 ms.
The four summarized plans reported zero shared reads/writes and zero temporary
blocks; execution times were 0.870 ms campaign-list, 0.273 ms sync-status,
0.765 ms history fingerprint, and 0.123 ms history page. These figures replace
the pre-B5 route-composition counts as the current regression reference without
changing the frozen public payload contracts.
