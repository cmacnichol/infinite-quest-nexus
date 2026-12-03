# Character Editor Redesign — Phase 1: Shared Model Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give `client-core` one character model — subject, field policy, action policy, sheet, write router and page sections — that treats the Starting Character as a Cast member with an authored origin, without changing what either app sends to the server.

**Architecture:** A `CharacterSubject` normalizes world roster entries, Cast members and review candidates. Pure functions decide each field's visibility, editability, kind and write target (`fieldPolicy`) and each action's availability (`actionPolicy`) from origin, Play Mode, capabilities and generation state. The sheet builder, write router and page model consume only the subject and the policy. Existing exports (`buildCharacterSheet`, `sheetRequest`, `CharacterEditorContext`, …) stay as thin wrappers so the apps keep working; the apps move to the new API in Phases 4–6.

**Tech Stack:** TypeScript (ESM, Node ≥ 22.19), zod v4 contracts from `@infinite-quest/contracts`, Vitest 4 unit tests with linkedom, pnpm workspaces.

**Spec:** [Character Editor redesign brief](../specs/2026-12-02-character-editor-redesign-design.md) — Phase 1 in §9; design in §7.1, §7.3, §7.4; decisions D-R2, D-R4, D-R5, D-R6, D-R19. ADR: [0047](../../architecture/0047-one-campaign-character-editor.md).

## Global Constraints

- No server, contract, database or app change. No new persisted shape. Every request the apps send today must be byte-identical after this phase (existing request tests are the proof).
- Terms follow `CONTEXT.md`: Starting Character, Starting Cast Character, Discovered Character, Added Character, Supporting Character, Point-of-View Character. The Starting Character is never a Supporting Character (D-R19).
- User-facing copy produced by `client-core` never says "protagonist", "preset", "override" or "Main". Roster badge for the Starting Character: **"Started as"**; provenance label: **"Starting character"**.
- Lock copy is reused verbatim from the apps: `"Character editing is disabled. Saved characters remain available to read."` and `"Finish or resolve the current generation before editing characters."`.
- Starting Character cast writes are unavailable until the Phase 3 server rules ship. They are gated by the client-side capability flag `startingCharacterCastWrites` (default `false`); with it off, policy reproduces today's routing exactly.
- Play Mode derives from turn-control style: `flexible_scene` → `"storyteller"`; `action_only` and `flexible_action` → `"game"`.
- Code style: match the surrounding compact TypeScript in `packages/client-core/src/characters/`; sparse comments that explain why.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A Starting Character whose cast detail is not loaded yet** (the apps fetch the profile and the detail separately). Expected: the sheet still renders its authored fields; the Current situation section is simply absent. Pinned in Task 5 (`renders the Starting Character without cast detail`).
2. **A world-origin Cast member with no authored profile** (attached by world provenance under ADR 0041, never seeded). Expected: it is a Discovered Character, not a Starting Cast Character — Corrections, not authored edits. Pinned in Task 1 (`treats world provenance without an authored profile as Discovered`).
3. **A section save on the Starting Character that mixes profile and cast write targets** (possible once `startingCharacterCastWrites` is on, if a section ever holds both). Expected: refused with a readable reason, never half-applied. Pinned in Task 6 (`refuses a section that spans two write targets`).
4. **Editing while a generation is running.** Expected: every campaign field and action locked with the generation copy; world fields unaffected. Pinned in Task 3 (`locks every campaign write while generation is active`).
5. **A removed or merged-away Cast member opened from history.** Expected: read-only with a reason, only Restore / Undo merge offered. Pinned in Task 3 and Task 4.

---

## File Structure

