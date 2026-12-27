# Deployment Runbook

Extracted from `AGENTS.md` during the 2026-08-01 instruction-file migration. Operational detail for Compose/Swarm deployment and ongoing ops; see `AGENTS.md` for the load-bearing architecture rules that stayed there.

## Compose and Swarm Deployment Modes

Build one versioned Nexus application image and use the same runtime configuration contract in both deployment modes. Do not create Compose-only application logic or a separate local implementation. The image should expose explicit roles such as `all`, `api`, `worker`, and `migrate` through its entrypoint or command.

The default local `compose.yaml` steady state contains two containers:

1. **`infinitequest-app`**: runs the web/API and worker roles together for simple local development and testing.
2. **`postgres`**: runs the pinned PostgreSQL major version and required extensions with a health check and named persistent volume.

The application must connect to PostgreSQL through the Compose service name, retry database readiness with bounded backoff, and expose application liveness and readiness checks. Do not rely solely on startup ordering. Do not publish the PostgreSQL port to the host by default; add an explicit development override when direct database access is needed.

The Swarm stack uses the same application image but runs API and worker roles as separate services so they can scale and roll independently. It receives the external PostgreSQL connection through Swarm secrets/configuration and contains no `postgres` service. Static web assets may be served by the API service or an explicitly introduced web service, but this choice must not change API contracts or persistence behavior.

Use `node-pg-migrate` from the same application image. The combined Compose role and every Swarm API replica run the standard migration check before serving traffic; PostgreSQL advisory locking serializes schema changes so exactly one replica applies pending work while the others wait. Worker-only replicas verify and wait for the current schema rather than applying migrations. A new database is initialized automatically, including the initial user. Online migrations apply automatically; migrations explicitly named with the `.maintenance.sql` suffix require a reviewed backup and operator opt-in on an existing database.

Keep local PostgreSQL compatible with the Swarm database: pin the same supported major version, enable the same required extensions, apply the same migrations, and test the same transaction and isolation behavior. If vector search uses a PostgreSQL extension, include the same extension and version in both environments.

Maintain separate deployment manifests where orchestrator behavior differs:

- Root `compose.yaml` for the two-container local environment.
- Optional `compose.override.yaml` for developer-only ports or mounts.
- `deploy/swarm/stack.yaml` for replicated services, configs, secrets, health checks, placement, updates, and rollback policy.

### System Archive validation topology

The base Swarm stack deliberately sets `SYSTEM_ARCHIVE_ENABLED` to `false`, even when an environment variable has another value. Its API and worker replicas use node-local bind mounts and may be scheduled on different nodes, so enabling System Archive in that topology could leave durable transfer files visible to only one role.

For a reviewed, non-production source-to-empty-destination validation drill only, render `deploy/swarm/stack.yaml` together with `deploy/swarm/system-archive-validation.override.yaml`. The override requires an explicit gate value and `SYSTEM_ARCHIVE_VALIDATION_NODE`; it places exactly one API and one worker replica on that hostname. Before deploying such a reviewed drill, ensure the named node has both `ASSET_STORAGE_ROOT` and `ARCHIVE_STORAGE_ROOT` host roots mounted with the required permissions. Returning to the base stack disables System Archive again.

Do not use the validation override for multi-node production. A future multi-node enablement needs shared asset and archive storage mounted identically on every eligible API and worker node, not merely identical container path strings, plus separate explicit production approval. Root Compose enables System Archive by default through its environment expansion and does not have this split-role, node-local bind-mount topology.

Compose credentials may come from an ignored local environment/secrets file with a committed redacted example. Swarm credentials must use Swarm secrets. The application should support file-based secret inputs so the same image can consume either mechanism without placing credentials in image layers or source control.

## PostgreSQL baseline through migration 0133

Fresh installations apply `0133_baseline.sql` once. Start new migrations at `0134`. The baseline includes the extensions, schema, initial owner and installation Settings singleton.

Before upgrading the existing tenant, take a restorable backup and drain the old services. Run the new migrate or combined role first. Under the normal migration lock it recognizes the complete original ledger by the digest of all 133 names and atomically replaces those rows with `0133_baseline`, using the latest recorded application time. This operation touches only migration metadata. Partially migrated databases must reach 0133 using the prior release first. Workers wait for the migrator to finish. Verify `SELECT name FROM schema_migrations ORDER BY id` shows the baseline on this release, then start the new services. Re-preview pending System Archive imports after the migration watermark changes.

Rolling back to a binary that expects the original ledger requires the matching pre-upgrade backup. Account for intervening writes before restoring it. Historical SQL used by regression tests is packaged only as a test fixture.

## Deployment and Operations

Provider failure evidence uses the additive nullable physical-attempt diagnostic column. Back up first; deploy the migration, compatible API/workers, then frontend. Retain the column and captured rows on rollback. Validate a naturally occurring failure or an explicitly authorized copied-campaign canary; implementation does not authorize deployment or paid probing. Follow the [provider failure diagnostics runbook](./provider-failure-diagnostics.md) for scoped read-only queries and request-ID correlation.

Swarm services must define health checks, resource expectations, restart behavior, and conservative rolling-update and rollback policies. API and worker replicas must coordinate through the database or an explicitly introduced durable queue; do not rely on process-local locks or memory for correctness.

Compose and Swarm must use the same schema migrations, initial-user bootstrap, provider configuration, job semantics, and API contracts. Add deployment smoke tests that start the two-container Compose environment, wait for PostgreSQL and application readiness, verify migrations and initial-user ownership, and exercise one database-backed API operation. Validate the Swarm stack configuration separately even when CI cannot launch a full multi-node swarm.

### Build provenance

Every image build must record the source commit and working-tree cleanliness so a running container can be traced back to what actually produced it. `scripts/build-metadata.mjs` reads `git rev-parse HEAD` and `git status --porcelain` and prints `NEXUS_BUILD_COMMIT`, `NEXUS_BUILD_DIRTY`, and `NEXUS_BUILD_DATE` as shell assignments; the runtime image exposes them as `NEXUS_BUILD_COMMIT`, `NEXUS_BUILD_DIRTY`, and `NEXUS_BUILD_DATE` build args/env vars, and `applicationMetadata()` (`services/api/src/app-metadata.ts`) surfaces them as `commit`, `dirty`, and `builtAt`. Build with:

```bash
env $(node scripts/build-metadata.mjs | xargs) docker compose build infinitequest-app
```

Do not deploy an image with `dirty: true` to production; treat it as a local/diagnostic build only.

The root `pnpm build` command builds both Vite clients, then runs `pnpm precompress:web-assets`. That final step uses Node's built-in zlib to create beneficial gzip and Brotli siblings for allowlisted HTML, JavaScript, CSS, and SVG files under only `apps/web/dist` and `apps/web-next/dist`. It always creates both encodings for the legacy `index.html`, legacy `story.html`, and replacement `index.html` entry points. It fails the build if an entry is missing, a public root is invalid, or a symlink appears in either public root. Keep the producer after both client builds so Vite has finished clearing and writing the dist directories before variants are created. The API serves these siblings only through `/nexus/`, `/story`, and `/app/`; direct `.br` and `.gz` URLs are denied, stable files retain revalidation, and range requests use identity bytes. API JSON, SSE, PhotoSwipe, and System Archive downloads are outside static compression.

### Durable AI authoring rollout and rollback

`AI_AUTHORING_JOBS_ENABLED` is a compatible API-and-worker capability gate and defaults to `false`. Deploy the API and worker binaries that understand the durable authoring tables before setting it to `true`, and pass the same value to both Swarm roles. The client must use the capability returned by the API and retain its synchronous compatibility flow when durable authoring is unavailable; do not infer availability from a browser build or environment value.

While the gate is `false`, compatible workers continue their ordinary bounded authoring-retention tick. This cleans expired seven-day proposal checkpoints and thirty-day applied receipts without admitting new durable proposals or calling an authoring provider. A rollback returns the gate to `false` and keeps the additive tables, existing unexpired rows, and scrubbed expired terminal rows. It does not require a down migration or an immediate purge.

See [Durable AI authoring operations](./ai-authoring.md) for the retention deadlines, rendered configuration checks, worker cadence, and recovery procedure.

### Web interface build and rollback

The `/app/` interface has one build. The former `VITE_UI_COMPONENTS` build argument no longer exists; remove it from any image build command that still passes it. To return to an earlier interface, deploy the previous tested image. No database change or browser preference change is involved.

Use structured logs with correlation IDs for campaign, generation job, model request, and accepted turn. Record prompt size, retrieved-memory identifiers, context utilization, model and endpoint identity, recovery attempts, validation results, and latency without logging credentials, private reasoning, or unnecessary sensitive story content.

Database migrations must be ordered, repeatable, reviewed, and safe for the deployed application version. Prefer backward-compatible expand/contract changes so rolling API replicas can coexist. Applied online migrations are automatic; destructive or downtime-requiring `.maintenance.sql` migrations must remain exceptional and require an explicit operator opt-in on an existing database. Back up authoritative database data and test restoration. Treat embeddings and summaries as rebuildable unless operational requirements later make their backup worthwhile.

### Durable prepared-attempt cost rollout

Migration `0101_durable_campaign_physical_attempt_costs` is an online, additive accounting migration. It widens `provider_cost_events.amount` to unconstrained `numeric` and backfills completed Story and illustration prepared attempts only when their live parent job still proves the owner, campaign, profile, and provider attribution. Deploy API and worker code that writes campaign cost events before cleanup workers remove jobs or profiles, then let the normal migration lock apply `0101`; no feature flag or backfill rerun is required. Cost events remain the campaign accounting authority after job, rewind, and profile cleanup.

The migration deliberately leaves orphaned physical attempts un-attributed because there is no safe campaign owner to invent. It also preserves the amount already stored by historical cost events: widening the column prevents new truncation but cannot recover fractional digits rounded before the migration. Rollback keeps the additive event rows and widened column; use a compatible application build and investigate any historical correction explicitly rather than reconciling charges automatically.

### Recoverable generation reviews

Current malformed main output pauses for an explicit review; it does not dispatch an automatic schema or mechanics rewrite. A user may choose full Retry, which starts the existing replacement workflow, or a version-2 fact-format repair only when the stored offer binds the original response, producing request, and repair plan. Historical automatic-repair checkpoints remain readable for audit and safe resume compatibility, but operators must not create or reinterpret them as current automatic work. Preserve the original provider response and request evidence while a review is pending; do not replace them during recovery.

For rollback, do not allow an older worker to claim a job with a pending, authorized, or applied version-2 review. Keep compatible workers available until those jobs finish or stop dispatch and restore compatible code before resuming them.

### Story context integrity upgrade and rollback

Use this sequence for the story-context integrity protocol. It is an operator
handoff, not a deployment action performed by application code.

1. Take the normal PostgreSQL backup and confirm the restoration procedure.
   Inventory campaign context budgets, provider settings, and prompt overrides
   without recording credentials. Export representative non-production campaign
   copies for canaries.
2. Stop new generation intake. Let running jobs finish or explicitly cancel
   them, then inventory queued and recoverable jobs with their protocol version.
3. Apply only the additive migrations. Deploy API, runtime, and worker binaries
   with compatible protocol support together; do not leave a mixed worker pool
   able to consume a new snapshot.
4. Classify jobs from an incompatible old protocol as recoverable with the
   upgrade action. Preserve their snapshots and rejected output under normal
   retention. Do not reinterpret them using the new protocol.
5. Run copied-campaign canaries: short, long, corrected-state, and event-heavy.
   Exercise 32K and a genuinely supported larger provider window. Check payload
   contents, commit/replay/next-turn behavior, actual provider usage, and
   latency. A model's advertised context size alone is insufficient.
6. Re-enable intake only after canaries pass. Monitor overflow and recovery
   rates, extension failures, omitted recent-turn counts, token usage, and
   latency using safe telemetry.

