# ADR 0028: Chunked Chronicle retrieval remains derived and rollback-safe

## Status

Accepted

## Context

Chronicle's existing memory-level embeddings can return a useful whole turn or
fact, but long memories dilute retrieval precision and make it difficult to
measure the value of semantic retrieval. The platform needs deterministic,
campaign-scoped chunk embeddings and calibrated hybrid retrieval without
making a derived index authoritative or weakening correction, historical-cutoff,
ownership, world-version, or prompt-safety guarantees.

Accepted turns are the recovery ledger. Narration corrections are append-only
records whose effective narration is exposed through `effective_turn_narrations`.
Indexing, configuration changes, retrieval, and branching must therefore never
rewrite a source campaign's accepted `turns` rows. Integration coverage captures
each row's complete ordinary-column JSON plus PostgreSQL `xmin` before derived
Chronicle work and requires exact equality afterwards.

## Decision

`MemoryGenerationTransactionPort.buildContextPreview(database, scope)` remains
the sole generation-facing retrieval seam. The Chronicle implementation behind
that method may select the existing legacy path or chunked retrieval, but its
internal chunking, query planning, rank-fusion, diversity, cache, telemetry,
and evaluation modules are not added to `MemoryGenerationTransactionPort`.

The following decisions govern the implementation.

1. Migrations are named `0072_chronicle_memory_chunks.sql`,
   `0073_chronicle_chunk_job_fencing.sql`,
   `0074_chronicle_retrieval_observability.sql`, and
   `0075_chronicle_query_embedding_cache.sql`. Fencing is an additive migration
   because `0072` may already be recorded on a deployed database. It adds token
   storage, backfills deterministic work signatures, and requeues tokenless
   running claims with a new work version and cleared cursor so no pre-upgrade
   executor retains authority. A unique token is generated when the job is next
   claimed. Editing `0072` in place would upgrade only fresh databases and leave
   previously migrated installations incompatible with the token-fenced worker.
2. `chronicle_memory_chunks` owns a chunk's text metadata and nullable vector
   together so content/vector eligibility is atomic. Retrieval continues to use
   exact campaign-scoped pgvector scans; no ANN index is added.
3. `chronicle_memories` gains only generated SHA-256 `content_hash` metadata.
   `turns` receives no embedding column, trigger, or index write.
4. Protocol `chronicle-chunk-v1` normalizes text with NFKC and LF line endings,
   then orders deterministic chunks: turn actions are one chunk; narration is
   paragraph/sentence-packed; canonical facts and open threads are one chunk
   each; living and legacy summaries are heading/paragraph/sentence-packed.
5. Provider capabilities come from the runtime descriptor with safe optional
   configuration overrides. Unknown batch support is one item per request,
   unknown token capacity is half the configured context window capped at
   8,192 tokens, and dimensions are learned from the first complete batch then
   pinned.
6. Chunk work uses `chronicle_chunk_jobs` with fixed kind
   `index_memory_chunks_v2`; older workers cannot claim or misinterpret it. The
   worker retains lease, heartbeat, work-version, content-aware commit, and
   durable-cursor semantics.
7. `campaign_memory_configs` gains `retrieval_implementation`, constrained to
   `legacy_hybrid` or `chunked_hybrid`, plus `retrieval_shadow_enabled`. Their
   defaults are `legacy_hybrid` and `false`.
8. Chunked ranking uses weighted reciprocal-rank fusion. The production profile
   is generated deterministically from the evaluation corpus; hand-tuned
   weights are not production configuration.
9. Diversity initially selects at most one chunk per parent and at most two
   parents from one turn, collapses canonical-fact lineage, removes normalized
   duplicates, and applies maximal-marginal-relevance only as a deterministic
   post-fusion penalty.
10. Chunked production is eligible only when every current parent hash has
    current-protocol chunks in terminal `embedded` or sanitized `skipped`
    status, every current chunk is terminal, at least one current chunk is
    embedded, and the latest current chunk job is completed or absent. A
    fully sanitized-skipped index uses the complete legacy path with the
    existing `chunk_index_not_ready` fallback. Any other state also uses the
    complete legacy path; there is no partially trusted mixed production mode.
    Skip reasons are the closed set `semantic_retrieval_disabled`,
    `chunk_exceeds_provider_capacity`, and the generic `chunk_embedding_skipped`
    bucket, enforced by `0076_chronicle_chunk_skip_reasons.sql`. Every member is
    terminal, so adding a reason can never silently make a campaign ineligible,
    and any unrecognized reason collapses into the generic bucket rather than
    persisting provider text. A chunk that cannot fit one provider request is
    skipped individually while its siblings continue indexing.
11. Safe shadow metadata is retained for 30 days and capped at 5,000 runs per
    campaign. Query embeddings are retained for 7 days and capped at 256
    entries per campaign.
12. Rollback changes configuration to legacy retrieval and disables shadowing;
    it never changes accepted turns, parent Chronicle memories, or legacy
    vectors.
