# Character Editor Phase 10 — Better Facts, Flesh Out and Photos (Tracking R2–R4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Finish the character tracking design inside the new Characters workspace:
- the story updates characters from ordinary prose, and knows who is dead, missing or gone
- one action turns a thin character into a usable one
- every character can have a reference photo

**Architecture:**
- **R2** adds a frozen *fact policy* beside the existing identity policy. The old validator stays for old jobs. A labelled fixture set decides whether the new one may ship.
- **R3** replaces *Draft from story* with *Flesh out*. Automatic runs use a small durable job table and an optional worker lane, and end in the review inbox.
- **R4** writes to the photo tables and fields that R0 already reads. Generated portraits are a new target for the existing image job queue.

**Tech Stack:** TypeScript ESM, Zod v4 contracts, PostgreSQL migrations, Fastify with multipart upload, the existing asset publication path, Vitest unit and integration suites, Playwright, VitePress docs.

**Spec:** [character tracking design](../specs/2026-11-30-character-tracking-and-cast-generation-design.md) §7 workstreams B, C and D, with D1 to D6, D16 to D18, D21 to D23, D36, D37, D39 and D41 to D51. [Character editor redesign](../specs/2026-12-02-character-editor-redesign-design.md) §9 row 10, with D-R7 and D-R29. [ADR 0042](../../architecture/0042-unified-character-editor-and-starting-cast.md), [ADR 0046](../../architecture/0046-point-of-view-character-per-turn.md), [ADR 0049](../../architecture/0049-point-of-view-candidates-and-selection.md).

**Delivery:** the releases follow D50's order. Each writer release is a rollback boundary.

| Release | Tasks | Content |
| --- | --- | --- |
| **10a Readers** | 1 | Parses every new format in this plan. Writes none. |
| **10b R2 Facts** | 2 to 6 | New fact policy, status, status in story context. |
| **10c R3 Flesh out** | 7 to 12 | Flesh out, Auto flesh out, New character for this scene. |
| **10d R4 Photos** | 13 to 18 | Campaign and world photos, generated portraits, Auto photo. |

Phase 10 starts after Phase 8. It needs Phase 8's status-free selector, `generation-base-v5`, the Chronicle retrieval repair (Part 8.0) and the leader rule (Task 5a). It does not need Phase 9, because `writeStartingCharacterProfile` is the profile writer before and after that phase. If Phase 9 has landed, the file that holds it is `starting-profile-repository.ts`.

## Rulings made while planning

The user accepted these on 2026-12-07. The decisions with a D number are settled, and these fill the gaps between them.

1. **The fact policy is separate from the identity policy.** Discovery jobs gain `factPolicy`: absent means the old rules, and `sentence_v2` means the new ones. An *Always ask* campaign also gets better facts.
   - **Why:** identity answers "who is this", facts answer "what happened". One combined list would need six values.
2. **`sentence_v2` adds a block to the frozen identity prompt.** The three existing prompts stay byte-identical. The block asks for status and structured appearance, and for a value taken word for word from the quote.
3. **Status reaches the story under one new pair of identities,** `story-v21-character-status` with `current-continuity-v12` (cast) and `current-continuity-v13` (cast and history coverage). They include all of v20's behaviour and always use `generation-base-v5`. From 10b, every new cast-context job uses them.
   - **Why:** filtering dead characters changes what a frozen job selects, so it needs new identities. Keeping separate "with status" versions of v19 and v20 would leave four live paths.
   - **Cost if wrong:** campaigns that never switch lose Phase 8's "byte-identical" property here. A test compares the two prompts and allows only the listed differences.
4. **"if" refuses a fact only inside the clause it governs.** "If Mara is wounded, we stop" proves nothing. "Mara is wounded, as if the fall had not been enough" proves the wound. "She moves as if her leg were broken" proves nothing. This is a new fix. PR 214 was closed as too old and is not reused.
5. **Pronoun subjects work only for situation fields and status,** within one paragraph, when exactly one known character fits. Otherwise the fact goes to review, or is dropped as today. Stable fields still need the name.
6. **Automatic Flesh out runs for Discovered and Added Characters only,** when they first appear in normal play. World characters already have an authored profile. The Starting Character is the player's own.
   - History scans, imports, branches and transfers never start automatic runs. Answering a review item that a scan made counts as the scan. A scan of a long campaign could otherwise start dozens of paid calls.
7. **Turning on Auto flesh out for one existing character** runs it once, at that moment, if it never ran. The checkbox text says that it makes one provider call now.
8. **Automatic results live in their own table, not in discovery candidates.** A candidate needs a turn, a quote and a source hash, and invented values have none. The review read lists both kinds.
9. **A character with no world profile can store only tracked fields.** The journal has no seeded profile to edit for Discovered and Added Characters. Flesh out offers the fields in `castTrackedFieldSchema` that are not situation fields or status. World characters and the Starting Character get every authored field.
10. **The temporary pin lives in its own table.** D39 wants a pin that ends when the story mentions the character. A new field on the `pin` command would need a new cast archive version. An exported campaign keeps the pin as an ordinary one.
11. **The portrait style needs no stored text.** It is a fixed, versioned template plus the world version's genre and tone. World versions never change, so the style is frozen by reference (D18).
12. **Uploads accept PNG, JPEG and WebP up to 10 MB** and at most 8,000 pixels on a side. The server decodes and re-encodes them, so metadata such as location is removed.
    - The app has no image upload today. This is the first one.

## Global Constraints

- **Readers before writers (D50).** 10a must be deployed before any later release.
- **No silent paid calls.** A provider call follows a click, or a setting that the user turned on and whose text says it makes calls. At most one automatic Flesh out and one automatic photo per character, ever. No automatic retry (D46).
- **Optional work never blocks the story.** A failed, slow or missing Flesh out, photo or discovery job leaves the turn accepted and the next turn available.
- **Invented values never look like story facts.** They are tagged **Suggested** until the user accepts them, and then count as the user's own edit. They never become Observations.
- **Nothing authored changes without the user** (D1, D21, D43). Status is the exception (D49): it updates for everyone. Only review can revert `dead`, and a status that rests on a speaker's claim goes to review.
- **D16:** no stats, triggers, trackers, assessments or mechanics in the input or output of discovery, Flesh out, scene suggestions or portraits. One test covers every prompt builder in this plan.
- **Old jobs replay unchanged:** discovery admissions without `factPolicy`, and generation jobs up to v20.
- **Scope:** owner, campaign, world version, character and turn on every query. Assets belong to an owner, and a link never crosses owners.
- **Both clients in each release,** Nexus first (D-R7). Both use the shared components in `packages/client-core` and the Characters panel.
- **Migrations** take the next free number when each task starts.
- **Tags and copy:** `From the story`, `Suggested`, `Flesh out`, `Auto flesh out`, `New character for this scene`, `Reference photo`, `Auto-generate photo`, `Other visual details`.

### Tests and CI

