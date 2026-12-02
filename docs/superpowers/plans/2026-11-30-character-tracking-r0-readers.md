# Character Tracking R0 — Readers Release Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a release that can read, store, copy, export and import every new data format the character tracking work introduces, while writing none of them.

**Architecture:** Per spec D50, readers ship before writers. This release widens contracts, database constraints and archive readers for: the turn's Point-of-View Character id, cast archive format v6 (new tracked fields, Starting Character situation observations, per-character automation flags), character photos, world roster photos, the `story-only-v2` protocol value and new campaign settings. No API, worker or UI path produces the new values; every new value is optional or nullable and absent data keeps today's behaviour.

**Tech Stack:** TypeScript, Zod contracts (`packages/contracts`), PostgreSQL migrations (`database/migrations`), Vitest unit and integration suites.

**Spec:** [docs/superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md](../specs/2026-11-30-character-tracking-and-cast-generation-design.md)

## Release sequence (this plan is R0)

| Release | Contents | Plan |
| --- | --- | --- |
| **R0** | Readers for all new formats (this plan) + ADR for Starting/POV Character | this file |
| R1 | Workstream A writers + Play Mode presentation, lock (D40) and Storyteller tracker disable (D27, `story-only-v2`) | written after R0 merges |
| R2 | Workstream B relaxed fact validation (D37 gate) | after R1 |
| R3 | Workstream C Flesh out / New character for this scene | after R2 |
| R4 | Workstream D reference photos | after R3 |

Each later plan is written against the code as it stands after the previous release, so its file paths and line numbers are current.

## Global Constraints

- Readers before writers: no code path in R0 may create a value in any new format (D50).
- Rolling deploys are not supported for cast changes; all API, worker and import nodes are replaced together ([runbook](../../runbooks/campaign-cast.md), "Deployment model for character presets").
- Additive migrations only; down migrations must refuse to drop data that exists (runbook pattern for 0107–0111).
- Old archives without the new fields must import unchanged; unknown newer versions fail explicitly with `*_version_unsupported`.
- Operational records (jobs, receipts, leases, review decisions) stay excluded from archives.
- New migration numbers start at `0136` (latest is `0135_provider_routing_formats.sql`).
- Glossary terms per [CONTEXT.md](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/CONTEXT.md): Starting Character, Point-of-View Character, Play Mode, Game, Storyteller, Game Tracker, Character tracking.
- Unit tests run with `node node_modules/vitest/vitest.mjs run <files>`; integration with `node node_modules/vitest/vitest.mjs run --config vitest.integration.config.ts <files>`.

## Review Focus

1. **Campaign Archive import of a cast with a retraction** (cast format v5) — a person exporting and re-importing such a campaign expects success; today `validateCampaignArchiveCast` rejects v5 ([archives.ts:13](../../../packages/contracts/src/archives.ts)). Pinned in Task 1.
2. **Archive whose `povCharacterId` points at a character not in its cast** — expect `archive_format_invalid`, not a dangling id. Pinned in Task 3.
3. **Branch through a turn before the Starting Character row existed** (lazy creation) — expect the branch to succeed and copied turns to keep a null POV id rather than fail. Pinned in Task 3.
4. **Archive photo record referencing an asset missing from `assets/assets.json`** — expect `archive_format_invalid`; a photo must never point at nothing. Pinned in Task 4.
5. **Older binary given a v6 cast archive** — expect `cast_archive_version_unsupported`; v6 must not parse as v5 by accident. Pinned in Task 2.

---

### Task 1: Accept cast archive format v5 in Campaign Archive validation (existing bug)

**Files:**
- Modify: `packages/contracts/src/archives.ts:11-18`
- Test: `tests/unit/archive-contracts.test.ts`

**Interfaces:**
- Produces: `SUPPORTED_CAST_ARCHIVE_VERSIONS: readonly number[]` exported from `packages/contracts/src/campaign-cast.ts`, used by `validateCampaignArchiveCast` and `importCampaignCast`. Value in this task: `[1, 2, 3, 4, 5]`; Task 2 adds `6`.

