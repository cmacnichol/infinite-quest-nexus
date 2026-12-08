# Character Tracking R1d — Character Tracking Setting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each campaign gets one **Character tracking** setting with three values: *Off*, *Track characters* and *Track and use in story*.
- The setting is capped by the installation flags.
- New campaigns default to *Track and use in story*.
- Installations get new defaults: cast editing, discovery, context and presets on; history scan off.
- Existing campaigns and installations keep their current behaviour.

**Architecture:**
- A pure resolver in contracts turns the installation flags and the campaign's `character_tracking` (null means legacy) into the effective tracking capabilities, plus a reason when a capability is limited.
- Each existing gate asks the resolver instead of reading installation flags directly:
  - the R1c Point-of-View seam;
  - the Story Memory cast-context policy at enqueue;
  - discovery enqueue and lexical mentions at commit;
  - mentions at turn correction;
  - the history scan.
- Campaign creation writes `track_and_use`. The campaign update path is the first writer of the setting. The cast status response reports the effective level, and the Nexus, Story and web-next clients show and edit it.

**Tech Stack:** TypeScript ESM, Zod v4 contracts, PostgreSQL, Vitest unit and integration suites, Playwright e2e, the legacy Nexus and Story clients (`apps/web`), web-next (`apps/web-next`), and shared `packages/client-core`.

**Spec:** [docs/superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md](../specs/2026-11-30-character-tracking-and-cast-generation-design.md). This plan covers decisions D24, D25, D32, D33 and D52, and §7A ("One Character tracking setting … maps onto the existing flags; raw flags remain for operators").

## Rulings made while planning

1. **D38 (new campaigns default to `unique_name`) is not in R1d.**
   - **Why:** `characterMatchingSettingSchema` is `confident_v3 | strict` and cannot express `unique_name`. The redesign spec §7 (lines 200-202, 314) and ADR 0048 assign the matching setting, its default and the auto-match flag default to redesign Phase 7a.
   - **Cost if wrong:** new campaigns still get the installation's identity policy until Phase 7a.
2. **Web-next campaign creation is deferred.**
   - **Why:** web-next has no creation surface. Its campaigns page links to Nexus. D52's "campaign creation in both clients" is met by Nexus creation plus the setting in web-next Settings › Campaign.
   - **Cost if wrong:** a web-next creation flow is a later task.
