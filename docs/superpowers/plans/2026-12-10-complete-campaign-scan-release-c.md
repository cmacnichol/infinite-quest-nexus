# Complete Campaign Scan, Release C: Clear Tracking Data Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One confirmed action returns a campaign to "character tracking has not started". Characters and every user decision stay. A scan started afterwards does not ask the user again about passages they already answered.

**Architecture:**
- A pure classifier in `packages/domain` decides, for each stored cast event, which commands tracking wrote automatically. The clear operation and its tests both use it.
- The clear operation in `packages/database` runs in one transaction under the campaign lock: it stops scans, removes operational tracking records, rewrites the cast event journal with the classifier, and rebuilds the projection. It follows the pattern `applyCastBoundaryChange` uses for a rewind.
- Publication gains an **answered passage** check, so a kept confirmed match, an undone match or an accepted detail is recognised when a new job reads the same place in a turn.
- No migration, no new persisted shape and no archive format change. Clear only removes journal entries; what stays is already readable by every current reader.

**Tech Stack:** TypeScript ESM, Zod v4 contracts, PostgreSQL, Fastify routes, Vitest unit and integration suites.

**Parent plan:** [Complete Campaign Scan](2026-12-10-complete-campaign-scan.md), Release C. **Needs:** [Release B](2026-12-10-complete-campaign-scan-release-b.md) merged, for `cancelCastScansWithClient` staying exported and for scans that can run over a whole story afterwards.

## What the code gives us

- **Every cast event has an idempotency key whose prefix names its writer** in the campaign where it was written:
  | Prefix | Writer | File |
  | --- | --- | --- |
  | `discovery:<jobId>:<chunk>:<localKey>:identity`, `:observations`, `:seed` | Tracking publication | `campaign-cast-discovery-publication.ts` |
  | `candidate:<id>:<hash>:create`, `:evidence`, `:seed` | An answer in **Needs attention** | `campaign-cast-candidate-repository.ts` |
  | `detail:<id>:<hash>` | A detail accepted or confirmed in review | same file |
  | `lexical:<turnId>:…` | Provider-free character text references | `campaign-cast-mentions.ts` |
  | `scene-pin:…`, `starting-profile:…`, and request keys | Other user or system writes | various |
- **A branch or transfer rewrites every key to `copy:<eventId>` and an import to `import:<eventId>`** (`copyCampaignCast`, `campaign-cast-portability.ts`). In such a campaign the prefix says nothing about events from before the copy.
- **A confirmed match** writes an Attachment and a `learn_alias` command in one event. **An Automatic match** writes an Attachment with no `learn_alias`. **An undo** is a later event with a `detach` command that names the attachment's event id.
- **A lexical mention** is a `mention` command with `kindOfMention: "lexical"` and a `sourceRange`.
- **`rebuildCastWithClient`** rebuilds characters, observations and profiles from the journal. The rewind path edits events and then calls it.
- **`recordAcceptedTurnCastMentions(client, scope, turnId, onError)`** records the text references of one turn.

## Rulings made while planning

1. **Events are classified by key prefix where the prefix is known, and by content where it was rewritten.**
   - *Native keys:* `discovery:` events are tracking data. `candidate:`, `detail:` and every other prefix are user or system decisions and are kept whole. `lexical:` events are removed and rebuilt.
   - *`copy:` and `import:` keys:* an event is tracking data when it has no `learn_alias`, `detach`, `override`, `clear_override`, `merge`, `unmerge`, `remove`, `restore`, `pin`, `ignore`, `identity`, `edit_authored_profile`, `set_starting_profile`, `set_point_of_view_eligible`, `forget_alias`, `retract_observation` or `restore_observation` command, and every command it does have is `create`, `seed_profile`, `set_automation`, `mention` or `observe` with turn evidence. Lexical mentions are recognised by `kindOfMention`.
   - **Limit, accepted:** in a campaign that was branched, transferred or imported, a detail the user accepted **before the copy**, and a review answer from before the copy that taught no alias, look like tracking data and are removed. Answers made after the copy have native keys and are kept. The Clear dialog says this when the campaign has any `copy:` or `import:` event.
