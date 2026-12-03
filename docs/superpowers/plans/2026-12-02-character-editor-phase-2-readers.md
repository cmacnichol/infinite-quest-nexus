# Character Editor Redesign Phase 2: Readers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every new persisted shape of the redesign can be parsed, carried, archived, branched, transferred and imported, with no code path writing any of them yet.

**Architecture:**
- New shapes enter the strict schemas and every allowlist that copies data.
- Version numbers rise only when an archive contains a new shape, so archives without one stay byte-identical.
- Each executor that cannot yet carry out a newer frozen policy refuses it cleanly:
  - a discovery job is left queued and is not claimed;
  - a generation job fails recoverably with "upgrade required".
- This makes a rollback to this binary safe after Phases 4, 5, 7a and 8 ship their writers.

**Tech Stack:**
- TypeScript ESM and zod v4 in `packages/contracts`.
- PostgreSQL migrations in `database/migrations`.
- Repositories in `packages/database`.
- Vitest: unit tests use linkedom; integration tests use Postgres via `vitest.integration.config.ts`.

**Spec:**
- [Character editor redesign brief](../specs/2026-12-02-character-editor-redesign-design.md), §7.5–§7.7 and §9 Phase 2.
- [ADR 0048](../../architecture/0048-confident-character-matching.md) and [ADR 0049](../../architecture/0049-point-of-view-candidates-and-selection.md).

## Global Constraints

- **Readers before writers (D50).** No code path in this phase may create a value in any new shape:
  - no API accepts `pointOfViewCharacterId`;
  - no route writes the matching setting or Non-character rules;
  - seeding does not copy `pointOfViewEligible`;
  - the matcher does not use Learned aliases;
  - the installation never freezes `confident_v3`.
- Old archives import unchanged.
- An export with no new shape is byte-identical to today: cast `formatVersion` ≤ 6, campaign payload ≤ 6, and no new keys.
- Unknown newer versions fail explicitly with the existing `*_version_unsupported` codes.
- Additive migration only, numbered `0141` (main already has `0140_prepared_text_openrouter_error_type.sql`). Its down migration refuses to drop data that exists, following the 0139 pattern.
- Rolling deploys are not supported for cast changes. All API, worker and import nodes are replaced together, per the runbook section "Deployment model for character presets".
- Operational records (jobs, receipts, leases, review decisions) stay excluded from archives.
- Exact names: these values are binding and every task uses them verbatim.

  | Shape | Name / value |
  | --- | --- |
  | World roster field | `pointOfViewEligible?: boolean`. Absent means `campaignUse !== "supporting"`. |
  | Cast journal commands | `{ kind: "set_point_of_view_eligible", characterId, value: boolean }`<br>`{ kind: "learn_alias", characterId, alias, turnNumber }`<br>`{ kind: "forget_alias", characterId, alias }` |
  | Cast projection fields | `pointOfViewEligible?: boolean` (absent means false)<br>`learnedAliases?: { alias: string; learnedFromTurn: number }[]` (absent means []) |
  | Cast archive | `formatVersion: 7` |
  | Campaign columns | `character_matching text NULL`, constrained to `('confident_v3','strict')`; NULL means the installation decides<br>`non_character_rules jsonb NOT NULL DEFAULT '[]'` |
  | Campaign setting keys | `characterMatching`, `nonCharacterRules` |
  | Campaign payload | version `7` |
  | Identity policy | `confident_v3` |
  | Discovery prompt | `cast-discovery-prompt-v3` |
  | Job input | `context_options.pointOfView = { characterId: string \| null }` |
  | Context policies | `current-continuity-v10` and `current-continuity-v11` (the history variant) |
  | Story memory protocol | `story-v20-point-of-view` |
  | Base identity | `version: "generation-base-v5"` |
  | Upgrade diagnostics | `prompt_protocol_upgrade_required` (generation)<br>`cast_identity_policy_upgrade_required` (discovery) |
- The Starting Character is always a Point-of-View Candidate. Its value is never stored, so `set_point_of_view_eligible` on the Starting Character is refused at every version (D-R13).
- Terms per [CONTEXT.md](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/CONTEXT.md): Starting Character, Point-of-View Candidate, Learned alias, Non-character rule, Automatic match.
- Run unit tests with `pnpm vitest run <files>` and integration tests with `pnpm vitest run --config vitest.integration.config.ts <files>`. Integration tests need the local Postgres used by the existing integration suite.