3. **Level mapping.** "Installation" means the resolved runtime flags. Every value requires `castEditingEnabled`.

   | Campaign value | Discovery | Lexical mentions | Cast context (Story Memory only, D33) | Point-of-View block |
   | --- | --- | --- | --- | --- |
   | `null` (legacy) | installation discovery | installation auto-match **and** discovery (today's rule) | installation cast context | installation editing (R1c) |
   | `off` | no | no | no | no |
   | `track` | installation discovery | yes (D24: independent of auto-match) | no | no |
   | `track_and_use` | installation discovery | yes | installation cast context | yes |

   - **Why null keeps today's mention rule:** D25 says existing campaigns keep their effective behaviour, and D24's decoupling is applied to campaigns that have chosen a level.
   - **Cost if wrong:** legacy campaigns record fewer mentions than D24 intends.
4. **When the setting takes effect.**
   - **Discovery and mentions** are decided at commit from the locked campaign row, so a change applies to turns committed after it.
   - **Cast context and the Point-of-View block** are decided at enqueue. They are already frozen per job by the Story Memory policy and the R1c marker.
   - No new persisted job shape.
   - **Cost if wrong:** a turn in flight during a change gets the old context but the new discovery decision.
5. **A campaign cannot return to `null`.** The writer accepts only the three values. The UI shows null as "Installation default" until the user picks a level.
6. **Installation defaults (D32).**
   - **What changes:**
     - `packages/database/src/config.ts` defaults flip to `true` for `CAST_EDITING_ENABLED`, `CAST_DISCOVERY_ENABLED`, `CAST_CONTEXT_ENABLED` and `CAST_PRESETS_ENABLED`.
     - `CAST_BACKFILL_ENABLED` stays `false`.
     - `.env.example` changes to match.
   - **What does not change:**
     - `compose.yaml` and `deploy/swarm/stack.yaml` keep `${CAST_…:-false}`, so existing deployments keep their values.
     - Managed-settings revisions and existing local single-user seeds keep their stored values. A rewrite would break digest checks.
     - `LOCAL_PANEL_GATES` and `createLocalSingleUserPolicy` are not changed, to avoid `settings_policy_mismatch`.
   - **Cost if wrong:** an environment-mode install that never set these variables turns the features on at upgrade. The deployment runbook says so.

## Global Constraints

- **Setting values and copy:**
  - Stored values: `off`, `track`, `track_and_use`.
  - Label: **Character tracking**.
  - Option copy: **Off**, **Track characters**, **Track and use in story**.
  - Null shows as **Installation default**.
- **Exact help copy** under the setting (D33):
  `Track and use in story sends supporting characters to the story only when Story Memory is on. The point-of-view character's situation is always sent.`
- **Exact unavailable reasons**, as `limitedBy` codes with their copy:
  - `editing_disabled`: `Character editing is turned off for this installation.`
  - `discovery_disabled`: `Character discovery is turned off for this installation.`
  - `context_disabled`: `Character context is turned off for this installation.`
- **New campaigns** store `track_and_use` unless the request names another value.
- **Existing campaigns:**
  - No migration writes `character_tracking`.
  - Imports, branches and transfers keep whatever they carry, including null.
- **Turn-control lock (D40):** unchanged. The tracking setting can change at any time.
- **Scope:** no change to the discovery prompt, the identity policy, `character_matching`, `non_character_rules`, generation prompt and context identifiers, or the R1c marker shape.
- **No new migration** is expected. If one is needed, it is `0145`.
- **Rollout:**
  - Rolling deploys are not supported.
  - R1b, R1c and R1d ship together as R1 release 2, which is one rollback boundary.
  - R1d is the first `character_tracking` writer. Down migration 0139 refuses while values exist, and the deployment runbook says so.
- **Commands:**
  - Unit: `pnpm vitest run <files>`.
  - Integration: `env -u INFINITEQUEST_TEST_DATABASE_URL pnpm vitest run --config vitest.integration.config.ts <files>`.
  - E2E: `pnpm exec playwright test <name patterns>`.
  - Docs: `pnpm --dir docs build`.
  - Types: `pnpm check`.
- **Doc links** to files outside `docs/` use full GitHub URLs (`https://github.com/cmacnichol/infinite-quest-nexus/blob/main/...`).

## Review Focus

1. **A legacy campaign (null) after the deploy.**
   - Expected: discovery, mentions, cast context and the Point-of-View block behave exactly as before R1d.
   - Pinned in Task 1 (resolver table) and Task 3 (integration).
2. **A campaign set to Off.**
   - Expected: no discovery job, no mentions, no cast context and no Point-of-View marker on the next turn, while the existing cast stays visible and editable.
   - Pinned in Task 3.
3. **Track and use in story while the installation has cast context off.**
   - Expected: the setting saves, the cast status says `context_disabled`, and only the Point-of-View block reaches the story.
   - Pinned in Tasks 1 and 3.
4. **Changing the setting while a turn is generating.**
   - Expected: the turn completes. Discovery follows the value at commit.
   - Pinned in Task 3.
5. **Creating a campaign from an older client that sends no `characterTracking`.**
   - Expected: it stores `track_and_use`.
   - Pinned in Task 2.

---

### Task 1: Effective tracking resolver and contracts

**Files:**
- Modify: `packages/contracts/src/campaign-character-settings.ts`. The resolver and copy constants live in contracts, so `packages/client-core` (which depends only on contracts) can use them.
- Modify: `packages/contracts/src/world-library.ts`
  - `campaignCreateSchema`: add `characterTracking: characterTrackingSettingSchema.optional()`
  - `campaignUpdateSchema`: add the same field, and include it in the refine's "at least one field" list
- Modify: `packages/contracts/src/characters-workspace.ts` (cast status schema). Add an optional `characterTracking` status object.
- Test: `tests/unit/campaign-character-tracking.test.ts` (new); extend `tests/unit/client-api-contracts.test.ts`

**Interfaces:**
- Produces:

```ts
export type CharacterTrackingInstallation = { castEditingEnabled: boolean; castDiscoveryEnabled: boolean;
  castAutoMatchEnabled: boolean; castContextEnabled: boolean };
export type CharacterTrackingLimit = "editing_disabled" | "discovery_disabled" | "context_disabled";
export type EffectiveCharacterTracking = { setting: CharacterTrackingSetting | null;
  discovery: boolean; mentions: boolean; castContext: boolean; pointOfView: boolean;
  limitedBy: CharacterTrackingLimit | null };
export function resolveCharacterTracking(installation: CharacterTrackingInstallation,
  setting: CharacterTrackingSetting | null): EffectiveCharacterTracking;
export const CHARACTER_TRACKING_LIMIT_COPY: Record<CharacterTrackingLimit, string>; // exact copy from Global Constraints
```

- The function follows the Ruling 3 table.
- `limitedBy` is the first limit that removes something the chosen level asks for, checked in this order: editing, then discovery, then context.
  - `off` and `null` always give `limitedBy: null`.
  - `track` checks editing and discovery.
  - `track_and_use` checks editing, then discovery, then context.
- Cast status (contracts) gains `characterTracking?: { setting: CharacterTrackingSetting | null; effective: "off" | "track" | "track_and_use"; limitedBy: CharacterTrackingLimit | null }`. `effective` is the strongest level whose capabilities are all granted.

- [ ] **Step 1: Write the failing tests**
  - One test per table row: `resolves null to today's installation rules`, `off grants nothing`, `track grants discovery and mentions without auto-match`, `track_and_use grants context and the point-of-view block`.
  - Limits, each table-driven:
    - `editing off limits every level with editing_disabled`
    - `track_and_use with context off reports context_disabled and keeps pointOfView`
    - `track with discovery off reports discovery_disabled`
  - Contracts:
    - `campaignCreateSchema accepts characterTracking and omits it when absent`
    - `campaignUpdateSchema accepts characterTracking alone and rejects null`
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement the resolver and the contracts.**
- [ ] **Step 4: Run them and confirm they pass,** plus `pnpm check`.
- [ ] **Step 5: Commit** `feat(characters): resolve the effective Character tracking level`

### Task 2: Creation default and the settings writer

**Files:**
- Modify: `packages/database/src/world-repository.ts`
  - campaign INSERT (~lines 1262-1270): write `character_tracking`
  - `updateCampaign` (~1355-1420): write `character_tracking` when the request carries it
- Modify: `packages/application/src/world-campaign/types.ts` and `services/api/src/world-campaign-application-adapter.ts`, if the update and create commands are typed there
- Modify: `packages/client-core/src/campaign-creation-draft.ts`. Add a `characterTracking` draft field, defaulting to `"track_and_use"`, and put it in `buildCampaignCreateRequest`.
- Test: `tests/integration/campaign-character-settings.integration.test.ts`, `tests/integration/world-campaign-repository.integration.test.ts`, `tests/unit/campaign-creation-draft.test.ts` (create it if absent)

**Interfaces:**
- Consumes: the contracts from Task 1.
- Produces:
  - Create stores `request.characterTracking ?? "track_and_use"`.
  - Update stores the value and bumps the campaign revision the same way other settings fields do. It is allowed at any turn.

- [ ] **Step 1: Write the failing tests**
  - `create without characterTracking stores track_and_use`
  - `create with track stores track`
  - `update sets off and the campaign summary reads off`
  - `update after the first turn is allowed`
  - `an existing campaign with null stays null after an unrelated update`
  - `the draft builds characterTracking track_and_use by default`
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.** Update fixtures that assert `characterTracking: null` for newly created campaigns. Leave fixtures that model legacy campaigns as they are.
- [ ] **Step 4: Run** these and confirm they pass:
  - the three test files
  - `tests/integration/campaign-character-settings-migration.integration.test.ts`
  - `tests/unit/client-api-contracts.test.ts`
  - `pnpm check`
- [ ] **Step 5: Commit** `feat(campaigns): new campaigns track and use characters; save the tracking level`

### Task 3: Gates read the effective level

**Files:**
- Modify: `services/runtime/src/generation-api-composition.ts`
  - The R1c `usesPointOfViewContext` body (~lines 472-478): `resolveCharacterTracking(...).pointOfView` and the Starting Character row (`EXISTS`, not `rowCount === 1`)
  - The Story Memory config (~464-471): pass the installation flags so the policy resolver can apply the campaign level
- Modify: `packages/database/src/story-memory-policy-repository.ts` (`resolveStoryMemoryPolicySnapshot`, ~lines 101-141)
  - Read `campaigns.character_tracking`.
  - When the campaign's effective `castContext` is false, use the non-cast branch (`current-continuity-v3` / story-v16).
- Modify: `packages/database/src/generation-execution-repository.ts` (~lines 1885-1895)
  - Read `character_tracking` from the locked campaign row.
  - Skip `recordAcceptedTurnCastMentions` unless `mentions` is true.
  - Skip discovery enqueue unless `discovery` is true.
  - The executor still prepares the admission; only the enqueue is skipped.
- Modify: `services/runtime/src/provider-application-composition.ts` (~lines 408, 414) and `services/api/src/server.ts:751`
  - Mentions collaborators become available when editing is enabled.
  - The per-campaign decision is made in the repository through the resolver.
- Modify: `packages/database/src/turn-correction-repository.ts` (~line 155): the same mentions decision.
- Modify: `services/runtime/src/campaign-cast-backfill-composition.ts` (~lines 11-24): refuse the scan with `campaign_tracking_off` when the campaign's effective `discovery` is false.
- Test:
  - `tests/integration/campaign-character-tracking-gates.integration.test.ts` (new)
  - `tests/unit/provider-application-composition.test.ts`
  - `tests/unit/runtime-role-composition.test.ts`

**Interfaces:**
- Consumes: `resolveCharacterTracking` (Task 1) and stored values (Task 2).
- Produces: each repository reads the installation flags from its existing config and the campaign value inside its existing transaction. Lookups need no new composition dependency beyond the flags passed in.

- [ ] **Step 1: Write the failing integration tests.** Each uses a real composition and the fake provider, the way `tests/integration/generation.integration.test.ts` does.
  - `a legacy campaign keeps today's discovery, mentions, cast context and point-of-view marker`
  - `an off campaign enqueues no discovery, records no mentions, freezes no cast context and no point-of-view marker`
  - `a track campaign records mentions with auto-match off and freezes no point-of-view marker`
  - `a track_and_use campaign with cast context off at the installation freezes the marker and a non-cast Story Memory policy`
  - `switching to off while a turn generates skips discovery at commit and the turn is accepted`
  - `the history scan refuses an off campaign with campaign_tracking_off`
  - `turn correction records mentions only when the level grants them`
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** these and confirm they pass:
  - the new file
  - `tests/integration/generation.integration.test.ts`
  - `tests/integration/campaign-cast-discovery.integration.test.ts`
  - `tests/integration/campaign-cast-backfill.integration.test.ts`
  - `tests/integration/story-memory-enrollment.integration.test.ts`
  - the two unit files
  - `pnpm check`
- [ ] **Step 5: Commit** `feat(characters): gate discovery, mentions, context and point of view on the campaign's tracking level`

### Task 4: Installation defaults (D32) and deployment notes

**Files:**
- Modify: `packages/database/src/config.ts` (~lines 252-314): defaults per Ruling 6
- Modify: `.env.example`
- Modify: `docs/runbooks/deployment.md`. Add an R1 release 2 note covering:
  - the new defaults;
  - environment-mode installs that never set the variables turn them on;
  - compose and swarm keep `false`;
  - managed and local revisions keep their values;
  - the first `character_tracking` writer and down migration 0139;
  - new campaigns export as campaign payload v6.
- Test: `tests/unit/security-config.test.ts`; `tests/unit/deployment-cors.test.ts` must still pass unchanged

**Interfaces:**
- Produces: a `loadRuntimeConfig({})` with no cast variables resolves editing, discovery, context and presets to `true`, and backfill to `false`. The existing dependency rules are unchanged.

- [ ] **Step 1: Update the failing expectations.**
  - `defaults cast editing, discovery, context and presets on and history scan off`
  - `an explicit CAST_DISCOVERY_ENABLED=false still turns discovery and dependent context off`
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement it,** and write the runbook note.
- [ ] **Step 4: Run** these and confirm they pass:
  - both unit files
  - `tests/unit/instance-settings-runtime.test.ts`
  - `tests/integration/instance-settings-character-upgrade.integration.test.ts`
  - `pnpm --dir docs build`
- [ ] **Step 5: Commit** `feat(config): default character tracking features on for new installations`

### Task 5: Cast status and the client surfaces

**Files:**
- Modify: `packages/database/src/campaign-cast-repository.ts` (~lines 1643-1651). The status gains `characterTracking` from the resolver. Use a new key; the existing `tracking` key is something else.
- Modify: `packages/client-web/src/campaign-cast-api.ts`. Parse the optional field.
- Create: `packages/client-core/src/characters/tracking-setting.ts`.
  - The options, labels, help copy and limit copy, from Task 1's constants.
  - `trackingSettingView(status)`, which returns the selected value, a disabled reason per option, and the line shown in the Characters workspace.
- Modify: `apps/web/public/index.html` and `apps/web/src/nexus.js`:
  - the creation dialog gets a **Character tracking** select next to Play Mode, under Advanced, defaulting to **Track and use in story**;
  - the campaign panel gets the same select, which saves through the campaign update.
- Modify: `apps/web/src/campaign-cast-panel.ts`, shared by Nexus and Story. Add a status line showing the effective level and reason.
- Modify: `apps/web-next/src/settings/campaign-editor.ts` and `campaign-fields.ts`. Add the setting under Settings › Campaign, next to Play Mode.
- Modify: `apps/web-next/src/characters-workspace.ts`. Add the same status line.
- Modify: `docs/runbooks/campaign-cast.md`. Describe the setting, the mapping table, the null legacy behaviour, and that the R1c gate now follows the level.
- Test:
  - `tests/unit/character-tracking-setting.test.ts` (new)
  - `tests/integration/campaign-cast-repository.integration.test.ts`, or the status test file
  - e2e: extend `tests/e2e/legacy-ui-campaign-creation.e2e.test.ts` and `tests/e2e/campaign-cast.e2e.test.ts`
  - extend `tests/e2e/settings-campaign-parity.e2e.test.ts`

**Interfaces:**
- Consumes: the Task 1 constants and status shape; the Task 2 writer.
- Produces:
  - `trackingSettingView(status: CampaignCastStatus["characterTracking"] | undefined, current: CharacterTrackingSetting | null)` returns `{ value: CharacterTrackingSetting | null; options: { value: CharacterTrackingSetting; label: string; disabledReason: string | null }[]; help: string; statusLine: string }`.
  - An option is disabled when `castEditingEnabled` is off, with the reason `editing_disabled`.
  - The other limits do not disable an option. They appear in `statusLine`.

- [ ] **Step 1: Write the failing tests**
  - Unit:
    - `labels and help copy match exactly`
    - `null shows Installation default`
    - `context_disabled shows its reason in the status line and keeps the option enabled`
    - `editing_disabled disables every option with its reason`
  - Integration: `cast status reports characterTracking setting, effective level and limit`.
  - E2E:
    - `creating a campaign defaults Character tracking to Track and use in story`
    - `changing Character tracking in campaign settings saves and the Characters workspace shows it`
    - web-next: `Settings › Campaign shows and saves Character tracking`
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement,** following each client's existing select and save pattern for Play Mode, and update the runbook.
- [ ] **Step 4: Run** these and confirm they pass:
  - the unit and integration files
  - `pnpm exec playwright test legacy-ui-campaign-creation campaign-cast settings-campaign-parity`
  - `pnpm --dir docs build`
  - `pnpm check`
- [ ] **Step 5: Commit** `feat(characters): show and edit the Character tracking setting`