13. Rollout deploys compatible code and the derived schema before any shadow
    work, leaves all campaigns on legacy production while chunk jobs reach 100%
    terminal coverage, calibrates the generated profile, then enables shadow
    and production for explicitly selected campaigns only.

Derived chunk rows, vectors, chunk jobs, cache entries, telemetry, and
evaluation data are owner-, campaign-, and world-version-scoped and excluded
from portable exports. `throughTurnNumber` applies before semantic scoring and
entity/scene expansion. Optional semantic, cache, telemetry, and evaluation
failures fail open to the existing lexical/entity/recency/chronology path; they
never mutate campaign state or block a validated story result.

There is no reranking stage and no reranker-provider request. Weighted
reciprocal-rank fusion combines the independent signals, and deterministic
duplicate/diversity rules apply a post-fusion penalty without invoking another
model.

Text and embedding providers remain independently configured. Retrieval
telemetry never stores credentials, raw prompts, actions, narration, provider
responses, or raw provider errors. The legacy `embed_campaign` path and its
vectors remain available until a separately approved removal plan exists.

## Rollout

The migration sequence is expand-only and creates derived schema and job kinds;
it does not alter production retrieval selection. Operators first deploy
compatible API and worker code, apply migrations, leave all campaigns on
`legacy_hybrid`, and build chunks through `index_memory_chunks_v2`. A campaign
must reach the complete readiness gate in decision 10 before shadow is enabled.

Release engineers then run the deterministic legacy evaluation, calibrate and
review the generated profile, and exercise shadow comparison on selected ready
campaigns. Shadow metadata is diagnostic only and its `selectedForProduction`
flags prove that it did not affect production context. Only after the release
criteria pass does an operator explicitly configure a selected campaign for
`chunked_hybrid`; no migration, evaluator, worker, or startup path converts a
campaign automatically.

### New world-campaign defaults (2026-08-31)

New campaigns created from a published world version now explicitly save
`chunked_hybrid` and shadow comparison enabled within their creation transaction.
This supersedes the opt-in rollout policy above only for new world campaigns;
database/schema defaults, existing campaigns, and import settings are unchanged.

### Campaign embedding selection (2026-12-17)

This revises the explicit selection rule from #366 for new world campaigns.
When the owner's enabled default embedding profile has a nonblank model ID
other than a text preset, campaign creation saves that profile and model,
enables Semantic Retrieval and queues chunk indexing in the same transaction.
This can incur embedding costs as memories are indexed. Without a qualifying
default, embeddings stay off. Story text assignments never authorize embeddings.

As in [ADR 0006](0006-campaign-scoped-semantic-chronicle.md), retrieval uses
the saved campaign selection and falls back to lexical retrieval when needed.
Making another profile the default does not retarget existing campaigns.
Branches and imports keep their own settings.

### Model changes on an embedding profile (2026-12-22)

A campaign stores its own copy of the profile's model. Before this change,
saving a new model on the profile cleared the vectors and queued indexing for
its campaigns, but left them on the previous model. They paid for a second
index of the same model, or failed if the endpoint no longer served it.

When a profile's model changes, the same transaction now moves each of the
owner's campaigns that select that profile with its previous model, including
campaigns with Semantic Retrieval off. It clears their vectors and queues
indexing for the enabled ones. A campaign that names a different model keeps it
and its vectors. The stored setting does not record how a model was chosen, so a
campaign that deliberately selected the profile's previous model also moves. A
blank or preset model on the profile moves nothing.

Saving a profile clears the vectors of all its campaigns only when the
endpoint, context window or configuration changes. Other saves, such as a new
name, timeout or credential, keep the vectors and queue a check. That check
embeds only what is missing, so correcting a credential still resumes failed
work. Every save still clears the profile's cached query embeddings.

### Shadow execution placement (2026-10-03)

Ordinary turn generation now runs only the configured production retrieval path.
Explicit Chronicle context previews still honor the saved
`retrieval_shadow_enabled` flag, run configured comparisons, and retain safe
comparison telemetry. The generation candidate loader uses its existing
internal `generationCandidates` distinction; no public setting or saved
configuration changes.

New world-campaign defaults, database defaults, existing campaign/import
settings, chunk-index job scheduling, index authority, ranking, readiness
checks, and complete legacy fallback remain unchanged. This clarification
refines where diagnostics execute, rather than changing production selection
or derived-index policy.

## Rollback

Use the following configuration rollback. It leaves accepted turns, Chronicle
parents, and legacy vectors in place, so a later rebuild remains possible.

```sql
UPDATE campaign_memory_configs
   SET retrieval_implementation = 'legacy_hybrid',
       retrieval_shadow_enabled = false,
       updated_at = now()
 WHERE retrieval_implementation <> 'legacy_hybrid' OR retrieval_shadow_enabled;
```

The four tuning changes can also be rolled back independently: restore the
previous evaluator-generated `chronicle-retrieval-profile-v2` module, restore
the previous query planner, restore the single-request authorized rank loader,
or restore the chunk-worker parent page size to one. These are code or derived
configuration rollbacks. None requires repairing accepted `turns` rows or
Chronicle parent memories; rebuildable chunks, vectors, caches, and telemetry
may be discarded and regenerated when compatibility changes.

