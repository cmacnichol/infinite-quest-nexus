# Cache-Friendly Story Prompt Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let providers and LM Studio reuse more of the previous turn's prompt, so turns cost less on OpenRouter and start sooner on local models. The story request keeps the same content.

**Architecture:**
- Prompt caches match from the first byte and stop at the first difference. The fix is to send the parts that rarely change first.
- A new context layout, `stable-prefix-v1`, changes only the key order inside `authoritative_context`. Every key and value stays the same.
- The layout is frozen on each job as `context_options.contextLayout`. It is separate from the context protocol versions. Jobs without it keep today's bytes.
- The worker records cached input tokens and the time to first output, so the effect can be measured.
- OpenRouter gets an opaque session header for each campaign, so turns tend to stay on the provider that holds the cache.

**Tech Stack:** TypeScript ESM, Zod v4 contracts, PostgreSQL, Vitest unit and integration suites, VitePress docs.

**Delivery:** three pull requests, in this order.

| PR | Tasks | Changes what is sent? |
| --- | --- | --- |
| 1. Measure | 1, 2 | No |
| 2. Layout, switched off by default | 3, 4, 5 | Only when the operator turns it on |
| 3. OpenRouter session | 6 | One header |

Task 7 is the trial that decides whether the layout becomes the default.

**Status:** the user accepted the rulings on 2026-12-08. PR 1 (Tasks 1 and 2) is built. PRs 2 and 3 are not started.

**Checked against `main` at `a5641b4a`** (2026-12-08), which includes character editor Phases 8, 9 and 10. The planned order did not change in this check. Two facts did:

- **Every new job with cast editing and cast context now uses `story-v21-character-status` and `current-continuity-v13`** (v12 without history coverage). Before, a switch of the Point-of-View Character moved a job to another protocol. Now a switch keeps the same system prompt, so even the first one can use the cache.
- **v9 and v11 are only read now,** for jobs that were frozen by an earlier build.

## Evidence

Measured on 2026-12-07 from request bodies stored in the local database. The scripts printed sizes, timings and costs only.

Today's order is set by `projectHistoryCoverageContext` in `packages/story-engine/src/prompt.ts`:

```text
authoritativeRules, worldCanon, selectedCharacterId, selectedCharacterAuthority,
pointOfViewSituation, pointOfViewHistory, cast, worldReferences, currentContinuity,
protectedFacts, protectedFactsOmitted, storyLedger, chronicle, recentTurns, (other keys), currentScene
```

`currentContinuity` changes every turn. Everything after it misses the cache, including `protectedFacts`, which mostly only grows at its end. In 622 pairs of consecutive turns, an older fact disappeared in 7.

Share of the prompt that matches the previous turn from the start, system prompt included. This is the mean of 628 pairs; turn 100 and later is 288 pairs. "Switch" is the same pair with a different `selectedCharacterId`:

| Order | Same character | Same, turn 100+ | Switch | Switch, turn 100+ |
| --- | --- | --- | --- | --- |
| Today | 15% | 14% | 14% | 13% |
| Character, facts, ledger, the rest | 43% | 56% | 14% | 13% |
| **Facts, ledger, character, the rest** | **42%** | **55%** | **42%** | **55%** |

- **The requests are older than v13.** They were stored under v5 to v9, and no v13 request is stored yet. v13 has the same keys in the same order. Its system prompt is a little longer, and `selectedCharacterId` is now the cast id. PR 1 gives figures for v13.
- **The switch columns are simulated.** No stored request has `pointOfViewHistory` yet, so there are no real switched turns to measure. The key is sent only when somebody other than the Starting Character leads or has led. Then it changes every turn.
- **The character is small here.** Its two keys have a median of 690 characters in a prompt of about 263,000. A long character profile costs more on turns without a switch, in proportion to its size.
- **The first v21 turn of a campaign misses once.** Its system prompt differs from v19 and v20. This happens with the upgrade, with or without this plan.

An earlier run (622 pairs) compared other variants, with the character first:

| Order | Mean | Turn 100+ |
| --- | --- | --- |
| Facts, then ledger, then the rest | 44% | 56% |
| Ledger, then facts, then the rest | 19% | 15% |
| Facts and ledger split into settled 16-turn blocks | 45% | 56% |
| Settled blocks, and Chronicle sorted by turn without its rank | 45% | 56% |

- **Cost:** DeepInfra's billed input price for DeepSeek V3.2 implies that about 11% of input is cached today. That agrees with the small shared prefix. Cached input costs half there.
- **LM Studio 0.4.29, native chat, synthetic prompts of 12,000 to 13,000 tokens.** Total time with about 14% and about 85% shared: Llama 3.1 8B 9.9 s and 1.7 s; Gemma 4 12B 102 s and 14 s. Gemma timings were noisy.
- **An unrelated request between turns removes the gain in LM Studio.** With about 85% shared after a side call, Llama took 11 to 12 s, which is no better than a cold prompt.
- **Automatic character tracking is such a request.** It runs after accepted turns with the provider of the story job. The local database has 1,085 tracking requests for 654 turns. An `lmstudio` profile is not used for tracking (`prepareCastDiscoveryExecution` refuses it). An `openai_compatible` profile that points at LM Studio is, so there the gain can be lost after almost every turn. **Flesh out** and **New character for this scene** (Phase 10) also use the campaign's text provider, with any profile type. Automatic Flesh out is off by default.

These are character prefixes, so they are upper estimates of cache hits. Providers also expire caches and route requests to different machines.

## Rulings made while planning

Accepted by the user on 2026-12-08.

1. **Use the simple order: facts, then ledger, then the character, then the rest.**
   - **Why the character is not first:** a point-of-view switch changes `selectedCharacterId` and `selectedCharacterAuthority`. If they came before the facts, every switch would lose the whole gain. Putting them later costs about 1 point on other turns.
   - It also keeps `selectedCharacterAuthority`, `pointOfViewSituation` and `pointOfViewHistory` together, as Phase 8 sends them.
   - **Why not a more complex order:** those gain about 1 point and would change the shape that the fact allowlist, the evidence manifest and the evaluators read.
   - **Cost if wrong:** a later layout version can refine it.
2. **Instructions, length, the current input and the task stay at the end.**
   - **Why:** they are small, so moving them gains almost nothing. Models tend to follow instructions near the end of a long prompt better.
3. **Freeze the layout separately from the context protocol.**
   - **Why:** v5 to v13 already combine cast, history, point of view and status. One more dimension there would double them. `context_options.pointOfView` is the precedent for a separate marker.
   - **Cost if wrong:** an older binary ignores the marker. See the rollback boundary below.
4. **The layout applies only to jobs with history coverage.** Other jobs have no `protectedFacts`, so they would gain nothing.
5. **An operator setting, off by default.** It becomes the default only after Task 7.
6. **The OpenRouter session value is a hash.** It is derived from the owner and campaign ids, and it is sent only to `https://openrouter.ai`. OpenRouter already receives every prompt, and this lets it link one campaign's turns.
   - **Why it is needed:** without it, OpenRouter identifies a conversation by its first system and user messages. Our user message changes every turn, so each turn looks like a new conversation.

## Global Constraints