## Review Focus

1. **Byte-identical export without new data.** When a campaign or world has none of the new shapes, exporting it to a Campaign Archive or System Archive must give the same bytes as before this phase. Version numbers must not rise just because the binary is newer. Pinned in Tasks 1, 3 and 4.
2. **A Starting Character with a stored eligibility value.** An archive can claim a value for the Starting Character, which never stores one. Import must refuse it with `cast_archive_reference_invalid`, not store it. Pinned in Task 2.
3. **Non-character rules that differ only by case or a leading article.** "The Manager" and "manager" are one rule. A list holding both is invalid and must be refused on import, not silently deduplicated. Pinned in Task 4.
4. **A queued `confident_v3` discovery job on this binary.** It must stay queued, untouched and claimable after a roll forward. It must not be failed, retried or deleted. Pinned in Task 5.
5. **A generation job frozen by a newer binary.** Such a job carries the POV policy, a V5 base identity or a non-null point of view. On this binary it must end recoverable with `prompt_protocol_upgrade_required`, keep its input, and make no provider call. Pinned in Task 6.

---

### Task 1: World `pointOfViewEligible` reader

**Files:**
- Modify: `packages/contracts/src/world-library.ts` (`playableCharacterSchema`, about line 87)
- Modify: `packages/contracts/src/system-archives.ts` (strict roster element about line 383, `systemCharacterSnapshotSchema` about line 460)
- Modify: `packages/database/src/system-archive-export-repository.ts` (`projectWorldContent` allowlist, about line 373)
- Modify: `packages/database/src/authoring-world-apply-adapter.ts` (`mergeCharacter`, about line 22)
- Modify: `packages/database/src/world-repository.ts`. Check that `withoutPlayableCharacterPhotos` and `preservePlayableCharacterPhotos` (about lines 123 and 150) keep the key.
- Test: `tests/unit/world-point-of-view-eligible.test.ts`
- Test: extend `tests/unit/system-archive-contracts.test.ts`
- Test: extend `tests/integration/system-archive.integration.test.ts`

**Interfaces:**
- Produces:
  - `pointOfViewEligible: z.boolean().optional()` on the roster schemas.
  - `export function worldPointOfViewEligible(entry: Pick<PlayableCharacter, "pointOfViewEligible" | "campaignUse">): boolean` in `world-library.ts`. It returns the stored value, or `entry.campaignUse !== "supporting"` when the value is absent (ADR 0049).

- [ ] **Step 1: Write the failing tests**
  - `defaults eligibility from Character use`:
    - `worldPointOfViewEligible({ campaignUse: "supporting" })` → false;
    - `"playable"`, `"both"` and absent → true;
    - a stored `false` on a playable entry → false;
    - a stored `true` on a supporting entry → true.
  - `validates the world field`: `playableCharacterSchema.parse({ ...entry, pointOfViewEligible: "yes" })` throws.
  - `accepts pointOfViewEligible in System Archive roster and snapshot`: parse a roster entry and a character snapshot carrying `pointOfViewEligible: false`. Both succeed.
  - Integration `round-trips world pointOfViewEligible through System Archive`:
    - Store a world version whose roster has `pointOfViewEligible: false` on one entry, inserted directly as fixture data because no writer exists.
    - Export and import a System Archive.
    - Assert the imported world version keeps `false`, and an entry without the key stays without it.
  - Integration `exports a world without the field byte-identically`: export a world with no `pointOfViewEligible` key. Assert the roster JSON has no `pointOfViewEligible` key.
  - Unit `mergeCharacter keeps pointOfViewEligible`: an authoring apply that changes the profile keeps the original entry's stored value.

- [ ] **Step 2: Run to verify failure**
  - `pnpm vitest run tests/unit/world-point-of-view-eligible.test.ts tests/unit/system-archive-contracts.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement**
  - Add the optional field to the three schemas.
  - In `projectWorldContent`, add the key to the allowlist only when present.
  - Have `mergeCharacter` copy it from the original entry, as it does `campaignUse`.

- [ ] **Step 4: Verify**
  - Unit command from Step 2.
  - `pnpm vitest run --config vitest.integration.config.ts tests/integration/system-archive.integration.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(contracts): read world Point-of-View Candidate flag"`

### Task 2: Cast journal shapes and projection