| File | Responsibility | Task |
| --- | --- | --- |
| Create `packages/client-core/src/characters/subject.ts` | `CharacterSubject`, origin derivation, legacy-context mapping | 1 |
| Create `packages/client-core/src/characters/editor-fields.ts` | One ordered field list per host and origin; replaces the duplicated `descriptors()` / `fields()` branches | 2 |
| Modify `packages/client-core/src/characters/editor-model.ts` | Use `editorFieldsFor`; keep `CharacterEditorContext` as a deprecated alias | 2 |
| Modify `packages/client-core/src/characters/authoring-presentation.ts` | Use `editorFieldsFor` | 2 |
| Create `packages/client-core/src/characters/field-policy.ts` | `PlayMode`, `CharacterPolicyContext`, `fieldPolicy`, locks | 3 |
| Create `packages/client-core/src/characters/action-policy.ts` | Pin, Ignore, Remove, Restore, Merge, Undo merge, Promote, Add to world draft availability | 4 |
| Modify `packages/client-core/src/characters/sheet.ts` | `buildSubjectSheet`; `buildCharacterSheet` becomes a wrapper | 5 |
| Modify `packages/client-core/src/characters/sheet-changes.ts` | `sectionRequest`, `sectionUndoOperations`; `sheetRequest` / `sheetUndoOperation` become wrappers | 6 |
| Create `packages/client-core/src/characters/character-page.ts` | Page model: summary header and sections with section-level Edit | 7 |
| Modify `packages/client-core/src/characters/roster-presentation.ts`, `workspace.ts` | Origin-based badges and labels, new copy | 8 |
| Modify `packages/client-core/src/index.ts` | Export the new modules | 1–7 |
| Tests in `tests/unit/` | One test file per new module; existing files updated only in Task 8 | all |

---

### Task 1: Character subject and origin

**Files:**
- Create: `packages/client-core/src/characters/subject.ts`
- Modify: `packages/client-core/src/index.ts` (add `export * from "./characters/subject.js";` after the `editor-model` export)
- Test: `tests/unit/character-subject.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type CampaignCharacterOrigin = "starting" | "startingCast" | "discovered" | "added";
  export type StartingProfile = CampaignCharacterProfile & { revision: number };
  export type CharacterSubject =
    | { host: "world"; entry: PlayableCharacter }
    | { host: "campaign"; origin: "starting"; profile: StartingProfile; detail: CastDetail | null }
    | { host: "campaign"; origin: Exclude<CampaignCharacterOrigin, "starting">; detail: CastDetail }
    | { host: "review"; origin: "added" };
  export function campaignOrigin(character: Pick<CastCharacter, "origin" | "originProfile">): CampaignCharacterOrigin;
  export function campaignSubject(detail: CastDetail, startingProfile?: StartingProfile | null): CharacterSubject;
  export function startingSubject(profile: StartingProfile, detail?: CastDetail | null): CharacterSubject;
  export function subjectFromLegacyContext(context: CharacterEditorContext): { host: "world" | "campaign"; origin: CampaignCharacterOrigin | null };
  ```

- [ ] **Step 0: Install and record the baseline**

Run: `pnpm install` then `pnpm vitest run tests/unit` and `pnpm --filter @infinite-quest/client-core check`
Expected: install succeeds; note the unit pass count. Any pre-existing failure is recorded in the task report, not fixed here.

- [ ] **Step 1: Write the failing tests**

In `tests/unit/character-subject.test.ts` (reuse the `detail()` / `seeded()` fixture shapes from `tests/unit/character-sheet-changes.test.ts`):
- `derives each campaign origin`: `campaignOrigin` returns `"starting"` for `origin.kind: "protagonist"`, `"startingCast"` when `originProfile` is set, `"added"` for `"manual"`, `"discovered"` for `"discovered"`.
- `treats world provenance without an authored profile as Discovered`: `origin: { kind: "world", … }` and `{ kind: "historical_world", … }` with no `originProfile` → `"discovered"`.
- `requires the profile for the Starting Character`: `campaignSubject(protagonistDetail)` with no profile throws `"The Starting Character needs its campaign profile."`; with a profile returns `{ host: "campaign", origin: "starting", profile, detail }`.
- `maps legacy editor contexts`: `"world-draft"` → `{ host: "world", origin: null }`; `"campaign-main"` → `"starting"`; `"campaign-preset"` → `"startingCast"`; `"campaign-supporting"` → `"discovered"`.

- [ ] **Step 2: Run to verify failure**

Run: `pnpm vitest run tests/unit/character-subject.test.ts`
Expected: FAIL — cannot resolve `subject.js`.

- [ ] **Step 3: Implement `subject.ts`**