2. **From a tracking event, Clear removes `mention` and `observe` commands and the event's Attachment. It keeps `create`, `seed_profile` and `set_automation`.** A character therefore survives with its name, aliases, origin and seed profile (user decision 6 of the parent plan). An event left with no command is deleted.
3. **An Automatic match that was undone is kept whole, with its undo** (parent ruling 9). Its Observations are already out of the projection.
4. **A `retract_observation` or `restore_observation` that names a removed Observation is removed with it.** It has nothing left to act on.
5. **Pending review candidates are cancelled, not deleted, and are detached from their job.** `campaign_cast_review_decisions.candidate_id` is NOT NULL, and dismissals must survive (user decision 5). Resolved candidates stay as they are.
6. **Discovery jobs, receipts and retries of the campaign are deleted** (parent ruling 1). Usage rows in `prepared_text_physical_attempts` stay.
7. **The timeline revision is not raised.** Deleting the jobs is what stops a late publication: `lockLiveClaim` finds no row. The cast revision is raised by one, so every open client must reread before its next write.
8. **Clear is refused while a generation is queued, active or recoverable**, with `cast_generation_active`, like other cast writes.
9. **Clear needs cast editing. It does not need discovery or the scan gate.** A user must be able to clear with tracking turned off.
10. **Automatic Flesh out results, photos, scene pins and the campaign's settings are not touched.**
11. **The answered-passage check runs for every publication**, not only after a Clear. It is cheap, and it also fixes a repeat scan of a turn whose match was undone.

## Global Constraints

- **Kept through Clear:** every character; names and aliases; seed profiles; authored-profile edits; overrides and State Edits; merges and their undos; Remove and Restore; Pin and Ignore; point-of-view eligibility and each turn's Point-of-View Character; Learned aliases; confirmed matches; accepted and confirmed details; undone Automatic matches; dismissals; Non-character rules; photos; Flesh out results.
- **Removed by Clear:** Observations and mentions that tracking published; Automatic matches nobody undid; pending review items; scans; discovery jobs with their checkpoints, receipts and retry receipts; coverage (`coverage_start_turn`).
- **Rebuilt by Clear:** character text references (**Last mentioned**).
- **The Starting Character** follows the same rules. Its situation Observations from tracking are removed; its State Edits stay.
- **One transaction.** A failure leaves the campaign exactly as it was.
- **Idempotent.** A repeated request with the same key returns the first result; the same key with other contents is `cast_idempotency_conflict`.
- **Archives.** The journal after Clear must export and import with the current readers, and must still rewind, branch and transfer.
- **Commands:** as in the Release A plan.

## Review Focus

1. **A worker holds a lease when Clear runs.** Its publish finds no job and writes nothing; its reply is not checkpointed.
2. **A character merged from two discovered characters.** Both creates and the merge stay; the merged character keeps its name and loses only tracked facts.
3. **An Observation the user retracted.** The Observation and the retraction both go; nothing dangles.
4. **An Automatic match the user undid.** After Clear and a re-scan with the same provider output, the passage goes to review and the character it was undone from is not a target.
5. **A confirmed match that taught a Learned alias.** After Clear and a re-scan, there is one mention of that passage, not two, and no review item.
6. **A confirmed match that taught nothing** (a pronoun). After Clear and a re-scan, no review item returns.
7. **An accepted detail.** After Clear and a re-scan, the fact is recorded once.
8. **A branched campaign.** Events from before the branch are classified by content; the dialog shows the notice.
9. **Rewind after Clear**, and **Clear after a rewind**. Both leave a journal that rebuilds.
10. **A campaign with 2,000 turns and 50,000 events.** Clear finishes within the request timeout, or the plan's Task 3 moves the text-reference rebuild to a background step.

## File structure