The gate is `ci-passed`. The [Phase 8 plan](2026-12-06-character-editor-phase-8-point-of-view.md#tests-and-ci) says which parts of the test redesign are on `main`, how to check, and which rules to follow in both cases. Playwright runs in CI but not in `pnpm test`.

- **Fact rules are pure functions.** Their tests and the fixture evaluation are unit tests. They need no database and no browser. Keep the evaluation below a few seconds, because the unit job has a 15-minute limit for everything.
- **One new integration file for each concern,** named in its task. The shard runner balances whole files. Do not extend `campaign-cast-discovery.integration.test.ts` or the archive end-to-end file with unrelated cases.
- **Provider calls in tests** use the existing synthetic providers. No test may reach a network.
- **Browser tests** prove the player's path once in each client at desktop width. Add a phone-width case only for the photo control and the proposal list, whose layout can break. Every test makes its own campaign. Uploads use a small image created in the test.
- **Pictures go through `captureEvidence`.** When `tests/helpers/test-scope.ts` is on `main`, use `phoneNightly(width)` for a phone-width repeat that does not check layout, and `fullScope` for a large matrix that has a smaller pull request case. Until then, write one behaviour for each test, so they can be tagged later.
- **These always run on pull requests:** ownership and isolation, the one-automatic-call limit, rejected and failed jobs, lease races, archive round trips, migrations, upload validation and D16.
- **Commands** are the same as in the [Phase 8 plan](2026-12-06-character-editor-phase-8-point-of-view.md#tests-and-ci).

## Review Focus

1. **"She" when two women are in the paragraph.** No fact may be attached to either one (Task 2).
2. **A character is reported dead by a liar, or in a dream.** They stay alive and in the story until a person decides (Tasks 2 and 4).
3. **A dead character is named in the direction.** The story gets their record, with the status (Task 5).
4. **A player turns on Auto flesh out and then scans 200 old turns.** No call is made (Task 9).
5. **The worker dies after the provider answered.** The call is not repeated, and the player sees that it failed and can run it by hand (Tasks 9 and 17).
6. **The player edits a field while a Flesh out preview is open.** The old suggestion cannot overwrite the new text (Tasks 8 and 10).
7. **A file named `photo.png` that is really HTML, or a huge image that expands in memory.** Refused before it is stored or decoded in full (Task 14).
8. **A world photo is replaced after a campaign started.** The campaign keeps its own copy of the link (Task 16).
9. **A campaign with photos is branched, exported and imported by another user.** The photos go along, and no link points at the first user's assets (Task 18).

## File structure

| File | Responsibility |
| --- | --- |
| Create `packages/domain/src/cast-fact-policy.ts` | `sentence_v2` sentence, clause, pronoun and cue rules. No I/O. |
| Create `tests/fixtures/cast-facts/sentence-v2.v1.json` | Labelled paragraphs. |
| Create `packages/domain/src/cast-fact-evaluation.ts` | Measures a policy on the fixtures. |
| Create `packages/contracts/src/campaign-cast-flesh-out.ts` | Flesh out, scene suggestion and job contracts. |
| Create `packages/domain/src/cast-flesh-out.ts` | Which fields may be proposed; checks on each proposal. |
| Create `services/runtime/src/cast-flesh-out.ts` | Provider call. Replaces `cast-draft-preview.ts`. |
| Create `packages/database/src/campaign-cast-flesh-out-repository.ts` | Jobs, results, counts, temporary pins. |
| Create `services/runtime/src/cast-scene-suggestions.ts` | New character for this scene. |
| Create `packages/domain/src/character-portrait.ts` | Portrait prompt from appearance, genre and tone. |
| Create `services/api/src/character-photo-routes.ts`, `services/runtime/src/character-photo-composition.ts` | Upload, library link, generate, clear. |
| Extend `packages/database/src/campaign-cast-photo-repository.ts` | User writes, world seeding copy. |
| Create `apps/web/src/character-editor/{flesh-out-panel,photo-control,scene-characters}.ts` | Shared controls, mounted by both clients. |

---

## Release 10a: readers

### Task 1: Read everything new

**Files:**
- Modify: `packages/contracts/src/{campaign-cast-discovery,story-prompt,story-memory-policy,campaign-cast-context,provider-output-schema,generation-response-contract}.ts`, `packages/application/src/campaign-cast/discovery.ts`, `packages/database/src/{campaign-cast-job-repository,generation-authority}.ts`, `packages/application/src/memory/generation-context.ts`, `packages/application/src/illustration/types.ts`, `packages/contracts/src/system-archives.ts`, and the files under "One function chooses the cast snapshot version"
- Test: `tests/unit/campaign-cast-contract.test.ts`, `tests/unit/generation-point-of-view-readers.test.ts`, `tests/integration/character-tracking-r2-readers.integration.test.ts`

**Interfaces:**
```ts
export const castFactPolicySchema = z.enum(["strict", "sentence_v2"]);               // absent means "strict"
// castDiscoveryFrozenIdentitySchema gains factPolicy (optional, default "strict")
STATUS_STORY_MEMORY_PROMPT_PROTOCOL_VERSION = "story-v21-character-status";
STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION = "current-continuity-v12";
HISTORY_STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION = "current-continuity-v13";
// castGenerationSnapshot: version "cast-context-v3" = v2 plus state.status and status evidence
```

**Decisions:**
- `castContextFictionFieldSchema` excludes `state.status` on purpose, for rollback. Add status only to the `fiction` fields of the new snapshot version.
- **Discovery needs a new hold.** The hold for unknown policies belonged to the Phase 2 to 6 builds and is gone. Today an unreadable snapshot makes `claim()` throw after the job was picked. The transaction rolls back, and the next poll can pick the same job again, so one job can stop discovery for every campaign.
  - Filter unsupported fact policies in SQL, in both claim queries, before a job is picked. A held job stays `queued` and uses no attempt.
  - Later automatic jobs of the same campaign wait behind it. Other campaigns run.
  - `reconcileCastDiscoveryBoundary` copies a held job's frozen snapshot without parsing it.
- Define the new response schema identity `cast-discovery-v2` here, with its registry entry and invocation rule. Claim, checkpoint and validation choose the parser from the frozen fact policy, not from one fixed schema.
- Add v12 and v13 to `isPointOfViewContextProtocol`, `usesYieldingStateEdits` and the other shared protocol helpers from Phase 8, and v21 to `isPointOfViewStoryProtocol`. A missed helper would silently turn off the leader rule or state edits. Two older helpers and one check in `packages/contracts/src/story-memory-policy.ts` need them too: `isCastV2ContextProtocol`, `isHistoryCoverageContextProtocol` (v13 only) and the schema's `superRefine`.
- **One function chooses the cast snapshot version.** Add `castContextVersionForProtocol(protocol)` beside those helpers: v12 and v13 give `cast-context-v3`. Today the choice is repeated at each place that captures the cast, and a missed one makes enqueue and commit disagree. Every such job would then end as `stale_campaign` after the provider was paid. Use it in:
  - `packages/database/src/chronicle-generation-context.ts`
  - `packages/database/src/generation-execution-repository.ts`, two places
  - `packages/database/src/generation-repository.ts`, two places
  - `services/runtime/src/campaign-cast-context-preview.ts`, which hard-codes v2 and `generation-base-v4`. It must follow the protocol of the next job.
- **Code that tests for exactly `cast-context-v2` must accept v3:** `captureCastGenerationSnapshotWithClient` (`modern`), `selectCastContext`, and the schema check in `campaign-cast-context.ts`. Otherwise a v3 snapshot goes to the v1 selector.
- A generation job with v21, v12 or v13 is held by `generationJobNeedsNewerBinary`.
- An image job with the target `character_portrait` or `world_character_portrait` is left queued by this release. The claim query must name the targets it can run.
- R0 already reads status, structured appearance, photos, automation and the campaign settings. Add one test for each of them where a later task needs it and none exists. Do not add a second reader.

- [x] **Step 1: Write the failing tests:** `holds a sentence_v2 job in the campaign with the lowest id while another campaign's job runs`; `a narration correction works in the held campaign`; `a later build runs the held job`; `holds a v21 generation job`; `every context protocol has the expected cast snapshot version`, as a table; `a v3 snapshot uses the modern selector`; `leaves a portrait image job queued and runs a cover job beside it`; `cast-context-v2 fiction fields still refuse status`; `the three identity prompts are byte-identical to the recorded text`.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** If `image_jobs` needs its check constraints widened, do it here, with a Down that refuses while such a job exists.
- [x] **Step 4:** `pnpm check`, `pnpm test:unit`, `pnpm test:integration`. **Step 5: Runbook:** what this release reads, and that it can go back. **Commit.** `feat(cast): read the tracking R2 to R4 formats`. Review, then ask the user before pushing.

**As built:**
- The history scan needed the same hold. It parses the frozen snapshot too, and one unreadable scan would stop every campaign after it. A strict scan also waits while its campaign has a held job.
- `factPolicy` is optional without a default, and a strict admission is stored without the key. The previous build parses the admission strictly and would refuse the key after a rollback.
- The fact policy pins the response schema, so a strict job cannot freeze `cast-discovery-v2`. `cast-discovery-v1` stays first in the registry.
- Migration `0147_character_portrait_image_targets` widens the two `image_jobs` checks. `system-archives.ts` needed no change, because portraits publish with the asset context target `other` (Task 15).
- The `sentence_v2` fact rules are not here. The validator accepts the policy, but a tracked field without a cue rule is held as `unsupported_field` until Task 2.

**Tasks 4 and 5 must also do this:**
- The structured output probe for OpenRouter uses only the first schema version, v1. Direct-model routes need verified capability records for `cast-discovery-v2` before 10b can freeze it. This was read in the code, not tested against a provider.
- `campaign-cast-context-preview.ts` takes its snapshot version from the protocol, but still uses `generation-base-v4` when nobody has switched. Change that when v12 and v13 are first written.

---

## Release 10b: better facts and status (R2)

### Task 2: Sentence rules

**Do Task 3 Step 1 first.** The labelled paragraphs, the held-back part and the old policy's baseline must exist before any new rule is written.

**Files:**
- Create: `packages/domain/src/cast-fact-policy.ts`
- Modify: `packages/domain/src/campaign-cast-discovery.ts` (the new branch; the old helpers stay)
- Test: `tests/unit/cast-fact-policy.test.ts`

**Interfaces:**
```ts
export type FactSubject = { characterId: string; names: readonly string[]; pronouns: "she" | "he" | "they" | null };
export type FactDecision = { kind: "publish" } | { kind: "review"; reason: string } | { kind: "drop"; reason: string };
export function decideFactV2(input: { paragraph: string; quote: string; field: CastTrackedField; value: string; mode: "fact" | "claim";
  subject: FactSubject; others: readonly FactSubject[]; pointOfViewCharacterId: string | null; currentStatus?: CastStatus }): FactDecision;
export function factSentences(paragraph: string): { text: string; start: number; end: number; speech: { start: number; end: number }[] }[];
```

**Decisions:**
- **Scope.** Speech, negation, plans and conditions refuse a fact only when they are in the same sentence and clause as the value. Today one quotation mark in the paragraph refuses everything.
- **Speech.** Text inside quotation marks is a claim by the speaker, never a fact. The narration around it counts. Curly quotes, dashes that open dialogue and speech across sentences in one paragraph are covered.
- **Conditions** follow Ruling 4. `even if` and `only if` refuse their own clause. `as if`, `as though` and `like` refuse the comparison after them.
- **Subject.** The name, or "you" for the turn's recorded character and situation fields (D41), or a pronoun under Ruling 5. A character fits when their recorded pronouns match or are unknown, they are named in this paragraph before the pronoun, and no other character fits. An unnamed person such as "the guard" in that paragraph also makes it ambiguous.
- **Cues.** Wider word lists for condition (limps, bleeding, feverish, exhausted, unconscious, bandaged) and clothing (pulls on, shrugs off, now wears, stripped to). Location needs an arrival or presence verb. "Looks at the castle" is not a location.
- **Status.** `dead` needs a completed death of the subject. "Dying", "left for dead" and "dead tired" do not count. `missing` needs the narration to say nobody knows where they are. `departed` needs a lasting exit, not leaving the room. `alive` is published only to end `missing` or `departed`. From `dead` it goes to review.
- **Stable fields and structured appearance** keep the strict rule: name and value in one sentence, no pronoun. Authored characters get proposals (D43).

- [x] **Step 1: Write the failing table tests,** at least these rows:

| Paragraph | Field and value | Result |
| --- | --- | --- |
| `Mara limps to the gate. "I'm fine," she says.` | condition `limps` for Mara | publish |
| `"Mara is dead," said Tom.` | status `dead` | review |
| `Mara is wounded, as if the fall had not been enough.` | condition `wounded` | publish |
| `She moves as if her leg were broken.` | condition `broken leg` | drop |
| `If Mara is wounded, we stop.` | condition `wounded` | drop |
| `Mara was not hurt. Tom was bleeding.` | condition `bleeding` for Tom | publish |
| `Mara met Elena. She was bleeding.` | condition `bleeding` | drop |
| `Mara sat down. She was bleeding.` | condition `bleeding` for Mara | publish |
| `Mara dreamed that Tom was dead.` | status `dead` | drop |
| `Tom drew one last breath and was gone.` | status `dead` for Tom | publish |
| `Mara, dead tired, sat down.` | status `dead` | drop |
| `You pull on the grey cloak.` | clothing for the recorded character | publish |
| `Her hair was red.` after one named woman | `appearance.hair` | drop |

- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run, plus `tests/unit/campaign-cast-discovery.test.ts` unchanged.**
- [x] **Step 5: Commit.** `feat(domain): judge character facts by sentence`

### Task 3: The fixture set and the gate

**Files:**
- Create: `tests/fixtures/cast-facts/sentence-v2.v1.json`, `packages/domain/src/cast-fact-evaluation.ts`, `tests/unit/cast-fact-evaluation.test.ts`

**Decisions:**
- At least 100 paragraphs. Each has a cast, the turn's recorded character, the proposals a provider might make, and a label for each proposal: `true`, `false` or `review`. At least half of the proposals are false or ambiguous.
- Write new prose. Do not copy campaign text from a real database into the repository. Cover second person, dialogue, flashback, dreams, plans, crowds, shared names, they/them characters and non-English names.
- Split by a fixed rule: 70 paragraphs for development and 30 held back. All labels are written and committed before Task 2 starts. Do not tune on the held-back part.
- **The gate (D37), old policy against new:**
  - false situation and status facts are at most 5% of those published, on all paragraphs and on the held-back part
  - stable-field precision is not lower
  - review items per paragraph are not higher
  - more true situation facts are published, otherwise the release has no purpose
- The unit test asserts the four limits and prints the numbers. The limits stay in the test, so a later change cannot pass the gate by accident.

- [x] **Step 1: Write the fixtures and the evaluation test.** Run it with the old policy and record the baseline in the fixture's header. Commit this before Task 2: `test(cast): label character fact paragraphs`. The tests for the limits of `sentence_v2` are added in Step 2.
- [x] **Step 2: Run with `sentence_v2`.** If a limit fails, fix the rule, not the label. A wrong label needs a written reason in the commit.
- [ ] **Step 3: Optional live check (not run).** With the user's permission for the provider cost, run the new prompt over the paragraphs once and report the same numbers. The result goes in the pull request text, not in CI.
- [x] **Step 4: Commit.** `test(cast): measure fact rules on labelled paragraphs`
- [x] **Step 5: Stop if the gate fails.** Report the numbers to the user. Tasks 4 to 6 do not merge with `sentence_v2` active.

### Task 4: Discovery writes the new facts

**Files:**
- Modify: `packages/contracts/src/{prompt-library,campaign-cast-discovery}.ts`, `services/runtime/src/campaign-cast-discovery-adapter.ts`, `packages/database/src/{campaign-cast-job-repository,campaign-cast-discovery-publication,campaign-cast-candidate-repository,campaign-cast-review-read}.ts`, `packages/domain/src/campaign-cast-profile-proposals.ts`
- Test: `tests/unit/campaign-cast-provider-contract.test.ts`, `tests/integration/cast-fact-policy.integration.test.ts`

**Decisions:**
- New admissions freeze `sentence_v2` with the prompt block. Retries of old jobs keep the old policy. History scans started after the upgrade use the new one.
- **A scan does not repeat a turn that discovery already finished.** It skips a source with a completed job of the same discovery protocol, and that protocol does not change. A death in a turn covered before the upgrade is therefore not found by a new scan. The player sets the status by hand. Say so in the runbook and the user guide. Covering those turns again needs a new unique key and another paid call for each turn, so it is not part of this phase.
- The discovery output schema accepts `castTrackedFieldSchema` fields under `sentence_v2` only. New admissions freeze the `cast-discovery-v2` response schema from Task 1. Old admissions keep `cast-discovery-v1`.
- The projection already makes `dead` sticky. The publication step must not write an Observation that the projection would ignore. It makes a review item instead: `{name} was recorded as dead. The story now says otherwise.`
- Accepting that item clears the death through a State Edit. Its Undo restores `dead`.
- For the Starting Character and world characters, structured appearance becomes a Profile Edit Proposal (D43). `authoredPathForCastField` already maps `appearance.description`. The structured paths map to themselves.
- Discovery still reads a correction as a new source and drops facts from replaced text.

- [x] **Step 1: Write the failing tests:** `an old admission replays under the old rules`; `a new admission publishes a pronoun fact with its quote`; `status updates for a world character without review`; `a speaker's claim of death goes to review`; `returning from the dead goes to review, and accepting and undoing work`; `structured appearance of a Discovered Character is published and of a world character is proposed`; `rewind removes the status`; `rejected output changes nothing`; `two workers cannot publish one job twice`.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run, plus the `campaign-cast-discovery` and `campaign-cast-observation-decisions` integration files.**
- [x] **Step 5: Commit.** `feat(cast): record status and details from ordinary prose`

### Task 5: Status in story context

**Files:**
- Modify: `packages/domain/src/campaign-cast-context.ts`, `packages/database/src/{campaign-cast-repository,story-memory-policy-repository,generation-authority,generation-repository,generation-execution-repository,chronicle-generation-context,prompt-repository}.ts`, `services/runtime/src/{generation-context-planner,campaign-cast-context-preview}.ts`, `packages/contracts/src/story-prompt.ts`
- Test: `tests/unit/campaign-cast-context.test.ts`, `tests/unit/generation-context-planner.test.ts`, `tests/integration/cast-status-context.integration.test.ts`

**Decisions:**
- Under v12 and v13, a `dead` or `departed` character is left out unless the direction, the current scene or an open thread names them. Pin and recency are not enough. `missing` characters rank as normal. The omission reason is `status`, and the context preview shows it.
- A selected character's record includes status, with its turn. The v21 text says that a dead character does not act or speak in the present, and that memories, letters and remains are allowed.
- The Point-of-View Character always keeps its situation block. `CAST_POV_SITUATION_FIELDS` already includes status, so this task only adds a test with a real status (D49). A dead Point-of-View Character is the player's decision. The text does not end the story.
- Every new cast-context job uses v21 and V5, with the Starting Character's id when nobody switched. Phase 8's `pointOfViewHistory`, with its `latestTurnCharacter`, is sent only when there has been a switch. The v21 text keeps all of v20's rules, which say what applies when that block is present.
- **Retrieval does not change for a campaign with one leader.** Phase 8's leader rule and its catalog change are both off while the past leaders and the chosen character are one person. Moving these campaigns to v12 or v13 must therefore leave their candidates as they are.
- **The leader of the base turn counts as named in the scene** (Phase 8 Task 5). If that character died in the turn, the next leader's request still gets their record, with the status.
- `hasSwitchedPointOfView` no longer selects the protocol. Remove that branch, and keep v19 and v20 readable for frozen jobs.

- [x] **Step 1: Write the failing tests:** `omits a dead pinned character and includes one named in the direction`; `keeps a dead point-of-view character's situation`; `v19 and v20 jobs select as before`; `an unswitched campaign retrieves the same memories under v8 and v12`, with a direction that names the Starting Character; `a v12 job and a v13 job each go from enqueue through claim to commit`; `the last leader, who died in the base turn, is sent with the status after a switch`; `a switched campaign finds led turns under v12 and v13`; `the v21 request of an unswitched campaign differs from v19 only in the listed parts`; `a status change between enqueue and commit makes the job stale`; `no game data in v21`.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run, plus Phase 8's `generation-point-of-view` and `point-of-view-retrieval` integration files, and `chronicle-generation-recall`.**
- [x] **Step 5: Commit.** `feat(generation): tell the story who is dead or gone`

### Task 6: Status and details on the character page

**Files:**
- Modify: `packages/client-core/src/characters/{character-page,field-policy,sheet,sheet-changes,character-cards}.ts`, the State Edit route's accepted fields in `packages/contracts/src/campaign-cast.ts`, the Characters panels of both clients
- Test: `tests/unit/character-field-policy.test.ts`, `tests/unit/character-page-model.test.ts`, one new case in each of `tests/e2e/campaign-characters-page.e2e.test.ts` and `tests/e2e/web-next-campaign-characters-page.e2e.test.ts`

**Decisions:**
- Status is in the situation section: `Alive`, `Dead`, `Missing`, `Departed`, with its turn and quote. Setting it is a State Edit with Undo. A user's status holds until the story gives newer evidence, except that the story cannot undo `Dead`.
- A character with no recorded status shows none. Do not show "Alive" without evidence.
- The badge and the selector read the same value.
- Structured appearance fields are editable for every character. Old `appearance.description` text appears read-only as **Other visual details** (D51).

- [x] **Step 1: Write the failing tests.** **Step 2: Run and confirm they fail.** **Step 3: Implement in the shared model, then Nexus, then web-next.**
- [x] **Step 4: Documentation and gate.** The runbook boundary for `sentence_v2`, v21, v12, v13 and status writes, including how old builds treat each. The user guide for status. `pnpm check`, unit, integration, `pnpm test:e2e`, docs build.
- [x] **Step 5: Commit.** `feat(web): show and edit character status`. Review the branch. Put the gate's numbers in the pull request text. Ask the user before pushing.

**As built (10b):**
- The gate's numbers are in the assertion messages of `tests/unit/cast-fact-evaluation.test.ts`, because tests in this repository may not write to the console.
- A direct model that has verified only `cast-discovery-v1` falls back to `strict`, so discovery does not stop for it.
- Only an uncertain status goes to review. Other uncertain facts are dropped, which keeps the number of review items down.
- The integration cases for status in story context are in `generation-point-of-view.integration.test.ts`. They share its harness.
- A submission creates the Starting Character's cast row when a campaign has none, because every v21 job names one.
- The older appearance text is labelled **Other visual details (older text)**. The structured field already has the name **Other visual details**. The text can also be removed, with Undo. Otherwise wrong old text would stay in the story's context with no way to take it out.
- Two changes are not in the task list. Several distinguishing features used to become a conflict, so they now join into one list. Structured looks of a Discovered Character never reached the story, so `cast-context-v3` sends them as `appearance.summary`.
- The optional live check was not run. It needs the user's permission for the cost.

---

## Release 10c: Flesh out (R3)

### Task 7: Contracts and field rules

**Files:**
- Create: `packages/contracts/src/campaign-cast-flesh-out.ts`, `packages/domain/src/cast-flesh-out.ts`
- Test: `tests/unit/cast-flesh-out.test.ts`

**Interfaces:**
```ts
fleshOutPreviewRequestSchema = { expectedCastRevision, expectedBoundary, direction?: string /* max 2000 */ }
fleshOutProposalSchema = { path: CastAuthoredPath | CastTrackedField, value: string | string[],
  tag: "story" | "suggested", evidence: CastDraftEvidence[] /* empty for "suggested" */ }
fleshOutPreviewResponseSchema = { boundary, castRevision, characterRevision, profileRevision: number | null,
  proposals, omitted: { path, reason }[] }
export function fleshOutEligiblePaths(person: CastCharacter, starting: CampaignCharacterProfile | null /* the effective profile */): string[];
export function checkFleshOutProposal(input): { ok: true; tag: "story" | "suggested" } | { ok: false; reason: string };
```

**Decisions:**
- Only blank fields are proposed. Situation fields, status, name, aliases and `story.goals` are never proposed. For the Starting Character, a blank inherited field counts as blank.
- The server decides the tag. A proposal that cites evidence must pass the Draft from story rule (`supportsCastDraftFact`). If it fails, it is dropped, not downgraded to Suggested. A false quote must not turn into an invention.
- A suggestion must be fiction, within the field's limit and free of mechanics language. It must not contradict a recorded value of another field. Check only what a program can check: the same field, and pronouns. The prompt asks for the rest.
- `appearance.description` text can be sorted into structured fields. That uses the tag Suggested, because the split is the model's reading (D51).

- [x] **Step 1: Write the failing tests** for each rule and each origin: Starting, world, Discovered, Added. **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run.** **Step 5: Commit.** `feat(domain): decide what Flesh out may propose`

### Task 8: The manual action

**Files:**
- Create: `services/runtime/src/cast-flesh-out.ts`
- Remove: `services/runtime/src/cast-draft-preview.ts` after its checks move
- Modify: `packages/contracts/src/{prompt-library,provider-output-schema,generation-response-contract}.ts`, `packages/database/src/campaign-cast-repository.ts` (`draftPreviewContext`), `services/runtime/src/campaign-cast-composition.ts`, `services/api/src/{campaign-cast-routes,request-admission}.ts`, `packages/client-web/src/api-client.ts`
- Test: `tests/unit/campaign-cast-draft-preview.test.ts` (renamed to `cast-flesh-out-preview.test.ts`), `tests/integration/cast-flesh-out.integration.test.ts`

**Interfaces:** `POST /api/v1/campaigns/:campaignId/cast/:characterId/flesh-out-preview`. The old `/draft-preview` route stays for one release, and returns only the proposals tagged `story`, in its old shape.

**Decisions:**
- **Input (D22):** world premise and tone, the campaign's prompt and style settings, the character's current values, their evidence, the latest accepted scene and the player's direction. Each part goes through the fiction projection and has its own size limit. Reserve the character and evidence first, and cut the scene first.
- The Starting Character is allowed now. Draft from story refuses it today.
- The provider call uses the prepared text execution path and the owner's text capacity, as today. It is recorded for the campaign's cost report. It writes nothing.
- The server reads the character again after the call. A changed cast revision, profile revision or evidence returns `cast_draft_evidence_changed`.
- A provider failure returns the safe error and a retry button. It does not retry beyond the existing repair attempt.
- **Accepting** is an ordinary edit: `edit_authored_profile` for world characters, an override for a Discovered or Added Character, and `writeStartingCharacterProfile` for the Starting Character. Story-tagged values keep their evidence fence, so a value whose quote has been corrected is refused.

- [x] **Step 1: Write the failing tests:** `tags each proposal on the server`; `drops a story proposal whose quote does not support it`; `never sends stats, triggers or trackers, for a Game campaign too`; `refuses a stale preview`; `the Starting Character saves through the profile`; `an accepted suggestion is a user edit and not an Observation`; `rewind follows the existing rule for authored edits`; `the old route still answers an older client`; `another owner gets 404`.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run and `pnpm check`.** **Step 5: Commit.** `feat(cast): Flesh out a character from the story and the world`

### Task 9: Automatic runs

**Files:**
- Create: `packages/database/src/campaign-cast-flesh-out-repository.ts`, a migration
- Modify: `packages/database/src/{campaign-cast-discovery-publication,campaign-cast-candidate-repository,campaign-cast-repository}.ts` (the places that create characters), `services/worker/src/worker.ts`, the runtime composition, `packages/application/src/system-archives/portability-registry.ts`
- Test: `tests/integration/cast-auto-flesh-out.integration.test.ts`

**Interfaces:**
```sql
CREATE TABLE campaign_cast_flesh_out_jobs (
  id uuid PRIMARY KEY, owner_user_id uuid NOT NULL, campaign_id uuid NOT NULL, character_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('queued','running','ready','failed','resolved','cancelled')),
  source_turn_number integer NOT NULL, timeline_revision integer NOT NULL,
  execution_snapshot jsonb, dispatched_at timestamptz, proposals jsonb, diagnostic_code text,
  lease_token uuid, lease_owner text, lease_expires_at timestamptz, created_at …, updated_at …,
  UNIQUE (campaign_id, character_id),
  FOREIGN KEY (campaign_id, owner_user_id) REFERENCES campaigns (id, owner_user_id) ON DELETE CASCADE);
```

**Decisions:**
- **One row per character, for ever.** The unique key is the limit (D46). A job that failed is not deleted.
- **A job is created** in the transaction that creates the character, when the campaign's *new characters* setting is on and the creation came from normal discovery, a review answer or the player's Add (Ruling 6). A review answer counts only when its discovery job is known and has no `scan_id`. Otherwise **Accept all suggestions** after a long scan could queue dozens of paid calls. Creating a character because of the setting also writes `set_automation`, so the page shows the checkbox as on.
- **The worker prepares the execution, not the creating transaction.** After the claim it resolves the provider, stores `execution_snapshot`, and then writes `dispatched_at`. Creating a character must not wait for provider or route work.
- **One physical call.** Automatic runs turn off the repair attempt and the transport retries of the shared path. Invalid output ends the job as `failed`.
- **Dispatch is recorded before the call.** A worker that finds an expired lease with `dispatched_at` set marks the job `failed` with `outcome_unknown`. It does not call again.
- The lane is optional, like cast discovery. It runs after the story lane, one job at a time for each owner, and uses the text capacity. It waits while the campaign has an unfinished generation.
- Before the call, the job is cancelled if the character was removed, merged or rewound away, if the checkbox was turned off, or if every field is filled.
- No provider configured: the job fails with `provider_unavailable`. The page offers the manual action.
- The worker never edits the character. It stores proposals and sets `ready`.
- The table is not portable. A branch, archive or transfer drops it, and the settings travel as today. Register this choice in the portability registry.

- [x] **Step 1: Write the failing tests:** `creates one job for a discovered character when the setting is on`; `none when off, for a world character, for the Starting Character, during a history scan, or on import, branch and transfer`; `accepting all suggestions after a history scan creates none, for items with and without their discovery job`; `answering a review item from a normal turn creates one`; `a second creation path for the same character adds none`; `two workers: one call`; `a crash after dispatch makes no second call`; `an invalid answer and a dropped connection each make one call only`; `no provider: the character is created and the job fails with provider_unavailable`; `a failed job leaves the turn accepted and the next generation starts`; `rewind past the character cancels it`; `turning the checkbox on for an old character queues one, and off and on again queues none`.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run, plus `tests/unit/campaign-cast-discovery-worker.test.ts` and the portability registry tests.** **Step 5: Commit.** `feat(cast): flesh out new characters once when asked to`

### Task 10: Review and workspace

**Files:**
- Modify: `packages/database/src/campaign-cast-review-read.ts`, `services/api/src/campaign-cast-routes.ts` (resolve, settings, workspace status), `packages/client-core/src/characters/` (proposal model), `apps/web/src/character-editor/{story-draft,story-draft-panel}.ts` → `flesh-out-panel.ts`, the Characters panels, the settings sections, and Phase 8's thin notice in both selectors
- Test: `tests/unit/cast-review-queue.test.ts`, `tests/unit/flesh-out-panel.test.ts`, `tests/integration/cast-auto-flesh-out.integration.test.ts`, `tests/e2e/flesh-out.e2e.test.ts`, `tests/e2e/web-next-flesh-out.e2e.test.ts`

**Interfaces:**
- The `review` view and its counts gain `fleshOut` items: `{ jobId, characterId, proposals }`.
- `POST /cast/flesh-out/:jobId/resolve` with `{ ...castWriteBase, accept: { path, value }[], expectedProfileRevision? }`. An empty list dismisses.
- `PUT /api/v1/campaigns/:campaignId/cast/:characterId/automation` with `{ ...castWriteBase, autoFleshOut?: boolean, autoPhoto?: boolean }` writes `set_automation`, which has readers but no writer today. It has the same revision, boundary and generation checks as a pin. It refuses `autoFleshOut` for the Starting Character and for world characters (Ruling 6). In this release the page shows only **Auto flesh out**. Task 18 shows **Auto-generate photo**.
- `workspace-status` gains `automaticCalls: { fleshOut: number; photo: number }` and the two campaign settings. The campaign settings route accepts them.

**Decisions:**
- **Each proposal is its own choice:** a checkbox, the tag, the editable value, and the quote for a story value. Story values start ticked. Suggested values do not. Saving writes the ticked ones in one request with one Undo.
- A field the user filled in the meantime is shown as `You have filled this in`, and cannot be ticked.
- `Accept all suggestions` in Needs attention does not touch these items. It answers identities only.
- The thin notice in the selector becomes `Only a name so far.` with a **Flesh out** button, and the turn can still be sent.
- The settings text says: `Makes one provider call for each new character. You review the result.`
- The count line: `Automatic calls in this campaign: {n} Flesh out, {m} photos.` It counts dispatched jobs, also failed ones.

- [x] **Step 1: Write the failing tests,** including `a proposal value with markup is shown as text` and `closing the panel with edits asks first`. In each client's browser file: manual run, untick one, save, undo; an automatic item is reviewed; the selector's thin notice opens Flesh out; the list fits at 390 pixels (one client).
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement, Nexus then web-next.** **Step 4: Run, plus both `character-matching` browser files.** **Step 5: Commit.** `feat(web): review Flesh out proposals field by field`

### Task 11: New character for this scene

**Files:**
- Create: `services/runtime/src/cast-scene-suggestions.ts`, `apps/web/src/character-editor/scene-characters.ts`, a migration for `campaign_cast_scene_pins`
- Modify: `packages/application/src/system-archives/portability-registry.ts` (the new table is not portable), `services/api/src/{campaign-cast-routes,request-admission}.ts`, `packages/contracts/src/{campaign-cast-flesh-out,prompt-library}.ts`, the accepted-turn mention step, the pin edit path, both Story pages or Characters panels
- Test: `tests/integration/cast-scene-characters.integration.test.ts`, `tests/unit/scene-characters.test.ts`, one case in each `flesh-out` browser file

**Interfaces:**
- `POST /cast/scene-suggestions` with `{ expectedCastRevision, expectedBoundary, direction? }` returns up to four `{ name, aliases, role, profile }`.
- `POST /cast/scene-characters` with `{ ...castWriteBase, suggestion }` creates one character and returns it.

**Decisions:**
- The preview reuses the world-level suggestion prompt's rules, with the current scene, the location and the known names. A name that matches a Cast member, an ignored or removed one, a world name or a Non-character rule is dropped.
- Accepting creates an Added Character with the profile values as the user's edits, pins it, and writes the temporary pin row. Nothing is added to the player's direction (D39).
- When an accepted turn first mentions the character, the same transaction writes `pin: false` and deletes the row. If the story does not mention them, they stay pinned.
- A player who presses Pin or Unpin deletes the row. Their choice is then permanent.
- A rewind to before the character was made removes the character. A rewind that only removes the mention leaves the pin off, as the journal says at that turn.
- Accepting does not start Auto flesh out. The character has just been written.

- [x] **Step 1: Write the failing tests** for each rule. **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run.** **Step 5: Commit.** `feat(cast): suggest a new character for the current scene`

### Task 12: The 10c gate

- [x] **Step 1: One D16 test for all prompts,** `tests/unit/storyteller-prompt-audit.test.ts`: discovery, Flesh out, scene suggestions and v21, built from a campaign full of stats, triggers and trackers, contain none of their names or values. Task 15 adds portraits.
- [x] **Step 2: Runbook boundary:** queued automatic jobs stay queued under an older build; which settings to turn off before a rollback. User guide pages.
- [x] **Step 3: Full gate.** The real run in both clients with a configured provider is not done. It needs the user's permission for the cost.
- [x] **Step 4: Commit.** `docs: Flesh out operations and guide`. Review, then ask the user before pushing.

**As built (10c):**

- **No new response format.** Flesh out uses `cast-draft-v1`, where an empty `evidenceIds` list marks an invented value. Scene suggestions use `cast-suggestion-v1`, and the concept becomes the personality. A suggestion is therefore `{ name, role, personality }`, without aliases or a full profile. **Flesh out** fills in the rest.
- **What is never proposed.** `appearance.description` and `unclassifiedNotes` are also left out. A story value that the player changes is saved without its evidence fence.
- **`resolve` has no `expectedProfileRevision`,** because the Starting Character never has a job. It refuses a field that is filled in or was never proposed (422).
- **The automation request also has `expectedCharacterRevision`.** `autoPhoto` is accepted for the Starting Character, and `autoFleshOut` is not.
- **A rewind keeps `set_automation`** when the same event keeps turn evidence for that character. Jobs of characters that no longer exist are cancelled.
- **The character's detail response has the finished run too,** so the page can offer **Review suggestions**.
- **The scene pin's row is not deleted at the first mention.** The unpin is a journal event at that turn. A rewind removes it, so the pin comes back, and the row makes it temporary again. A turn that the character leads also ends the pin. A branch or a transfer copies the row.
- **A suggested name is also dropped** when it is one word of a known name, a job title or a group. The server checks this again when the player adds the character.
- **The D16 test** is `tests/unit/storyteller-game-data-exclusion.test.ts`, which existed and covered the story, the reviewer, discovery and Organize. Flesh out and scene suggestions were added to it.

---

## Release 10d: reference photos (R4)

### Task 13: Photo writes

**Files:**
- Modify: `packages/database/src/campaign-cast-photo-repository.ts`
- Create: `services/runtime/src/character-photo-composition.ts`, `services/api/src/character-photo-routes.ts`
- Test: `tests/integration/character-photo-writes.integration.test.ts`

**Interfaces:**
```ts
export function setCastPhoto(client, scope, input: { characterId: string; assetId: string; source: CastPhotoSource; expectedAssetId: string | null }): Promise<CastCharacterPhoto>;
export function clearCastPhoto(client, scope, input: { characterId: string; expectedAssetId: string | null }): Promise<void>;
// PUT    /api/v1/campaigns/:campaignId/cast/:characterId/photo   { assetId, expectedAssetId }
// DELETE /api/v1/campaigns/:campaignId/cast/:characterId/photo   { expectedAssetId }
// GET    /api/v1/campaigns/:campaignId/cast/:characterId/photos  history
```

**Decisions:**
- One transaction under the campaign lock: end the current link, then add the new one. The unique index allows one current link. Times must increase by at least a microsecond, because the archive contract refuses equal times.
- `expectedAssetId` stops two tabs from replacing each other without knowing.
- The asset must belong to the owner, be a finished image, and be reachable by the library rules (own library, this campaign, this world or shared). A link does not copy the asset (D48).
- A photo change does not raise the cast revision. A running generation stays valid, because photos are not in the prompt.
- A removed or merged character refuses new photos. Its links stay, for restore and Undo merge. A merged character shows its target's photo.
- Photos survive a rewind. A link to a character that no longer exists is ignored by readers (D47).

- [x] **Step 1: Write the failing tests** for each rule, plus `another owner's asset is refused as not found` and `a concurrent pair of sets leaves one current link`. **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run, plus `campaign-cast-photos` integration.** **Step 5: Commit.** `feat(cast): set and clear a character's reference photo`

### Task 14: Upload

**Files:**
- Modify: `services/api/src/{character-photo-routes,request-admission}.ts`, `services/runtime/src/normalized-asset-publication-composition.ts` (its `uploaded` origin has no caller), `packages/client-web/src/api-client.ts`
- Test: `tests/unit/character-photo-upload.test.ts`, `tests/integration/character-photo-upload.integration.test.ts`

**Interfaces:** `POST /api/v1/campaigns/:campaignId/cast/:characterId/photo/upload`, multipart, one file and `expectedAssetId`. It returns the new photo. Task 16 adds the world form.

**Decisions:**
- Check in this order: campaign ownership, one file, the 10 MB limit while streaming, the file's first bytes (not its name or stated type), its width and height from the header, then decode. The pixel limit protects memory, so it must run before the full decode.
- Animated images are refused. The message names the accepted types.
- The result is re-encoded by the existing normaliser, so metadata is removed, and it gets a thumbnail.
- Scope is campaign. **Save to my library** uses the existing `PATCH /assets/:assetId/library-metadata` (D48).
- The asset is published first and linked second. Never link before the file is final. Nothing today removes unlinked images, so a failure between the two steps leaves a picture in the campaign's library. The player can still choose it there. Do not add a cleanup job in this phase.
- Uploads are published with automatic reuse off, so library matching never puts one in a story turn. **Save to my library** changes the reuse scope and leaves automatic reuse off.
- Check Caddy, Compose and Swarm body limits in the deployment files. Document them if they are below 10 MB.

- [x] **Step 1: Write the failing tests:** accepted types; HTML, SVG and a truncated PNG refused; too large; too many pixels; two files; GPS metadata gone; wrong owner; a storage failure leaves the old photo. **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run.** **Step 5: Commit.** `feat(api): upload a character photo`

### Task 15: Generated portraits

**Files:**
- Create: `packages/domain/src/character-portrait.ts`, a migration
- Modify: `packages/database/src/{campaign-transfer-character-repository,world-repository}.ts` (active image job counts), `services/runtime/src/{illustration-image-job-adapter,illustration-asset-publication-composition}.ts`, `packages/database/src/illustration-asset-publication-repository.ts`, `packages/application/src/illustration/types.ts`
- Test: `tests/unit/character-portrait.test.ts`, `tests/unit/storyteller-prompt-audit.test.ts`, `tests/integration/character-portrait-jobs.integration.test.ts`

**Interfaces:**
```ts
export const PORTRAIT_TEMPLATE_VERSION = "character-portrait-v1";
export function characterPortraitPrompt(input: { name: string; appearance: PortraitAppearance; genre: string; tone: string }): string;
export function hasPortraitAppearance(person: CastCharacter): boolean;
// POST /cast/:characterId/photo/generate  { expectedAssetId, idempotencyKey }  → image job
// image_jobs: target_type gains 'character_portrait' (campaign_id, character_id) and 'world_character_portrait' (world_id, character_key)
```

**Decisions:**
- The prompt has the fixed template, the world version's genre and tone, and the appearance fields. It falls back to `Other visual details` when the structured fields are empty (D51). It has no campaign `artStyle` (D18), no story text and no game data. It goes through `insertImageJob`'s fiction-only check.
- Provider: the campaign's image profile, or else the owner's default image profile. It does not depend on the campaign's illustration switch. Without a provider, Generate is unavailable, and the text says where to set one. Upload and library still work.
- Aspect ratio 1:1. Retries of a manual job follow the existing image job rules.
- On success, the job links the photo only if the character still has the photo that was current when the job started, and the character still exists. Otherwise the picture stays in the history list with `Use this photo`. It must not replace a photo the player has just uploaded.
- **Publication.** It is written for turns and covers, so portraits need their own branch:
  - Store the asset's generation context with the target `other`. That table and the archive contract allow only four targets. A new value would fail after the provider was paid, and would make new archives unreadable to older installations.
  - Skip the `turn_illustration` row in `asset_references`.
  - Use the title `Portrait of {name}`, with automatic reuse off. Otherwise a library-only campaign could show the portrait in a story turn.
- **Portraits block neither play, transfer nor deletion.** Transfer counts `recoverable` image jobs, and campaign and world deletion count active ones. Leave portrait targets out of all three counts. Deletion cancels them. System Archive import is the exception: `activeWorkCounts` in `system-archive-import-repository.ts` counts every image job at the destination. Keep that, because an import replaces the owner's data and must not race a worker. Say in the runbook that an import waits for portraits as it does for other pictures.
- A portrait job never appears as a turn illustration or a cover. Check the queries that take "the latest image job" of a campaign or a world. The cover query today has no target filter and would pick up a world portrait. Fix it with a test.

- [x] **Step 1: Write the failing tests** for each rule, plus `a portrait passes through real publication and a System Archive round trip`; `a library-only campaign never matches a portrait or an upload`; `a queued or recoverable portrait does not stop transfer or deletion`; `a failed portrait leaves the story and other illustration jobs alone` and `a portrait job never blocks a replacement or a rewind of the latest turn`. **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run, plus the `illustration-repository`, `illustration-routes` and `illustration-accuracy` integration files.** **Step 5: Commit.** `feat(illustrations): generate character portraits`

### Task 16: World photos

**Files:**
- Modify: `packages/database/src/world-repository.ts` (`withoutPlayableCharacterPhotos`, `preservePlayableCharacterStoredFields` and promotion), `packages/contracts/src/world-library.ts`, `services/api/src/character-photo-routes.ts`, `packages/database/src/campaign-cast-repository.ts` (seeding and promotion)
- Test: `tests/integration/world-character-photos.integration.test.ts`

**Interfaces:** `POST /worlds/:worldId/characters/:characterId/photo/upload`, `…/generate`, and `PUT`/`DELETE …/photo`, each with the draft revision the editor holds.

**Decisions:**
- The photo is part of the draft: `photoAssetId` on the roster entry, plus a `world_version_asset` binding in the draft's asset list. Publishing copies both, so the version is frozen (D23). Today a new `photoAssetId` is dropped, and a changed or cleared one is refused with `PhotoChangeUnsupportedError`. Replace both rules: accept a new or changed id only when the binding is valid, and accept an explicit null as removal.
- An older client that saves the draft without the field keeps the stored photo. This already works, so keep its test.
- **Seeding copies the link** into `campaign_cast_character_photos` for Starting Cast, first appearance, *Add from world* and the Starting Character at campaign creation. Source is `library`, because the asset is linked, not made in the campaign. A later world version does not change it. The campaign can replace or clear it (D6).
- Existing campaigns get no photos by migration. Their world versions have none.
- A world portrait uses the draft's genre and tone.
- Promotion of a campaign character to a world draft copies the photo link and adds the binding.

- [x] **Step 1: Write the failing tests** for each rule, plus `deleting the world draft entry drops the binding` and `an asset used by a published version cannot be deleted from the library` (or state what the asset rules do today). **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run, plus `world-library` and `world-campaign-repository` integration.** **Step 5: Commit.** `feat(worlds): give roster characters a photo`

### Task 17: Auto photo

**Files:**
- Create: `packages/database/src/campaign-cast-auto-photo-repository.ts`, a migration for `campaign_cast_auto_photos`
- Modify: the places that publish appearance values, `services/runtime/src/illustration-image-job-adapter.ts` (claim and submission), `packages/application/src/system-archives/portability-registry.ts` (not portable)
- Test: `tests/integration/cast-auto-photo.integration.test.ts`

**Decisions:**
- The trigger is the first appearance value, from the story or an accepted edit (D45), when the checkbox is on, there is no photo, and no automatic portrait was ever dispatched.
- **The limit is a row of its own,** one per campaign and character, in `campaign_cast_auto_photos` with `image_job_id` (no foreign key), `dispatched_at` and `outcome`. `image_jobs` cannot hold the limit. Deleting a provider profile deletes its image jobs, and an expired lease is claimed again whatever `max_attempts` says.
- The worker writes `dispatched_at` in its own transaction before the provider call. When it claims an automatic job that has `dispatched_at` and no `remote_job_id`, it ends the job as `failed` with `outcome_unknown` and makes no call. A job with a remote id keeps polling, because polling starts no new picture.
- An automatic job makes one submission. Every failure ends as `failed`, never `recoverable`.
- **The retry route refuses automatic portraits** and points to **Generate**. `retryImageJob` accepts `failed` jobs and clears `remote_job_id`, so a retry would end as `outcome_unknown` again. Never clear `dispatched_at` to make it work. That would remove the limit.
- The campaign's *new characters* setting turns the checkbox on for Discovered and Added Characters, under Ruling 6's limits. A character created by a history scan, or by answering a review item from one, does not get the checkbox. A world character brings its own photo.
- Manual Generate with no appearance warns, then allows: `No appearance is recorded. The picture will be a guess.`
- A missing provider starts nothing, writes no row and uses up nothing. The trigger can run later. A failed call uses it up, and the page offers Generate.
- `automaticCalls.photo` counts rows with `dispatched_at`. The image job's `submitted_at` is not enough, because providers that answer at once never set it.

- [x] **Step 1: Write the failing tests,** with the same set as Task 9 for photos, plus `the retry route refuses an automatic portrait and changes nothing`, `a crash after dispatch makes no second picture` and `deleting and recreating the provider profile makes no second picture`. **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run.** **Step 5: Commit.** `feat(cast): generate one photo automatically when asked to`

### Task 18: Photo screens, portability and the final gate

**Files:**
- Create: `apps/web/src/character-editor/photo-control.ts`
- Modify: the character page, cards and selector models in `packages/client-core/src/characters/`, Phase 8's selector read (adds `photoAssetId`), both Characters panels, the Nexus and web-next world editors, the settings sections
- Test: `tests/unit/character-photo-control.test.ts`, `tests/e2e/character-photos.e2e.test.ts`, `tests/e2e/web-next-character-photos.e2e.test.ts`, `tests/integration/campaign-cast-photos.integration.test.ts`, `tests/integration/world-character-photos.integration.test.ts`

**Decisions:**
- **One control, four hosts** (campaign page and world editor, in both clients): picture or initials, **Upload**, **Choose from library**, **Generate**, **Remove**, and earlier photos. The library picker is the one the clients use for illustrations and covers.
- The picture's text alternative is `Reference photo of {name}`. Next to a visible name, as in cards and the selector, it is decorative. The file input has a label and works with the keyboard. Progress and errors use the live region.
- A picture that fails to load shows initials.
- Cards and the selector use thumbnails with fixed sizes, so a list does not move while loading.
- Illustrations do not use the photo (D12).
- **Portability (D48).** Photos already have readers in archives, branches and transfers, with no real data so far. Add tests with photos that came through the real writers: uploaded, generated, linked from the library, and inherited from a world. World `photoAssetId` is still removed from Campaign Archives (R0 ruling R7). The campaign's own link carries the picture.

- [x] **Step 1: Write the failing tests.** Browser, in each client: upload, replace, undo through history, remove; choose from library; Generate unavailable without a provider; the photo appears in the card and in the selector. One phone-width case for the control, in each client. One world editor case in each client.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement, Nexus then web-next.**
- [x] **Step 4: Portability tests,** including two users, then the Campaign Archive, System Archive, branch and transfer integration files.
- [x] **Step 5: Documentation.** The runbook boundary (an older build holds portrait jobs; it reads the photos), storage and backup size, body limits, the user guide, and the status of both specs.
- [x] **Step 6: Full gate:** `pnpm check`, unit, integration, `pnpm test:e2e`, `pnpm test:e2e:story-only` if it exists, docs build, bundle budget, and the images from the `package` job. Drive both clients against a real server at 390 and 1366 pixels, and at 200% zoom.
- [x] **Step 7: Commit.** `feat(web): reference photos for every character`. Review, then ask the user before pushing.

**As built (10d):**

- **Uploads are stored at no more than 2,048 pixels on a side,** and encoded again without metadata. The upload routes count as *generation* in `request-admission.ts`, because the import limit is only four requests a minute.
- **A finished world portrait is applied by the open editor,** because a draft changes only at a revision that the editor holds. If the editor is closed, the picture waits under **Earlier photos**. The server keeps the list of pictures in the draft. `world_character_photo_history` (migration `0152`) remembers each photo that a draft change replaced or removed.
- **A new world character gets a photo after the draft is saved once.** A draft save waits for a photo change that is on its way.
- **The asset library has no deletion,** only archiving. A picture in a published version therefore stays.
- **An automatic portrait is an ordinary portrait job with an empty request key.** Its row in `campaign_cast_auto_photos` (migration `0151`) prevents a second call. A cancelled automatic job is not shown on the page.
- **A System Archive import waits for portraits,** as for every unfinished image job.
- **The photo control is one module for both clients and for campaigns and worlds:** `apps/web/src/character-editor/photo-control.ts`. The library picker is the image library that Nexus already has.
- **The D16 test** is `tests/unit/storyteller-game-data-exclusion.test.ts`. The file that Task 14 names does not exist.
- **No body limit was found** in the Compose or Swarm files. The runbook says what a reverse proxy needs.
- **An existing problem that portraits make more common:** a campaign with a published generated picture cannot be deleted, because `image_job_asset_publications` refuses every deletion. It is not changed here. Migration `0153_image_job_publication_deletion` fixed it afterwards.

---

## Carry forward

- **Separate plan (D-R28, D12):** recurring characters' appearance in illustrations, and illustrations guided by the reference photo.
- **Not in this phase (tracking design §12):** in-band cast updates, per-character stats, an editable portrait style, relationships, attitude and affiliation fields, who knows what, and a spending cap.
- **One release after 10c:** remove `/draft-preview`.