## Consequences

- Accepted turns retain their full row identity and physical-row version while
  derived Chronicle data is rebuilt, embedded, retrieved, or branched.
- Corrections rebuild from effective narration without rewriting
  `turns.narration`.
- Chunked retrieval can be evaluated and shadowed safely before it is selected
  for production context construction.
- Disabling chunked retrieval is a bounded configuration operation rather than
  a destructive database migration or historical-state recovery procedure.

## Generation ranking and serialized evidence (2026-12-16)

The following measurements supersede the historical preview baselines below.
The corrected evaluator marks reports and calibration inputs with
`generation-rank-and-evidence-v1`. It consumes the eligible candidates from
the private PostgreSQL generation loader, including its tie breaks, before
Story packing. The chronological preview no longer supplies any metrics.
Recall, first reciprocal rank and binary discounted gain at 20 use the
candidate order. A duplicate never earns additional credit. Each case has
equal weight. The empty expected set contributes one to recall and discounted
gain and zero to reciprocal rank.

The evaluator reads the Chronicle records from the final serialized Chat
Completions request. It credits the target paragraph in long parents only
when the paragraph survives. It counts relevant whole records, verified
excerpts and budget omissions separately. An excluded, duplicate or missing
candidate is not a budget omission. Both stages check boundaries and
duplicates. Prompt efficiency divides distinct relevant records sent by
estimated serialized context tokens.

Run against a disposable test PostgreSQL database with the repository's
standard test configuration.

```sh
pnpm evaluate:chronicle -- --implementation legacy_hybrid --output tmp/chronicle-evaluation/legacy-baseline.json
pnpm evaluate:chronicle -- --implementation chunked_hybrid --output tmp/chronicle-evaluation/final-chunked.json
```

The unchanged v3 corpus has 21 cases. The fixture now attaches the replacement
fact ID and text to its accepted turn and labels the authoritative fact ID
used by cutoff reads. The short benchmark isolates optional Chronicle by
holding protected layers empty. It uses synthetic embeddings and an offline
writer with history revision 2. These measurements do not estimate live model
quality. The checked-in profile retains its existing weights and selection
date. Only the measured metrics and their version changed.

| Implementation | Recall at 5 | At 10 | At 20 | MRR | nDCG at 20 | Writer recall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Legacy hybrid | 47.62% | 47.62% | 54.76% | 0.4535 | 0.4981 | 95.24% |
| Chunked hybrid | 52.38% | 52.38% | 59.52% | 0.4995 | 0.5457 | 95.24% |

Both implementations sent 23 relevant whole records, zero excerpts and
omitted one relevant record for budget. The 1,024-token case ranked the
summary first but could not pack it whole. This summary is ineligible for
narration excerpts. Both stages recorded zero duplicates and zero boundary
leaks. Calibration rejects a preview-era baseline even if its corpus hash
matches. Treat changes to production weights as separate decisions.

### Long campaign and semantic comparison

Run the two focused integration cases on the isolated PostgreSQL test setup.

```sh
pnpm exec vitest run --config vitest.integration.config.ts tests/integration/story-continuity-evaluator.integration.test.ts tests/integration/chronicle-retrieval-evaluation.integration.test.ts -t "traces a long campaign|compares lexical"
```

The [fixture](../../tests/helpers/long-campaign-memory.ts) seeds two campaigns
on one world version with conflicting details and 120 accepted turns each.
Parent and chunk UUIDs are fixed before indexing to resolve tied vector
scores reproducibly. It runs the same 28 questions at 8,000 and 32,000 tokens against a fixed
cutoff. Six details occur in narration alone. Each has a direct question,
an alias, a paraphrase and a reference by turn number. Additional probes
cover corrected narration, failed intent, a superseded fact and a missing
source. The 26 eligible optional sources determine ranking and writer recall.
The protected fact and negative control have their own assertions.

`tmp/chronicle-evaluation/long-campaign.json` records whether the source was
available and eligible, its rank, the layer sent and any omission. Only the
compass scenario goes through a real queued job and the local HTTP writer.
A rejected response leaves turn 120 intact. The retry uses the color only
if present in Chronicle. The test matches the captured body to the persisted
request hash, verifies the switched viewpoint, checks idempotent acceptance
of turn 121 and observes the new detail in the following request. Replacing
turn 122 excludes the displaced result. This tests transport, validation and
persistence with a controlled reply. It does not measure generative ability.

`tmp/chronicle-evaluation/semantic-comparison.json` records a separate run
with disabled embeddings, deterministic synonym vectors, then an unavailable
embedding provider. The same history, query set, actual candidate loader and
serialized writer are used throughout. Both lexical runs sent all six exact
names, aliases and temporal references at each budget. They sent zero of six
paraphrases at 8,000 and two at 32,000. The synthetic control deliberately
knows all six synonym mappings. It sent four of six paraphrases at 8,000
and all six at 32,000. At 8,000 both missed paraphrases ranked twelfth
and the corrected lighthouse detail ranked fourteenth. None fit. No case
included the stale value, the other campaign's color or the superseded fact.