| File | Responsibility |
| --- | --- |
| Create `packages/domain/src/campaign-cast-tracking-clear.ts` | Pure classifier: what Clear removes from one event |
| Create `packages/database/src/campaign-cast-tracking-clear.ts` | The clear transaction |
| Create `packages/domain/src/campaign-cast-answered-passages.ts` | Pure range comparison for answered passages |
| Modify `packages/database/src/campaign-cast-discovery-publication.ts` | Use the answered-passage check |
| Modify `packages/contracts/src/campaign-cast.ts` | Clear request, preview and result shapes |
| Modify `packages/application/src/campaign-cast/use-cases.ts`, `ports.ts` | `previewClearTracking`, `clearTracking` |
| Modify `services/api/src/campaign-cast-routes.ts`, `services/runtime/src/campaign-cast-composition.ts` | Routes and wiring |
| Modify `packages/client-web/src/campaign-cast-api.ts` | Client calls |
| Modify `docs/runbooks/campaign-cast.md` | Operations |

---

### Task 1: Classify one event

**Files:**
- Create: `packages/domain/src/campaign-cast-tracking-clear.ts`
- Test: create `tests/unit/campaign-cast-tracking-clear.test.ts`

**Interfaces:**

```ts
import type { CastStoredCommand, CastAttachment } from "@infinite-quest/contracts";
export type ClearableEvent = Readonly<{
  id: string; idempotencyKey: string;
  commands: readonly CastStoredCommand[];      // as stored: { command, characterId?, observationId? }
  attachment: CastAttachment | null;
}>;
export type EventClearDecision =
  | { action: "keep" }
  | { action: "delete"; removedObservationIds: string[] }
  | { action: "rewrite"; commands: CastStoredCommand[]; removedObservationIds: string[] };   // the Attachment is dropped
/** `undoneEventIds`: events named by a kept `detach` command. */
export function classifyEventForClear(event: ClearableEvent, undoneEventIds: ReadonlySet<string>): EventClearDecision;
/** Second pass: decisions that named an Observation which the first pass removed. */
export function dropDanglingObservationDecisions(event: ClearableEvent, removedObservationIds: ReadonlySet<string>): EventClearDecision;
export function isCopiedEventKey(key: string): boolean;   // copy: or import:
```

Use the stored-command type name the contracts file already exports for `castStoredCommandSchema`.

- [ ] **Step 1: Write the failing tests.** One fixture builder, `event(key, commands, attachment?)`.