- [ ] **Step 1: Write the failing test** `validateCampaignArchiveCast accepts a v5 cast containing a retraction` — build a minimal portable cast (`formatVersion: 5`, one discovered character, one `observe` fact with turn evidence, one `retract_observation` event) and assert `expect(() => validateCampaignArchiveCast(cast, new Set([turnId]))).not.toThrow()`. Add `rejects formatVersion 7` asserting `toThrow("cast_archive_version_unsupported")`.
- [ ] **Step 2: Run** `node node_modules/vitest/vitest.mjs run tests/unit/archive-contracts.test.ts` — expected: the v5 case FAILS with `cast_archive_version_unsupported`.
- [ ] **Step 3: Implement** — add `SUPPORTED_CAST_ARCHIVE_VERSIONS` in `campaign-cast.ts`; replace the literal version checks in `validateCampaignArchiveCast` and in `importCampaignCast` ([campaign-cast-portability.ts:61](../../../packages/database/src/campaign-cast-portability.ts)) with `SUPPORTED_CAST_ARCHIVE_VERSIONS.includes(raw.formatVersion)`.
- [ ] **Step 4: Run** the same command — expected: PASS.
- [ ] **Step 5: Commit** `fix: accept cast archive v5 in campaign archive validation`.

### Task 2: Cast format v6 contract — tracked fields, Starting Character situation, automation flags

**Files:**
- Modify: `packages/contracts/src/campaign-cast.ts` (field schemas, command union, `portableCampaignCastSchema`, `castCharacterSchema`)
- Modify: `packages/domain/src/campaign-cast.ts` (projection tolerates new fields and Starting Character observations)
- Modify: `packages/database/src/campaign-cast-portability.ts` (version detection, `needsV6`)
- Create: `database/migrations/0136_cast_tracked_fields.sql`
- Test: `tests/unit/campaign-cast-contract.test.ts`, `tests/unit/campaign-cast-projection.test.ts`, `tests/integration/campaign-cast-portability.integration.test.ts`

**Interfaces:**
- Produces in `campaign-cast.ts`:
  - `castTrackedFieldSchema = z.enum([...castFieldSchema.options, "state.status", "appearance.ancestryOrSpecies", "appearance.apparentAge", "appearance.genderPresentation", "appearance.build", "appearance.skinOrComplexion", "appearance.face", "appearance.eyes", "appearance.hair", "appearance.distinguishingFeatures", "appearance.otherVisualDetails"])` — read/projection/portable superset. `castFieldSchema` is unchanged and remains the **write** schema for public edits and discovery output until R1/R2.
  - `CAST_STATUS_VALUES = ["alive", "dead", "missing", "departed"] as const`; an observation or override on `state.status` must have one of these values.
  - `CAST_POV_SITUATION_FIELDS = ["state.location", "state.condition", "state.clothing", "story.goals", "state.status"] as const` — the only fields an `observe` command may target on a `protagonist`-origin character (D1, D49).
  - New command `{ kind: "set_automation", characterId: uuid, autoFleshOut?: boolean, autoPhoto?: boolean }` (strict, at least one flag).
  - `castCharacterSchema` gains optional `automation: { autoFleshOut: boolean; autoPhoto: boolean }` (default both `false` when absent).
  - `portableCampaignCastSchema.formatVersion` accepts `6`; rules: `set_automation`, `state.status`, or any `castTrackedFieldSchema` value outside `castFieldSchema` require `formatVersion >= 6`; `observe` on a protagonist outside `CAST_POV_SITUATION_FIELDS` fails at every version.
  - `SUPPORTED_CAST_ARCHIVE_VERSIONS` becomes `[1, 2, 3, 4, 5, 6]`.
- Consumes: Task 1's `SUPPORTED_CAST_ARCHIVE_VERSIONS`.

- [ ] **Step 1: Write failing contract tests** in `campaign-cast-contract.test.ts`:
  - `v6 accepts a state.status fact with value "dead"`; `rejects state.status value "asleep"`.
  - `v6 accepts appearance.hair observation`; `v5 rejects appearance.hair observation` (fails refinement).
  - `accepts protagonist observe on state.location`; `rejects protagonist observe on story.background` (any version).
  - `v6 accepts set_automation {autoFleshOut:true}`; `v5 rejects set_automation`; `rejects set_automation with no flags`.
  - `formatVersion 7 is rejected` with `cast_archive_version_unsupported` via `validateCampaignArchiveCast`.