**Files:**
- Modify: `packages/contracts/src/campaign-cast.ts`:
  - `castCommandSchema` (about lines 169-196)
  - the stored-command and receipt schemas
  - `castCharacterSchema` (about line 142)
  - `castRosterCharacterSchema`
- Modify: the projection in `packages/database/src/campaign-cast-repository.ts`, the fold that applies `pin` and `ignore` (about lines 305-306).
- Test: `tests/unit/cast-point-of-view-and-learned-alias-contract.test.ts`
- Test: `tests/integration/cast-v7-projection.integration.test.ts`

**Interfaces:**
- Produces: the three commands, the two projection fields from Global Constraints, and these helpers:

```ts
export function castPointOfViewEligible(character: Pick<CastCharacter, "origin" | "pointOfViewEligible">): boolean; // origin.kind === "protagonist" → true; else value ?? false
export function castEffectiveAliases(character: Pick<CastCharacter, "aliases" | "learnedAliases">): string[]; // aliases then learned, de-duplicated by normalizeCastAlias
```

- Rules:
  - `alias` has the same length limits as an existing alias, and `turnNumber` is an integer ≥ 1.
  - `learnedAliases` holds at most 20 entries.
  - `learn_alias` with an alias already present after `normalizeCastAlias` (as a name, an alias or a learned alias) is a projection no-op.
  - `forget_alias` removes only a matching learned alias. Otherwise it is a no-op.
  - `set_point_of_view_eligible` whose `characterId` is the Starting Character is rejected by the command schema's refine or by the projection, with `cast_reference_invalid`.
  - `castEffectiveAliases` is exported for Phase 7. Nothing in this phase calls it from the matcher.

- [ ] **Step 1: Write the failing tests**
  - `parses the three new commands and rejects unknown fields`.
  - `projects eligibility: absent → false, last command wins, Starting Character always true`.
  - `projects learned aliases in order with learnedFromTurn; duplicates and forget of unknown aliases are no-ops`.
  - `castEffectiveAliases returns aliases then learned aliases without duplicates`.
  - `castRosterCharacterSchema keeps pointOfViewEligible and learnedAliases`.
  - Integration `rebuilds a cast with v7 commands`: insert the commands directly into `campaign_cast_events` as fixture data, run the rebuild, then read the detail. Assert both fields.

- [ ] **Step 2: Run to verify failure**
  - `pnpm vitest run tests/unit/cast-point-of-view-and-learned-alias-contract.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement** the schemas, the projection fold and the helpers. Keep existing commands' behaviour unchanged.

- [ ] **Step 4: Verify**
  - Unit and integration commands, plus `tests/unit/campaign-cast-contract.test.ts`.
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(contracts): read cast Point-of-View Candidate and Learned alias events"`

### Task 3: Cast archive v7, branch and transfer

**Files:**
- Modify: `packages/contracts/src/campaign-cast.ts`:
  - `SUPPORTED_CAST_ARCHIVE_VERSIONS` (about line 269), which becomes `[1,2,3,4,5,6,7]`
  - `portableCampaignCastSchema` `superRefine` (the `formatVersion < N && needs` gates)
- Modify: `packages/contracts/src/archives.ts` (`validateCampaignArchiveCast`)
- Modify: `packages/database/src/campaign-cast-portability.ts` (`exportCampaignCast` gains `needsV7`; `importCampaignCast`)
- Modify: `packages/database/src/campaign-cast-lifecycle.ts` (`copyCampaignCast` command filter, about lines 98-113)
- Test: extend `tests/unit/campaign-cast-contract.test.ts` and `tests/unit/archive-contracts.test.ts`
- Test: extend `tests/integration/campaign-cast-portability.integration.test.ts`
- Test: extend `tests/integration/campaign-transfer.integration.test.ts` and `tests/integration/system-archive.integration.test.ts`

**Interfaces:**
- Consumes: the Task 2 commands.
- Produces:
  - `castArchiveNeedsV7(events): boolean`, which is true when any event holds one of the three Task 2 commands.
  - Exports use `formatVersion: 7` only when it is true.
  - The older-version refusal stays the bare code `cast_archive_version_unsupported`.