```ts
const mention = cmd({ kind: "mention", characterId: A, evidence: turn(3) });
const lexical = cmd({ kind: "mention", characterId: A, kindOfMention: "lexical", evidence: turn(3), sourceRange: range(3) });
const observe = cmd({ kind: "observe", characterId: A, field: "state.location", value: "the docks", mode: "fact", evidence: turn(3) }, { observationId: O1 });
const create = cmd({ kind: "create", name: "Aldous Vane", aliases: [], origin: { kind: "discovered" }, evidence: turn(3) }, { characterId: A });

it("removes facts and keeps the character of a publication event", () => {
  expect(classifyEventForClear(event("discovery:j:0:k:identity", [create]), none)).toEqual({ action: "keep" });
  expect(classifyEventForClear(event("discovery:j:0:k:observations", [mention, observe]), none))
    .toEqual({ action: "delete", removedObservationIds: [O1] });
});
it("keeps the automation setting written with the facts", () => {
  const auto = cmd({ kind: "set_automation", characterId: A, autoFleshOut: true });
  expect(classifyEventForClear(event("discovery:j:0:k:observations", [mention, observe, auto]), none))
    .toEqual({ action: "rewrite", commands: [auto], removedObservationIds: [O1] });
});
it("removes an Automatic match with its Attachment", () =>
  expect(classifyEventForClear(event("discovery:j:0:k:observations", [mention], attachment(E1)), none).action).toBe("delete"));
it("keeps an Automatic match that was undone", () =>
  expect(classifyEventForClear(event("discovery:j:0:k:observations", [mention], attachment(E1), E1), new Set([E1]))).toEqual({ action: "keep" }));
it("keeps a seed and drops its evidence", () => {
  const seed = cmd({ kind: "seed_profile", characterId: A, entityId: "w1" /* … */ });
  expect(classifyEventForClear(event("discovery:j:0:k:seed", [create, seed, mention], attachment(E2)), none))
    .toEqual({ action: "rewrite", commands: [create, seed], removedObservationIds: [] });
});
it.each(["candidate:c:h:evidence", "candidate:c:h:create", "detail:c:h", "starting-profile:4", "user-request-key"])(
  "keeps a user event %s whole", key => expect(classifyEventForClear(event(key, [mention, observe]), none)).toEqual({ action: "keep" }));
it("deletes lexical mentions", () =>
  expect(classifyEventForClear(event("lexical:t:0:0:0", [lexical, lexical]), none).action).toBe("delete"));

describe("copied events", () => {
  it("removes facts when nothing marks a user decision", () =>
    expect(classifyEventForClear(event("copy:e1", [mention, observe]), none).action).toBe("delete"));
  it("keeps a confirmed match", () =>
    expect(classifyEventForClear(event("import:e1", [mention, cmd({ kind: "learn_alias", characterId: A, alias: "Vane" /* … */ })], attachment(E3)), none)).toEqual({ action: "keep" }));
  it.each(["override", "merge", "remove", "pin", "ignore", "detach", "edit_authored_profile", "set_starting_profile", "forget_alias", "set_point_of_view_eligible", "retract_observation"])(
    "keeps an event with a %s command", kind => expect(classifyEventForClear(event("copy:e1", [mention, cmd(minimal(kind))]), none)).toEqual({ action: "keep" }));
  it("keeps a character created by the user", () =>
    expect(classifyEventForClear(event("copy:e1", [cmd({ kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } })]), none)).toEqual({ action: "keep" }));
  it("deletes copied lexical mentions", () =>
    expect(classifyEventForClear(event("copy:e1", [lexical]), none).action).toBe("delete"));
});
it("drops a retraction of a removed Observation", () => {
  const retract = cmd({ kind: "retract_observation", characterId: A, observationId: O1 });
  expect(dropDanglingObservationDecisions(event("user-key", [retract]), new Set([O1]))).toEqual({ action: "delete", removedObservationIds: [] });
  expect(dropDanglingObservationDecisions(event("user-key", [retract]), new Set([O2]))).toEqual({ action: "keep" });
});
```

- [ ] **Step 2: Run** `pnpm vitest run tests/unit/campaign-cast-tracking-clear.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the module from rulings 1 to 4. Keep the two command-kind lists (`removable`, `marksUserDecision`) as exported constants, and add a compile-time check that together with `create`, `seed_profile` and `set_automation` they cover every `kind` of `castCommandSchema`, so a new command kind fails the build until someone classifies it.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(domain): classify cast events for clearing tracking data`

---

### Task 2: Answered passages

**Files:**
- Create: `packages/domain/src/campaign-cast-answered-passages.ts`
- Modify: `packages/database/src/campaign-cast-discovery-publication.ts` (`applyValidatedCastDiscovery`)
- Test: create `tests/unit/campaign-cast-answered-passages.test.ts`; extend `tests/integration/campaign-cast-discovery.integration.test.ts` and `tests/integration/cast-review-answers.integration.test.ts`

**Interfaces:**

```ts
export type AnsweredPassage = Readonly<{ eventId: string; characterId: string; kind: "confirmed" | "undone"; sourceRanges: readonly CastSourceRange[] }>;
export type PassageAnswer = { kind: "confirmed"; characterId: string } | { kind: "undone"; characterIds: string[] } | null;
/** Uses `castRangesOverlap`. A confirmed answer wins over an undone one for the same ranges. */
export function answerForPassage(ranges: readonly CastSourceRange[] | null, answered: readonly AnsweredPassage[]): PassageAnswer;
```