For rollback, stop intake and drain or cancel new-protocol jobs before changing
binaries. Keep the additive schema and accepted turns. Before an old reader is
used, run compatibility coverage for empty continuity summaries, 500 threads,
and new private snapshots. If that reader cannot represent accepted new state,
retain a compatible reader while generation stays disabled; never truncate state
to make an old binary run. Backup restoration is a separately coordinated
recovery decision that accounts for turns accepted after the backup; ordinary
rollback does not delete accepted turns.

Existing campaign repair is separate from upgrade. A reviewer must approve a
source-linked proposal showing current/proposed values, source revision,
ambiguity, and precedence of later user corrections. Apply it through a
revision-checked state edit and then rebuild derived memory. Do not use a model
to invent a fact absent from retained authoritative sources.

### Story-only campaign-policy rollout and rollback

Migration `0094_story_generation_policy.sql` is additive. Before applying it,
stop new turn intake and let queued, running, and recoverable generation jobs
finish or resolve them deliberately. Stop old workers and record zero old worker
processes and zero old leases; an old worker cannot safely be fenced by a new
policy snapshot.

Apply the migration, then deploy compatible API, worker, and player builds.
Use copied-campaign canaries for Action and Story Direction: inspect the
provider operation list, accepted commit, state preservation, and the next turn
before intake resumes. The policy captures its prompt identity at queue time,
so do not change a campaign style to alter in-flight work.

To roll back, stop intake, resolve jobs that use the new policy, and stop the
compatible workers before an older binary can claim a job. Keep the additive
schema, policy rows, and accepted history. Do not down-migrate, bulk-reset
campaigns, or delete policy records to make an older reader start; retain a
compatible reader while generation is disabled when needed.

## Chronicle chunked retrieval staged rollout

New campaigns created from a world select `chunked_hybrid` with shadow comparison enabled. If the owner has an enabled default embedding profile with an embedding model configured, creation enables Semantic Retrieval and queues chunk indexing automatically. This may incur provider charges. Otherwise, select an enabled embedding profile and model in campaign settings and choose **Save and index** (**Save & index** in Nexus) to enable indexing. Existing campaigns with a text-role assignment retain their records and vectors and use lexical retrieval until reconfigured. Existing dedicated embedding assignments remain usable. Check readiness before relying on semantic scores. No migration or vector deletion is required for this change.

The staged procedure below applies when deliberately moving an existing legacy campaign to chunked retrieval. It is not the default creation workflow; see [retrieval modes](../nexus-guide/chronicle/retrieval-modes.md).

Use this sequence:

1. Back up the authoritative database and prove restoration. Deploy compatible API and worker code before enabling shadow comparison. Apply migrations `0072` through `0077` under the normal migration lock, then confirm both old and new replicas tolerate the expanded schema during any rolling overlap. All of these are ordinary online migrations; none carries the `.maintenance.sql` suffix, so none requires operator opt-in.

   Upgrading a database that already holds a chunk index is additive and does not rebuild it. `0076` narrows `embedding_skip_reason` to the closed sanitized set, which every previously written value already satisfies, and `0077` adds a nullable `processed_signature`. No turn, Chronicle memory, chunk, or vector is rewritten. Indexing is incremental, so the first job enqueued after the upgrade finds no parent needing work on an already-covered campaign. Two bounded one-time effects are expected. A job that was queued or running at upgrade time has no recorded prefix, so its durable cursor is cleared and it rescans from the first parent; because indexing is incremental this rescans rather than re-embeds, and parents already chunked at their current content are skipped. Separately, a job resumed with a capability fingerprint recorded before the batching default changed clears that campaign's chunk vectors and re-embeds them once, which is the existing behaviour for any capability change. The campaign continues on its complete legacy retrieval path while either completes. Older replicas tolerate the new schema during a rolling overlap because they only write values the new constraint accepts and ignore the added column.
2. For each existing campaign selected for this staged rollout, retain `legacy_hybrid` production selection and initially leave shadow disabled. Enqueue `index_memory_chunks_v2` only after the compatible worker is live.
3. Monitor job leases, progress, provider health, fixed fallback codes, and compatible coverage. Wait for 100% terminal coverage: every current parent hash has at least one current `chronicle-chunk-v1` chunk in terminal `embedded` or sanitized `skipped` status, every current chunk is terminal, at least one current chunk is embedded, and the latest chunk job is completed or absent. A fully sanitized-skipped index uses the complete legacy path with the existing `chunk_index_not_ready` fallback; a partially ready campaign also continues through the complete legacy path.
4. Establish the deterministic label-only legacy baseline, calibrate the generated production profile, and verify the final chunked result:

   ```powershell
   pnpm evaluate:chronicle -- --implementation legacy_hybrid --output tmp/chronicle-evaluation/legacy-baseline.json
   pnpm evaluate:chronicle -- --calibrate --baseline tmp/chronicle-evaluation/legacy-baseline.json --write-profile packages/domain/src/generated/chronicle-retrieval-profile-v2.ts
   pnpm evaluate:chronicle -- --implementation chunked_hybrid --output tmp/chronicle-evaluation/final-chunked.json
   ```

   Run these commands only against a dedicated non-production calibration database. Never point `TEST_DATABASE_URL` at a production or shared authoritative database: the fixture data is rolled back, but the evaluator applies pending migrations before opening that transaction. When `TEST_DATABASE_URL` is unset, the evaluator starts the repository's dedicated local test PostgreSQL service and uses its test database. Calibration evaluates the deterministic fixture corpus in a PostgreSQL transaction, writes a source profile only when requested, and does not update campaign configuration. Review recall, NDCG, duplicate rate, leakage, prompt-token efficiency, latency, and embedding-request gates before deploying a changed generated profile.
5. Enable shadow comparison for a small set of ready campaigns while keeping their production implementation on `legacy_hybrid`. Compare lexical, legacy-hybrid, and proposed chunked ranks, fixed fallback codes, selection flags, latency, token estimates, and provider/cache cost identifiers. Shadow execution and telemetry are best-effort and never change production selection.
6. After diagnostics meet the release criteria, explicitly set only the selected ready campaigns to `chunked_hybrid`. Recheck context previews, production selection flags, provider health, fallback rate, generation latency, and continuity. Do not bulk-convert other existing campaigns. New campaigns created from a world use the creation defaults described above.

There is no reranking stage and no reranker provider dependency. The generated chunked profile combines semantic, lexical, entity, recency, and chronology ranks with weighted reciprocal-rank fusion, followed by deterministic duplicate and diversity controls.

### Retention and sensitive-data boundary

The independent query-embedding cache retains entries for 7 days and enforces at most 256 entries per campaign. Safe retrieval telemetry retains runs for 30 days and enforces at most 5,000 runs per campaign. Cache and telemetry cleanup are derived-data operations and must not lock or rewrite accepted turns.

Telemetry may contain hashes, scoped IDs, ranks, fixed reason and fallback codes, protocol/profile versions, latency, token estimates, provider fingerprints, selection flags, and cost identifiers. It must not contain raw queries, actions, narration, prompts, responses, credentials, provider endpoints, or raw errors. Logs follow the same boundary.

### Configuration rollback

Rollback does not require a down migration or deletion. Return all opted-in campaigns to legacy production and disable shadowing:

```sql
UPDATE campaign_memory_configs
   SET retrieval_implementation = 'legacy_hybrid',
       retrieval_shadow_enabled = false,
       updated_at = now()
 WHERE retrieval_implementation <> 'legacy_hybrid' OR retrieval_shadow_enabled;
```

This leaves accepted turns, parent Chronicle memories, chunk rows, and vectors intact. Keep legacy vectors until a separately reviewed removal plan is approved; their presence preserves immediate configuration-only recovery. Repair or rebuild derived chunks after the application is stable, shadow selected campaigns again, and require a new explicit opt-in before returning to chunked production.

## Story token estimates

Canonical story generation uses the shared `story-token-estimate-v1` heuristic
for protected context, optional context selection, the fixed prompt envelope,
and the final serialized provider request. It does not treat character length
as token usage. ASCII text uses the greater of the domain estimate and a
characters/3 floor; non-ASCII runs use UTF-8 byte length as a conservative
fallback. These are estimates, not measurements from the selected model's
tokenizer. Multilingual or unusual content can still be overestimated or
underestimated for a particular model.

The campaign budget limits story context. The effective provider/job window
limits the complete request, including instructions and transport envelope,
plus the reserved output and the existing input safety allowance (20% of the
request estimate plus 1,024 tokens). The input allowance is applied once to
the request; output space is reserved once. Optional Chronicle records may
be omitted to fit, but protected authority is never silently truncated.

New context and budget-failure diagnostics identify estimated counts and the
estimator version. Historical diagnostics without this metadata remain
readable. Provider-reported input usage is a separate observation; do not
compare character totals directly to token budgets or use one observed
character/token ratio as a universal conversion.

Before releasing an accounting change, replay the affected campaign's
authority read in a read-only transaction with the candidate estimator.
Report only counts, component sizes, applicable limits, and estimate mode.
Do not log prompt text, mutate campaign state, or submit a provider request
as part of that replay. After an approved release, compare estimates with
provider usage from ordinary generation. An application-image rollback
requires no accounting migration or data rewrite; preserve existing campaign
budgets and investigate provider overflows rather than silently raising them.

Story Memory enrollment, capability gates, copied-campaign canaries, and rollback
are documented in [Story Memory rollout](story-memory-rollout.md).

## Existing-campaign continuity repair proposals

Use `corepack pnpm exec tsx scripts/propose-continuity-repair.ts` only for a
campaign whose owner has authorized a private review. Supply `--campaign`,
`--owner-user`, `--world-version`, `--base-turn`, `--base-revision`,
`--authorized-by`, and an existing
`--private-artifact-dir`; it also requires `DATABASE_URL` or
`TEST_DATABASE_URL`. The tool reads the owner-scoped campaign in one
repeatable, read-only transaction and refuses stale base revisions or any
`--apply` mode.

Run this operator command only with database access granted under the current
owner's review authorization. `--authorized-by` records that authorization's
reference; it is audit metadata, not authentication. The database credential
establishes operator access, and the owner/campaign/world-version query binds
the source scope. Do not expose this command as an unauthenticated API.
The artifact directory must be absolute, already exist, and resolve outside
the repository and public-serving directories. Existing files are never overwritten.

The private artifact records retained accepted snapshots, effective narration
correction revisions, explicit state corrections, and per-fact proposals. A
proposal contains the exact `PATCH /api/v1/campaigns/:campaignId/state` body
with the captured `expectedRevision` and `expectedTurnNumber`. Review each
proposal independently. Empty later corrections, superseded values, missing
authority, and conflicting retained evidence are vetoes or unrecoverable
findings, never a guessed replacement.

Applying a reviewed proposal is a separate, authorized API operation. Immediately
before that action, run the same command with the same scope and revision
arguments plus `--check-artifact <absolute-artifact-path>` instead of
`--private-artifact-dir`. This read-only preflight compares the active turn,
state revision, and every retained narration correction revision. Reject a
stale artifact and prepare a new review; the existing state PATCH guard alone
does not detect narration-only corrections. Generated proposals also include
`expectedNarrationRevisionFingerprint`; the state API verifies this complete
revision-set hash under the campaign lock shared with narration corrections,
closing the interval between preflight and PATCH. Do not remove this guard.
Each proposed PATCH is independent:
after applying one, regenerate proposals against the new revision. Obtain a
separate authorization before rebuilding derived Chronicle records. Keep
artifacts outside source control and public-serving roots under the current
owner/operator review access policy.

## Worker Concurrency and Graceful Shutdown

`WORKER_GENERATION_CONCURRENCY` controls the number of story generations that one worker process may execute concurrently. It accepts integers from `1` through `4` and defaults to `1`. Keep it at `1` for behavior equivalent to the original serial worker; raise it only after checking text-provider capacity and database connection headroom. Illustration, Chronicle, and asset work use separate scheduler lanes with capacity `1` each, so an unavailable image provider cannot block or invalidate a completed story turn.

Size `DATABASE_MAX_CONNECTIONS` for the runtime role:

- Worker-only process: at least `WORKER_GENERATION_CONCURRENCY + 4`; the committed default is `8`.
- Combined `all` process: at least `WORKER_GENERATION_CONCURRENCY + 8`; the committed default is `12`.
- API-only process: size for API traffic independently; it does not use the worker-concurrency formula.

Startup rejects an invalid concurrency value or a pool below the applicable minimum and names both settings in the error. The limits are per process, so multiply the configured pool by replica count when checking the database server's global connection allowance. Also count migrations, administrative access, observability, and other services before selecting a PostgreSQL `max_connections` value.

Both the combined Compose application and the Swarm worker use a ten-minute stop grace period. On termination, the runtime stops claiming new work, waits for every active story and optional-lane promise to settle, and only then closes provider clients and the database pool. Closing those takes seconds: provider connections that are still open after five seconds are ended, with a `provider_transport_close_forced` warning. Do not reduce the orchestrator grace period below the longest supported provider request unless the corresponding lease-recovery behavior has been revalidated. If a worker is killed after its grace period, another worker may reclaim the expired lease; the guarded commit and unique turn constraints prevent the stale worker from committing the same turn a second time.

For a rolling worker change:

This overlap procedure applies only when both worker versions can safely claim
every job they may see. Do not use it for the Story-only/`0094` rollout: follow
[Story-only campaign-policy rollout and rollback](#story-only-campaign-policy-rollout-and-rollback), which requires
intake stopped and recorded zero old worker processes and leases before any
compatible worker claims new-policy work.

1. Confirm the database connection budget for the old and new replica sets during overlap.
2. Confirm the text provider permits `replicas × WORKER_GENERATION_CONCURRENCY` concurrent requests, or configure a lower provider-side limit.
3. Deploy one worker at a time and retain `stop_grace_period: 10m`.
4. Observe generation queue latency, active and peak story generations, optional-lane activity, database connections, expired-lease reclaims, and duplicate-commit rejections.
5. Roll back concurrency independently from application code by returning the value to `1` if provider throttling, database pressure, or latency worsens.

Image retries remain independent of story generation in every deployment mode. Exhausting image attempts leaves the accepted narration and campaign state intact; retry or disable the image provider without rerunning the narration job.

## Writer checkpoint rollout and rollback

The private generation checkpoint can store the writer body once in
`primaryReservation.requestBody`. A matching `primaryResult` or
`validatedMainDraft` uses `requestBodyRef` set to `primaryReservation.v1`.
No SQL migration or historical rewrite is required. The worker and the private
continuity evaluator read both inline and referenced requests.

Stop intake and drain old workers before starting writers that save references.
Deploy the compatible API, workers and audit tools together. Resume intake after
checking that all workers can read both forms. The following query counts
affected jobs without displaying request content.

```sql
SELECT status, count(*) AS referenced_jobs
FROM generation_jobs
WHERE orchestration_private->'primaryResult' ? 'requestBodyRef'
   OR orchestration_private->'validatedMainDraft' ? 'requestBodyRef'
GROUP BY status;
```

For rollback, retain the compatible checkpoint reader on every worker that can
resume a referenced job and on tools that audit completed jobs. Older readers
cannot replay these checkpoints. Keep the original rows and attempt evidence
intact. If a binding fails, investigate `generation_checkpoint_incompatible`
using the saved hashes and provider configuration. Rebuilding a prompt from
current campaign state cannot establish the original request bytes.

## Continuity-review reliability rollout and rollback

Do not enable a continuity-review execution policy or its automatic fallback until deterministic workflow, real-PostgreSQL, browser, and authorized live-review canary evidence are separately recorded. Start with copied-campaign canaries and verify the frozen preset/model identity, response contract, budget, evidence identity, verdict, candidate preservation, accepted-state commit, next-turn replay, cost, and latency.

An executable, read-only schema probe imported the exact baseline `900df97` reader and the current reader. It confirmed that both accept an equivalent historical v1 checkpoint without changing its serialized value, while the baseline rejects a valid v2 technical-failure checkpoint that the current reader accepts. Do not roll back workers while any active job can read a version 2 continuity checkpoint. First pause intake, let compatible workers drain or explicitly pause affected jobs, verify no compatible-worker leases remain, and retain the candidate plus review-attempt ledger. Then deploy the rollback binary. Roll back the policy for new jobs only; never rewrite frozen routes, checkpoints, candidates, or accepted turns.

## Persistent Story activity history

The [activity history runbook](activity-history.md) documents additive rollout/rollback, retention, publication health, quarantine and cache coverage. See [acceptance evidence](../review/legacy-activity-verification.md) for the composed PostgreSQL/API/provider workflow, portability checks, browser screenshots and separately reported limitations.

## Cast fact correction reader rollout and rollback

Cast journals containing fact retraction or restoration commands export as cast format 5. Deploy compatible API and worker readers across every replica before enabling any fact-correction writes; keep writes disabled during the coordinated rollout and verify all serving and worker images have the compatible reader. Formats 1�4 retain their existing meaning. Operational review dismissals are not included in Campaign or System Archives or branches.

Once a format 5 command has been stored, disabling writes does not make older binaries safe: their cast journal readers and archive contracts may reject the retained authority. The rollback floor is a release that reads format 5 and understands correction replay, including merge and unmerge provenance. Stop intake and drain jobs before any rollback, check the proposed image against retained journals and archives, and retain a compatible image if it cannot read them. Do not remove or rewrite corrections to force a downgrade. A pre-correction recovery set can only restore its earlier point in time; account for all later writes before any recovery.

## Cast lifecycle reader rollout and rollback

Deploy and verify v4-capable API, worker, campaign archive and system archive readers across every replica before enabling any merge, unmerge, remove or restore writer. Rehearse with a copied database and representative v4 exports, including branch and transfer, before enabling writers. Confirm no old reader remains; a rolling deployment with mixed readers is not sufficient once v4 events can be written.

The local reader inventory includes API cast list/detail, review and discovery paths; worker generation-authority snapshots, discovery and Chronicle catalog projection; Campaign Archive and System Archive export/import (including the `system-archive` CLI); and lifecycle recovery paths that rebuild cast during rewind, branch, transfer and import. These share the cast repository and portability contracts, but each deployed API, worker, combined process, operator CLI and recovery image must be checked individually. A compatible web client alone does not establish server or operator compatibility.

After any v4 event is persisted, disabling writers does not make old readers compatible. Keep compatible readers for live data and archives. Before an image rollback, stop intake and writers, drain active work, and verify the rollback image can read every retained cast event and archive it must consume. If it cannot, retain the compatible image; do not delete, rewrite or downgrade events to force compatibility. Preserve promotion receipts and the additive schema on rollback. Promotion receipts are operational retry state and are excluded from portable archives.

The 2026-11-08 local rehearsal used disposable PostgreSQL databases. The exact pre-change `1006fa71` archive contract accepted a pre-lifecycle export and rejected a v4 export; this is a reader compatibility probe, not a live mixed-version deployment. Four mapped Linux suites passed 117 tests with no skips, including actual branch, cross-world transfer, Campaign Archive import and System Archive import of v4 data. Separate PostgreSQL tests passed first Remove with presets disabled, idempotent Remove, Restore, Merge and Unmerge replay, and boundary rewind of those later events; they also verified that a promoted world draft and its retry receipt survive campaign rewind. These checks do not authorize production rollout or establish that all deployed replicas have been upgraded.

A separate recovery drill migrated a disposable source only through the pre-change migrations, wrote one cast event using the exact `1006fa71` repository, and captured a PostgreSQL template copy before the boundary. After upgrading the source and writing a v4 Remove, its two-event export was rejected by the old archive contract. A new database restored from the pre-boundary copy retained the one earlier event and was successfully read by the old repository and archive contract. The later Remove remained solely in the source and would be lost from that recovery point; operators must account for all post-backup writes before considering such a rollback. This tested a database template copy, not the production backup tool, external assets, or a live deployment.

To repeat the recovery drill, set `IQ_PHASE6_BASELINE` to the absolute path of a dependency-installed checkout of `1006fa71`. From the v4 worktree run `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/phase6-reader-recovery.integration.test.ts tests/integration/campaign-cast-portability.integration.test.ts`. Use a disposable PostgreSQL instance on which the test account can create databases.

## Controlled installation settings initialization and activation

The [Settings operator procedure](instance-settings.md) includes policy creation, mounts, bounded Swarm image replacement, old-binary parity, and the guarded return to environment mode. Below, `operator` means `node /app/dist/services/runtime/src/settings-operator-cli.js` inside the release image. In a source checkout, use the `settings:operator` package script.

`operator` uses the effective role configuration and the normal database secret inputs. It never reads `.env` as a seed source, changes source configuration, controls Docker, or calls a provider. Mount the same nonsecret `INSTANCE_SETTINGS_POLICY_FILE` in every intended role. Until explicit activation, the runtime retains environment mode.

1. Run `operator export-seed` inside each intended API/worker/combined replica using its actual configuration. Review the sanitized snapshot/digest and role/pool capacity. Collect the exports into one JSON array; shared settings must agree, and role/capacity counts must match the policy. Do not include secrets or raw environment dumps.
2. Import that reviewed array with `operator seed --input role-seeds.json`. This creates only the first requested revision; repeat matching imports preserve existing revisions. Review or stage a complete allowlisted snapshot with `operator propose --input reviewed-settings.json --expected-requested 1`. `validate` validates the current requested revision against every intended role and the current policy.
3. Stop ingress intake and drain/stop every API, worker and combined process. Retain the ten-minute worker stop grace. Verify image identities and the absence of old/uninstrumented processes externally. Resolve unfinished physical text attempts and active durable leases through their owning recovery workflows. A stale/missing heartbeat does **not** prove shutdown. Record that verification under an operator maintenance reference.
4. Activate with `operator activate --expected-active null --expected-requested 1 --maintenance maintenance/change-123` (substitute the reviewed current revisions; `null` is valid only before first activation). The transaction rejects revision conflicts, recent reports, active leases, unfinished reserved/dispatched physical invocations, unsupported settings protocol/schema and policy mismatch. No command restarts a process.
5. Start compatible images with the same policy. Each process registers a `blocked` report before waiting for all expected compatible registrations, then marks itself `ready` after its runtime graph starts. Registration checks ignore serving readiness to avoid a startup deadlock. Reports refresh every 10 seconds and expire as evidence after 30 seconds. API readiness additionally requires every expected role/replica to report the same revision, epoch, policy and effective digest, with ready status. For start-first API updates authorize the transient third API pool in the shared policy. Fresh stopping reports consume an approved slot but cannot meet the serving minimum. Check `operator status` and `/health/ready` before restoring ingress. Graceful draining keeps reports alive with stopping status until disposal.

A changed deployment policy requires deliberate review: `propose` or `propose-rollback` validates a full snapshot against the current policy and appends its policy digest. Even unchanged values produce a new revision when the policy digest changes. A proposed new policy does not replace the active revision's policy; coordinate policy mounts, activation and restart under the same maintenance procedure. Startup rejects incompatible active policy or deployment-gate divergence.

`operator propose-rollback --revision 1 --expected-requested 2` stages the selected historical snapshot as a new immutable revision under the **current** policy; tightened bounds may reject it. Apply it through the same drain, activate and restart sequence. Keep all additive tables and authoritative content. Image rollback alone does not restore persisted settings; see the rollback constraints above.

### Request admission history across settings activation

Request rate windows retain their admitted timestamps and approved maxima in additive, installation-local operational tables. Restarting or activating a revision never clears them. Every active old window and the new window must have capacity; timestamped accepts count once per applicable window, including when two window sizes share the same start. Owner/operation locks and concurrency leases retain their existing scopes.

Migration 0124 preserves the original admission bucket primary key and old insert/upsert SQL. Historical rows and later writes from old binaries have no recoverable maximum or individual timestamps. The new runtime conservatively refuses new admissions for that owner/operation until the unknown row's original expiry. Duplicate in-flight leases still return their existing admission. Expired unknown counts that intersect a longer new window count conservatively toward that window's budget. No quota history is rewritten or cleared.

Old binaries ignore the new policy-window/event tables. Before transitioning to an old binary, stop ingress and all API intake, drain/release all admission leases, and wait until every unexpired policy window has expired (at most the reviewed one-hour window ceiling after the last accept). Verify this alongside the settings database-mode/environment rollback procedure above; an image rollback alone cannot preserve newly activated overlapping-window enforcement. Keep the additive schema. Events retain at least one hour of timestamp history; indexed cleanup removes at most 100 expired rows per successful admission or duplicate replay for each authority table.

Provider model/preset discovery and direct provider text requests, campaign/world generation requests and portable import preview/commit requests now consume the configured distributed request budgets. Provider configuration CRUD, import progress, health, settings unlock and authoring's existing admission remain outside the added route allowlist. Provider/import concurrency leases remain held through response completion or disconnect. Announced oversized bodies reject before owner/admission work; chunked multipart imports count the aggregate incoming bytes before forwarding chunks into multipart buffers. Campaign archive policy intersects compressed/JSON bytes with the import ceiling and original image bytes with the asset ceiling; System Archive keeps its independent limits.

### HTTP admission leases and selective offline recovery

Migration 0125 marks only live provider/import HTTP reservations as `request_running`. These operations can be nonabortable even after a client disconnect. Their slots renew while the actual handler or streaming response remains alive and release only after work settles and the response ends. A lost lease/renewal failure returns 503, closes an existing stream when possible and blocks further local admitted requests; it does not free capacity while nonabortable work continues. Graceful API close waits for actual pending work and lease release. The ordinary worker/non-HTTP expiry behavior remains unchanged. A failed renewal/release latches `/health/ready` to 503 even after database connectivity returns, so the unusable replica leaves ingress rotation while unfinished work drains; `/health/live` remains available. Restart only after resolving its pending work or the selective recovery procedure below.

An HTTP reservation survives expiry or API process crash to prevent an automatic second invocation. This deliberately trades availability for bounded concurrency. A stale heartbeat or expired `expires_at` is never permission to clear one. Settings activation locks the API admission table and rejects running pins even if their diagnostic expiry is old; it also rejects ordinary unexpired API leases.

If a process is killed, keep ingress stopped, stop **every API/combined process**, and externally verify that all handler/upstream work has terminated. Record that verification in the maintenance system. Identify up to 100 reservations through the operator's normal database connection (never expose this query in the browser):

```sql
SELECT id AS "leaseId", owner_user_id AS "ownerUserId", operation,
       request_id AS "requestId", expires_at
FROM api_admission_leases WHERE request_running
ORDER BY expires_at,id LIMIT 100;
```

For each verified orphan, create a nonsecret JSON input containing its exact `leaseId`, `ownerUserId`, `operation` (`provider` or `import`), and `requestId`, plus `maintenanceReference` (for example `maintenance/change-123`) and `verifiedShutdown` set exactly to `all-api-processes-stopped-and-work-terminated`. Run `operator recover-admission --input attestation.json` using the usual deployment database credentials; this recovery command does not require an installation policy mount and also works in default environment mode. This offline-only operation takes the activation and owner/operation locks, refuses fresh API/combined runtime reports, and deletes **at most the one matching pinned lease**. Missing/wrong scope cannot reset another reservation. A successful deletion and its immutable operational audit row commit atomically; the audit stores only lease/scope identifiers, server-resolved actor, maintenance reference and timestamp. It stores no request/provider payload or credential. Review `api_admission_recoveries` through the same operator connection. Repeat the bounded listing if more remain. There is no browser recovery/reset endpoint.

Before an older binary runs, verify shutdown/work termination, selectively recover any orphaned HTTP pins, and verify zero pinned reservations; drain ordinary leases and let policy windows expire as described above. Older binaries ignore `request_running` and may reclaim expired rows, so they must never overlap with these live HTTP reservations. Pre-settings binaries also did not enforce all the newly gated provider/import/generation operations: matching environment values alone does **not** establish behavioral parity after rollback. Keep the additive schema and explicit environment/database-mode transition procedure.

## Character review and fact correction compatibility

Migration `0134_cast_review_decisions` adds operational review decisions. Roll out readers that understand cast journal format 5 before enabling writers that can persist fact retractions. After format-5 records exist, older readers are not a safe rollback target even if editing is disabled. Retain compatible readers or use a reviewed backup restore; do not run a destructive down-migration against retained correction journals. Operational dismissals are excluded from portable archives and branches; authoritative fact retractions are retained. Pre-journal detail dismissals continue suppressing matching evidence but are not available in the Dismissed/Undo list. See the [acceptance record](../review/character-review-dismissal-and-retraction-acceptance.md) for verification and limits.

## OpenRouter routing format compatibility

Migration `0135_provider_routing_formats` expands the SQL routing validator for
object sorting, percentile preferences, numeric-string and audio prices, and
combined Order/Sort. It is required before creating AI-refined illustration
children from these preset snapshots. The normal migrator applies it; deploy
compatible API and worker readers together. It changes validation functions
only, without rewriting existing snapshots or the baseline migration.

Retain the expanded validator on rollback. The down migration deliberately
refuses to restore a validator that rejects retained snapshots. Older binaries
also cannot read these routing shapes: stop intake, drain active work, and verify
the rollback reader against retained jobs and archives; retain compatible readers
if necessary. Do not rewrite frozen plans or hashes to force a downgrade. See the
[routing compatibility evidence](../review/native-openrouter-presets/routing-format-compatibility.md).

## Character tracking R0 reader rollout and rollback

Release R0 adds readers for cast archive format v6, the turn Point-of-View Character id, cast character photos, campaign character settings, world `photoAssetId` references and `story-only-v2` provenance. No code path creates these values yet. Apply migrations `0136_cast_tracked_fields`, `0137_turn_pov_character`, `0138_cast_character_photos` and `0139_campaign_character_settings`; they are additive. Rolling deploys are not supported: replace every API, worker and import node together, then verify convergence before any writer release.

Every campaign's sync token changes once on deploy, because the campaign sync projection now includes `characterTracking`, `autoFleshOutNewCharacters` and `autoPhotoNewCharacters`. Open clients see one spurious change and refetch; no action is needed.

| Reader | R0 behaviour | Needed before |
| --- | --- | --- |
| API cast list and detail | Reads format v6 tracked fields, `automation` and photos (`current` and `detail` only) | First R1 cast writer |
| Worker generation authority and discovery | Reads format v6 tracked fields. Nothing outside branch, transfer and the archives reads the turn Point-of-View Character id in R0 | First R1 tracking writer |
| Campaign Archive export and import | Reads cast format v5 and v6 and campaign payload v4, v5 and v6. Emits campaign payload v6 only when a turn Point-of-View Character id, cast photos or a non-default character setting is present; otherwise the payload stays v5, byte for byte. Refuses those fields under payload v4 or v5 | Importing any archive with v6 cast data, ids, photos or settings |
| System Archive export and import, including the `system-archive` CLI | Carries the turn id, photos and settings; defers cast import and id remap to the end of import | Same |
| Branch, transfer and rewind | Copies the turn id, photos and settings | First R1 writer |
| Campaign character settings | `character_tracking` stays null and both auto flags stay false: no R0 path sets them, only an imported archive can | First R1 settings writer |
| World `photoAssetId` | Create and standalone imports strip incoming assignments. Draft updates and publication preserve existing bound roster references; deleting a character drops its link, and other photo changes fail with `photo_change_unsupported` before release 10d. System Archives carry bound roster and selected-character snapshot photos and omit an unbound snapshot photo instead of failing the export | First photo writer |
| Story-only protocol readers | Accept `story-only-v1` and `story-only-v2` for provenance and historical turns. R0 binaries execute only `story-only-v1`: a `story-only-v2` job goes to `recoverable` with a `prompt_protocol_upgrade_required` diagnostic and cannot be retried | First `story-only-v2` writer (R1a, see [Tracking R1a: Storyteller mode](#tracking-r1a-storyteller-mode)) |

An R0 archive of a campaign that uses none of the new data stays readable by pre-R0 importers. Pre-R0 importers refuse the rest instead of dropping data: a Campaign Archive with campaign payload v6 fails manifest validation as `archive-format-unrecognized`, and a System Archive whose campaign or turn records carry `castPhotos`, `characterSettings` or `povCharacterId` fails the strict record schema. Down migrations 0136-0139 refuse to run when data would be lost; do not delete data to force a downgrade. Importing into R0 an archive that carries v6 cast data, turn Point-of-View Character ids, cast photos or non-default character settings is therefore itself a rollback boundary for that installation. The first R1 writer is a rollback boundary: after it, older binaries are not a safe target, so retain R0-compatible readers or restore a pre-boundary recovery set and account for later writes. Operational records stay excluded from archives. See [Character tracking R0 readers](campaign-cast.md#character-tracking-r0-readers) and [ADR 0046](../architecture/0046-point-of-view-character-per-turn.md).

## Character editor redesign reader rollout and rollback

Phase 2 of the character editor redesign adds readers for cast archive format v7, Campaign Archive payload v7, world and cast Point-of-View eligibility, Learned aliases, the campaign matching setting and Non-character rules, identity policy `confident_v3` and the point-of-view generation job input. Apply migration `0142_campaign_character_matching`; it is additive. No code path creates these values yet.

- **Deploy all nodes together.** Rolling deploys are not supported. Replace every API, worker and import node at once and verify no older image remains, so no older reader meets a value it cannot parse.
- **The sync token changes once for every campaign.** The campaign sync projection now includes the matching setting and Non-character rules. Open clients see one spurious change and refetch; no action is needed.
- **Roll back by redeploying this binary, never an older one, after any writer ships.** Phases 4, 5, 7a and 8 each ship the first writer of a new shape. After a rollback from one of those binaries to this reader binary, this binary does the following:
  - It holds discovery jobs frozen with `confident_v3` as `queued`; they run once a binary that writes `confident_v3` is deployed again. Only the Phase 2 to Phase 6 binaries hold them: Phase 7a and later run them.
  - It parks a generation job as `recoverable` with `prompt_protocol_upgrade_required` when the job's frozen input has Story Memory protocol `story-v20-point-of-view`, base identity `generation-base-v5` or a `context_options.pointOfView` with a non-null `characterId`. A parked job never runs again, on this binary or a newer one: retry refuses its error code `story_memory_policy_worker_incompatible` on every binary. The player must discard it and submit the turn again, and a turn submitted on this binary loses the chosen Point-of-View Character.
  - It ignores a campaign's stored matching setting, so a campaign set to `strict` gets the installation's identity policy for new discovery jobs.

  Down migration 0142 refuses to run while any campaign uses the new settings; do not delete data to force a downgrade. If you must go further back, restore a recovery set taken before the first writer.
- **Importing an archive with the new shapes is a rollback boundary.** Importing into this binary an archive that carries cast format v7 data, a non-default matching setting or Non-character rules, or a world `pointOfViewEligible` is itself a rollback boundary for that installation, as it is for the R0 shapes. To roll back after such an import, restore a recovery set taken before the import and account for later writes.

See [Character editor redesign readers](campaign-cast.md#character-editor-redesign-readers).

### Character editor redesign world editor writer rollback boundary

Phase 4 ships the first writer of the world `pointOfViewEligible` field: the Nexus world character editor and the web-next character workspace show **Available as point of view** in Identity and send the key when the author changes the checkbox. The server stores a key a create, draft update or authoring apply request carries, keeps the stored value by roster id when a draft update omits it, and leaves a new entry without the key when none is sent. An unchanged character saves without the key, so existing worlds keep their bytes.

- **Before deploying this release,** replace every API, worker and import node with a binary that has the Phase 2 readers and verify no older image remains. Rolling deploys are not supported.
- **After the first world is saved with the field, roll back only by redeploying a binary that has the Phase 2 readers, never an older one.** A binary older than Phase 2 still reads and saves world drafts and versions that carry the field, because its world character schema accepts unknown fields, so no read error warns the operator first. Two things break quietly after the rollback. The owner's System Archive export fails: the older world roster schema is strict and has no `pointOfViewEligible`. A campaign created from such a world copies the roster entry, key included, into its character snapshot, whose older System Archive schema is also strict, so that owner's System Archive export fails too. Campaign Archive export does not validate the snapshot against a strict schema and is not affected. To go further back, restore a recovery set taken before the first save and account for later writes.
- **Exporting and importing** a world or System Archive that carries the field is unchanged from Phase 2; a binary older than Phase 2 refuses to import a System Archive that carries the field, and importing one into a binary that has the Phase 2 readers is itself a rollback boundary for that installation.

See the [campaign cast runbook](campaign-cast.md#character-editor-redesign-readers).

### Character editor redesign Starting Character writers rollback boundary

Phase 3 Part 3b ships the first writers of retract, restore and detach on the Starting Character, and lets it accept and confirm review items. It adds no migration. The Starting Character can now retract and restore Observations on its situation fields, accept any pending review item, confirm a situation-field item as a State Edit, and detach an Automatic match attachment; State Edit undo was already allowed. Stable-field confirm still returns `cast_protagonist_read_only`.

- **Before deploying this release,** replace every API, worker and import node with a binary that has Part 3a and verify no older image remains. Rolling deploys are not supported.
- **After the first such write, roll back only by redeploying a binary that has Part 3a, never an older one.** A binary older than Part 3a still reads and projects the stored journal shapes, so no read error warns the operator first, but it cannot export them: the campaign's Campaign Archive export fails, and so does its owner's whole System Archive export. A binary with Part 3a but without Part 3b reads and exports these shapes and refuses the new writes with `cast_protagonist_read_only`. To go further back, restore a recovery set taken before the first write and account for later writes. Do not delete data to force a downgrade.
- **`cast_protagonist_read_only` is retired in Phase 9c.** From then on its uses return `cast_starting_character_fixed`. No client reads either code.

See the [campaign cast runbook](campaign-cast.md#character-editor-redesign-starting-character-writers).

### Character editor redesign point-of-view writer rollback boundary

Phase 5 Part 5b ships the first writer of the cast `pointOfViewEligible` value, the `set_point_of_view_eligible` journal command (cast format v7). It adds no migration. `PATCH /api/v1/campaigns/:campaignId/cast/:characterId` accepts `pointOfViewEligible`, and the character page in Nexus and on the Story page shows **Available as point of view** in Identity. Campaign creation now also writes the command into the seed batch of each Starting Cast Character whose world entry is `playable` or `both` (or stores `true`). The Starting Character's value is never stored.

- **Before deploying this release,** replace every API, worker and import node with a binary that has the Phase 2 readers and verify no older image remains. Rolling deploys are not supported.
- **After the first write, roll back only to a binary that has the Phase 2 readers, never an older one.** A binary older than Phase 2 cannot parse the v7 journal command, so cast projection, generation and export break for every campaign that holds it. A binary with the Phase 2 readers but without this release reads, projects and exports the value, and refuses new PATCH writes of it as an unknown key. To go further back, restore a recovery set taken before the first write and account for later writes. Do not delete data to force a downgrade.
- **A campaign-creation seed retried across the deploy gets `cast_idempotency_conflict`.** The extra `set_point_of_view_eligible` command changes the request hash of a seed batch for a `playable` or `both` Starting Cast entry. A campaign-creation seed written by an older binary and retried by this one under the same idempotency key is refused with `cast_idempotency_conflict`. The same holds in reverse after a rollback. The seed key is `campaign-seed:{campaignId}:{entryId}` and the seed runs inside the campaign-creation transaction, which makes a new campaign id each time, so only a seed retried across the deploy for the same campaign is affected; a new campaign-creation request is not. Add from world now also writes the command for a `both` entry (or one that stores `true`), but its idempotency hash covers the request, not the batch, so a retry across the deploy returns the original receipt without a conflict, and a character an older binary added stays unchecked.

See the [campaign cast runbook](campaign-cast.md#character-editor-redesign-point-of-view-writer).

### Character editor redesign matching writer rollback boundary

Phase 7a ships confident matching and turns it on by default. It adds no migration. It is the first writer of identity policy `confident_v3`, the `learn_alias` and `forget_alias` commands (cast format v7), the campaign matching setting and Non-character rules. Deploy it to production together with Phase 7b, which adds the controls for it.

- **Before deploying this release,** replace every API, worker and import node with a binary that has the Phase 2 readers and verify no older image remains. Rolling deploys are not supported.
- **Automatic matching turns on at upgrade.** `CAST_AUTO_MATCH_ENABLED` now defaults to `true` in the runtime, `compose.yaml` and `deploy/swarm/stack.yaml`. Set it to `false` first to keep it off in environment mode. Local single-user and managed settings differ; see [Automatic character matching](instance-settings.md#automatic-character-matching). No extra provider calls result: matching uses the discovery call that already runs per accepted turn.
- **After the first write, roll back only to a binary that has the Phase 2 readers, never an older one.** On a Phase 2 to Phase 6 binary:
  - `confident_v3` discovery jobs stay `queued`, and later automatic jobs in the same campaign wait behind them. They run once Phase 7a is deployed again. Let discovery finish before the rollback to avoid this. This query lists what is left:

    ```sql
    SELECT id, owner_user_id, campaign_id, status, created_at
      FROM campaign_cast_discovery_jobs
     WHERE execution_snapshot->'admission'->>'identityPolicy' = 'confident_v3'
       AND status IN ('queued', 'running', 'retry_wait')
     ORDER BY created_at;
    ```
  - Matching ignores the campaign setting, Non-character rules and Learned aliases. The stored values stay.
  - Undo of a confirmed match does not forget the alias it taught, and an undo that would take a character out of the cast fails.
  - Campaigns with an alias command on the Starting Character cannot be exported, and their archives are refused; see [the archive notes](campaign-cast.md#character-editor-redesign-matching-writer).
  - A local single-user installation first started on Phase 7a does not start without `CAST_AUTO_MATCH_ENABLED=true`; see [Automatic character matching](instance-settings.md#automatic-character-matching).
- **Down migration `0142` refuses** with `campaign matching settings in use` while any campaign has a matching setting or a rule. It does not see the journal commands. Do not delete data to force a downgrade; restore a recovery set taken before the first write and account for later writes.

See the [campaign cast runbook](campaign-cast.md#character-editor-redesign-matching-writer).

### Character editor redesign point-of-view switching rollback boundary

Phase 8a lets a Storyteller turn be led by a Point-of-View Character other than the Starting Character. It adds no migration. It is the first writer of Story Memory protocol `story-v20-point-of-view`, context policies `current-continuity-v10` and `current-continuity-v11`, base identity `generation-base-v5`, and a non-null `context_options.pointOfView.characterId`. It writes them only when a switch is involved, so a campaign that never switches stores the same jobs as before. Deploy it to production together with Phase 8b, which adds the selector.

- **Before deploying this release,** take a recovery set, replace every API, worker and import node with the new binary, and verify no older image remains. Rolling deploys are not supported: an older worker that claims a switched job holds it for good.
- **Roll back only to a binary that has the Phase 2 readers, never an older one.** Use the last build before this release; it has them. Before the rollback, stop new turns and let running ones finish. This query lists the switched jobs that are left:

    ```sql
    SELECT id, owner_user_id, campaign_id, status, error_code, created_at
      FROM generation_jobs
     WHERE context_options->'pointOfView'->>'characterId' IS NOT NULL
       AND status IN ('queued', 'replacement_queued', 'assessing', 'generating', 'validating', 'committing', 'recoverable')
     ORDER BY created_at;
    ```
- **A job held by the older binary does not run again on any build,** including this one after you redeploy it. It parks as `recoverable` with `story_memory_policy_worker_incompatible`, and Retry refuses it. It blocks its campaign until the player discards it and sends the turn again.
- **The older binary cannot switch.** Every new turn there is led by the Starting Character, also in a campaign whose latest turn was led by somebody else. It does not tell the model who "you" was in the earlier turns, so the story can mix the characters up. Ask players not to continue switched campaigns until this release is back.
- **Recorded turns keep their character.** `turns.pov_character_id` is not changed by the rollback. Do not clear it to force a downgrade.
- **To go back further than Phase 2,** restore the recovery set taken before the first write and account for later writes.

See the [campaign cast runbook](campaign-cast.md#character-editor-redesign-point-of-view-switching).

### Character editor redesign Starting Character profile readers

Phase 9a reads the Starting Character's profile through one database view. Nothing changes for players. Apply migration `0145_campaign_starting_profiles_view`. It creates the view `campaign_starting_profiles` and a partial index on `campaign_cast_events`, and changes no data. Creating the index blocks cast writes while it builds.

- **It is not a rollback boundary.** This release writes nothing new. You can go back to the release before it, and that release ignores the view and the index. Leave migration `0145` applied.
- **Deploy it everywhere before Phase 9b.** Phase 9b writes the profile to the cast journal, and can go back only to this release. An older binary cannot read a journal that holds the new `set_starting_profile` command.

See the [campaign cast runbook](campaign-cast.md#character-editor-redesign-starting-character-profile).

### Character editor redesign Starting Character profile writer

Phase 9b writes the Starting Character's profile to the cast journal. Deploy Phase 9a everywhere first. Apply migration `0146_starting_profile_journal`. It adds one event to each campaign with an edited profile and changes no campaign row. Rolling deploys are not supported: replace every API and worker node together.

- **It is a rollback boundary.** You can go back only to Phase 9a. An older binary cannot read a journal that holds `set_starting_profile`, so its cast and its generations break for nearly every campaign.
- **Going back to Phase 9a needs no database change.** Start the 9a build and leave migration `0146` applied. Do not run its Down migration. Phase 9a shows the latest profile and can edit it. When Phase 9b returns, it shows those edits, and its next save continues from them.
- **Campaigns that have not moved.** The migration skips a campaign with an unfinished generation, so that the story being written still commits. It also skips a stored profile that the application cannot read. It prints a notice with the number of each. These campaigns keep reading the campaign row. A skipped campaign moves at its next profile save. To find them:

  ```sql
  SELECT c.id, c.title, c.character_profile_revision
    FROM campaigns c
   WHERE c.character_profile IS NOT NULL
     AND c.character_profile_revision > COALESCE((
       SELECT max((item->'command'->>'profileRevision')::integer)
         FROM campaign_cast_events e CROSS JOIN LATERAL jsonb_array_elements(e.payload) item
        WHERE e.campaign_id = c.id
          AND e.payload @> '[{"command":{"kind":"set_starting_profile"}}]'
          AND item->'command'->>'kind' = 'set_starting_profile'), 0);
  ```
- **Open pages.** A Characters page that was open during the upgrade can get a conflict at its next save. Its edit is kept. Use Compare latest or load the page again.
- **Rehearse it first.** Before production, use a copy of the production database and the packaged images, never the original. Upgrade to 9b, go back to 9a without a Down migration, edit a profile, play a turn, upgrade again, and check that the edit is shown.

See the [campaign cast runbook](campaign-cast.md#character-editor-redesign-starting-character-profile).

### Character tracking R2 to R4 readers

Release 10a reads the formats that releases 10b to 10d will write. Nothing changes for players. Apply migration `0147_character_portrait_image_targets`. It lets `image_jobs` hold two portrait targets and changes no data. It checks every existing image job while it holds a lock on the table.

- **It is not a rollback boundary.** This release writes nothing new. You can go back to Phase 9b and leave migration `0147` applied. Its Down migration refuses while a portrait job exists.
- **Deploy it everywhere before release 10b.** An older binary cannot read a discovery job from 10b, and one such job can stop discovery for every campaign.
- **After a rollback from 10b, 10c or 10d to this release,** it holds the work it cannot run. The [campaign cast runbook](campaign-cast.md#character-tracking-r2-to-r4-readers) lists what is held and how to find it.

### Character tracking R2 facts and status

Release 10b records facts and status from ordinary prose and sends status to the story. It adds no migration. Deploy release 10a everywhere first, then replace every API and worker node together. Rolling deploys are not supported.

- **It is a rollback boundary.** You can go back only to release 10a. An older binary cannot read a discovery job with the fact policy `sentence_v2`, and one such job can stop discovery for every campaign. It also cannot run `story-v21-character-status`.
- **Going back to 10a needs no database change.** Release 10a keeps unfinished discovery jobs and scans queued, and parks unfinished story jobs. The player discards a parked story and sends the turn again. Recorded status stays, and 10a shows it, but its new story jobs do not send it. It can show a character with several distinguishing features as a conflict. Going forward again resolves both.
- **Before production,** play a few turns with the real text model and compare the recorded facts with the prose. The automated tests use invented paragraphs and a fixture provider.
- **Direct models** that have not verified `cast-discovery-v2` continue with the old rules. See the [campaign cast runbook](campaign-cast.md#character-tracking-r2-facts-and-status).

### Character tracking R3 Flesh out

Release 10c suggests details for characters and new characters for a scene. Apply migrations `0148_campaign_cast_flesh_out_jobs` and `0149_campaign_cast_scene_pins`. Both only add a table. Deploy release 10b everywhere first, then replace every API and worker node together. Rolling deploys are not supported.

- **It is a rollback boundary.** You can go back only to release 10b or 10a. Leave both migrations applied.
- **Before a rollback,** turn off automatic runs, so that new characters do not collect jobs that nothing runs:

  ```sql
  UPDATE campaigns SET auto_flesh_out_new_characters = false WHERE auto_flesh_out_new_characters;
  ```

- **After a rollback,** queued automatic jobs stay queued, and suggestions that wait for review stay stored but are not shown. Both come back when you go forward again. A character that was added for a scene stays pinned until the player unpins them.
- **Before production,** use **Flesh out** and **New character for this scene** a few times with the real text model. The automated tests use a fixture provider.
- **Provider cost.** Nothing runs by itself until a player turns on **Auto flesh out**. See the [campaign cast runbook](campaign-cast.md#character-tracking-r3-flesh-out).

### Character tracking R4 reference photos

Release 10d gives characters a reference photo. Apply migrations `0150_character_portrait_jobs`, `0151_campaign_cast_auto_photos` and `0152_world_character_photo_history`. They add columns to `image_jobs` and two tables. Deploy release 10c everywhere first, then replace every API and worker node together. Rolling deploys are not supported.

- **It is a rollback boundary.** You can go back only to release 10c, 10b or 10a. Leave the three migrations applied.
- **Before a rollback,** turn off automatic photos, and wait until no portrait is running:

  ```sql
  UPDATE campaigns SET auto_photo_new_characters = false WHERE auto_photo_new_characters;

  SELECT id, campaign_id, world_id, status FROM image_jobs
   WHERE target_type IN ('character_portrait', 'world_character_portrait') AND status IN ('queued', 'generating', 'provider_pending', 'recoverable');
  ```

- **After a rollback,** the photos stay stored, and archives, branches and transfers still carry them. The older build has no control for them. It holds queued portraits until you go forward again, and these can block a transfer, a deletion or an import. It refuses a world draft save that changes a photo.
- **A reverse proxy must accept requests of a little more than 10 MB** on `/api/v1/campaigns/*/cast/*/photo/upload` and `/api/v1/worlds/*/characters/*/photo/upload`. The application sets its own limit there. The Compose and Swarm files in this repository set no limit of their own.
- **Storage.** Plan for more pictures in the asset store and in backups. Each is stored at no more than 2,048 pixels on a side, and earlier photos are kept.
- **Before production,** generate a few portraits with the real image provider. The automated tests use a fixture provider.
- **Provider cost.** In this release nothing runs by itself until a player turns on **Auto photo**. A later release [changes that](#automatic-characters-and-portraits). See the [campaign cast runbook](campaign-cast.md#character-tracking-r4-reference-photos).

### Deleting what owns a published picture

Migration `0153_image_job_publication_deletion` fixes deletions that failed because of a published picture. These were deleting a campaign, a world or an image provider, and rewinding past or replacing an illustrated turn. The record that links an image job to its publication now goes with the job. The pictures themselves stay in the asset store.

- **Deploy release 10d first.** The migration changes one foreign key and the triggers of `image_job_asset_publications`, and no data.
- **Rollback.** Earlier builds can run on this schema. Leave the migration applied.

### Character editor redesign Starting Character profile cleanup

Phase 9c removes the old copy of the Starting Character's profile. Nothing changes for players. Migration `0155_drop_campaign_character_profile_columns` moves every profile that is still on a campaign row into the cast journal. It then drops the columns `character_profile` and `character_profile_revision` from `campaigns`. Deploy release 10d everywhere first, then replace every API and worker node together. Rolling deploys are not supported.

- **Wait for one release of Phase 9b** in every environment you keep. Until then you may still need to go back to Phase 9a, and Phase 9a needs the columns.
- **Take a backup first. Going back needs it.** Every earlier build reads and writes the dropped columns, so it cannot run on this schema. To go back, restore the backup and start the earlier build. Everything written after the backup is lost.
- **The migration can refuse.** It then changes nothing, and names the campaigns. Start the previous build, correct them and upgrade again:
  - *These campaigns have an unfinished generation.* Let each generation finish, or discard it. Only a campaign whose profile has not moved is checked.
  - *The stored profile of these campaigns is not valid.* The application cannot read this profile. Decide for each campaign whether to correct `campaigns.character_profile` or set it to null. With null, the campaign uses the character it started with.
- **To see beforehand which campaigns still have to move,** run the query in [Starting Character profile writer](#character-editor-redesign-starting-character-profile-writer) on the previous build. Saving the profile of such a campaign moves it.
- **Locks.** The migration locks `campaigns` until it ends. It needs little time, because most profiles have already moved.
- **The old route is gone.** `GET` and `PUT /api/v1/campaigns/:campaignId/character-profile` return 404. A script that uses them must use the cast routes. `POST .../character-profile/organize` stays.
- **Open pages.** A page from before the upgrade can no longer save the Starting Character while cast editing is off. Load it again.

See the [campaign cast runbook](campaign-cast.md#character-editor-redesign-starting-character-profile).

## Stable-prefix story context rollback boundary

Before upgrading, let pending Story jobs finish on the current workers, especially those with validated drafts from OpenAI Responses or cache-marked messages. Older workers may have recorded an empty set of fact IDs for a request that contained facts. The new reader checks the original message blocks and will stop recovery on a conflicting checkpoint. Preserve the accepted ledger and use a fresh submission if a pending draft proves incompatible.

For [history revision 2](../architecture/0054-story-history-packing-and-evidence.md), deploy compatible API and worker readers together. Every new job with a Story Memory policy records `context_options.historyRevision`, including campaigns with character tracking off. Older workers ignore this marker and cannot safely resume the revised evidence manifest. Drain or explicitly discard unfinished work before reverting. Keep referenced checkpoints on readers that understand the reservation reference.

Only jobs with history coverage also store `context_options.contextLayout` for the stable key order. Jobs queued before the upgrade keep their frozen layout and evidence rules.

New jobs that send recorded character fields store `context_options.castWireRevision`. Their prompt leaves out the evidence IDs of those fields ([ADR 0018](../architecture/0018-structured-canonical-fact-projections.md)). An older build ignores this marker and sends the IDs again. None of these markers requires a migration or a new setting.

- **Replace every API and worker node together.** Rolling deploys are not supported, because an older worker ignores the stored markers.
- **An older build sends the original order and the evidence IDs.** A job that has no draft yet runs normally. A job with a validated draft stops as `recoverable` with `generation_checkpoint_incompatible`, because the request no longer matches its draft. Retry refuses that code, so the player must discard the job and send the turn again.
- **To roll back,** stop new turns, let the unfinished jobs finish or discard them, and then change the build. This query lists the jobs that are left:

    ```sql
    SELECT id, owner_user_id, campaign_id, status, error_code, created_at
      FROM generation_jobs
     WHERE (context_options ? 'contextLayout' OR context_options ? 'historyRevision' OR context_options ? 'castWireRevision')
       AND status NOT IN ('completed', 'failed', 'discarded', 'cancelled')
     ORDER BY created_at;
    ```
- **Accepted turns are not affected.** They do not store the markers.

See [Measure prompt caching](story-memory-rollout.md#measure-prompt-caching) and [ADR 0052](../architecture/0052-stable-prefix-story-context.md).

## Tracking R1a: Storyteller mode

Release R1a locks the Play Mode after the first accepted turn and is the first writer of `story-only-v2`. Apply migration `0143_story_only_v2`, which widens the `generation_jobs_generation_policy_valid` and `turns_generation_policy_valid` CHECK constraints to accept `story-only-v1` and `story-only-v2`. Rolling deploys are not supported: replace every API and worker node together.

- **It is a rollback boundary.** From this release on, new Story Direction jobs freeze `story-only-v2`; `story-only-v1` jobs still execute as frozen. R0-or-later binaries read v2 but do not run it: they park a v2 job as `recoverable` with `generation_checkpoint_incompatible` and a `prompt_protocol_upgrade_required` diagnostic, and the player must discard it and submit the turn again. Drain or discard Story Direction jobs before rolling back. To find the jobs still in flight, list the unfinished `story-only-v2` jobs. The terminal statuses are `completed`, `failed`, `discarded` and `cancelled`; a `recoverable` job is unfinished because it still waits for the player to discard it.

  ```sql
  SELECT id, owner_user_id, campaign_id, status, created_at
    FROM generation_jobs
   WHERE generation_policy->>'protocolVersion' = 'story-only-v2'
     AND status NOT IN ('completed', 'failed', 'discarded', 'cancelled')
   ORDER BY created_at;
  ```
- **Down migration 0143 refuses while v2 data exists.** It raises `story-only-v2 policies in use` when any job or turn stores v2. Do not delete data to force a downgrade; restore a recovery set taken before the first v2 write if you must go further back.
- **After a binary rollback the Play Mode lock is gone.** Older binaries allow Game and Storyteller changes again. No data needs repair: stored stats, triggers and trackers were never deleted.

See [Story-only campaign policy](../architecture/story-only-campaign-policy.md).

## Tracking R1 release 2

Release R1b (Starting Character tracking) is the first writer of the Starting Character shapes that R0 added readers for. Apply migration `0144_starting_character_cast_rows`. It backfills a cast state row and a Starting Character cast row for every campaign, and fills every null `turns.pov_character_id`. Rolling deploys are not supported: replace every API and worker node together, and verify no older image remains.

- **It is a rollback boundary.** From this release on, the generation commit writes `turns.pov_character_id`, and the Starting Character holds State Edits on its situation fields and status, plus Profile Edit Proposals for lasting story changes. Roll back only to a binary that has the R0 readers, never an older one.
- **Down migration `0144` leaves data in place.** It is a no-op, because the R0 readers already accept the backfilled rows and ids. Do not delete data to force a downgrade; restore a recovery set taken before this release if you must go further back.
- **Cast down migration 0136 still refuses** while the journal holds a Starting Character situation override or a `state.status` command, as in the R0 section above.
- **An R0 binary cannot apply a Profile Edit Proposal.** It lists a Starting Character proposal and can only dismiss it (confirm is refused with `cast_protagonist_read_only`). It hides a Starting Cast Character proposal from review and cannot dismiss it (`cast_fixed_field_override`). Both stay pending until an R1b binary is deployed again.
- **Turns accepted by an R0 node after the rollback have a null Point-of-View id.** Readers treat null as the Starting Character, and the next turn accepted by an R1b binary fills every earlier null in that campaign.
- **Archives need no new version.** The Campaign Archive payload and the cast block stay at version 6 and carry the ids and overrides; they do not carry pending proposals.
- **R1c (Point-of-View context) writes only the job marker.** With `CAST_EDITING_ENABLED` on, enqueue writes `context_options.pointOfView = { "characterId": null }` for a campaign with a Starting Character cast row. It adds no new identifier: no migration, context policy, prompt protocol or base identity version. A Phase 2 or R0 rollback binary does not park a marked job; it runs it without the `pointOfViewSituation` block, like an unmarked job.
- **R1d (Character tracking setting) changes the installation defaults.**
  - **New defaults.** `CAST_EDITING_ENABLED`, `CAST_DISCOVERY_ENABLED`, `CAST_CONTEXT_ENABLED` and `CAST_PRESETS_ENABLED` now default to `true` when unset. `CAST_BACKFILL_ENABLED` stays `false` in this release. The dependency rules are unchanged: an explicit `CAST_DISCOVERY_ENABLED=false` still turns discovery and dependent context off.
  - **Environment-mode upgrades turn the features on.** An environment-mode installation that never set these variables turns the features on when it upgrades. Its legacy (null) campaigns then start discovery, which makes one provider call per accepted turn. They also get the Point-of-View block, and they get cast context when enrolled in Story Memory. Set the variables to `false` before upgrading to keep them off.
  - **Compose and Swarm follow the runtime defaults.** `compose.yaml` and `deploy/swarm/stack.yaml` now default the same four variables to `${CAST_...:-true}` (backfill, lifecycle, auto-match and context-without-discovery stay `:-false` in that release; auto-match becomes `:-true` in [Phase 7a](#character-editor-redesign-matching-writer-rollback-boundary)). A Compose or Swarm deployment that does not set them in its environment file therefore turns the features on at upgrade, as above; set them to `false` there first to keep them off.
  - **Stored settings keep their values.** Managed-settings revisions and local single-user settings keep their stored values; only a fresh local installation seeds the new defaults.
  - **First `character_tracking` writer.** New campaigns store `track_and_use` unless the request names another value. Down migration `0139` refuses to run while any `character_tracking` value exists, so do not delete data to force a downgrade. New campaigns export as campaign payload v6.

See [Character tracking R1b writers](campaign-cast.md#character-tracking-r1b-writers).

## Complete Campaign Scan reader rollout

Character tracking freezes a request deadline in every job and scan. Before this release the only accepted values were 30, 120 and 300 seconds. The reader now accepts any whole number of milliseconds from 300000 to 3600000, the range a provider profile can hold.

**Deploy the reader on its own first.** The release that makes tracking freeze the provider profile's deadline must follow in a later deployment, after no older image remains.

**Rollback boundary: the first job or scan frozen with a deadline above 300 seconds.** An older binary reads the frozen snapshot while it claims a job and while it schedules a scan, and it throws on the unknown deadline. The claim picks the same job on every tick, so character tracking stops for every campaign, not only the one with the slow profile.

- Before the writer ships there is no boundary: no profile deadline reaches a snapshot.
- After the writer ships, roll back only to a binary that has this reader.
- To check for such snapshots: `SELECT count(*) FROM campaign_cast_discovery_jobs WHERE (execution_snapshot->'plan'->>'requestTimeoutMs')::bigint > 300000`, and the same for `campaign_cast_scans`.

Two smaller boundaries come with the tracking provider (see [Character tracking provider](campaign-cast.md#character-tracking-provider)):

- **System Archive.** An archive of a campaign that has a tracking provider carries the key `characterSettings.characterTrackingProviderProfileId`. An older binary refuses that archive. The key `characterTrackingProviderChoice` for a campaign on **Story provider** needs a version with migration `0174`. Archives of campaigns on **Default** keep their bytes.
- **Down migrations.** `0157` down refuses while any campaign has a tracking provider; set the column to null first. `0156` down deletes the capacity leases, which are operational records, so run it only after every API and worker process has stopped.

## Illustration cast list rollout

Apply migration `0167_illustration_cast` before you upgrade the API and workers. It adds one nullable column to `turn_illustration_segments` and changes no data.

- **Prompts change with the update.** Campaigns that never edited the instructions **Illustration refinement** and **Direct illustration prompt** use the new defaults for the next picture. Edited instructions stay as they are.
- **The default for new picture settings is a prompt written by AI.** It makes one text request for each segment. Saved settings keep their choice.
- **Direct models need new evidence for the new answer format.** Until `illustration-prompt-refinement-v2` is in `TEXT_SCHEMA_VERIFICATION_FILE`, a model with version 1 continues with version 1. Run the smoke command of the provider with `illustration_prompt_refinement` to verify both. OpenRouter presets need nothing.
- **Compatible image servers get `negative_prompt`.** The exclusions are no longer a sentence in the prompt, except for GPT Image and DALL·E. If a server refuses the field, clear **Keep out of pictures** for the campaign.
- **Finish or cancel prompt jobs before a rollback.** An older worker cannot run a queued job that was frozen with version 2. It ignores the column. A finished prompt keeps its looks, but the older binary also adds the leader's reference to it.

## Automatic characters and portraits

Apply migrations `0168_automatic_character_tracking` and `0169_portraits_for_new_characters`, and replace every API and worker node together. This release makes the server do by itself what a player had to start before:

- **Earlier turns are read for characters.** `CAST_BACKFILL_ENABLED` now defaults to `true`. An installation that never set it starts to read the untracked turns of the campaigns that were active in the last seven days. That makes at least one text request for each turn. Set it to `false` before the upgrade to prevent that. An explicit value stays as it is.
- **Models are checked by the server.** Before an OpenAI or OpenAI-compatible model tracks characters for the first time, the server sends it one or two short synthetic requests. These models need no entry in `TEXT_SCHEMA_VERIFICATION_FILE` for tracking any more. Story and the other operations still do, and so does a direct OpenRouter model.
- **New characters get a portrait.** `auto_photo_new_characters` now defaults to `true`, and `0169` turns it on for existing campaigns, except those where a player had clearly left or turned it off. That makes one image request for each new character, and a second one for some. A campaign whose earlier turns were read also gets one for its Starting Character. To prevent it, run `UPDATE campaigns SET auto_photo_new_characters = false;` and `ALTER TABLE campaigns ALTER COLUMN auto_photo_new_characters SET DEFAULT false;` after the migration.

**Rollback.** An older build works with both migrations applied: it does not start scans by itself, and it reads a portrait row as sent once. It refuses tracking again for a model that is not in the verification file, and running scans of such a model fail their turns. The down migrations drop the check results and what was planned; they keep characters, photos and the campaign setting. A campaign archive without character settings now means that new characters get a portrait; an older build reads the same archive as off.

See [Automatic reading of earlier turns](campaign-cast.md#automatic-reading-of-earlier-turns) and [Reference photos](campaign-cast.md#character-tracking-r4-reference-photos).

## Illustration reference photos rollout

Apply migration `0170_illustration_reference_photos` before you upgrade the API and workers. It adds `reference_photos` to `campaign_illustration_configs`, false for every campaign, and a nullable column of the same name to `image_jobs`.

- **Nothing changes until a campaign switches the setting on.** Image requests stay the same, and no portrait leaves the server.
- **Workers need to read the original assets.** They already have the asset storage to save pictures. No new mount or variable is needed.
- **An outside proxy must let larger requests through.** Up to four photos of 1,024 pixels make a request of up to about 4 MB. If a proxy in front of your own image server answers 413, Nexus makes the picture without portraits.
- **System Archives carry the setting only when it is on.** An archive of an installation where nobody uses it can still be imported by an older version. With the setting on, the destination needs this version.
- **A rollback needs no preparation.** An older worker ignores the stored people and sends the prompt without portraits, which is the one the job stores.

## Auxiliary model rollout

> **Release note: character tracking.** Campaigns that show **Story provider** under **Tracking provider** today will show **Default** after the upgrade. They track characters with the story model as before until you set up an Auxiliary model, and then follow that model. Nexus cannot tell an earlier deliberate choice of the story provider from no choice. If a campaign's text must stay with its story provider, choose **Story provider** again under **Tracking provider** before you enable an Auxiliary profile. Campaigns that name a tracking provider keep it.

> **Release note: Storyteller turns.** As soon as an Auxiliary model is set, each new Storyteller turn sends text to it, and not only a turn whose choices need a repair. It gets the new story text, the scene before it, the continuity summary, the open threads, the looks of the characters in the scene, the name of the point-of-view character, the rules of the world and a changed story prompt. It writes the choices and the picture prompt. To prevent this in a campaign, choose **Story model** under **Auxiliary model** in its **Story** settings.

Apply migrations `0171_auxiliary_provider_role`, `0172_campaign_auxiliary_model`, `0173_auxiliary_pictures_and_characters` and `0174_campaign_tracking_default` before you upgrade the API and workers, and replace every node together. The first one lets `provider_profiles.provider_role` have the value `auxiliary`. The second one adds the campaign's choice: `auxiliary_model_choice` and `auxiliary_provider_profile_id` in `campaigns`, with `default` for every campaign, and `auxiliary_model_choice` in `campaign_cast_flesh_out_jobs`. The third one adds the Auxiliary model of a queued picture prompt to `illustration_prompt_jobs`. All new columns there are empty for the jobs that exist. The fourth one adds `character_tracking_provider_choice` to `campaigns`, and the story model that stands behind an Auxiliary model, `story_fallback`, to `campaign_cast_discovery_jobs` and `campaign_cast_scans`. It is empty for the jobs and scans that exist, and they stay with their model.

- **Nothing changes until an Auxiliary model exists.** Without an enabled one, every task sends the same request to the same story model as before, except the check for events after the story (see below).
- **The first enabled profile works at once, for all campaigns.** Flesh out, scene character suggestions, picture prompts, the characters of worlds, character tracking, and the choices and the picture prompt of new Storyteller turns go to it, also in campaigns with a story model of their own. For a campaign whose text must stay with its story provider, choose **Story model** under **Auxiliary model** in the campaign's **Story** settings before you enable the profile. This holds for character tracking too, unless the campaign names a tracking provider. Watch for `auxiliary_model_fallback` and `auxiliary_model_unavailable` in the log: many of them mean that the model does not fit the work. See [Set up an Auxiliary model](../nexus-guide/providers/auxiliary.md).
- **The address needs the same approval as any other provider.** Add a private host to `PROVIDER_NETWORK_ALLOWLIST` on the API and the workers.
- **Queued jobs keep their models.** A picture prompt that was queued before the update, and a character job that a worker had already started, finish on the story model. A new default counts for later jobs only. If the Auxiliary profile of a queued job is turned off or deleted, its story model does the work.
- **Stop the old workers first.** A worker of an older version cannot read a character job that stored an Auxiliary model, and marks it as failed.
- **Character tracking checks the model first.** Nexus sends one or two short requests with made-up text to an OpenAI or OpenAI-compatible model. Until they pass, the story model tracks. The check of an OpenRouter model needs a record or a preset, as for every tracking provider. See [Character tracking provider](campaign-cast.md#character-tracking-provider).
- **Required schemas.** With native text execution and **Require verified schema**, verify the Auxiliary model for the [operations in the guide](../nexus-guide/providers/auxiliary.md#tips). A task without a record goes to the story model, with the reason `schema_not_verified` in the log. **Legacy JSON** and **Use schema when verified** need no record.
- **System Archives.** An archive with an Auxiliary profile, or with a campaign that is not on **Default**, needs this version. The records of any other archive did not change, so an older version can read them if its database has the source migration of the archive or a newer one. The import check refuses an archive with a newer source migration.
- **The Auxiliary model writes and repairs the choices of a Storyteller turn.** This needs no migration. A turn that was queued before the upgrade finishes with the story model. The checks inside a Game turn stay with the story model. In the log, these requests have the task `turn_follow_ups` for a new turn and `choice_repair` for a repair. In the cost records, both are `story_choice_repair`.
- **Only some story profiles get the split turn.** Their **Structured output** has to be **Legacy JSON**, or **Use schema when verified** without a verification for story and choices. A profile without a saved value counts as **Legacy JSON** while `NATIVE_TEXT_EXECUTION_PLAN_ADMISSION` is `false`, and as **Require verified schema** when it is `true`. When it is `true`, the Auxiliary profile must not have **Require verified schema** either. All other turns stay in one request.
- **What the default settings give.** `NATIVE_TEXT_EXECUTION_PLAN_ADMISSION` is `false` in `compose.yaml`. New text profiles of every type start with **Legacy JSON**, so their turns are split, with either value. Earlier, new LM Studio, OpenRouter, OpenAI and Anthropic profiles started with **Require verified schema**. An update does not change saved profiles, so a story model of these types keeps its turns in one request until you change it. See [Storyteller turns](../nexus-guide/providers/auxiliary.md#storyteller-turns).
- **One server for both models has to keep both loaded.** If it unloads the story model for each Auxiliary request, it also loses the prompt cache, and turns get slower. Compare the time of a few turns before and after.
- **One request changes for everybody.** In a Game, the check for events after the story gets a short context and the new text, and no longer the complete story context. That also applies without an Auxiliary model, and to turns that wait for this check during the upgrade. The check is much faster, but it no longer finds something that only the text of an older turn mentions. A trigger condition can refer to the rules, the world, the continuity summary, open threads, canonical facts, the latest turn and the new text. If a condition needs something older, add it to the continuity summary or the canonical facts.
- **Reload open browser tabs.** A tab that was open during the upgrade needs a reload before the Story context preview works.

**Rollback.** Before you start an older version, apply or discard the open character proposals and delete all Auxiliary profiles:

- An older version cannot read a character job that stored an Auxiliary model, and marks it as failed. A waiting picture prompt goes on with its story model.
- An older version does not know the second model of a character tracking job. A job with an Auxiliary model fails there when its profile is gone, and the turn is listed as not tracked. Let the queued tracking finish first, or use **Retry character tracking** for these turns after the next upgrade.
- An older version does not know the role. Its list of providers fails as long as one Auxiliary profile exists, enabled or not.

Costs and finished work stay, without the link to the profile. Deleting a profile sets the campaigns that named it to **Story model**. An older version works with the migrations applied and ignores the choices, which count again after the next upgrade. A Storyteller turn that was queued with an Auxiliary model finishes on the older version, which ignores the split: the story model writes and repairs everything. If the worker stopped after the story and before the choices, the turn waits for Retry and then has no picture prompt.

To remove the migrations as well, run the down migrations. `0172` refuses while a campaign is not on **Default** or an unfinished automatic Flesh out was queued with another choice, because the text of these campaigns could go to another provider without the setting. Set the campaigns to **Default** first. `0173` refuses while a character job with an Auxiliary model is open. Apply or discard its proposal. `0171` refuses while an Auxiliary profile exists. `0174` refuses while a campaign is on **Story provider**, because a later upgrade would put it on **Default**. Choose **Default** there first, or name a tracking provider.

## Picture prompts and Structured output rollout

With `NATIVE_TEXT_EXECUTION_PLAN_ADMISSION=true`, picture prompts now follow the **Structured output** setting of the provider profile, as other work outside turns does. This holds for all passages of a turn, for pictures that you make again, and for the Auxiliary model. With `false`, only the last two points of the list are new: the limit of a picture prompt and the log event for a failed try.

Apply migration `0175_picture_prompt_keeps_its_route` before you upgrade the API and workers. It changes one check in the database and no data.

- **More text requests.** With **Legacy JSON**, or **Use schema when verified** without a verification, the story model now also writes the prompts of passages that are queued while the story streams, and those of pictures that you make again. Before, the passage itself was the prompt there. That is one text request for each of these passages. To avoid it in a campaign, choose **The text of the segment** under **Picture prompt**.
- **OpenRouter presets cause more text requests too.** With a preset as the story model, the story model wrote no picture prompts for new turns, only for pictures that you made again. Now it writes the prompt of every passage of a new turn. That is one text request for each passage. An Auxiliary model with a preset was left out for new turns, and now writes these prompts. To avoid it, choose **The text of the segment** here too.
- **Legacy JSON always sends plain JSON,** also to a verified model, which got a schema for these passages before. Choose **Use schema when verified** to keep the schema.
- **Require verified schema now holds for all passages.** Without a verification, passages that are queued only when a turn is accepted still sent plain JSON to the story model, and the Auxiliary model got plain JSON for all passages of a new turn. Now nothing is sent to such a model, and the passage itself is the prompt when no other model writes it. The log has `illustration_text_route_unavailable` or `auxiliary_model_unavailable` with the reason `schema_not_verified`.
- **All passages of a turn have one choice.** The turn stores it with its first streamed passage. Before, each streamed passage took the settings of its own moment.
- **What is queued stays as it is.** A prompt that was queued without a route uses the passage itself. A turn that began to stream its pictures before the upgrade finishes them the old way. Make the pictures of the turn again to get written prompts.
- **Pictures can always be made again.** They use the settings of that moment. Before, this failed for a turn when it had saved another choice than the settings gave now. With an OpenRouter preset as the story model it always failed, because each new turn saved that it has no route. The same error stopped **Make all pictures again** for a whole campaign. The log had `Illustration children must copy the generation text execution snapshot`.
- **The migration frees picture prompts that are stuck.** If a turn saved a route after its first prompts were queued, the database refused every change of these prompts. No other picture prompt was written then, because the worker takes the oldest one first. The worker log has `illustration child must copy the generation text execution snapshot`. The worker writes these prompts after the upgrade, and you need to do nothing.
- **One refused prompt no longer stops the others.** If the database refuses a prompt for any other reason, the worker leaves it out for five minutes and goes on with the next one. The log has `illustration_prompt_claim_refused` with the job and the error code of the database. The prompt stays in the queue.
- **Flesh out and suggestions work with OpenRouter presets.** Flesh out, scene suggestions, suggested characters and generated supporting characters ask for less output than most presets allow. The worker and the API refused such a request before they sent it, with the code `prepared_route_request_mismatch`. Now it is sent with its own limit, also to the fallback models of the preset.
- **A picture prompt has a limit of its own.** A model may write at most 8,192 tokens for one prompt, or **Maximum output** of the profile if that is lower. Before, one answer without an end could take minutes, and all other pictures waited for it. A finished prompt takes a few hundred tokens. The rest is for models that think first. Plain text that the limit cut off is not used.
- **A failed try is in the log.** The event `illustration_prompt_try_failed` has the job, the profile, the number of the try, the error code and the `outcome`: `tries_again`, or `uses_passage_text` after the last try. When the Auxiliary model fails, the event is still `auxiliary_model_fallback`.

**Rollback.** Leave the migration in place. An older version works with it. An older worker sends the plain JSON prompts that are queued, and it goes on with turns that already have some. New passages of a streamed turn use the passage itself again. Making pictures again can fail there as before.

To remove the migration as well, stop the workers and run the down migration. It refuses while a turn that is not finished has prompts with another route than its own. Let the turn finish, or cancel it. The prompts of finished turns only lose the link to the job that wrote the turn. Nothing uses this link after a turn was accepted.

## Pictures with a preset that uses the response cache rollout

With `NATIVE_TEXT_EXECUTION_PLAN_ADMISSION=true`, a turn got no pictures when its story model, or the text model of its picture prompts, was an OpenRouter preset with a response cache setting (`cache_enabled` or `cache_ttl_seconds`). This was the same for a new turn and for a turn that was written again with Retry.

Apply migration `0176_text_route_response_cache` before you upgrade the API and workers. It changes one check in the database and no data.

- **The database accepts the response cache setting of a preset.** It refused the whole route of the turn before. The log has `accepted_turn_illustration_enqueue_failed` with `generation illustration text execution snapshot is invalid`.
- **One refused turn no longer stops all pictures.** The worker hands the pictures over again before it does any other picture work. If that failed again, no picture of any campaign was made, also none that you asked for. The log has `worker_illustration_error` every two seconds. Now the worker leaves this turn out for five minutes and goes on. The log has `accepted_turn_illustration_handover_refused` with the job and the error.
- **Pictures that you asked for stay.** If you used **Make pictures for this turn** or **Make all pictures again** for such a turn, the worker keeps those pictures and drops the ones that were waiting. It also drops the waiting ones when the campaign has no illustrations any more.
- **Waiting turns get their pictures after the upgrade.** You need to do nothing for them. This can cause text and image requests for turns that are some time old.

**Rollback.** Leave the migration in place. An older version works with it, but one refused turn can stop all pictures there again. To remove the migration as well, run the down migration. Turns with such a preset then get no pictures again.

## Interrupted provider requests rollout

Apply migration `0177_interrupted_attempt_receipts` before you upgrade the API and workers. It adds two columns to the receipts and changes no recorded request.

- **Older receipts count again.** An update that added a column to the recorded requests had made them all worthless. Then every activation of Settings stopped with `settings_active_invocations`.
- **More records can be cleared.** Before, this was only possible when the job of the request was cancelled. Now it is possible for every finished or deleted job. See [Clear interrupted provider requests](instance-settings.md#clear-interrupted-provider-requests).

**Rollback.** Leave the migration in place. An older version works with it, but it does not know the new receipts, so an activation can stop there again. To remove the migration as well, run the down migration. It refuses while a receipt exists that the older version cannot read.

## Start address rollout

The new web interface now opens at `/`. It needs no migration and no setting. Replace every API node together.

- **Old addresses forward.** `/nexus/` and `/story` lead to the matching new page and keep the selected world, campaign, story and turn. This also works in a browser that remembers the earlier permanent redirect. The new redirects are temporary (302), and browsers do not store them.
- **The way back is `/old/`.** The previous interface stays there until it is removed. A few functions exist only there, most of all the Activity Log with earlier requests. [ADR 0066](../architecture/0066-new-interface-at-the-start-address.md) has the list.
- **People keep their reading settings, unsent drafts, reading position and unfinished uploads.** Browsers forget which story was open last, so Home offers the campaign that was played last.
- **Check your reverse proxy.** If it lets only certain paths through, add `/app/` and `/old/`. The files of the previous interface still load from `/nexus/`.
- **Going back to an older version needs no preparation.** It serves the previous interface at `/` again.

## Tracked outfits rollout

Tracked outfits need no migration and no setting. Replace every API and worker node together.

- **There is no age check for pictures yet.** Nexus does not block a picture request that combines nudity with somebody who may be under 18. Only the image provider can do that, and a self-hosted image server may have no filter. The check comes after release 1.0 ([issue 477](https://github.com/cmacnichol/infinite-quest-nexus/issues/477)).
- **Prompts change with the update.** Campaigns that never edited the instruction **Illustration refinement** use the new default for the next picture. An edited instruction keeps the older answer format.
- **Requests get longer.** A tracking request has about 1,500 more characters. A picture request has up to 2,400 characters of the same turn, instead of the last passage only.
- **A picture prompt has 4,096 tokens on a compatible server,** instead of 8,192. When the model only repeats its list of people, Nexus uses the finished start of the answer, and with streaming it ends the request at once. The log has `illustration_prompt_start_used`.
- **Direct models need new evidence.** Until `cast-discovery-v3` and `illustration-prompt-refinement-v3` are in `TEXT_SCHEMA_VERIFICATION_FILE`, a model continues with the newest version that it has verified. Run the smoke command of the provider with `cast_discovery` and `illustration_prompt_refinement`. For direct OpenRouter models set `OPENROUTER_CAST_POLICY=outfit_v3`. Presets need nothing, and the server checks OpenAI and compatible models for tracking by itself.
- **It is a rollback boundary for waiting jobs.** An older version leaves tracking jobs with `outfit_v3` waiting, and cannot run a queued picture prompt that was frozen with version 3. Finish or cancel both first:

```sql
SELECT count(*) FROM campaign_cast_discovery_jobs
 WHERE execution_snapshot->'admission'->>'factPolicy' = 'outfit_v3' AND status NOT IN ('complete', 'failed', 'cancelled');
```

See [Clothes that tracking follows](campaign-cast.md#clothes-that-tracking-follows).