`campaignOrigin` checks `origin.kind === "protagonist"` first, then `originProfile`, then `"manual"`; everything else is `"discovered"`. `startingSubject(profile, detail = null)` builds the Starting variant directly (the apps hold the profile before the detail).

- [ ] **Step 4: Run to verify pass**

Run: `pnpm vitest run tests/unit/character-subject.test.ts` — Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client-core/src/characters/subject.ts packages/client-core/src/index.ts tests/unit/character-subject.test.ts
git commit -m "feat(client-core): normalize characters into one subject with an origin"
```

---

### Task 2: One field list per host and origin

**Files:**
- Create: `packages/client-core/src/characters/editor-fields.ts`
- Modify: `packages/client-core/src/characters/editor-model.ts` (replace private `descriptors()`), `packages/client-core/src/characters/authoring-presentation.ts` (replace private `fields()`), `packages/client-core/src/index.ts`
- Test: `tests/unit/character-editor-fields.test.ts`

**Interfaces:**
- Consumes: `CampaignCharacterOrigin`, `subjectFromLegacyContext` (Task 1).
- Produces:
  ```ts
  export function editorFieldsFor(host: "world" | "campaign" | "review", origin: CampaignCharacterOrigin | null): readonly ProfileFieldDescriptor[];
  ```
  Lists: world and `"starting"` → `PROFILE_FIELDS`; `"startingCast"` → `PROFILE_FIELDS` + `SUPPORTING_FIELDS` filtered to `state.*` and `appearance.description`; `"discovered"`, `"added"` and review → `[PROFILE_FIELDS[0], PROFILE_FIELDS[1], ...SUPPORTING_FIELDS]`.
- `CharacterEditorContext` stays exported with a `/** @deprecated Use editorFieldsFor with a CharacterSubject; removed when the last app caller moves (Phase 6). */` comment.

- [ ] **Step 1: Write the failing tests**

- `matches every legacy context exactly`: for each of the four legacy contexts, `editorFieldsFor(...Object.values(subjectFromLegacyContext(ctx)))` deep-equals the list the old private `descriptors(ctx)` produced (copy the three expected lists into the test as path arrays).
- `review creates Added Character fields`: `editorFieldsFor("review", "added")` paths equal the `"discovered"` paths.

- [ ] **Step 2: Run to verify failure** — `pnpm vitest run tests/unit/character-editor-fields.test.ts`; Expected: FAIL.

- [ ] **Step 3: Implement `editorFieldsFor`, then replace both private helpers with calls to it via `subjectFromLegacyContext`.**

- [ ] **Step 4: Verify** — Run: `pnpm vitest run tests/unit/character-editor-fields.test.ts tests/unit/campaign-main-editor.test.ts tests/unit/character-authoring-presentation.test.ts tests/unit/character-world-form-session.test.ts`; Expected: all PASS with no edits to the existing test files.

- [ ] **Step 5: Commit**

```bash
git add packages/client-core/src/characters/editor-fields.ts packages/client-core/src/characters/editor-model.ts packages/client-core/src/characters/authoring-presentation.ts packages/client-core/src/index.ts tests/unit/character-editor-fields.test.ts
git commit -m "refactor(client-core): one field list per host and origin"
```

---

### Task 3: Field policy

**Files:**
- Create: `packages/client-core/src/characters/field-policy.ts`
- Modify: `packages/client-core/src/index.ts`
- Test: `tests/unit/character-field-policy.test.ts`

**Interfaces:**
- Consumes: `CharacterSubject` (Task 1), `editorFieldsFor` (Task 2), `seededCharacterFieldPolicy`, `isCastStateField`.
- Produces:
  ```ts
  export type PlayMode = "game" | "storyteller";
  export function playModeForTurnControl(style: CampaignTurnControlStyle): PlayMode;
  export type CharacterPolicyContext = {
    playMode: PlayMode;
    editing: boolean;                       // capabilities.editing === true
    generationActive: boolean;
    pointOfViewCharacterId: string | null;  // null = Starting Character (ADR 0046)
    startingCharacterCastWrites?: boolean;  // Phase 3 server rules; default false
  };
  export type FieldKind = "identity" | "authored" | "correction" | "state" | "mechanics";
  export type FieldWriteTarget = "world-draft" | "profile" | "cast-edit" | "authored-profile" | "none";
  export type FieldPolicy = { path: string; visible: boolean; editable: boolean; kind: FieldKind; writeTarget: FieldWriteTarget; lockedReason: string | null };
  export const MECHANICS_PATH = "mechanics";
  export function fieldPolicy(subject: CharacterSubject, path: string, context: CharacterPolicyContext): FieldPolicy;
  export function subjectFieldPolicies(subject: CharacterSubject, context: CharacterPolicyContext): FieldPolicy[]; // editorFieldsFor order, then mechanics
  ```

Policy table (the tests assert every row):

| Subject | Path class | kind | writeTarget | visible |
| --- | --- | --- | --- | --- |
| world | any profile field | `authored` (`identity` for name/aliases) | `world-draft` | yes |
| world | `mechanics` | `mechanics` | `world-draft` | only when `campaignUse` is `playable`, `both` or absent |
| starting | name, aliases | `identity` | `profile` | yes |
| starting | other stable | `authored` | `profile` | yes |
| starting | `story.goals` | `state` | `cast-edit` if `startingCharacterCastWrites`, else `profile` | yes |
| starting | `state.location/condition/clothing` | `state` | `cast-edit` if `startingCharacterCastWrites`, else `none` (`lockedReason: "Updated by the story."`) | only when `detail` is present |
| starting | `mechanics` | `mechanics` | `none` | only in `game` |
| startingCast | `seededCharacterFieldPolicy` identity / fixed / updating / observed | `identity` / `authored` / `state` / `correction` | `authored-profile` | yes |
| discovered, added | name, aliases | `identity` | `cast-edit` | yes |
| discovered, added | state fields | `state` | `cast-edit` | yes |
| discovered, added | other | `correction` | `cast-edit` | yes |
| any campaign non-starting | `mechanics` | `mechanics` | `none` | no |
| review | as `added` | | `none` (review saves through its own create request) | yes |

Locks apply after the table, first match wins, campaign host only: `!editing` → editing copy; `detail.character.removed` or `mergedIntoCharacterId` → `"This character was removed. Restore it to edit."` / `"This character was merged into another character."`; `generationActive` → generation copy. A locked field keeps its `writeTarget` but `editable: false`.

- [ ] **Step 1: Write the failing tests**

`describe("fieldPolicy")` with one `it` per table row group, plus:
- `derives Play Mode from turn control`: `flexible_scene` → `"storyteller"`; the other two → `"game"`.
- `keeps today's Starting Character routing when cast writes are off`: every `PROFILE_FIELDS` path → `writeTarget: "profile"`.
- `routes Starting Character situation to cast once the server allows it`: with `startingCharacterCastWrites: true`, `story.goals` and `state.location` → `"cast-edit"`, `story.role` stays `"profile"`.
- `hides mechanics in Storyteller and on everyone but the Starting Character`: for each of the four campaign origins × both Play Modes, `mechanics` is visible only for `starting` in `game`.
- `shows world mechanics only for Playable Characters`: world entry with `campaignUse` `"playable"`, `"both"` and absent → visible; `"supporting"` → not visible.
- `treats a review candidate as a new Added Character`: every path has `writeTarget: "none"` and `editable: true`.
- `locks every campaign write while generation is active`: each campaign subject × each path → `editable: false`, `lockedReason: "Finish or resolve the current generation before editing characters."`; world subject unaffected.
- `explains locks for disabled editing, removed and merged characters` (exact copy above).