| Mode | Budget | Recall at 5 / 10 / 20 | MRR | nDCG at 20 | Writer hits | p50 / p95 ms |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| Disabled | 8,000 | 76.9 / 76.9 / 76.9% | 0.770 | 0.769 | 20/26 | 153 / 206 |
| Synthetic | 8,000 | 84.6 / 88.5 / 100% | 0.698 | 0.766 | 23/26 | 194 / 248 |
| Unavailable | 8,000 | 76.9 / 76.9 / 76.9% | 0.770 | 0.769 | 20/26 | 123 / 229 |
| Disabled | 32,000 | 76.9 / 76.9 / 76.9% | 0.772 | 0.769 | 22/26 | 179 / 261 |
| Synthetic | 32,000 | 84.6 / 88.5 / 100% | 0.698 | 0.766 | 26/26 | 159 / 269 |
| Unavailable | 32,000 | 76.9 / 76.9 / 76.9% | 0.772 | 0.769 | 22/26 | 193 / 307 |

One local run used 240 chunks, 342,208 bytes of chunk rows measured by
`pg_column_size` excluding auxiliary index storage, seven dimensions, 15
indexing batches and no billable calls. All 56 synthetic queries used the
semantic path. The smaller budget ran first with 28 embedding calls and 26
query-vector cache hits. Replaying at the larger budget used 62 hits and
zero calls. Latency covers planning and retrieval on that machine. Ordering,
cache warmth and synthetic computation confound latency comparisons.
Disabled and unavailable runs recorded lexical fallback with distinct reasons.

### Optional live embedding evaluation

The offline test makes no external requests. For a separately authorized
model, pass the dedicated embedding provider's batch method into the same
helper from an isolated PostgreSQL integration case. Use a new fixture for
each comparison. The caller owns provider resolution, network policy and
credentials. The helper never reads credentials or changes a user's campaign.

```ts
const fixture = await seedLongCampaign(pool, ownerUserId);
const report = await compareLongCampaignRetrieval(pool, fixture, {
  source: "live",
  model: embedding.model,
  providerType: "openai_compatible",
  embed: async (documents) => (await embedding.embed(documents)).embeddings
});
```

Keep live output separate. Treat missing cost as unknown, check the observed
dimensions and ready index, and require semantic mode before attributing
any improvement to the model.

### oMLX comparison, 16 December 2026

Two runs used the dedicated `Qwen3-Embedding-0.6B-bf16` profile, the Nexus
embedding adapter and a new isolated PostgreSQL database each time. The
provider received only synthetic documents and queries. The harness indexed
the fixture with batches of 16, used the production retrieval and planning
code, and inspected the serialized writer input. It did not run the production
indexing worker or ask a live writer to answer. Both runs produced the same
rank metrics, omissions, cache counts and evidence coverage.

The 28 probes at each budget included 26 eligible memories, one protected
fact and one absent source. The last two are excluded from rank and writer
recall. Each row gives the first run's median and 95th percentile for planning
and retrieval, including the provider call when needed.

| Retrieval | Budget | Recall at 5 / 10 / 20 | MRR | nDCG at 20 | Writer hits | Paraphrases | p50 / p95 ms |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| Lexical | 8,000 | 76.9 / 76.9 / 76.9% | 0.770 | 0.769 | 20/26 | 0/6 | 91 / 107 |
| Qwen3 hybrid | 8,000 | 80.8 / 92.3 / 96.2% | 0.631 | 0.710 | 24/26 | 5/6 | 114 / 184 |
| Lexical | 32,000 | 76.9 / 76.9 / 76.9% | 0.772 | 0.769 | 22/26 | 2/6 | 106 / 141 |
| Qwen3 hybrid | 32,000 | 80.8 / 92.3 / 96.2% | 0.631 | 0.710 | 25/26 | 5/6 | 81 / 259 |

The hybrid path recovered more evidence, although relevant results sometimes
ranked lower. Exact and numbered references each scored 6/6 throughout.
The alias “Daykeeper” reached candidate rank 15 but missed the smaller writer
budget. “Solar timepiece” missed both budgets. In a separate check against the
240 vectors, the sundial chunk ranked first for “sundial”, 22nd for “solar
timepiece” and 24th for “Daykeeper”. The semantic search takes 16 per signal.
A larger writer budget alone cannot recover a record absent from the candidate
list. Investigate alias retention and the candidate limit before changing
ranking weights.

All 56 live queries per run used chunked hybrid retrieval. Disabled and
unavailable embeddings used the legacy lexical path and produced the same
writer coverage. No stale correction, superseded fact, cross-campaign value
or false match for the absent source appeared. The protected fact and the
failed attempt's actual outcome remained present.

