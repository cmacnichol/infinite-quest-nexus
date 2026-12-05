# Character Tracking R1c — Point-of-View Context Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every story turn of a campaign that uses characters in its story receives a dated situation block for the turn's Point-of-View Character, on every prompt path, including with Story Memory off. Cast context selection takes that character's id. Discovery reads "you"/"your" in narration as the Point-of-View Character.

**Architecture:**
- A new frozen job input marker, `context_options.pointOfView = { characterId: null }`, is written at enqueue when the campaign uses characters in its story. The Phase 2 readers already accept this shape without parking the job.
- At execution, the authority resolver reads the Starting Character's projected situation and returns a `pointOfViewSituation` block. "Yield" precedence applies (a user State Edit holds until a later turn replaces it), and the block is dated by the job's base turn. The planner sends the block as a protected key, outside the Supporting Character budget.
- No prompt, context-policy or base-identity identifier changes. The reserved `story-v20-point-of-view`, `current-continuity-v10`/`v11` and `generation-base-v5` stay with redesign Phase 8. Jobs queued before the deploy carry no marker, so they run exactly as before.
- In publication, the discovery validator accepts second-person facts for the turn's Point-of-View Character. Dialogue is excluded sentence by sentence.

**Tech Stack:** TypeScript ESM, Zod v4 contracts, PostgreSQL, Vitest unit and integration suites, legacy Nexus/Story client (`apps/web`) and shared `packages/client-core`.

**Spec:** [docs/superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md](../specs/2026-11-30-character-tracking-and-cast-generation-design.md). It covers:
- D10, D16, D33, D35, D41 and D49;
- Review round 2 ("The POV block carries only the current situation fields");
- §7A.

The ownership split is in the [redesign spec §7.7](../specs/2026-12-02-character-editor-redesign-design.md), in the table "How the provider learns the Point-of-View Character".

## Rulings made while planning

1. **Versioning.** R1c writes no new or reserved identifier. The block is gated by the frozen `context_options.pointOfView` marker, and the block carries its own `version: "point-of-view-situation-v1"`.
   - **Why:**
     - The redesign spec §7.7 and the cast runbook give the v20/v10/v11 and V5 writers to Phase 8.
     - The schema allows v20 only with cast context, so v20 cannot satisfy D33.
     - Older binaries park v20 jobs permanently.
     - Changing `STORY_CONTEXT_POLICY_VERSION` would invalidate every queued non-Story-Memory job, because the reader is a `z.literal`.
     - The marker freezes the decision per job, so jobs queued before the deploy replay unchanged. This satisfies spec §7A's "Version the context policy" without a policy bump.
   - **Cost if wrong:** Phase 8 or a later release adds frozen identifiers. The R1a plan table row that says R1c writes v20/v10/v11 is superseded by this ruling.
2. **Staleness fence.** On cast-context jobs (base identity V4) the existing `castFingerprint` already fences the Starting Character's situation. On every other path the block is read at execution with no fence, the same as other mutable data on those paths.
   - **Cost if wrong:** a State Edit made between enqueue and execution is used rather than refused as stale.
3. **`state.status` in cast-context-v2 captures.** The capture skips fields outside `castContextFictionFieldSchema`, so a status State Edit no longer makes the capture throw. The fiction schema is not widened: a widened stored snapshot would not parse on a rollback binary.
   - Status reaches the story only through the Point-of-View block.
   - **Cost if wrong:** dead NPCs are not marked dead in Supporting Character context until D42 selection work.
4. **"You" resolution lives in validation (publication), not in the discovery prompt.** No discovery prompt identifier or prompt text changes, which keeps R1b's constraint.
   - **Cost if wrong:** providers seldom emit second-person candidates, so few situation facts are found. A deterministic extractor would be the follow-up.
5. **Gate seam.** Enqueue asks a new optional dependency `usesPointOfViewContext(client, scope)`.
   - R1c wires it to "cast editing is enabled for the installation and the campaign has a Starting Character cast row".
   - R1d replaces it with the Character tracking setting (*Track and use in story*).