- [ ] **Step 1: Write the failing tests**
  - `requires formatVersion 7 for the new commands`: a v6 cast containing `learn_alias` fails validation. The same cast as v7 passes.
  - `rejects formatVersion 8` with `cast_archive_version_unsupported`. Update the existing "formatVersion 7 is rejected" tests to version 8. They assert the next unknown version, so this is a deliberate edit.
  - `refuses a stored eligibility value for the Starting Character at every version` → `cast_archive_reference_invalid`.
  - Integration `round-trips v7 commands through Campaign Archive cast export and import`:
    - export, then import;
    - assert `formatVersion === 7`, both projection fields after ID remap, and canonical event equality.
  - Integration `keeps a v6 export byte-identical when no v7 command exists`: re-export the existing v6 fixture and assert `formatVersion === 6` and an unchanged JSON.
  - Integration `round-trips v7 commands through a System Archive`, in `tests/integration/system-archive.integration.test.ts`: export a campaign whose cast holds the three commands, import it, and assert both projection fields.
  - Integration `branches and transfers v7 commands`:
    - `branchCampaign` and campaign transfer both copy the commands up to the branch turn, with character IDs remapped;
    - a `learn_alias` with `turnNumber` after the branch turn is not copied.

- [ ] **Step 2: Run to verify failure**
  - `pnpm vitest run tests/unit/campaign-cast-contract.test.ts tests/unit/archive-contracts.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement**
  - Add the gate, the version constant and `needsV7`.
  - `copyCampaignCast` filters the new commands by `characterIds` and `effective_turn_number <= throughTurn`, as it does `pin`. A cross-world transfer copies them unchanged, since they hold no world evidence.

- [ ] **Step 4: Verify**
  - Unit command, then:
  - `pnpm vitest run --config vitest.integration.config.ts tests/integration/campaign-cast-portability.integration.test.ts tests/integration/campaign-transfer.integration.test.ts tests/integration/campaign-archive.integration.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(database): carry cast archive v7 through archives, branch and transfer"`

### Task 4: Campaign matching setting and Non-character rules

**Files:**
- Create: `database/migrations/0141_campaign_character_matching.sql`
  - Adds both columns. The CHECK on `non_character_rules` requires `jsonb_typeof = 'array'`.
  - Its down migration raises when any row has a non-null `character_matching` or a non-empty `non_character_rules`.
- Modify: `packages/contracts/src/campaign-character-settings.ts`:
  - `campaignCharacterSettingsSchema`
  - `portableCampaignCharacterSettingsSchema`
  - `CAMPAIGN_CHARACTER_SETTING_KEYS`
  - `parsePortableCampaignCharacterSettings`
- Modify: `packages/contracts/src/archives.ts`:
  - the duplicate key list
  - `CURRENT_CAMPAIGN_PAYLOAD_VERSIONS`, which becomes `[4,5,6,7]`
  - a v7 gate beside the v6 character-tracking gate
- Modify: `packages/contracts/src/system-archives.ts` (`characterSettings`, about line 573)
- Modify: `packages/application/src/system-archives/portability-registry.ts`, registering both columns as `portable_exact`.
- Modify: the read projections:
  - `packages/database/src/campaign-state-repository.ts` (about lines 112, 662, 1617, 1721)
  - `packages/database/src/world-repository.ts` (about line 1159)
- Modify: branch, at `campaign-state-repository.ts` around lines 781-811.
- Modify: transfer, at `campaign-transfer-character-repository.ts` around lines 240, 290 and 411-422.
- Modify: Campaign Archive export and import:
  - `services/runtime/src/campaign-archive-export-composition.ts` (about line 126)
  - `portable-import-family-repository.ts` (about line 1328)
  - `portable-import-export-composition.ts` (about line 849)
- Modify: System Archive export and import:
  - `system-archive-export-repository.ts` (about line 728)
  - `system-archive-import-repository.ts` (about line 829)
- Test: `tests/unit/campaign-character-matching-settings.test.ts`, plus extensions to `tests/unit/archive-contracts.test.ts` and `tests/unit/system-archive-contracts.test.ts`
- Test: extend `tests/integration/campaign-archive.integration.test.ts`, `tests/integration/system-archive.integration.test.ts`, `tests/integration/story-only-campaign-copies.integration.test.ts` (branch) and `tests/integration/campaign-transfer.integration.test.ts`

**Interfaces:**
- Produces:

```ts
export const characterMatchingSettingSchema = z.enum(["confident_v3", "strict"]);
export const nonCharacterRulesSchema: z.ZodType<string[]>; // ≤ 500 phrases, each trimmed 1–120 chars; invalid when two share normalizeNonCharacterPhrase
export function normalizeNonCharacterPhrase(phrase: string): string; // trim, collapse spaces, lower-case, drop one leading "a ", "an " or "the "
// campaign settings gain characterMatching: CharacterMatchingSetting | null (default null) and nonCharacterRules: string[] (default [])
```