- [ ] **Step 2: Run** `node node_modules/vitest/vitest.mjs run tests/unit/campaign-cast-contract.test.ts` — expected: new cases FAIL.
- [ ] **Step 3: Implement the contract changes** listed under Interfaces. Keep `editCastCharacterSchema.clearOverrides` bound at `max(11)` and `castOverrideProfileSchema` on `castFieldSchema` (writers unchanged).
- [ ] **Step 4: Write failing projection tests** in `campaign-cast-projection.test.ts`: `projectCastProfile carries appearance.hair and state.status observations`; `a later fact "alive" does not replace an earlier "dead" status` (projection keeps `dead`; the reversal is a review concern for R1 — D42/D49); `automation defaults to both false`.
- [ ] **Step 5: Implement** projection support in `packages/domain/src/campaign-cast.ts`: treat `state.status` as an updating field except that a `dead` value is not superseded by a later automatic fact; carry `automation` from the latest `set_automation` command.
- [ ] **Step 6: Write migration `0136_cast_tracked_fields.sql`**: replace `campaign_cast_observations_field_check` ([0133_baseline.sql:4600](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/database/migrations/0133_baseline.sql), the only table-level field check; overrides live in the event journal) with the `castTrackedFieldSchema` list; add a CHECK that `field <> 'state.status' OR value IN ('alive','dead','missing','departed')`. Down section restores the old checks only if no row uses a new field, otherwise `RAISE EXCEPTION 'cast tracked fields in use'`.
- [ ] **Step 7: Write failing integration test** in `campaign-cast-portability.integration.test.ts`: `imports and re-exports a v6 cast with status, structured appearance, protagonist situation and automation` — import via `importCampaignCast`, export via `exportCampaignCast`, assert `formatVersion === 6` and canonical equality of events after ID remap.
- [ ] **Step 8: Implement** `needsV6` in `exportCampaignCast` (any `set_automation`, `state.status`, structured appearance field, or protagonist `observe`) and pass v6 through `importCampaignCast`.
- [ ] **Step 9: Run** unit and integration commands for the three test files — expected: PASS.
- [ ] **Step 10: Commit** `feat: read cast archive format v6`.

### Task 3: Point-of-View Character id on accepted turns

**Files:**
- Create: `database/migrations/0137_turn_pov_character.sql`
- Modify: `packages/database/src/campaign-cast-portability.ts` (`importCampaignCast` returns id map)
- Modify: `packages/database/src/campaign-cast-lifecycle.ts:47` (`copyCampaignCast` returns id map)
- Modify: `packages/database/src/campaign-state-repository.ts` (branch copies `pov_character_id`), `packages/database/src/campaign-transfer-character-repository.ts` (transfer copies it)
- Modify: `services/runtime/src/campaign-archive-export-composition.ts` (turn record), `services/runtime/src/portable-import-export-composition.ts` (validation), `packages/database/src/portable-import-family-repository.ts` and `packages/database/src/system-archive-import-repository.ts` (persist after cast import)
- Modify: `packages/contracts/src/system-archives.ts` (system turn record optional `povCharacterId`)
- Test: `tests/unit/campaign-archive-export-composition.test.ts`, `tests/integration/campaign-cast-portability.integration.test.ts`, `tests/integration/campaign-cast-lifecycle.integration.test.ts`

**Interfaces:**
- Produces:
  - Column `turns.pov_character_id uuid NULL` (no FK; validated in application code because cast rows are rebuilt by rewind and remapped by branch).
  - `importCampaignCast(...): Promise<{ characterIds: ReadonlyMap<string, string> }>` (was `void`; returns an empty map when `raw` is absent).
  - `copyCampaignCast(...): Promise<{ characterIds: ReadonlyMap<string, string> }>` (was `void`).
  - Campaign Archive turn record: optional `povCharacterId: string | null`; System Archive turn record: same.