- [ ] **Step 2: Run to verify failure** — `pnpm vitest run tests/unit/character-field-policy.test.ts`; Expected: FAIL.

- [ ] **Step 3: Implement `field-policy.ts`** as a pure function over the table, then the lock pass.

- [ ] **Step 4: Verify** — same command; Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client-core/src/characters/field-policy.ts packages/client-core/src/index.ts tests/unit/character-field-policy.test.ts
git commit -m "feat(client-core): decide each character field by origin, Play Mode and locks"
```

---

### Task 4: Action policy

**Files:**
- Create: `packages/client-core/src/characters/action-policy.ts`
- Modify: `packages/client-core/src/index.ts`
- Test: `tests/unit/character-action-policy.test.ts`

**Interfaces:**
- Consumes: `CharacterSubject`, `CharacterPolicyContext` (Tasks 1, 3).
- Produces:
  ```ts
  export type CharacterAction = "pin" | "ignore" | "remove" | "restore" | "merge" | "undoMerge" | "promote" | "addToWorldDraft";
  export type ActionPolicy = { action: CharacterAction; visible: boolean; enabled: boolean; reason: string | null };
  export function actionPolicy(subject: CharacterSubject, action: CharacterAction, context: CharacterPolicyContext): ActionPolicy;
  export function isPointOfViewCharacter(subject: CharacterSubject, context: CharacterPolicyContext): boolean;
  ```

Rules:
- Starting Character: `ignore`, `remove`, `restore`, `merge`, `undoMerge`, `promote`, `addToWorldDraft` are never visible (ADR 0047). `pin` is visible only when it is not the Point-of-View Character (D-R5) **and** `startingCharacterCastWrites` is true.
- Other Cast members: `pin` hidden while they are the Point-of-View Character (`pointOfViewCharacterId === detail.character.id`); `ignore`, `merge`, `remove`, `promote`, `addToWorldDraft` visible unless removed or merged; `restore` only when removed; `undoMerge` only when merged.
- World and review subjects: every action hidden.
- Enabled: same lock pass as Task 3 (editing, generation); `reason` carries the lock copy.
- `isPointOfViewCharacter`: Starting Character when `pointOfViewCharacterId` is `null` or equals its cast id; others when it equals their id.

- [ ] **Step 1: Write the failing tests** — `hides every lifecycle action for the Starting Character`; `shows Pin on the Starting Character only when another character has the point of view and the server allows it`; `hides Pin on the current Point-of-View Character`; `offers only Restore or Undo merge after removal or merge`; `hides all actions outside the campaign host`; `disables visible actions under the same locks as fields`.
- [ ] **Step 2: Run to verify failure** — `pnpm vitest run tests/unit/character-action-policy.test.ts`; Expected: FAIL.
- [ ] **Step 3: Implement `action-policy.ts`.**
- [ ] **Step 4: Verify** — same command; Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "feat(client-core): decide character actions by origin and point of view"` (add the three files).