Each ready index covered 120 parent records, 240 chunks and 1,024 dimensions.
Chunk rows occupied 1,320,920 bytes by `pg_column_size` excluding auxiliary
indexes. Indexing took 2.48–2.78 seconds in the harness and 15 calls
(31,429 input tokens). The 8k pass made 28 calls (759 input tokens) and
recorded 26 query-vector cache hits. The 32k pass reused 62 entries with no
new calls. This order favors the second pass. Query-vector hits are separate
from writer prompt reuse. The provider reported no cost figure.

An initial standalone embedding request returned HTTP 404. Model discovery,
a repeat probe and the two full runs succeeded, including a run without
prior discovery. The cause is unknown. Keep lexical fallback enabled.

#### Query prefix trial

A separate run changed only the test campaign's query instruction. The
document prefix remained empty. The multi-line value was
`Instruct: Given a story question, retrieve passages from earlier turns that answer it.\nQuery: `
with a line feed before `Query` and a trailing space. The sundial chunk rose
from 22nd to second for “solar timepiece” and from 24th to first for
“Daykeeper” in the raw vector check. The writer received 26/26 expected
records at both budgets. All six paraphrases and aliases reached the writer.
Top-ten recall rose from 92.3% to 100%. The 28 cold query calls used 1,443
input tokens, up from 759.

Both campaign editors use single-line text inputs. We also tried this exact
single-line query prefix with no trailing space in a fresh fixture.

```text
Instruct: Given a story question, retrieve passages from earlier turns that answer it. Query:
```

With this value the writer again received 26/26 expected records at both
budgets. All three sundial variants ranked first by raw vector similarity.
Hybrid recall at five was 84.6%, recall at ten was 100%, MRR was 0.642 and
nDCG at 20 was 0.729. The cold pass used 1,443 query tokens, with p50/p95
of 124/331 ms. The warm pass used no new query calls, with p50/p95 of
85/97 ms. Both instruction variants had zero detected leaks or false
matches on the negative control. Their lexical controls matched the original
baseline.

For a campaign using this model, try the single-line **Query prefix** with
a blank **Document prefix**, **Chunked hybrid** and batch size 16. Use
[Save & index](../nexus-guide/chronicle/embeddings.md) and check the effective
mode. A default embedding profile alone does not activate semantic retrieval
in existing campaigns. The corpus is small and the instruction was selected
after seeing misses. Validate on other stories before changing defaults.
The benchmark checks what reaches the writer. Answer accuracy remains untested.
LM Studio and OpenRouter embedding quality remain unverified.

## Historical preview baseline

The deterministic `chronicle-retrieval-evaluation.v3` corpus (SHA-256
`5f9d9a27ab5b8b532e8a051928f051b89b910b836a068ca0bc47d93581af32a1`)
establishes the following label-only baseline for `legacy_hybrid` (generated
locally at `tmp/chronicle-evaluation/final/legacy-baseline.json`, which is not
committed):

- recall@5/10/20: 0.6428571428571429 / 0.6428571428571429 / 0.6428571428571429;
  MRR: 0.6368289280858802; NDCG: 0.6298235421681389.
- duplicate rate: 0; relevant memories per prompt token: 0.0033738191632928477.
- cross-campaign, future-turn, and superseded-fact leakage: 0 / 0 / 0.
- p50/p95 evaluator latency: 6 ms / 16 ms; embedding requests/cost: 7 / 0;
  semantic-only hits: 8; promotions/demotions: 196 / 194. A promotion or
  demotion is an entry whose selected rank improves or worsens, respectively,
  against the deterministic lexical-only ordering for that same preview.

Each ordinary ranking case declares `distractorCount` in-scope authorized
memories that compete for the same prompt slots and requests a 4,096-token
budget so more candidates are eligible than the diversity policy can select.
The three long-parent cases retain their exact 1,024, 2,048, and 4,096-token
budgets, each with 24 distractors, so tight-budget selection is measured without
changing its production ranking labels. Without this discrimination, every grid
candidate scored a perfect recall, the quality keys tied, and profile selection
collapsed onto tie-breakers instead of retrieval quality.

The report contains fixture labels, hashes, ranks, and aggregates only; it
does not persist prompt or Chronicle content.

## Calibrated production profile

The evaluator selected the checked-in `chronicle-retrieval-profile-v2` profile
from the exhaustive 567-profile bounded-coordinate grid: RRF `k=20`; query
variant weights entity-expanded/scene/open-thread `1 / 0.75 / 1`; lexical/entity
signal weights `0.75`; recency/chronology signal weights `0.75`; and a
per-signal candidate limit of `16`. Its diversity policy selects at most 16
parents and two parents per turn, includes adjacent narration, and uses
semantic/kind/entity values `4 / 1 / 0.5`.

Against the same corpus, the selected profile produced recall@5/10/20 of
`0.7142857142857143 / 0.7142857142857143 / 1`, MRR
`0.6537698412698413`, NDCG `0.7615948030961166`, duplicate rate `0`, and
`0.005273566249176005` relevant memories per prompt token. Calibration recorded
p50/p95 evaluator latency of `6 / 28 ms`, zero embedding requests/cost from a
warm cache, and leakage `0 / 0 / 0`. A separate selected-profile evaluator pass
recorded `6 / 33 ms` and seven requests/cost `0`; both latency readings satisfy
the v3 legacy-derived p95 gate. The profile values are evaluator-generated rather
than hand-selected.