## Global Constraints

- No new migration, enum value, cast command kind, discovery prompt identifier, prompt protocol, context policy or base identity version. These stay unchanged:
  - `STORY_CONTEXT_POLICY_VERSION`
  - `STORY_PROMPT_PROTOCOL_VERSION`
  - `storyPromptCompatibilityIdentity()`
  - every `CAST_*`/`HISTORY_*` constant
  - `generationJobNeedsNewerBinary`
- The frozen marker is exactly `context_options.pointOfView = { "characterId": null }`. A job without the key gets no block and the same request bytes as before this release.
- The block is the `authoritative_context` key `pointOfViewSituation`, and it carries only situation fields: `state.location`, `state.condition`, `state.clothing`, `story.goals`, `state.status` (`CAST_POV_SITUATION_FIELDS`). The profile already reaches the prompt as `selectedCharacterAuthority`.
- The block is dated: `asOfTurn` is the job's base turn number, and each field carries the turn of its evidence (an Observation's `turnNumber`, or a State Edit's `effectiveTurnNumber`).
- Precedence is always "yield" (D35): an older State Edit gives way to a later fact Observation, through `stateEditReplacement`. `state.status` keeps its own rules: dead is sticky, and only a user edit reverts it.
- The block is protected and is not counted in `castContextTokenBudget` (D10). Each value is at most 600 characters after `projectCastFictionText`.
- A Starting Character whose status is `dead` or `missing` still gets the block (D49). There is no block only when the job has no marker or the campaign has no Starting Character cast row.
- Storyteller prompts carry no stats, triggers, trackers, assessments or mechanics (D16), including in this block.
- Exact instruction copy, added to the story user prompt instructions only when the block is present:
  `pointOfViewSituation is the point-of-view character's recorded situation as of turn asOfTurn. Narration after that turn, and the latest narration above all, takes precedence over it.`
- Rolling deploys are not supported; replace every API and worker node together. R1b, R1c and R1d ship together as one rollback boundary (R1 release 2).
- Unit tests: `pnpm vitest run <files>`. Integration tests: `env -u INFINITEQUEST_TEST_DATABASE_URL pnpm vitest run --config vitest.integration.config.ts <files>`. Docs: `pnpm --dir docs build`.
- Doc links to files outside `docs/` use full GitHub URLs (`https://github.com/cmacnichol/infinite-quest-nexus/blob/main/...`).

## Review Focus

1. **A turn queued before the deploy and run after it.** No marker means no block and an unchanged request, so it must complete as before. Pinned in Task 2.
2. **A State Edit on the Starting Character's location followed by a turn whose narration moves them.** The block must show the Observation from the later turn, not the edit. Pinned in Task 1.
3. **Story Memory off.** The block must still be sent, while Supporting Character context stays absent (D33). Pinned in Task 3.
4. **"You" inside quoted dialogue, for example `"You look tired," Mara says.`** No Observation may be published for the Point-of-View Character. Pinned in Task 4.
5. **A Starting Character with a `state.status` State Edit on a cast-context-v2 campaign.** The capture must not throw, and the block must show the status. Pinned in Task 1.

---

### Task 1: Point-of-View situation read and the status capture fix

**Files:**
- Modify: `packages/contracts/src/campaign-cast-context.ts` (add the block schema next to `castGenerationSnapshotSchema`)
- Modify: `packages/database/src/campaign-cast-repository.ts`:
  - add the read function next to `captureCastGenerationSnapshotWithClient` (~line 519)
  - in the v2 `fiction` loop (~line 540), skip fields that `castContextFictionFieldSchema` does not accept
- Test: `tests/unit/point-of-view-situation-contract.test.ts` (new), `tests/integration/campaign-cast-point-of-view-situation.integration.test.ts` (new)

**Interfaces:**
- Produces (contracts):