---

### Task 5: One sheet builder

**Files:**
- Modify: `packages/client-core/src/characters/sheet.ts`
- Test: `tests/unit/character-subject-sheet.test.ts`; existing `tests/unit/character-sheet-provenance.test.ts` and `tests/unit/character-sheet-changes.test.ts` must pass unedited.

**Interfaces:**
- Consumes: `CharacterSubject`, `startingSubject`, `campaignSubject` (Task 1); `editorFieldsFor` (Task 2).
- Produces:
  ```ts
  export function buildSubjectSheet(subject: Extract<CharacterSubject, { host: "campaign" }>): CharacterSheet;
  // CharacterSheet gains: origin: CampaignCharacterOrigin
  // buildCharacterSheet(record) is kept: protagonist → buildSubjectSheet(startingSubject(record.profile, null)); supporting → buildSubjectSheet(campaignSubject(record.detail)).
  ```
  `CharacterSheet.kind` keeps its current values (`"protagonist"` for the Starting Character, `"supporting"` otherwise) until the apps stop reading it (Phase 6).

Starting Character rule: authored fields read from `subject.profile` exactly as today (origin `"user"` when non-empty, no provenance). When `subject.detail` is present, the Current situation fields `state.location`, `state.condition`, `state.clothing` are added from the detail using the same override / State Edit / observation logic as a Discovered Character; `story.goals` keeps its profile value unless a State Edit or newer fact applies in the detail. `locks` and `attention` come from the detail when present.