- Campaign payload v7 is required, and used by export, only when `characterMatching` is non-null or `nonCharacterRules` is non-empty. Otherwise export writes the same payload version and settings as today.
- A payload of v6 or lower carrying either key throws `campaign_archive_character_tracking_version_invalid`, reusing the existing code and API mapping.
- The System Archive `characterSettings` object gains both keys as optional, and they are emitted only when non-default.

- [ ] **Step 1: Write the failing tests**
  - `normalizes Non-character phrases`:
    - `"  The   Manager "` → `"manager"`;
    - `"An Old Guard"` → `"old guard"`;
    - `"the"` stays `"the"`, since an article alone is not stripped;
    - `"Theodore"` stays `"theodore"`.
  - `refuses duplicate Non-character rules`: `["The Manager", "manager"]` fails.
  - `defaults matching settings`: absent keys parse as `null` and `[]`.
  - `requires campaign payload 7 for matching settings`: a v6 payload with `characterMatching` throws the tracking version code. The same payload as v7 passes. A v8 payload is refused by the existing unsupported-version path.
  - Integration:
    - `round-trips matching settings through Campaign Archive and System Archive`
    - `keeps payload version and settings unchanged when matching settings are default`
    - `branch and transfer copy matching settings`
    - `sync and the campaign list return matching settings`: the campaign summary from the sync projection and the campaign list carry `characterMatching` and `nonCharacterRules` with their stored values, and the defaults when unset.
  - Migration test, following the existing pattern for 0139: `down migration refuses while matching data exists`.

- [ ] **Step 2: Run to verify failure**
  - `pnpm vitest run tests/unit/campaign-character-matching-settings.test.ts tests/unit/archive-contracts.test.ts tests/unit/system-archive-contracts.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement** the migration, the contracts, every column list, export and import, branch and transfer, and the registry.
  - The settings are read and carried only. No API route writes them.
  - Discovery does not read them yet. Phase 7 makes them the per-campaign policy.

- [ ] **Step 4: Verify**
  - Unit command, then the four integration files, plus `tests/unit/portability-registry*.test.ts` if it exists.
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(database): read per-campaign matching setting and Non-character rules"`

### Task 5: Identity policy `confident_v3` reader

**Files:**
- Modify: `packages/contracts/src/campaign-cast-discovery.ts`:
  - `castIdentityPolicySchema`
  - `castDiscoveryPromptIdentifierSchema`
  - the `castDiscoveryFrozenIdentitySchema` refine: `strict` ↔ `prompt-v1`, `unique_name` ↔ `prompt-v2`, `confident_v3` ↔ `prompt-v3`
- Modify: `packages/contracts/src/prompt-library.ts` (`castDiscoveryTrustedPrompt`)
- Modify: `packages/application/src/campaign-cast/discovery.ts` (the inline prompt type at about line 8)
- Modify: `packages/domain/src/campaign-cast-discovery.ts` (the policy branch at about lines 258 and 265)
- Modify: `packages/database/src/campaign-cast-job-repository.ts` (`readCastDiscoveryExecution` and the claim queries at about lines 99, 150, 195 and 263)
- Modify: `packages/database/src/campaign-cast-backfill-repository.ts` (the scan claims)
- Also modify any cast receipt schema that freezes the identity policy. Grep `identityPolicy` across `packages/contracts/src`, and add `confident_v3` wherever a policy value is parsed.
- Test: `tests/unit/cast-identity-policy-v3-reader.test.ts`
- Test: extend `tests/integration/campaign-cast-discovery*.integration.test.ts`, choosing the file that covers job claims.

**Interfaces:**
- Produces:
  - `castDiscoveryTrustedPrompt("cast-discovery-prompt-v3")` throws `CastDiscoveryPolicyUpgradeRequiredError`, a new exported class whose `code` is `"cast_identity_policy_upgrade_required"`.
  - Domain validation throws the same error for `confident_v3`, so `strict` and `unique_name` behave exactly as today.
  - Job and scan claim queries skip rows whose `execution_snapshot->'admission'->>'identityPolicy' = 'confident_v3'`. Those rows stay queued with their attempt counts unchanged.