The final selected-profile artifact retained every tight-budget label within
its requested budget:

| Case | Expected-label rank | Prompt tokens / budget | Leakage (cross / future / superseded) |
| --- | ---: | ---: | ---: |
| `long-parent-budget-1024` | 3 | 384 / 1,024 | 0 / 0 / 0 |
| `long-parent-budget-2048` | 12 | 523 / 2,048 | 0 / 0 / 0 |
| `long-parent-budget-4096` | 16 | 554 / 4,096 | 0 / 0 / 0 |

Query planning keeps the deterministic action, entity-expanded, scene, and
open-thread order and all existing per-variant limits. The action is always
retained. Later variants are omitted only when NFKC-normalized substantive terms
and entity IDs are both already covered; the fixed connective set prevents
formatting words from manufacturing novelty. The v3 `repeated-hint` case records
safe cache-derived `queryVariants` metadata and reduced cold-cache variants from
three to two without a ranking, leakage, or tight-budget regression.

Selection is reproducible from the corpus alone. Wall-clock latency and
embedding request counts are recorded as diagnostics but are excluded from the
selection keys: p95 is measurement noise and the request count depends on how
warm the query cache happened to be when a candidate ran, so including either
made calibration choose a different profile on every run. Latency remains a
pass/fail gate. Because those diagnostics are not reproducible, the staleness
check in `pnpm evaluate:chronicle -- --implementation chunked_hybrid` compares
only the deterministic metrics and fails when retrieval changes land after
calibration without the profile being regenerated.

Generation uses this profile only when a campaign is explicitly configured
for `chunked_hybrid`. Calibration does not update campaign configuration, so
existing and newly defaulted campaigns remain on `legacy_hybrid` until an
operator or future explicit product action opts them in.

## Ranking repair (2026-12-07)

Sentence-length directions often missed old events. The ranking changed for
every campaign at once, with no new protocol, setting, or migration:

- **Keywords are weighted by rarity.** A query word weighs `ln(1 + N / n)`, where
  `N` is the number of records the request may read and `n` is the number that
  contain the word. A record's score is the share of the query's total weight
  that it contains. Previously every word had to match. The weights come only
  from records inside the owner, campaign, world-version, and turn scope. The
  chunked search, the legacy lookup, and the fact queries share
  `weightedLexicalScoreCtes`.
- **Quotation marks, `or`, and a leading minus are plain text.** A direction is
  prose, not search syntax.
- **A named character's aliases extend the direction.** Sent alone, a one-word
  alias gave a perfect score to every record that contained it.
- **Recency counts once.** Turn passages and historical facts no longer get
  importance or kind ranks, because those repeated the recency order.
  Summaries and open threads keep them.
- **The temporal signal needs a turn that the player names.** Without one, it was
  measured from the present and repeated recency.

The calibrated profile above is unchanged. After the repair, its staleness check
passes with the recorded metrics.

The benchmark cannot see these defects. It uses the preview path, queries of one
to four words, and no overflow facts, and it scored the same before and after.
`tests/integration/chronicle-generation-recall.integration.test.ts` covers them on
the path that generation uses.

## Turns found by their leader (2026-12-07)

A turn calls the character who leads it "you", so its text often never names them.
Once the point of view can change, a direction such as "ask Alden what he
promised" would miss the turns Alden led.

- **The rule applies only after a switch:** the job uses a point-of-view context
  policy, and the accepted turns and the chosen character together have more than
  one leader. Otherwise every query is unchanged.
- **A led passage counts as an entity match** when the direction names its leader
  and shares at least one keyword with it. Leading a turn is not enough on its own.
- **Led passages are ranked in their own list,** by keyword score. In a shared list,
  passages that merely mention the character would fill the limit.
- **The fusion profile is unchanged.** Only the best entity rank of a passage counts.
- **The legacy path follows the same rule.**
- Merged characters are followed, and the owner, campaign and turn cutoff still apply.

`tests/integration/point-of-view-retrieval.integration.test.ts` covers both paths.

## Long-campaign behaviour

A scaling review of 100-plus-turn campaigns measured retrieval against a real
database and found the retrieval path healthy but the indexing path unable to
keep up. Chunked previews cost roughly 115 ms at 100 turns (303 chunks) and
253 ms at 200 turns (603 chunks), which is immaterial next to story
generation, and chunked selection stayed at exactly 16 parents at every
campaign length. Growth itself is bounded by design: the living campaign
summary and open-thread records are singletons updated in place, because
`chronicle_memories` is unique on `(campaign_id, turn_id, memory_kind)` with
`NULLS NOT DISTINCT`, so a campaign accumulates roughly one derived parent per
accepted turn.

Seven changes came out of that review.