- [ ] **Step 1: Write the failing tests**
  - `renders the Starting Character without cast detail`: section names and field paths equal today's `buildCharacterSheet({ kind: "protagonist", … })` output.
  - `adds dated situation provenance for the Starting Character`: detail with a turn-12 fact `state.location = "Harbour"` → field `{ value: "Harbour", origin: "observed", observedTurn: 12 }` in section `"Current situation"`.
  - `applies State Edit precedence to the Starting Character`: user override at turn 10, fact at turn 10 → edit stays (`origin: "user"`, `editTurn: 10`); fact at turn 11 → `replacedEditTurn: 10`.
  - `gives the same sheet through both entry points`: for a manual and a seeded detail, `buildSubjectSheet(campaignSubject(d))` deep-equals `buildCharacterSheet({ kind: "supporting", detail: d })` except for the added `origin`.
- [ ] **Step 2: Run to verify failure** — `pnpm vitest run tests/unit/character-subject-sheet.test.ts`; Expected: FAIL.
- [ ] **Step 3: Implement `buildSubjectSheet`**; move the per-field logic into it, branching on `subject.origin` (not on record kind); make `buildCharacterSheet` the wrapper.
- [ ] **Step 4: Verify** — `pnpm vitest run tests/unit/character-subject-sheet.test.ts tests/unit/character-sheet-provenance.test.ts tests/unit/character-sheet-changes.test.ts tests/unit/character-sheet-view.test.ts`; Expected: PASS, existing files unedited.
- [ ] **Step 5: Commit** — `git commit -m "refactor(client-core): build every character sheet from one subject"` (sheet.ts, new test).

---

### Task 6: Write router with section saves

**Files:**
- Modify: `packages/client-core/src/characters/sheet-changes.ts`
- Test: `tests/unit/character-write-router.test.ts`; existing `tests/unit/character-sheet-changes.test.ts` passes unedited.

**Interfaces:**
- Consumes: `CharacterSubject` (Task 1), `fieldPolicy`, `CharacterPolicyContext` (Task 3).
- Produces:
  ```ts
  export type SectionRequest = { ok: true; request: SheetRequest } | { ok: false; reason: string };
  export function sectionRequest(subject: Extract<CharacterSubject, { host: "campaign" }>, changes: readonly SheetChange[], context: CharacterPolicyContext, idempotencyKey: string): SectionRequest;
  export function sectionUndoOperations(before: Extract<CharacterSubject, { host: "campaign" }>, changes: readonly SheetChange[]): SheetUndo[];
  export function subjectTarget(subject: Extract<CharacterSubject, { host: "campaign" }>, context: CharacterPolicyContext): SheetTarget; // "main" when every Starting Character write targets "profile", else "cast"
  // sheetRequest(target, change, key) is kept and delegates to sectionRequest with one change and a permissive context
  // ({ playMode: "game", editing: true, generationActive: false, pointOfViewCharacterId: null }), so its outputs are unchanged.
  // Target → subject: { kind: "main", profile } → startingSubject(profile, null); { kind: "cast", detail } → campaignSubject(detail).
  // The apps' own lock checks stay in force until they move to the policy in Phases 5–6.
  ```

Rules, in order:
1. Every change must have `fieldPolicy(...).editable`; otherwise `{ ok: false, reason: <that field's lockedReason> }`.
2. All changes must share one `writeTarget`; otherwise `{ ok: false, reason: "Save these fields separately: they are stored in different places." }`.
3. `profile` → one `CampaignCharacterProfileUpdate` with every change applied to one `ProfileDraft`; `authored-profile` → one `buildPresetRequest` from one preset draft; `cast-edit` → one `prepareCastSubmission` from one cast draft. Toggles route as today.
4. `sectionUndoOperations` returns one inverse per change using the existing `sheetUndoOperation` rules; applying them through `sectionRequest` restores the prior values in one request.

- [ ] **Step 1: Write the failing tests**
  - `saves a whole section in one request per write target`: three Discovered fields → one `endpoint: "edit"` body with all three `setOverrides`; three Starting Character stable fields → one `endpoint: "profile"` body with all three values and `expectedRevision`.
  - `refuses a section that spans two write targets`: Starting Character with `startingCharacterCastWrites: true`, changes to `story.role` and `state.location` → `{ ok: false, reason: "Save these fields separately: they are stored in different places." }`.
  - `refuses locked fields with their reason`: generation active → reason is the generation copy.
  - `undoes a section in one request`: apply `sectionUndoOperations` → request restores the three prior values.
  - `keeps single-field requests identical`: for every case already in `character-sheet-changes.test.ts`, `sheetRequest` output equals `sectionRequest(..., [change], permissive, key).request`.