- [ ] **Step 1: Write the failing tests**
  - `parses confident_v3 only with prompt v3`: `{ identityPolicy: "confident_v3", promptIdentifier: "cast-discovery-prompt-v3" }` passes, while mismatched pairs fail.
  - `strict and unique_name pairs are unchanged`.
  - `refuses to execute confident_v3 with an upgrade-required error`: covers both `castDiscoveryTrustedPrompt` and domain validation.
  - Integration `leaves a queued confident_v3 discovery job unclaimed`:
    - insert a queued job whose snapshot freezes `confident_v3`, as fixture data;
    - run a claim;
    - assert nothing is claimed and the row's status, attempts and lease are unchanged;
    - a strict job queued alongside it is claimed.

- [ ] **Step 2: Run to verify failure**
  - `pnpm vitest run tests/unit/cast-identity-policy-v3-reader.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement.** The installation still freezes `strict` or `unique_name` only (`provider-application-composition.ts`, about line 410, is unchanged).

- [ ] **Step 4: Verify**
  - Unit command, the integration file, and `tests/unit/campaign-cast-discovery*.test.ts`.
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(contracts): read confident_v3 admissions and hold them for a newer binary"`

### Task 6: Point-of-view generation readers

**Files:**
- Modify: `packages/contracts/src/generation.ts`. Add `generationPointOfViewInputSchema = z.object({ characterId: z.string().uuid().nullable() }).strict()`. `generationRequestSchema` is **not** changed, so the API keeps dropping the field.
- Modify: `packages/contracts/src/story-prompt.ts` (the new constants)
- Modify: `packages/contracts/src/story-memory-policy.ts`:
  - the `contextProtocol` and `promptProtocol` unions
  - the `superRefine` pairing: `story-v20-point-of-view` requires `current-continuity-v10` or `-v11`, `castContext: true`, and the same frozen `castDiscoveryEnabled` rule as `story-v19-state-edit-precedence`
- Modify: `packages/contracts/src/prompt-library.ts` (`storyMemoryCompatibilitySchema.protocolIdentity`)
- Modify: `packages/application/src/memory/generation-context.ts`:
  - `generationBaseIdentityV5Schema` = the V4 shape + `version: "generation-base-v5"` + `pointOfViewCharacterId: uuid | null` + `pointOfViewProfileFingerprint: string`
  - the `generationBaseIdentitySchema` union
  - `isGenerationBaseIdentityV5`
  - `hasGenerationCharacterAuthority`
- Modify: `packages/database/src/generation-authority.ts` (the `baseIdentityVersion` union and the `modern` flag, about lines 40 and 153). Capture stays V3/V4; nothing in this phase builds a V5.
- Modify: `packages/database/src/generation-execution-repository.ts` (the claim path, about lines 1996-2038)
- Modify: `services/runtime/src/generation-executor-adapter.ts` (about lines 2012-2021)
- Test: `tests/unit/generation-point-of-view-readers.test.ts`, plus an extension to `tests/unit/generation-context-contracts.test.ts`
- Test: extend `tests/integration/generation-execution-repository.integration.test.ts`

**Interfaces:**
- Produces:

```ts
export function generationJobNeedsNewerBinary(input: { storyMemoryPolicy: StoryMemoryPolicySnapshot | null; baseIdentity: GenerationBaseIdentity; pointOfView: { characterId: string | null } | null }): boolean;
// true for promptProtocol "story-v20-point-of-view", a V5 identity, or a non-null pointOfView.characterId
```

- The worker calls this right after it reads the frozen policy, the base identity and `context_options.pointOfView`, and before any stale re-resolve or provider call.
- When it returns true, the job ends with the existing recoverable outcome `story_memory_policy_worker_incompatible`, diagnostic `prompt_protocol_upgrade_required`. Check that this outcome keeps the job's input and lets the player resubmit, and report how it does so.
- The executor invariant `(castContext === true) === isGenerationBaseIdentityV4(identity)` is widened to V4 or V5.