1. **Incremental parent selection.** `loadForClaim` previously returned every
   parent in scope and the worker re-embedded all of them, while the job's work
   signature changes on every accepted turn. A single turn therefore triggered a
   complete re-embed of the campaign, making per-turn indexing cost grow with
   campaign length and total cost grow quadratically. Parents that already hold
   terminal chunks at their current content hash and protocol version are now
   filtered out in SQL, so a turn costs work proportional to what actually
   changed. `totalParents` still counts every parent in scope so the worker's
   mid-run parent-total invariant is unaffected. Because skipped parents mean the
   committed parent is no longer the cursor's immediate successor,
   `commitParentBatch` now fences on the parent's own identity while still
   requiring it to be strictly ahead of the durable cursor.
2. **Resumable progress across appended parents.** Any signature change used to
   clear the durable cursor, so a turn accepted during a long initial backfill
   restarted it from zero and the readiness gate could never be reached on an
   actively played campaign. `chronicle_chunk_jobs.processed_signature`
   (migration `0077`) records the signature of the parents at or before the
   cursor. When it still matches, the cursor is preserved and the job resumes;
   when an already-processed parent changed, the cursor is cleared and the job
   restarts, so a stale prefix can never be skipped.
3. **Batched embedding by default.** Unknown provider batch capacity resolved to
   one document per request, making a reindex cost one HTTP round trip per chunk
   and dominating indexing time. The unknown default is now 16, still lowered by
   the campaign batch size and still overridable with `embeddingMaxBatchItems`.
   Safety is unchanged: `assertCompleteEmbeddingBatch` rejects any response that
   does not return one vector per requested document.
4. **Vectors loaded once per preview.** The authorized-chunk projection rendered
   `embedding::text` for every candidate, and a chunked preview issues up to 17
   rank queries, so the campaign's vectors were serialised once per signal per
   variant. Vectors are needed only for the maximal-marginal-relevance penalty,
   so they are now fetched in a single query for the fused candidate set.
5. **Bounded legacy chronological coverage.** Legacy retrieval added every turn
   memory for chronological coverage and relied on the token budget to trim,
   so a 100-turn campaign put 100 Chronicle entries into the prompt and crowded
   out relevance-selected entries. Coverage is retained as a deterministic
   evenly-spaced sample of at most 32 entries, so early, middle, and late
   history all survive within a bounded size.
6. **Authorized rank batching by signal family.** Chunk retrieval now executes
   semantic, full-text, entity, and static ranking as at most four sequential
   statements on the preview transaction. Each statement materializes the
   owner/campaign/world-version/cutoff authorization CTE before its parameterized
   request rows. Request ordinals and per-request `signal_rank` preserve the
   exact ordered rows supplied to rank fusion; the five protocol-owned static
   signals share one fixed `UNION ALL` statement. User query text, entity IDs,
   vectors, scope IDs, and temporal anchors remain query parameters.

   A same-container Docker PostgreSQL comparison used identical deterministic
   100-turn and 200-turn fixtures, five warmups, 30 measured warm-cache previews,
   and the selected v3 profile. The pre-batch code was loaded from commit
   `5e1ff83` while the Task 5 implementation used the working tree, both against
   the same PostgreSQL instance. The pruned query plan produced ten individual
   rank statements before and four family statements after:

   | Turns | Before p50 / p95 | After p50 / p95 | Rank statements before / after |
   | ---: | ---: | ---: | ---: |
   | 100 | 44.610 / 49.687 ms | 46.968 / 53.988 ms | 10 / 4 |
   | 200 | 74.145 / 79.337 ms | 76.183 / 85.372 ms | 10 / 4 |

   The measured wall-clock samples increased 5.3%/8.7% at 100 turns and
   2.7%/7.6% at 200 turns for p50/p95 respectively. This result is recorded
   rather than interpreted as a universal latency guarantee: the acceptance
   gate is unchanged retrieval accuracy and fewer rank statements, not a fixed
   wall-clock threshold.
7. **Page-wide parent embedding batches.** The chunk worker prepares up to eight
   parents, flattens their embeddable chunks in stable parent/chunk order, and
   applies the existing provider item and token limits across that page. Vector
   evidence remains parent-specific for each sequential fenced commit, while
   every provider result used for cost recording is attached only to the first
   parent transaction in the page. A later failed commit therefore leaves the
   earlier cursor and its provider costs durable without duplicating those costs
   on the uncommitted suffix.

   A controlled in-memory worker comparison on the same Windows machine and
   Node/Vitest runtime used one-chunk parents, provider capacity eight, the same
   deterministic provider fixture with a requested 5 ms delay, five warmups,
   and 20 measured samples. The before shape returned one parent per load to
   reproduce the former paging behavior; the after shape returned all eight.

   | Shape | Parent loads | Provider calls | Embedded chunks | Committed parents | Median elapsed |
   | --- | ---: | ---: | ---: | ---: | ---: |
   | Before | 8 | 8 | 8 | 8 | 125.646 ms |
   | After | 1 | 1 | 8 | 8 | 15.386 ms |

   The provider-call acceptance gate is the deterministic reduction from eight
   to one. The elapsed values describe only this fixture and machine; they are
   recorded as diagnostic evidence, not as a production latency guarantee.