- [ ] **Step 2: Run to verify failure** — `pnpm vitest run tests/unit/character-write-router.test.ts`; Expected: FAIL.
- [ ] **Step 3: Implement**, building multi-change drafts with the existing `setProfileDraftField`, `changePresetField`, `changeCastEditor` / `setCastEditorField` helpers.
- [ ] **Step 4: Verify** — `pnpm vitest run tests/unit/character-write-router.test.ts tests/unit/character-sheet-changes.test.ts`; Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "feat(client-core): save a character section through one policy-checked request"`.

---

### Task 7: Page model with section-level Edit

**Files:**
- Create: `packages/client-core/src/characters/character-page.ts`
- Modify: `packages/client-core/src/index.ts`
- Test: `tests/unit/character-page-model.test.ts`

**Interfaces:**
- Consumes: Tasks 1–6.
- Produces:
  ```ts
  export type PageBadge = { kind: "started" | "pointOfView" | "pinned" | "ignored" | "removed"; label: string };
  export type PageSummary = { name: string; origin: CampaignCharacterOrigin; badges: PageBadge[]; status: string | null; situationAsOfTurn: number | null };
  export type PageField = CharacterField & { policy: FieldPolicy };
  export type PageSection = { name: CharacterSectionName; fields: PageField[]; editable: boolean; lockedReason: string | null };
  export type CharacterPage = { summary: PageSummary; sections: PageSection[]; actions: ActionPolicy[] };
  export function buildCharacterPage(subject: Extract<CharacterSubject, { host: "campaign" }>, context: CharacterPolicyContext): CharacterPage;
  ```

Rules: sections keep the sheet order; fields with `visible: false` are dropped and empty sections omitted; `section.editable` is true when at least one field is editable and all editable fields share one write target; `lockedReason` is the first field's reason when none is editable. Badges: `{ kind: "started", label: "Started as" }` for the Starting Character, `{ kind: "pointOfView", label: "Point of view" }` when `isPointOfViewCharacter`, then pinned / ignored / removed. `status` is `detail.character.profile["state.status"]` when present. `situationAsOfTurn` is the latest `observedTurn` or `editTurn` among the Current situation fields. `actions` lists only visible `actionPolicy` results in the order of `CharacterAction`.

- [ ] **Step 1: Write the failing tests** — `badges the Starting Character as Started as and Point of view`; `drops Point of view when another character holds it`; `omits hidden mechanics in Storyteller and shows Campaign stats section only in Game`; `marks a section editable only when its fields share a write target`; `dates the situation from its newest field`; `lists only visible actions`.
- [ ] **Step 2: Run to verify failure** — `pnpm vitest run tests/unit/character-page-model.test.ts`; Expected: FAIL.
- [ ] **Step 3: Implement `buildCharacterPage`.** A mechanics section is emitted as `{ name: "Mechanics", fields: [], editable: false, lockedReason: null }` when its policy is visible; the apps render stats into it in Phase 5.
- [ ] **Step 4: Verify** — same command; Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "feat(client-core): character page model with section-level Edit"`.

---

### Task 8: Roster copy by origin

**Files:**
- Modify: `packages/client-core/src/characters/roster-presentation.ts`, `packages/client-core/src/characters/workspace.ts`
- Modify tests (deliberate copy change): `tests/unit/character-roster-presentation.test.ts`, `tests/unit/cast-roster-view.test.ts`

**Interfaces:**
- Consumes: `campaignOrigin` (Task 1).
- Produces: `RosterBadgeKind` replaces `"main"` with `"started"`; `characterProvenanceLabel` maps by `campaignOrigin`: `starting` → `"Starting character"`, `startingCast` and world provenance → `"From world"`, `added` → `"Added by you"`, `discovered` → `"Discovered"`; `castActivityText` for the Starting Character returns `"Starting character, in every turn"`. `lastSeen` stays `"In every turn"` (true until switching ships in Phase 8). `matchesLocalCharacterFilter` keeps the server's `"main"` filter value unchanged (contract), routed through `campaignOrigin`.