- [ ] **Step 1: Write the failing tests**
  - `parses a V5 base identity and rejects it under the V4 schema`.
  - `round-trips legacy, V3, V4 and V5 identities`.
  - `pairs story-v20-point-of-view only with current-continuity-v10 or v11 and cast context`.
  - `parses the point-of-view job input; rejects extra keys`.
  - `generationJobNeedsNewerBinary is false for every policy and identity this binary writes`: the V3/V4 fixtures and the existing policy fixtures.
  - `generationJobNeedsNewerBinary is true for each of the three newer markers`.
  - Integration `parks a job frozen by a newer binary as recoverable without a provider call`:
    - insert a queued job with a V5 identity and `pointOfView.characterId` set, as fixture data;
    - claim and execute it with a provider stub that fails the test if called;
    - assert the recoverable outcome, the diagnostic and the intact input.
  - Integration `jobs this binary writes run unchanged`: the existing execution tests still pass.

- [ ] **Step 2: Run to verify failure**
  - `pnpm vitest run tests/unit/generation-point-of-view-readers.test.ts tests/unit/generation-context-contracts.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement.** Enqueue logic is unchanged: it still freezes V3 or V4 and the existing policies.

- [ ] **Step 4: Verify**
  - Unit command, then `pnpm vitest run --config vitest.integration.config.ts tests/integration/generation-execution-repository.integration.test.ts tests/integration/generation-repository.integration.test.ts`.
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(generation): read point-of-view job inputs and park jobs that need a newer binary"`

### Task 7: Runbooks and phase verification

**Files:**
- Modify: `docs/runbooks/campaign-cast.md`. Add a new section `## Character editor redesign readers` after "Character tracking R0 readers", in that section's style of bold lead-ins:
  - **Migration 0141**
  - **Archive compatibility**: cast v7, campaign payload v7, System Archive keys, and what older binaries do
  - **Held work after rollback**: `confident_v3` jobs stay queued; generation jobs park with `prompt_protocol_upgrade_required`
  - **Down migration**
  - **Rollback boundaries**: Phases 4, 5, 7a and 8 each ship the first writer of a shape listed here
- Modify: `docs/runbooks/deployment.md`. Add a new section `## Character editor redesign reader rollout and rollback` covering three points:
  - Deploy all nodes together.
  - The sync token changes once for every campaign.
  - Roll back by redeploying this binary, never an older one, after any writer ships.
- Modify: `docs/superpowers/specs/2026-12-02-character-editor-redesign-design.md`. In the §9 Phase 2 row, append "Done (commit `<sha>`)" to the exit-criteria cell.

- [ ] **Step 1: Full checks**
  - Run `pnpm --filter @infinite-quest/client-core check`, `pnpm check:web`, `pnpm exec tsc -p . --noEmit` and `pnpm vitest run tests/unit`.
  - Then run the integration files named in Tasks 1–6.
  - Expected: all PASS. The unit count is the baseline plus the new tests.
- [ ] **Step 2: Writer sweep**
  - `grep -rn "set_point_of_view_eligible\|learn_alias\|forget_alias\|confident_v3\|generation-base-v5\|story-v20-point-of-view\|characterMatching\|nonCharacterRules\|pointOfView:" services packages --include=*.ts`
  - Expected: every hit is a schema, a reader, a refusal or a test helper. No code builds one of these values for storage or for a job.
- [ ] **Step 3: Write the runbook sections, tick the brief, and commit.**
  - `git commit -m "docs: Phase 2 reader runbooks and completion"`

## Carry-forward to writer phases (2026-12-03)

Phase 2 shipped in commits `9b56e205..477d5f5f`, plus the final-review fixes for world `pointOfViewEligible` writes and the rollback runbooks. The final whole-branch review found it ready to merge with those fixes. These items are deferred, not dropped.

- **Phase 7a:** the writer must validate Non-character rules with `nonCharacterRulesSchema`, or a rollback to this binary breaks the campaign list.
- **Phase 7a:** `learn_alias` stores `effective_turn_number = turnNumber`.
- **Phase 7a:** validate learned aliases as fiction at write time.
- **Phase 8:** let a capable binary retry parked point-of-view jobs, or keep discard-and-resubmit and accept that the chosen point of view is lost.
- **Phase 8:** `castStoryMemoryProtocolVersion` maps v20 to "v2" (`story-prompt.ts:386`).
- **Phase 8:** a V5 authority request builds a V3-shaped identity (`generation-authority.ts:154`).
- **Phase 8:** a malformed `pointOfView` should count as a newer-binary marker (`generation-context.ts:69-72`).
- **Phase 5:** decide whether export drops a stored Starting Character eligibility event.
- **Writer phases:** decide whether the new cast commands keep an invalidated-evidence character alive.