- Consumes: none from earlier tasks.

- [ ] **Step 1: Write failing tests:**
  - Unit `export includes povCharacterId when the turn has one, omits it when null`.
  - Integration `archive import remaps povCharacterId to the new cast character id`.
  - Integration `archive import rejects povCharacterId absent from the cast` → `archive_format_invalid`.
  - Integration `branch copies and remaps pov_character_id`; `branch of a campaign without a cast row keeps null pov_character_id` (Review Focus 3).
  - Integration `transfer copies and remaps pov_character_id`.
- [ ] **Step 2: Run** the three test files — expected: FAIL.
- [ ] **Step 3: Write migration 0137** adding the nullable column and an index on `(campaign_id, pov_character_id)`. Down drops the column only when every value is null, else raises.
- [ ] **Step 4: Implement** the signature changes and pass-through. Import order: import turns, import cast (now returns map), then `UPDATE turns SET pov_character_id = $mapped` for turns whose record carried an id; reject unknown ids with `archive_format_invalid`. Branch/transfer: after `copyCampaignCast`, copy `pov_character_id` through the returned map, leaving null when the source is null or unmapped.
- [ ] **Step 5: Run** the test files — expected: PASS.
- [ ] **Step 6: Commit** `feat: read and carry turn point-of-view character id`.

### Task 4: Character photo links (campaign)

**Files:**
- Create: `database/migrations/0138_cast_character_photos.sql`
- Create: `packages/contracts/src/campaign-cast-photos.ts`
- Create: `packages/database/src/campaign-cast-photo-repository.ts` (read, copy, export, import only)
- Modify: `packages/contracts/src/campaign-cast.ts` (`castCharacterSchema.photo` optional), `packages/contracts/src/index.ts`
- Modify: `packages/database/src/campaign-cast-repository.ts` (projection reads photo), `packages/database/src/campaign-cast-lifecycle.ts` (copy on branch/transfer), `services/runtime/src/campaign-archive-export-composition.ts`, `services/runtime/src/portable-import-export-composition.ts`, `packages/database/src/portable-import-family-repository.ts`, `packages/contracts/src/system-archives.ts`, `packages/database/src/system-archive-export-repository.ts`, `packages/database/src/system-archive-import-repository.ts`
- Test: `tests/unit/campaign-cast-photos-contracts.test.ts`, `tests/integration/campaign-cast-photos.integration.test.ts`

**Interfaces:**
- Produces in `campaign-cast-photos.ts`:
  - `castPhotoSourceSchema = z.enum(["uploaded", "generated", "library"])`
  - `castCharacterPhotoSchema = z.object({ characterId: z.uuid(), assetId: z.uuid(), source: castPhotoSourceSchema, setAt: z.iso.datetime() }).strict()`
  - `portableCastPhotosSchema = z.object({ formatVersion: z.literal(1), photos: z.array(castCharacterPhotoSchema).max(10000) }).strict()` with refinement: unique `characterId`.
  - `castCharacterSchema.photo?: { assetId: string; source: "uploaded" | "generated" | "library" }`.
- Produces in the repository: `readCastPhotos(client, scope): Promise<CastCharacterPhoto[]>`, `copyCastPhotos(client, source, destination, characterIds: ReadonlyMap<string,string>): Promise<void>`, `exportCastPhotos(client, scope): Promise<PortableCastPhotos | undefined>`, `importCastPhotos(client, scope, raw: unknown, maps: { characters: ReadonlyMap<string,string>; assets: ReadonlyMap<string,string> }): Promise<void>`.
- Consumes: Task 3's returned `characterIds` maps.
- Table `campaign_cast_character_photos(owner_user_id uuid, campaign_id uuid, character_id uuid, asset_id uuid, source text CHECK IN ('uploaded','generated','library'), set_at timestamptz)`, primary key `(campaign_id, character_id)`. Not part of the cast journal: rewind leaves photos in place (D47); a photo whose character no longer exists after rewind is deleted by the R4 writer, and readers ignore photos whose character is absent from the projection.