Note: `characterProvenanceLabel` today labels any `origin.kind === "world"` as "From world", including world provenance without an authored profile. Keep that label for both (the roster label describes provenance, not editing rules); only the Starting Character's label changes.

- [ ] **Step 1: Update the two existing tests to the new copy** — badge `"Started as"`, label `"Starting character"`, activity `"Starting character, in every turn"`; the cast-roster-view expectations change from `"Main"` to `"Started as"`.
- [ ] **Step 2: Run to verify failure** — `pnpm vitest run tests/unit/character-roster-presentation.test.ts tests/unit/cast-roster-view.test.ts`; Expected: FAIL on the copy.
- [ ] **Step 3: Implement** the origin-based mapping.
- [ ] **Step 4: Verify** — same command; Expected: PASS. Then `rg -n "\"Main\"|Main character" apps tests --glob '!**/node_modules/**'` and confirm the only remaining hits are the app filter labels `["main", "Main"]` (removed in Phases 5–6 per D-R2).
- [ ] **Step 5: Commit** — `git commit -m "feat(client-core): label the Starting Character by origin, not as Main"`.

---

### Task 9: Phase verification

**Files:** none new.

- [ ] **Step 1: Full checks**

Run: `pnpm --filter @infinite-quest/client-core check`, `pnpm --filter @infinite-quest/client-web check`, `pnpm check:web`, `pnpm vitest run tests/unit`
Expected: all pass; unit pass count = baseline + new tests, minus nothing.

- [ ] **Step 2: Request-shape guard**

Run: `pnpm vitest run tests/unit/character-sheet-changes.test.ts tests/unit/campaign-main-editor.test.ts tests/unit/campaign-cast-panel.test.ts tests/unit/web-next-characters-workspace.test.ts`
Expected: PASS with no edits to these files since the baseline (`git diff <baseline>..HEAD -- <those files>` is empty).

- [ ] **Step 3: Record completion** — tick Phase 1 in the brief's §9 table by appending "Done (commit `<sha>`)" to its exit-criteria cell, and commit: `git commit -m "docs: mark character editor Phase 1 done"`.

---

## Carry-forward from execution (2026-12-02)

Phase 1 shipped in commits `088dfabc..662d8041`. The final whole-branch review found it ready to merge. These items are deferred, not dropped.

**Before Phase 3 turns on `startingCharacterCastWrites`:**
- Replace `subjectTarget` with routing per change. With the flag on it returns a cast target for the whole Starting Character, profile fields included.
- Give `sectionUndoOperations` a policy context, so that undoing the Starting Character's `story.goals` reads the cast record when goals route there.
- When the Starting Character has no cast detail loaded:
  - `story.goals` should fall back to `profile`. Today it routes to `cast-edit`, and `sectionRequest` refuses with "This character is still loading."
  - Pin needs a `detail !== null` guard.
- A page section whose editable fields span two write targets shows `editable: false` with no reason. Give a reason, or split the save.

**Before Phase 5 wires `sectionRequest` into the apps:**
- Make `sectionRequest` total. Malformed values (null on profile fields, unknown paths, wrong shapes) still throw. One message says "Invalid Main Character change.", and the apps show error messages to users. Map these to `{ ok: false, reason }` and remove the "Main Character" wording from client-core.

**Optional cleanups:**
- `character-page.ts`: the `name === "Mechanics"` branch is dead. Use the first non-null `lockedReason` for a section.
- Toggle and field refusals on removed or merged characters use different copy.
- Add a test for the Starting Cast branch of `characterProvenanceLabel` ("From world").
- `tests/unit/character-subject-sheet.test.ts`: the `fact` helper shadows `id`.

**Plan deviations, accepted:**
- `sheetRequest` goes through an internal `buildSectionRequest` without policy checks (Ruling 3), not through a permissive `sectionRequest`.
- `sectionUndoOperations` wraps `sheetUndoOperation`.
- `CharacterSheet.origin` is optional on the type (Ruling 7).
- Campaign mechanics are never editable through the field policy (Ruling 4).
- The spec's "shared section components" were delivered as a page model. The rendered components come with Phases 5–6.