Together these keep per-turn indexing proportional to changed content rather
than campaign length, which is what allows the readiness gate to be reached and
held on a campaign that is being actively played.

## Final verification evidence

The final evidence was generated on 2026-08-19 from the post-Task-6 tree. The
ignored artifacts are
`tmp/chronicle-evaluation/final/legacy-baseline.json` (SHA-256
`4b1bbcbc7e119d2f697dd28698ac4061608c12f538698d62fe5dc4914c006ba3`)
and `tmp/chronicle-evaluation/final/chunked.json` (SHA-256
`86331444de202052216deb99de39f09ec3e89b2b2bc969cba5b06f270c74246a`).
These are the final generated evaluator results, distinct from the earlier
task-local `v3-before`, calibration, and variant-ablation reports.

The final chunked artifact's corpus hash is
`5f9d9a27ab5b8b532e8a051928f051b89b910b836a068ca0bc47d93581af32a1`,
which exactly matches the checked-in generated profile. Its deterministic
metrics also exactly match the profile: recall@5/10/20
`0.7142857142857143 / 0.7142857142857143 / 1`, MRR
`0.6537698412698413`, NDCG `0.7615948030961166`, duplicate rate `0`, relevant
memories per prompt token `0.005273566249176005`, semantic-only hits `5`,
promotions/demotions `159 / 160`, and leakage `0 / 0 / 0`. Final-run p50/p95
was `6 / 33 ms` with seven embedding requests and cost `0`; these diagnostics
are allowed to differ from the warm-cache profile values as described above.

The repository-local Windows launcher was required because `pnpm exec vitest`
did not resolve the installed Vitest shim in this linked worktree. The exact
executed PostgreSQL command was:

```powershell
.\node_modules\.bin\vitest.CMD run --config vitest.integration.config.ts tests/integration/chronicle-retrieval-evaluation.integration.test.ts tests/integration/chronicle-chunk-retrieval.integration.test.ts tests/integration/chronicle-chunk-repository.integration.test.ts tests/integration/chronicle-contract-matrix.integration.test.ts tests/integration/chronicle-turn-immutability.integration.test.ts
```

Docker reported `infinitequest-integration-postgres` running, the isolated
database applied migrations through `0077`, and Vitest reported five files and
50 tests passed with no skipped tests. The executed cases prove owner,
campaign, and world-version authorization; `throughTurnNumber` cutoff before
ranking and expansion; exclusion of cross-campaign, future-turn, and
superseded-fact rows; exact rank-family ordering; rebuild and chunk-commit
fencing; and accepted-turn immutability.

An additional dedicated evaluator database retained one sanitized accepted
turn outside the evaluator's rollback transaction. Before and after the legacy
and chunked final evaluator commands, this read-only query captured the full
ordinary row plus PostgreSQL physical-row version:

```sql
SELECT jsonb_build_object('row', to_jsonb(t), 'xmin', xmin::text)::text
  FROM turns t
 ORDER BY owner_user_id, campaign_id, turn_number, id;
```

The before and after snapshots were byte-for-byte equal: one row, 662 bytes,
and SHA-256
`b3ebb664cd0dffc7350e3f68d58e0d26ee41a854b7e9ceda0ddc38e8b0b3ac94`
on both sides. The integration immutability case separately repeats the same
row-plus-`xmin` equality checks after rebuild, retrieval, indexing, correction,
and branching work. No accepted turn or authoritative Chronicle parent repair
is part of rollout or rollback.

The 100-turn/200-turn timings and eight-parent worker timings in the preceding
section remain the controlled Task 5 and Task 6 measurements; the final
evaluator does not remeasure those different fixtures. The final PostgreSQL
suite re-executed their statement-count, result-order, provider-cost, and fenced
commit contracts. In particular, the measured rank statement reduction remains
`10 -> 4` despite the honestly recorded wall-clock increases, and the controlled
eight-parent provider-call reduction remains `8 -> 1` with median elapsed time
`125.646 -> 15.386 ms`.

## Future enhancements

Future work may expose bounded provider capability controls and versioned chunk
policy presets, but must not present one unrestricted embedding-context value.
Provider limits and chunk granularity are different concerns: changing provider
limits affects request validation and batching, while changing chunk target or
overlap changes derived content identity and requires a complete compatible
rebuild plus retrieval recalibration.

Chronicle retrieval should also gain a typed, privacy-safe per-turn audit that
separately records the configured and effective retrieval implementations,
semantic versus lexical use, dedicated embedding resolution (including
historical text-role fallback in older audits), provider call versus cache use, and any sanitized fallback
reason. Operational shadow telemetry remains best-effort and retention-bound;
the accepted-turn audit must be written atomically with the turn and must not
rewrite existing accepted turns.

The source investigation, proposed contract, implementation sequence, test
matrix, privacy boundary, and effort assessment are recorded in
[Chronicle retrieval audit and embedding controls future enhancement](../review/chronicle-retrieval-audit-future-enhancement.md).