**Rules in publication:**
- Before the candidate loop, read the campaign's events that have an Attachment whose ranges cite `claim.source.turnId` at `claim.source.narrationRevision`. An event with a `learn_alias` command is `confirmed`. An event named by a later `detach` is `undone`. Other attachments are live Automatic matches and are not answered passages. Follow a merged character to its merge target.
- For each candidate, `ranges = castCitationRanges(fullSource, candidate.identityEvidence)` (already computed as `sourceRanges`).
  - **`confirmed`:** treat the candidate as resolved to that character, whatever the validator decided, including when it sits in `unresolved`. Write no `mention`, no Attachment and no review candidate for the identity. Run its eligible Observations through the existing split and apply them, minus duplicates (below). Count it as accepted.
  - **`undone`:** if the candidate would attach automatically to one of those characters, move it to `unresolved` with the existing reason `detached_attachment`, so the review read excludes that character as a target the way it does today. Otherwise leave it alone.
- **Duplicates.** Before `applyCastBatchWithClient` for `:observations`, drop an `observe` command when the character already holds a live Observation with the same `field`, the same `value` and turn evidence for the same `turnId` and `narrationRevision`. Read those once per character from `campaign_cast_observations`.
- A removed character keeps its existing behaviour: held, no review item.

- [ ] **Step 1: Write the failing unit tests**

```ts
it("finds a confirmed answer by overlap", () =>
  expect(answerForPassage([range(p1, 10, 20)], [{ eventId: E, characterId: A, kind: "confirmed", sourceRanges: [range(p1, 12, 30)] }]))
    .toEqual({ kind: "confirmed", characterId: A }));
it("ignores another paragraph, turn or narration revision", () => { /* three cases → null */ });
it("returns every character an overlapping match was undone from", () => { /* two undone → characterIds [A, B] */ });
it("prefers confirmed over undone", () => { /* → confirmed */ });
it("returns null without ranges", () => expect(answerForPassage(null, answered)).toBeNull());
```

- [ ] **Step 2: Write the failing integration tests.** Each publishes a turn, makes a decision, deletes that turn's discovery job and its candidates directly (standing in for Clear), and publishes the same output again through a new job.
  - Confirmed match with a Learned alias: the character has one mention for the passage and there is no pending candidate.
  - Confirmed match of a pronoun (no alias taught): no pending candidate.
  - Undone Automatic match: a pending candidate with reason `detached_attachment`; the character has no new Attachment.
  - Accepted detail: one live Observation for that field, value and turn.
  - A different quote in the same sentence that overlaps: treated as answered.
  - A quote from another sentence: not answered; goes to review (the documented limit).
- [ ] **Step 3: Run.** Expected: FAIL.
- [ ] **Step 4: Implement** the module and the publication changes.
- [ ] **Step 5: Run** the unit file and the whole discovery, review-answers and fact-policy integration files. Expected: PASS, with no change to existing expectations.
- [ ] **Step 6: Commit** `feat(cast): publication recognises passages the user already answered`

---

### Task 3: The clear operation

**Files:**
- Create: `packages/database/src/campaign-cast-tracking-clear.ts`
- Modify: `packages/contracts/src/campaign-cast.ts`
- Test: create `tests/integration/campaign-cast-tracking-clear.integration.test.ts`

**Interfaces:**

```ts
// contracts
export const castTrackingClearRequestSchema = z.object({ ...castWriteBase }).strict();   // expectedCastRevision, expectedBoundary, idempotencyKey
export const castTrackingClearPreviewSchema = z.object({
  revision: z.number().int().nonnegative(), boundary: castBoundarySchema,
  removes: z.object({ observations: count, automaticMatches: count, pendingReviewItems: count, trackedTurns: count, activeScan: z.boolean() }).strict(),
  keeps: z.object({ characters: count, confirmedMatches: count, undoneMatches: count, dismissals: count, nonCharacterRules: count }).strict(),
  copiedHistory: z.boolean()          // the campaign has copy: or import: events (ruling 1)
}).strict();
export const castTrackingClearResultSchema = castTrackingClearPreviewSchema.extend({ clearedAt: apiTimestampSchema }).strict();

// database
export async function previewCastTrackingClear(client: DatabaseClient, scope: CastScope): Promise<CastTrackingClearPreview>;
export async function clearCastTracking(client: DatabaseClient, scope: CastScope, request: CastTrackingClearRequest): Promise<CastTrackingClearResult>;
```