- **Identifiers:** layout `stable-prefix-v1`; job field `context_options.contextLayout`; setting `STABLE_PREFIX_CONTEXT_ENABLED`, default `false`; usage field `cachedInputTokens`; log fields `cachedInputTokens` and `firstOutputMs`.
- **Same content.** For one job, both layouts have deeply equal `authoritative_context` values. Only key order differs.
- **Frozen jobs replay unchanged.** A job without `contextLayout` sends the same bytes as before, under every protocol.
- **Database state stays authoritative.** No `previous_response_id` across turns. This follows `docs/architecture/0010-dynamic-chronicle-context.md`. Caching here is only the provider recognising repeated input.
- **D16 and the fiction boundary are untouched.** No new text enters a prompt.
- **Privacy:** logs and stored usage get numbers only. The session hash is not logged.
- **No migration is expected.** `prepared_text_physical_attempts.usage` and `provider_cost_events.usage_metadata` are JSON objects.
- **Rollback boundary.** A build without PR 2 runs v21 jobs but ignores `contextLayout`, and rebuilds the old order. If the job already has a validated draft, `compatibleValidatedMainDraft` compares the input hash and throws `generation_checkpoint_incompatible`. Retry refuses that code, so the player must discard the job and send the turn again. To roll back: turn the setting off, finish or discard active jobs, then change the binary. No rolling deploys while the setting is on.
- **Switched and unswitched jobs both use `current-continuity-v13`,** which is in `isHistoryCoverageContextProtocol`, so both get the layout. The v20 and v21 contracts name their blocks by key, not by position, so the new order needs no prompt text change.
- **Which campaigns get it.** History coverage needs cast context. That means Story Memory is on, cast editing and cast context are on for the installation, and the campaign's character tracking is `track_and_use` or not chosen. Other campaigns use `current-continuity-v3` and keep today's order.
- **Later protocols.** A new history protocol must be added to `isHistoryCoverageContextProtocol`, or its jobs get no layout. Both layouts place an unlisted key after `recentTurns`, so a new key cannot break the stable prefix by accident.
- **Release order.** `main` has releases that must be deployed one after another, up to 10d and then 9c (see the [character editor handoff](../../review/2026-12-06-character-editor-redesign-handoff.md#merge-and-release-order)). These three PRs come after 9c. 9c drops columns, and going back from it needs a backup, so every environment needs that backup before it can run PR 1.

### Tests

- Unit: `pnpm vitest run <files>`.
- Integration: start a separate PostgreSQL container with pgvector, set `INFINITEQUEST_TEST_DATABASE_URL` to its `infinitequest_test` database on `127.0.0.1`, then run `pnpm vitest run --config vitest.integration.config.ts <files>`. Without the variable, the suite can recreate the container that all worktrees share.
- Types: `pnpm check`. Docs: `pnpm --dir docs build`.
- No browser tests. Nothing visible changes.

## Review Focus

1. **The order is applied twice.** The planner projects the context, then `buildStoryMemoryUserPrompt` projects it again. If only the first call gets the layout, the second silently restores the old order (Task 3).
2. **A worker stops after the draft is validated, and another worker resumes after the setting changes.** The job must use its frozen layout, not the current setting (Task 4).
3. **The fact allowlist.** Facts sent under the new order can still be superseded, and facts that were not sent cannot (Task 3).
4. **A provider reports no cache count.** Store nothing. Zero means "reported, no hit" (Task 1).
5. **Two campaigns, or two owners, must not share a session value** (Task 6).
6. **A compatible endpoint that is not OpenRouter** must not receive the session header (Task 6).
7. **A switch of the Point-of-View Character.** The character, their situation and the history stay together after the ledger, and the facts before them do not move (Task 3).

## File structure

| File | Responsibility |
| --- | --- |
| Modify `packages/story-engine/src/providers.ts` | Read cached tokens; send the session header. |
| Modify `packages/story-engine/src/{preset-route-execution,provider-response-format}.ts` | Carry `cachedInputTokens` to the attempt ledger. |
| Modify `packages/application/src/providers/types.ts` | `ProviderUsage.cachedInputTokens`. |
| Modify `packages/contracts/src/generation.ts` | Layout schema. |
| Modify `packages/application/src/memory/generation-context.ts` | `readFrozenContextLayout`, next to the point-of-view reader. |
| Modify `packages/story-engine/src/prompt.ts` | The two key orders. The only place they are defined. |
| Modify `services/runtime/src/generation-context-planner.ts` | Pass the layout to every projection. |
| Modify `services/runtime/src/generation-executor-adapter.ts` | Read the frozen layout; log the new fields; supply the session value. |
| Modify `packages/database/src/generation-execution-repository.ts` | Refuse an unknown layout when a worker claims the job. |
| Modify `packages/database/src/{config,generation-repository}.ts`, `services/runtime/src/{generation-api-composition,runtime-role}.ts` | Setting and enqueue. |
| Create `docs/architecture/NNNN-stable-prefix-story-context.md` | The decision. Take the next unused number (`0052` on 2026-12-08). |

---

## PR 1: Measure

### Task 1: Record cached input tokens

**Files:**
- Modify: `packages/story-engine/src/providers.ts`, `packages/story-engine/src/preset-route-execution.ts`, `packages/story-engine/src/provider-response-format.ts`, `packages/application/src/providers/types.ts`, `services/runtime/src/generation-executor-adapter.ts`
- Test: `tests/unit/providers.test.ts`, `tests/unit/preset-route-execution.test.ts`, `tests/unit/generation-executor-adapter.test.ts`

**Interfaces:**
```ts
// PhysicalAttemptUsage, ProviderResult.usage, ProviderResult.observedUsage, ProviderUsage
cachedInputTokens?: number; // absent when the provider did not report it
```

**Decisions:**
- The source is `usage.prompt_tokens_details.cached_tokens`, for streamed and non-streamed Chat Completions. Accept a non-negative safe integer. Anything else is absent.
- `observedProviderUsage` in `providers.ts` and `observedUsage` in `preset-route-execution.ts` each keep a fixed list of keys. Both need the new one, or the value is dropped between them.
- LM Studio's native endpoint does not document a cached count, so the field stays absent there. Task 2 covers local models.
- `physicalTextAccountingSchema` is a strict public projection. Leave it, and the repository's `summarize`, unchanged.

- [x] **Step 1: Write the failing tests.** `providers.test.ts`: `reads cached prompt tokens from a streamed response`; `reads cached prompt tokens from a JSON response`; `keeps a reported zero`; `omits a missing, negative, fractional or text value`. `preset-route-execution.test.ts`: `stores cachedInputTokens with the physical attempt`. `generation-executor-adapter.test.ts`: `logs cachedInputTokens on provider completion when reported`.
- [x] **Step 2: Run them and confirm they fail.**
- [x] **Step 3: Implement.** Add the field to the two usage readers, the result objects and both `turn_generation_provider_completed` records. Omit the log field when the value is absent.
- [x] **Step 4:** Run the three files, `pnpm check` and `pnpm test:unit`.
- [x] **Step 5: Commit.** `feat(providers): record cached input tokens`

### Task 2: Record the time to first output

Stored timings cannot separate prompt processing from writing. `response_started_at` is the arrival of the response headers, which can come before any output.

**Files:**
- Modify: `services/runtime/src/generation-executor-adapter.ts`, `docs/operations/logs-and-correlation.md`, `docs/runbooks/story-memory-rollout.md`
- Test: `tests/unit/generation-executor-adapter.test.ts`

**Decisions:**
- `firstOutputMs` is the time from dispatch to the first non-empty streamed delta. Log it on `turn_generation_provider_completed`. Omit it for calls that do not stream.
- Wrap the existing `onChunk` at dispatch. Add a callback only where one already exists, because its presence changes the request body.

- [x] **Step 1: Write the failing tests:** `logs firstOutputMs for a streamed call`; `omits firstOutputMs for a call that does not stream`; `timing does not change the request body`.
- [x] **Step 2: Run and confirm they fail. Step 3: Implement.**
- [x] **Step 4: Document.** Add both fields to the log guide. Add this query to the runbook, for an operator to run per owner. (The runbook has the final version.) It counts story requests only. Tracking has the kind `cast_discovery`, and Flesh out has the kind `direct`:

```sql
SELECT date_trunc('day', completed_at) AS day, returned_model, returned_provider_route,
       count(*) AS reported_attempts,
       round(100.0 * sum((usage->>'cachedInputTokens')::bigint) / nullif(sum((usage->>'inputTokens')::bigint), 0), 1) AS cached_percent
  FROM prepared_text_physical_attempts
 WHERE owner_user_id = :owner_user_id AND logical_kind = 'story' AND outcome = 'succeeded'
   AND usage ? 'cachedInputTokens' AND usage ? 'inputTokens'
 GROUP BY 1, 2, 3 ORDER BY 1 DESC;
```

- [x] **Step 5:** `pnpm check`, `pnpm test:unit`, `pnpm --dir docs build`. **Commit.** `feat(generation): log time to first output`

Deploy PR 1 and play at least 20 turns before turning on PR 2. Those turns are the baseline. All of them must be v21 turns, because the first v21 turn of a campaign misses the cache.

---

## PR 2: Layout

### Task 3: Build the stable-prefix order

**Files:**
- Modify: `packages/contracts/src/generation.ts`, `packages/application/src/memory/generation-context.ts`, `packages/story-engine/src/prompt.ts`, `services/runtime/src/generation-context-planner.ts`
- Test: `tests/unit/prompt.test.ts`, `tests/unit/generation-context-planner.test.ts`

**Interfaces:**
```ts
// contracts/generation.ts. Reader only: the public request never accepts it.
export const generationContextLayoutSchema = z.literal("stable-prefix-v1");
export type GenerationContextLayout = z.infer<typeof generationContextLayoutSchema>;

// application/memory/generation-context.ts. Absent means today's order.
export function readFrozenContextLayout(contextOptions: unknown): GenerationContextLayout | null;

// story-engine/prompt.ts
export function projectHistoryCoverageContext<T extends Record<string, unknown>>(context: T, layout?: GenerationContextLayout | null): T;
// buildStoryMemoryUserPrompt(..., historyCoverage = false, layout: GenerationContextLayout | null = null)

// generation-context-planner.ts
// planGenerationPromptContext(..., trackersInactive = false, contextLayout: GenerationContextLayout | null = null)
```

The order for `stable-prefix-v1`:

```text
authoritativeRules, worldCanon,                                      // rarely change
protectedFacts, protectedFactsOmitted, storyLedger,                  // grow at the end
selectedCharacterId, selectedCharacterAuthority,                     // change on a switch
pointOfViewSituation, pointOfViewHistory,                            // change each turn
cast, worldReferences, currentContinuity,                            // change each turn
chronicle, recentTurns, (other keys), currentScene
```

**Decisions:**
- Replace the run of `append` calls with two constant key lists and one loop. The old list must produce the old bytes.
- `pointOfViewHistory` is in today's list, directly after `pointOfViewSituation`. Name it in both lists.
- The planner has four places that need the layout: the projection in `promptContext`, and three calls to `buildStoryMemoryUserPrompt` (writer measurement, reviewer measurement and the final `storyInput`). That function then passes it to its own projection.
- A present but unknown `contextLayout` value is an error, not a fallback. The reader throws. Task 4 calls it beside `readFrozenGenerationPointOfView` when a job is claimed and when it runs.
- `withPointOfViewBlocks` inserts the situation and the history by position. The projection runs after it, so it needs no change.
- The switch line (`storyDirection`) is part of `current_turn_input`, at the end. It does not affect the prefix.
- The executor also calls `buildStoryMemoryUserPrompt` with an empty context, to estimate the fixed envelope. It needs no layout.
- Token estimates can differ by a few tokens, because the estimator rounds at ASCII boundaries. The planner measures the body it sends, so limits still hold.
- `campaign-cast-context-preview.ts` also calls the planner. It sends nothing to a provider, so it keeps the default.

- [ ] **Step 1: Write the failing tests.**
  - `prompt.test.ts`:
    - `stable-prefix-v1 sends facts and ledger before per-turn keys`: check the whole key list.
    - `stable-prefix-v1 keeps the character, situation and history together after the ledger`.
    - `stable-prefix-v1 places an unlisted key after recentTurns`.
    - `the default order is unchanged`: check the whole list, with `pointOfViewHistory`, in addition to the existing test.
    - `buildStoryMemoryUserPrompt keeps the layout through its own projection`.
  - `generation-context-planner.test.ts`:
    - `both layouts send deeply equal authority`, for a v13 job without `pointOfViewHistory` and for a switched v13 job with it.
    - `both layouts yield the same sent fact ids`, through `sentCanonicalFactIds`.
    - `a later turn shares the prefix through the last earlier fact`. Plan turn N. Plan turn N+1 with one more fact and a changed summary, cast, retrieval result and scene. The shared prefix of the two inputs must reach the end of the last fact sent in turn N. The same check must fail under the default order.
    - `a first switch keeps the prefix through the last earlier fact`. Plan two v13 turns. The first is led by the Starting Character and has no `pointOfViewHistory`. The second is led by somebody else and has it.
    - `a job without a layout sends the bytes it sent before`, with a stored hash of a fixture body, for v13 and for the frozen v9 and v11.
- [ ] **Step 2: Record the fixture hashes from the current code before changing anything.** Run the other new tests and confirm they fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Run both files, `tests/unit/generation-context-history-coverage-baseline.test.ts`, `tests/unit/generation-point-of-view-readers.test.ts`, `pnpm check` and `pnpm test:unit`.
- [ ] **Step 5: Commit.** `feat(generation): add the stable-prefix context order`

### Task 4: Freeze the layout on each job

**Files:**
- Modify: `packages/database/src/config.ts`, `packages/database/src/generation-repository.ts`, `packages/database/src/generation-execution-repository.ts`, `services/runtime/src/generation-api-composition.ts`, `services/runtime/src/runtime-role.ts`, `services/runtime/src/generation-executor-adapter.ts`, `compose.yaml`, `deploy/swarm/stack.yaml`
- Test: `tests/unit/security-config.test.ts`, `tests/unit/generation-executor-adapter.test.ts`
- Create: `tests/integration/generation-context-layout.integration.test.ts`

**Decisions:**
- Enqueue has two writers of `contextSnapshot`: append and replace-latest. Both write `contextLayout: "stable-prefix-v1"` when the setting is on and `isHistoryCoverageContextProtocol(storyMemoryPolicy?.contextProtocol)` is true. The policy can be null.
- Use the policy that `resolvePolicyAndPointOfView` returns. It is resolved once, and a switch does not change its protocol.
- **An unknown layout is refused in two places.** The claim in `generation-execution-repository.ts` and the executor each have a `try` block that reads the frozen markers. Read the layout in both. A failure becomes `generation_checkpoint_incompatible` before any provider call.
- `generationJobNeedsNewerBinary` stays unchanged. It returns false for every job today and is the place to hold jobs of a later release. PR 2 can read every layout it writes.
- The server writes the field after `...request.context`. Check that the public request schema strips a `contextLayout` sent by a client.
- Two roles compose the API in `runtime-role.ts`. Both must pass the setting. The worker does not read it; it reads the job.
- `planGenerationPromptContext` runs twice for each job: once to reserve space and once to send. Both calls get the frozen layout.
- `generationContextFingerprint` sorts keys, so the layout does not change it. The input hash on the checkpoint does depend on order. That is why the layout must come from the job.
- The setting belongs in Compose and both services of the Swarm stack, beside `HISTORY_COVERAGE_ENABLED`.

- [ ] **Step 1: Write the failing tests.**
  - `security-config.test.ts`: `STABLE_PREFIX_CONTEXT_ENABLED is off by default and can be turned on`.
  - `generation-executor-adapter.test.ts`: `refuses a job with an unknown context layout before any provider call`.
  - Integration:
    - `append and replace-latest freeze the layout when the setting is on`, with and without a point-of-view switch.
    - `a claim refuses an unknown layout`.
    - `no layout is frozen when the setting is off, or without history coverage` (v12, and v3 with the campaign's tracking off).
    - `a client cannot set the layout`.
    - `a job queued before the setting was turned on runs with the old order`.
    - `a validated draft resumes after the setting is turned off`: no second provider call, one accepted turn.
    - `a recovery request starts with the original input`: the repair body shares its whole first user message with the first request.
    - `a fact superseded under the new order is accepted, and an unsent fact is refused`.
- [ ] **Step 2: Run and confirm they fail. Step 3: Implement.**
- [ ] **Step 4:** Run the new file, `generation-point-of-view` (it compares an unswitched job and request with recordings), `generation-recent-window`, `history-coverage-context`, `history-protected-facts`, `story-continuity-review` and `preset-generation-workflow` integration tests. Then run `pnpm check` and `pnpm test:unit`.
- [ ] **Step 5: Commit.** `feat(generation): freeze the context layout on each job`

### Task 5: Record the decision and the rollout

**Files:**
- Create: `docs/architecture/NNNN-stable-prefix-story-context.md`
- Modify: `docs/architecture/index.md`, `docs/architecture/story-context-integrity.md`, `docs/concepts/context-construction.md`, `docs/runbooks/story-memory-rollout.md`, `docs/runbooks/deployment.md`, `docs/nexus-guide/providers/text.md`

- [ ] **Step 1: Write the ADR.** Include the evidence table, the rejected orders, why the layout is separate from the protocol, and the rollback boundary. State that it follows ADR 0010: no provider response chain, and database state stays authoritative.
- [ ] **Step 2: Correct stale text.** `docs/concepts/context-construction.md` says `previous_response_id` is used for recovery. `story-context-integrity.md` and the current serializer say that story recovery is self-contained. Keep the second statement.
- [ ] **Step 3: Runbook.** How to turn the setting on and off, the query from Task 2, and the rollback steps. Add a rollback boundary section to `deployment.md`, in the form of the point-of-view one, with a query that lists unfinished jobs where `context_options ? 'contextLayout'`.
- [ ] **Step 4: Provider guide.**
  - Most OpenRouter providers cache automatically. Claude and Alibaba need explicit markers, which the app does not send.
  - OpenRouter's response cache (`cache_enabled` in a preset) is a different feature. It repeats a whole answer for an identical request.
  - LM Studio reuses a matching start automatically. Other requests to the same loaded model between turns can remove the gain. The common one is automatic character tracking, which an OpenAI-compatible profile runs after accepted turns and an LM Studio profile does not. Flesh out and scene suggestions are others. For a local model, prefer an LM Studio profile. Do not advise turning tracking off: that also removes cast context and history coverage, and with them this layout.
- [ ] **Step 5:** `pnpm --dir docs build`. **Commit.** `docs: record the stable-prefix story context`

---

## PR 3: OpenRouter session

### Task 6: Send a campaign session value

**Files:**
- Modify: `packages/story-engine/src/providers.ts`, `services/runtime/src/generation-executor-adapter.ts`, `docs/operations/security.md`, `docs/nexus-guide/providers/text.md`
- Test: `tests/unit/providers.test.ts`, `tests/unit/prepared-text-executor.test.ts`, `tests/unit/generation-executor-adapter.test.ts`

**Interfaces:**
```ts
// ProviderRequest
/** Header-only: OpenRouter sticky routing. Never enters the hashed body. */
sessionKey?: string;
// sendPreparedProviderRequest(profile, prepared, transport, signal, sessionKey?)
```

**Decisions:**
- Use the header `x-session-id`, not the body field. The body is hashed, reserved and replayed. `X-OpenRouter-Cache` is the precedent.
- The value is `sha256("openrouter-session-v1|" + ownerUserId + "|" + campaignId)` in hex. That is 64 characters; the limit is 256.
- Send it only when `providerType` is `openrouter` and the request origin is `https://openrouter.ai`.
- `callCampaignTextProvider` supplies it for every story operation. World generation, character authoring, embeddings and images do not send it. Neither do character tracking, Flesh out and scene suggestions: they have their own paths, and their prompts share no start with the story's.
- The prepared executor spreads `execution.request` into the final call, so the value reaches dispatch. Keep it out of both `canonicalRequest` functions.
- A preset with a manual provider order keeps that order. OpenRouter ignores the session for routing then.

- [ ] **Step 1: Write the failing tests:** `sends x-session-id to OpenRouter`; `does not send it to a compatible endpoint, LM Studio or another origin with the openrouter type`; `the session value leaves the body and payload hash unchanged`; `the prepared executor forwards it`; `two campaigns and two owners get different values, and one campaign keeps its value across turns`; `the value is not logged`.
- [ ] **Step 2: Run and confirm they fail. Step 3: Implement.**
- [ ] **Step 4: Document** what the header is and that it lets OpenRouter link the turns of one campaign.
- [ ] **Step 5:** Run the three files, `pnpm check`, `pnpm test:unit`, `pnpm --dir docs build`. **Commit.** `feat(providers): keep a campaign on one OpenRouter provider`

---

## Task 7: Trial, then decide the default

Live provider calls cost money and send story text. Get the user's approval before this task. Use copied campaigns, following the canary rules in `docs/runbooks/story-memory-rollout.md`.

- [ ] **Step 1: OpenRouter.** Copy one long campaign twice. Use one model and one provider. Play the same 10 directions in each copy, one copy with the setting off and one with it on. In both, change the Point-of-View Character at turn 4 and change back at turn 7. Use a Storyteller campaign with a Point-of-View Candidate. Keep the gaps between turns similar. Compare `cached_percent`, cost per turn, `firstOutputMs` and total time. Report the two turns that switch separately. Both should keep the cached share of the facts. Play one v21 turn in each copy before the 10 directions, so that the upgrade does not count as a miss.
- [ ] **Step 2: LM Studio.** Do the same with the configured local model, a context size it can hold, and the structured-output endpoint. The measurements above used native chat only. Compare `firstOutputMs`. Use an `lmstudio` profile first, because it sends no tracking requests. If an OpenAI-compatible profile is in use for LM Studio, repeat 5 turns with it, with tracking on. Keep automatic Flesh out off. Note which other requests reached that model between turns.
- [ ] **Step 3: Quality.** Run the live copied-campaign mode in `docs/runbooks/story-continuity-evaluation.md` against each copy, within its call and cost limits. Its deterministic mode uses a synthetic provider and says nothing about quality. Then compare the 10 pairs of turns without knowing which layout made them. Look for forgotten facts, ignored corrections, contradicted current state and wrong point of view.
- [ ] **Step 4: Decide.** Make the layout the default only if all of these hold:
  - The cached share rises clearly above the baseline on at least one provider in use.
  - Validation failures, repairs and continuity findings do not rise.
  - The blind comparison shows no pattern of worse continuity.
- [ ] **Step 5: Follow the decision.** If it passes, change the default to `true` in `config.ts`, `compose.yaml`, `deploy/swarm/stack.yaml` and `security-config.test.ts`, and add the results to the ADR. If it fails, leave it off and record why.

**What to expect.** The stored prompts suggest a ceiling of about 42% on average and 55% in long campaigns. The median turn arrives about 17 minutes after the previous one, so a provider that forgets within a few minutes will often miss. On OpenRouter the gain may be mostly cost. `firstOutputMs` will show how much time is spent before writing starts.

## Not in this plan

| Idea | Why not now | When to reopen |
| --- | --- | --- |
| Drop old facts in blocks when they overflow the budget | Once facts overflow, the oldest drop away as new ones arrive, so the start of the list moves and the cache misses. Only 2 of 632 measured pairs had omitted facts. It would change the "newest whole suffix" rule in ADR 0040. | A campaign on a small local context shows omitted facts and a low cached share. |
| `cache_control` markers for Claude and Alibaba | Neither is in use here. Claude charges extra to write a cache, and a 5-minute lifetime would usually expire before the next turn. | A Claude or Alibaba model becomes a story model. |
| Reuse `previous_response_id` across turns | Each turn would add another full snapshot to the remote conversation, and ADR 0010 limits it. | Not planned. |
| Run character tracking and Flesh out on another local model | It needs a provider choice for each task. An `lmstudio` profile already sends no tracking. | Task 7 Step 2 shows tracking removing the gain on an OpenAI-compatible profile. |
| Reorder the reviewer and event-extension prompts | They are separate prompts with different starts. The local database has almost no such calls to measure. | Cached share is low and these calls are common. |