- [ ] **Step 1: Write failing contract tests**: `rejects duplicate characterId`; `rejects source "ai"`; `formatVersion 2 rejected`.
- [ ] **Step 2: Write failing integration tests**: `campaign archive round-trips photos with remapped character and asset ids`; `archive photo referencing an asset missing from assets.json is rejected` (Review Focus 4); `branch copies photos for copied characters only`; `projection exposes photo on castCharacter`; `photo for a character absent from the projection is ignored`.
- [ ] **Step 3: Run** both test files — expected: FAIL.
- [ ] **Step 4: Implement** migration 0138 (down refuses when rows exist), contracts, repository functions, and wire them into archive export (`archiveRecords.castPhotos`), archive import (after cast import, using the asset id map already built for illustrations), System Archive campaign records, branch and transfer. Photo assets must also be included in the archive's asset manifest when exported.
- [ ] **Step 5: Run** both test files plus `tests/unit/archive-contracts.test.ts` — expected: PASS.
- [ ] **Step 6: Commit** `feat: read and carry campaign character photo links`.

### Task 5: World roster character photo

**Files:**
- Modify: `packages/contracts/src/world-library.ts:87-98` (`playableCharacterSchema`)
- Modify: `packages/contracts/src/system-archives.ts` (world version validation: photo asset must be a `world_version_asset`)
- Modify: `packages/contracts/src/campaign-cast.ts` (`castSeedProfileSchema` optional `photoAssetId`)
- Test: `tests/unit/world-library.test.ts`, `tests/unit/archive-contracts.test.ts`

**Interfaces:**
- Produces: `playableCharacterSchema.photoAssetId?: string | null` (uuid). `castSeedProfileSchema.photoAssetId?: string | null` so a seeded Starting Cast character records the world photo it was seeded with (D23, read only here).
- Consumes: none.

- [ ] **Step 1: Write failing tests**: `playable character accepts photoAssetId uuid`; `rejects non-uuid photoAssetId`; `system archive world version rejects a character photoAssetId not listed in that version's assets with role world_version_asset`; `seed profile accepts photoAssetId`.
- [ ] **Step 2: Run** both test files — expected: FAIL.
- [ ] **Step 3: Implement** the optional fields and the System Archive refinement. Note `playableCharacterSchema` is `.passthrough()`; add the field explicitly so it is validated.
- [ ] **Step 4: Run** — expected: PASS.
- [ ] **Step 5: Commit** `feat: read world roster character photo references`.

### Task 6: Read `story-only-v2` provenance

**Files:**
- Modify: `packages/contracts/src/campaign-generation-policy.ts:23-56`
- Test: `tests/unit/story-only-portability-contracts.test.ts`, `tests/unit/campaign-generation-policy.test.ts`

**Interfaces:**
- Produces: `storyOnlyProtocolVersionSchema = z.enum(["story-only-v1", "story-only-v2"])` used in both `generationPolicySnapshotSchema` and `portableAcceptedGenerationPolicyProvenanceSchema`. Executor support and the database CHECK constraints for jobs/turns change in R1 together with the first writer; imported turns carry provenance in `model_metadata` and need no constraint change now.
- Consumes: none.

- [ ] **Step 1: Write failing tests**: `portable provenance accepts story-only-v2`; `rejects story-only-v3`; `campaign archive import accepts a turn with story-only-v2 provenance`.
- [ ] **Step 2: Run** — expected: FAIL.
- [ ] **Step 3: Implement** the enum and use it in both schemas.
- [ ] **Step 4: Run** — expected: PASS.
- [ ] **Step 5: Commit** `feat: read story-only-v2 generation provenance`.

### Task 7: Campaign character settings (read and carry)

**Files:**
- Create: `database/migrations/0139_campaign_character_settings.sql`
- Modify: `packages/contracts/src/world-library.ts` or the campaign summary contract that carries `turnControlStyle` (locate with `grep -n "turnControlStyle" packages/contracts/src/client-api.ts`)
- Modify: `packages/database/src/world-repository.ts` (read columns), `packages/database/src/campaign-state-repository.ts:777` (branch copies), `packages/database/src/campaign-transfer-character-repository.ts`, `services/runtime/src/campaign-archive-export-composition.ts` (settings), `services/runtime/src/portable-import-export-composition.ts`, System Archive campaign record
- Test: `tests/unit/campaign-archive-export-composition.test.ts`, `tests/integration/campaign-character-settings.integration.test.ts`