**Steps of `clearCastTracking`, in this order, in the caller's transaction:**
1. `SELECT id FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE`. Missing: `cast_not_found`.
2. Replay: look for a stored receipt with this idempotency key (step 12). Same request hash: return it. Different: `cast_idempotency_conflict`.
3. Refuse with `cast_generation_active` when a generation job of the campaign is in `queued`, `replacement_queued`, `assessing`, `generating`, `validating`, `committing` or `recoverable`.
4. Check `expectedCastRevision` and `expectedBoundary` against `initializeCastWithClient`. Stale: `cast_revision_conflict`.
5. Compute the preview counts (they are the result).
6. `cancelCastScansWithClient(client, scope)`.
7. `UPDATE campaign_cast_discovery_candidates SET status='cancelled' WHERE … AND status='pending'`, then `SET job_id=NULL` for every candidate of the campaign. Confirm the foreign key from candidates to jobs first; if it is `ON DELETE CASCADE`, this order is what keeps the rows.
8. Delete the campaign's rows from `campaign_cast_discovery_receipts`, `campaign_cast_discovery_retries`, then `campaign_cast_discovery_jobs`.
9. Journal, first pass: read every event in sequence order. Collect `undoneEventIds` from `detach` commands. Apply `classifyEventForClear`: update `payload` (and set `attachment=NULL`, strip `receipt.result`) for `rewrite`, delete for `delete`. Collect removed Observation ids.
10. Journal, second pass: apply `dropDanglingObservationDecisions` to the events that remain.
11. `UPDATE campaign_cast_state SET coverage_start_turn=NULL, revision=revision+1`. `rebuildCastWithClient`. `cancelFleshOutOfMissingCharacters` is not needed: no character leaves.
12. Rebuild text references: for each accepted turn up to the boundary, in turn order, call `recordAcceptedTurnCastMentions`. Only when the campaign's Character tracking level records them (`campaignCharacterTracking` in `campaign-cast-mentions.ts`).
13. Store the receipt and return the result. Use a small table-free store: an event in the journal would be wrong (Clear is not authority). Put the receipt in `campaign_cast_state` as a nullable jsonb column **only if** a migration is acceptable; otherwise key the replay on "coverage is NULL, no job exists and the revision equals the stored one". Decide in Step 1 below and record the choice here.

- [ ] **Step 1: Decide the receipt store.** Read how `campaign_cast_promotion_receipts` and `campaign_cast_discovery_retries` store receipts. Prefer one new nullable column `campaign_cast_state.last_tracking_clear jsonb` (`{ idempotencyKey, requestHash, result }`) with a small migration, classified as operational. Update this plan's first paragraph ("No migration") if you add it.
- [ ] **Step 2: Write the failing integration tests.** Build one campaign fixture with: two discovered characters, one merged into the other; one Automatic match live and one undone; one confirmed match with a Learned alias; one accepted detail; one override; one retracted Observation; one dismissal; one Non-character rule; a photo; a turn led by a Supporting Character; a running scan; a job with a checkpoint.
  - After Clear: the list of kept things in *Global Constraints* is unchanged, item by item.
  - After Clear: no Observation published by tracking remains; `coverageStartTurn` is null; discovery status is `not_enrolled`; no pending review item; the scan is `cancelled`; no discovery job exists.
  - **Last mentioned** is still populated.
  - A worker that claimed a job before Clear: `checkpoint` and `publish` return their "no live claim" results and write nothing.
  - Replay with the same key returns the same result and changes nothing; another payload with that key conflicts.
  - Stale revision, active generation, foreign campaign: the three error codes.
  - Export as Campaign Archive, import, and compare projections: equal.
  - Branch after Clear; rewind after Clear; Clear after a rewind: each rebuilds without error.
  - A branched campaign: `copiedHistory` is true; a confirmed match from before the branch is kept; a plain tracked fact from before the branch is removed.
  - The whole operation rolls back when the text-reference rebuild throws.