```ts
export const POINT_OF_VIEW_SITUATION_VERSION = "point-of-view-situation-v1";
export const pointOfViewSituationSchema = z.object({
  version: z.literal(POINT_OF_VIEW_SITUATION_VERSION),
  characterId: z.uuid(), name: z.string().min(1).max(200),
  asOfTurn: z.number().int().nonnegative(),
  fields: z.array(z.object({
    field: z.enum(CAST_POV_SITUATION_FIELDS), value: z.string().min(1).max(600),
    source: z.enum(["observation", "user_edit"]), turnNumber: z.number().int().nonnegative()
  }).strict()).max(5)
}).strict();
export type PointOfViewSituation = z.infer<typeof pointOfViewSituationSchema>;
```

- Produces (database):

```ts
export async function readPointOfViewSituationWithClient(client: PoolClient, scope: CastScope,
  options: { boundary: CastBoundary }): Promise<PointOfViewSituation | null>;
// null when the campaign has no cast row with origin.kind "protagonist".
// Lock-free; uses snapshotProjection(..., "yield"); fields in CAST_POV_SITUATION_FIELDS order; values through projectCastFictionText.
```

- [ ] **Step 1: Write the failing tests**
  - Unit `pointOfViewSituationSchema`:
    - `accepts a block with all five situation fields`
    - `rejects a stable field such as story.personality`
    - `rejects extra keys`
  - Integration, each against a seeded campaign with a Starting Character cast row:
    - `returns the Starting Character with location from a fact Observation dated by its turn`.
    - `a State Edit holds until a later turn's Observation replaces it`: an edit at turn 2, then an Observation at turn 3. Expect the Observation's value with `source: "observation"`, `turnNumber: 3`. Without the turn-3 Observation, expect `source: "user_edit"`, `turnNumber: 2`.
    - `includes state.status dead`: the block is still returned (D49).
    - `returns null when the campaign has no Starting Character cast row`.
    - `ignores evidence after the boundary turn`.
    - `cast-context-v2 capture does not throw when a character has a state.status State Edit`: call `captureCastGenerationSnapshotWithClient` with `version: "cast-context-v2"`, and expect no `state.status` entry in `fiction`.
- [ ] **Step 2: Run the tests and confirm they fail** (the read function is undefined; the capture throws a ZodError)
- [ ] **Step 3: Implement the schema, the read function and the capture filter**
- [ ] **Step 4: Run the tests and confirm they pass,** plus `tests/integration/campaign-cast-v2-context.integration.test.ts` and `tests/integration/campaign-cast-generation.integration.test.ts`
- [ ] **Step 5: Commit** `feat(cast): read the Point-of-View Character's dated situation`

### Task 2: The frozen marker at enqueue and the block in resolved authority

**Files:**
- Modify: `packages/database/src/generation-repository.ts`:
  - the dependencies interface
  - `enqueue` (~line 524 to 560): add the key to `contextSnapshot`
  - `enqueueReplacement` (~line 699): same change
- Modify: `services/runtime/src/generation-api-composition.ts` (wire the dependency)
- Modify: `packages/database/src/chronicle-generation-context.ts`: the resolved authority gains `pointOfViewSituation`, read when the frozen marker is present, in the same transaction, using the job's base-turn boundary
- Test: extend `tests/integration/generation.integration.test.ts`

**Interfaces:**
- Consumes: `readPointOfViewSituationWithClient`, `PointOfViewSituation` (Task 1); `readGenerationPointOfView(contextOptions)` from `packages/application/src/memory/generation-context.ts`, which returns `null` when the key is absent.
- Produces:
  - Dependency: `usesPointOfViewContext?: (client: PoolClient, scope: { ownerUserId: string; campaignId: string }) => Promise<boolean>`.
    - R1c wiring: `config.castEditingEnabled === true` and a `campaign_cast_characters` row with protagonist origin exists for the campaign.
    - R1d replaces the body.
  - Resolved authority field: `pointOfViewSituation?: PointOfViewSituation`. It is absent when the job has no marker or the read returns null.