**Interfaces:**
- Produces:
  - `characterTrackingSettingSchema = z.enum(["off", "track", "track_and_use"])`.
  - Campaign columns `character_tracking text NULL CHECK IN (...)`, `auto_flesh_out_new_characters boolean NOT NULL DEFAULT false`, `auto_photo_new_characters boolean NOT NULL DEFAULT false`. `NULL` tracking means "legacy: follow installation flags" — existing campaigns keep their effective behaviour (D25). R1 sets `track_and_use` for new campaigns.
  - Campaign summary/detail fields `characterTracking: "off" | "track" | "track_and_use" | null`, `autoFleshOutNewCharacters: boolean`, `autoPhotoNewCharacters: boolean`.
  - Campaign Archive `settings` optional keys with the same names; absent keys import as `null`/`false`.
- Consumes: none.

- [ ] **Step 1: Write failing tests**: unit `export writes the three settings`; integration `import without the settings yields null/false`; `import with track_and_use preserves it`; `branch and transfer copy the settings`; `import rejects characterTracking "always"`.
- [ ] **Step 2: Run** — expected: FAIL.
- [ ] **Step 3: Implement** migration (down refuses when any non-default value exists), reads, branch/transfer copy, archive export/import. No create or update endpoint accepts these fields yet.
- [ ] **Step 4: Run** — expected: PASS.
- [ ] **Step 5: Commit** `feat: read and carry campaign character settings`.

### Task 8: ADR, glossary links, runbook reader matrix

**Files:**
- Create: `docs/architecture/0045-point-of-view-character-per-turn.md`
- Modify: `docs/architecture/index.md`, `docs/runbooks/campaign-cast.md`, `docs/runbooks/deployment.md`

**Interfaces:** none.

- [ ] **Step 1: Write ADR 0045** (format of [ADR 0041](../../architecture/0041-campaign-cast-unique-name-matching.md)): decision — the Starting Character is fixed per campaign; each accepted turn records its Point-of-View Character id; tracking and context take the POV id as input; "you" in narration resolves to the turn's POV Character (D7–D10, D28–D29, D41). Alternatives rejected: a single mutable protagonist pointer (loses history; backfill on switching), chapter records now (D20). Consequences: archive, branch and transfer carry the id; a null id means "before R1".
- [ ] **Step 2: Add a runbook section "Character tracking R0 readers"**: migrations 0136–0139, cast archive v6, photo and settings records, that no writer exists yet, and that the first R1 writer is a rollback boundary requiring R0 readers on every node. Add the reader matrix row to `deployment.md`.
- [ ] **Step 3: Run** the repository's document link check used by earlier reviews (`git diff --check` and the markdown link checker referenced in `docs/review/2026-11-14-character-editor-tracker-conformance.md`) — expected: no errors.
- [ ] **Step 4: Commit** `docs: record point-of-view character decision and R0 reader rollout`.

### Task 9: Full verification

- [ ] **Step 1: Run** `pnpm check` — expected: pass.
- [ ] **Step 2: Run** the full unit suite `node node_modules/vitest/vitest.mjs run tests/unit --exclude '**/.worktrees/**' --exclude '**/.codex/**' --exclude '**/.claude/**'` — expected: pass, skip count unchanged from baseline.
- [ ] **Step 3: Run** integration suites touched: `campaign-cast-portability`, `campaign-cast-lifecycle`, `campaign-cast-lifecycle-merge`, `campaign-cast-photos`, `campaign-character-settings` — expected: pass.
- [ ] **Step 4: Rehearse** on a disposable database: apply 0136–0139 to a copy with existing campaigns, export one campaign with retractions, re-import it, branch it, and confirm no new-format value was written (`SELECT count(*) FROM turns WHERE pov_character_id IS NOT NULL` = 0 for non-imported campaigns).