- [ ] **Step 3: Run.** Expected: FAIL, module not found.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Measure.** Generate a campaign with 2,000 turns and 50,000 journal events and time Clear. If it exceeds 20 seconds, move step 12 out of the transaction into a follow-up that runs turn by turn after commit, and make **Last mentioned** tolerate being empty meanwhile. Record the measurement in the runbook.
- [ ] **Step 6: Run** the new file and the lifecycle, portability and repository integration files. Expected: PASS.
- [ ] **Step 7: Commit** `feat(cast): clear a campaign's tracking data and keep its characters`

---

### Task 4: Application, routes and client

**Files:**
- Modify: `packages/application/src/campaign-cast/ports.ts`, `use-cases.ts`
- Modify: `services/runtime/src/campaign-cast-composition.ts`, `services/api/src/campaign-cast-routes.ts`
- Modify: `packages/client-web/src/campaign-cast-api.ts`
- Test: `tests/integration/campaign-cast-api.integration.test.ts`, `tests/unit/campaign-cast-api-client.test.ts` (or the file that covers the client)

**Interfaces:**
- `GET /api/v1/campaigns/:campaignId/cast/tracking/clear-preview` returns the preview. Readable with editing off.
- `POST /api/v1/campaigns/:campaignId/cast/tracking/clear` with the request. Needs cast editing (`cast_editing_disabled` otherwise).
- Client: `tracking.clearPreview(campaignId)`, `tracking.clear(campaignId, request)`.

- [ ] **Step 1: Write the failing route tests:** 200 with a preview; 200 with a result; 409 `cast_generation_active`; 409 `cast_revision_conflict`; 409 `cast_idempotency_conflict`; 404 for another owner's campaign; 503 `cast_editing_disabled` for the POST and 200 for the GET with editing off; 422 for an unknown body field.
- [ ] **Step 2: Implement.** Add the two paths to the route's path handling, before the `ids.characterId` branches, and keep the POST below the `options.enabled` check. Wire the application methods to `withTransaction` around the two database functions.
- [ ] **Step 3: Run** the route and client tests and `pnpm check`. Expected: PASS.
- [ ] **Step 4: Commit** `feat(api): preview and clear a campaign's tracking data`

---

### Task 5: Documentation

**Files:**
- Modify: `docs/runbooks/campaign-cast.md`, `docs/player-guide/characters-and-stats.md`

- [ ] **Step 1: Runbook.** Add a section *Clear tracking data*: what is removed, kept and rebuilt; the limit for branched and imported campaigns; that saved model output is deleted and a new scan pays again; that the story sees partial character context until a scan catches up; the error codes; the measured duration; how to recover (import the Campaign Archive taken before).
- [ ] **Step 2: Runbook.** In *Characters revamp and automatic matching*, describe the answered-passage check and its limit (a quote from another sentence reaches review once more).
- [ ] **Step 3: Player guide.** One short section on clearing and scanning again. The screen itself arrives with Release D; say where it will be.
- [ ] **Step 4: Run** `pnpm --dir docs build`.
- [ ] **Step 5: Commit** `docs: clearing tracking data and answered passages`

---

## Verification before merge

- [ ] `pnpm check`, `pnpm test` and the integration suite pass.
- [ ] On a copy of a real campaign: take a Campaign Archive, run the preview, Clear, then a whole-story scan with the same provider. Compare the character list before and after: the same characters, no duplicates, and **Needs attention** holds no item the user had already answered apart from the documented limit.
- [ ] Report what was not verified.

## Known gaps left for later releases

- **No screen** (Release D): the confirmation dialog, the backup step and **Clear and scan whole story**.
- **No "rebuild from saved output".** Clear always discards paid model output.
- **A wrongly created character survives Clear.** The user removes it.