- [ ] **Step 1: Write the failing integration tests**
  - `enqueue freezes context_options.pointOfView { characterId: null } when the campaign uses Point-of-View context`
  - `enqueue omits pointOfView when cast editing is off`
  - `a job without the marker gets no pointOfViewSituation and an unchanged authoritative_context`: insert a queued job without the key, run it, and assert that `authoritative_context` has no `pointOfViewSituation`.
  - `a job with the marker and Story Memory off sends pointOfViewSituation with asOfTurn equal to the base turn`
  - `a replacement (regenerate) job freezes the marker too`
  - `a marked job runs on this binary` (does not park), which asserts `generationJobNeedsNewerBinary` stays false for `{ characterId: null }`
- [ ] **Step 2: Run the tests and confirm they fail**
- [ ] **Step 3: Implement the dependency, the marker writes and the authority read**
- [ ] **Step 4: Run** `tests/integration/generation.integration.test.ts`, `tests/integration/generation-execution-repository.integration.test.ts` and `tests/unit/generation-point-of-view-readers.test.ts`. **Expected:** pass.
- [ ] **Step 5: Commit** `feat(generation): freeze the Point-of-View marker and resolve the situation block`

### Task 3: Planner, prompt and cast selection by Point-of-View id

**Files:**
- Modify: `services/runtime/src/generation-context-planner.ts`:
  - send `pointOfViewSituation` as a protected block (id `point-of-view-situation`), outside `castContextTokenBudget`
  - pass its `characterId` to cast selection
- Modify: `packages/domain/src/campaign-cast-context.ts`: `selectCastContext` and `selectCastContextV2` take `pointOfViewCharacterId?: string`
- Modify: `packages/story-engine/src/prompt.ts`:
  - `buildStoryUserPrompt` instructions add the exact copy line when the key is present
  - `projectHistoryCoverageContext` puts `pointOfViewSituation` directly after `selectedCharacterAuthority`
- Modify: `packages/database/src/prompt-repository.ts`: the prompt preview path shows the block when the campaign uses Point-of-View context
- Test:
  - `tests/unit/generation-context-planner.test.ts`
  - `tests/unit/campaign-cast-context.test.ts`
  - `tests/unit/prompt.test.ts`
  - `tests/unit/storyteller-game-data-exclusion.test.ts`
  - `tests/integration/story-context-payload.integration.test.ts`

**Interfaces:**
- Consumes: the resolved authority field `pointOfViewSituation` (Task 2).
- Produces: `selectCastContext(input & { pointOfViewCharacterId?: string })` and `selectCastContextV2(input & { pointOfViewCharacterId?: string })`.
  - The character with that id is excluded from ranked Supporting Characters and used as `characterSnapshot`.
  - When the id is undefined, the existing `origin.kind === "protagonist"` rule applies unchanged.

- [ ] **Step 1: Write the failing tests**
  - Planner:
    - `sends pointOfViewSituation as a protected block that does not reduce the cast allocation`. Compare `castAllocatedTokens` with and without the block.
    - `omits the key when authority has no block`.
  - Planner, D33: `Story Memory off: sends pointOfViewSituation and no cast key`.
  - Cast selection: `excludes the character named by pointOfViewCharacterId and keeps the Starting Character out when it is that id`.
  - Prompt:
    - `adds the exact precedence instruction only when pointOfViewSituation is present`
    - `v5 history key order places pointOfViewSituation after selectedCharacterAuthority`
  - Storyteller: add a sentinel case.
    - A `pointOfViewSituation` whose condition carries `"DC 15 Strength save"`. Expect it projected out (no `DC 15` in the request).
    - Expect no tracker or stat sentinel in the request.
  - Integration payload: `the serialized executor body carries pointOfViewSituation for a marked job`.
- [ ] **Step 2: Run the tests and confirm they fail**
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run** the five test files above and `tests/unit/generation-executor-adapter.test.ts`. **Expected:** pass.
- [ ] **Step 5: Commit** `feat(generation): send the Point-of-View situation block and select cast by Point-of-View id`

### Task 4: "You" resolution in discovery publication (D41)

**Files:**
- Modify: `packages/domain/src/campaign-cast-discovery.ts`: `validateDiscovery` takes `pointOfViewCharacterId?: string`
- Modify: `packages/database/src/campaign-cast-discovery-publication.ts`: read `turns.pov_character_id` for the claim's source turn, fall back to the Starting Character cast id when it is null, and pass it to both validation calls (~lines 76 and 126)
- Test: `tests/unit/campaign-cast-discovery.test.ts`, `tests/integration/campaign-cast-discovery.integration.test.ts`

**Interfaces:**
- Produces: `validateDiscovery(input & { pointOfViewCharacterId?: string })`. A candidate whose `existingCharacterId === pointOfViewCharacterId`:
  - passes the identity check when any quote sentence has `you` or `your` as a word;
  - has a fact pass attribution when its quote's sentence matches the existing `directlyAttributes` predicates, with `["you", "your"]` added to the names;
  - is vetoed by speech or negation when the sentence holding the quote contains quotation marks, a speech verb or a negation. These vetoes apply per sentence only for this "you" path; every other candidate keeps the paragraph-wide rules.
  - Lasting fields still become Profile Edit Proposals through the existing split.

- [ ] **Step 1: Write the failing tests**
  - Unit:
    - `accepts "You wear a torn grey cloak." as state.clothing for the Point-of-View Character`
    - `rejects "\"You look tired,\" Mara says." for the Point-of-View Character`
    - `rejects a "you" quote for a candidate that is not the Point-of-View Character`
    - `a quoted line in another sentence of the paragraph does not veto the "you" sentence`
    - `keeps the paragraph-wide veto for named candidates` (an existing behaviour pin)
  - Integration:
    - `publishes a second-person location Observation for the Starting Character, dated at the source turn`
    - `routes a second-person lasting detail to a Profile Edit Proposal`
- [ ] **Step 2: Run the tests and confirm they fail**
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run** both files and `tests/integration/campaign-cast-discovery-publication*.integration.test.ts`, if present. **Expected:** pass.
- [ ] **Step 5: Commit** `feat(cast): resolve second-person narration to the Point-of-View Character`

### Task 5: Integrate R1b — Starting Character goals as situation, docs

**Files:**
- Modify: `packages/client-core/src/characters/sheet-changes.ts`: `SITUATION_PATHS = CAST_POV_SITUATION_FIELDS`, which reverts the `story.goals` filter
- Modify: `packages/client-core/src/characters/sheet.ts`: `startingField` serves cast situation for goals, falling back to the profile value when no cast value exists
- Modify: `packages/client-core/src/characters/field-policy.ts`: goals use the same policy as the other situation fields
- Modify: `docs/runbooks/campaign-cast.md`:
  - describe the Point-of-View block, the marker, the gate and the "you" rule
  - keep the Phase 8 boundary text for v20/v10/v11/V5
- Modify: `docs/superpowers/plans/2026-12-04-character-tracking-r1a-storyteller-mode.md` line 21: point the R1c row at this plan's Ruling 1
- Test: `tests/unit/character-field-policy.test.ts`, `tests/unit/character-subject-sheet.test.ts`, `tests/unit/character-write-router.test.ts`

**Interfaces:**
- Consumes: nothing new. Goals State Edits and Observations reach generation through Task 3's block.

- [ ] **Step 1: Update the R1b tests to the new expectations**
  - `Starting Character goals edit writes a cast State Edit`
  - `sheet shows a discovered goals Observation for the Starting Character`
  - `with no cast goals value the sheet shows the profile goals`
- [ ] **Step 2: Run the tests and confirm they fail**
- [ ] **Step 3: Implement, and update the docs**
- [ ] **Step 4: Run** the three test files and `pnpm --dir docs build`. **Expected:** pass. Then run `pnpm check`.
- [ ] **Step 5: Commit** `feat(characters): edit Starting Character goals as situation now that the story reads it`
