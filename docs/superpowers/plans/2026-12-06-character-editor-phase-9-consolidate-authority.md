# Character Editor Phase 9 — One Authority for the Starting Character Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Starting Character's profile lives in the cast journal, like everyone else's. One save on a character page is one write, with one revision to check. Players see no other change.

**Architecture:**
- A new journal command, `set_starting_profile`, holds the whole profile and its revision number. It replaces `campaigns.character_profile` as the authority.
- A database view, `campaign_starting_profiles`, gives the current profile and revision. Every reader that uses the columns today moves to the view.
- For one release the columns are still written, as a copy. That copy makes rollback possible. A later release removes the copy and the old route.
- Archives keep their current format. The export writes the profile into the field that already exists, and the import puts it back into the journal.

**Tech Stack:** TypeScript ESM, Zod v4 contracts, PostgreSQL migrations and views, Fastify, Vitest unit and integration suites, Playwright, VitePress docs.

**Spec:** [character editor redesign](../specs/2026-12-02-character-editor-redesign-design.md) D-R1, §7.3, §7.4 and §9 row 9. [ADR 0047](../../architecture/0047-one-campaign-character-editor.md).

**Delivery:** three pull requests, each in its own release.

| Release | Tasks | What it does |
| --- | --- | --- |
| **9a Readers** | 1 and 2 | Parses the new command and moves every reader to the view. Writes nothing new. |
| **9b Writer** | 3 to 8 | Journal writes, the migration of existing campaigns, the new route, client saves. **Rollback boundary.** |
| **9c Cleanup** | 9 | One release after 9b: removes the old route and the columns. The edits table stays. A second boundary. |

Phase 9 starts after Phase 8 is deployed. Both change the authority that stale-job detection reads. Phase 8 includes the Chronicle retrieval repair (its Part 8.0) and the leader rule (its Task 5a). Both change `chronicle-context-repository.ts`, which Task 2 here also changes, so search for the reads again instead of relying on old line numbers.

## Rulings made while planning

The user accepted these on 2026-12-07.

1. **The command holds the whole profile, not a list of changed fields.** `seed_profile` and `edit_authored_profile` do not fit. They need a world entry and world evidence, and a Starting Character may have neither. They also leave out the name, the aliases and the goals.
   - **Cost if wrong:** journal rows are larger. A profile is at most a few kilobytes of text in normal use, and edits are rare.
2. **Profile edits survive a rewind, as they do today.** The event's effective turn is 0.
   - **Why:** today a rewind does not touch `character_profile`. Moving the storage must not start undoing a player's edits.
   - **Cost if wrong:** other characters' authored edits follow the rewind rule, so the two differ. They differ today as well.
3. **The higher revision wins.** The view compares the journal's profile revision with the column's, and takes the journal when they are equal. During 9b they are always equal.
   - **Why:** after a rollback to 9a, an edit changes only the column. When 9b returns, that edit must win. No repair script is needed.
4. **Archive formats do not change.** Exports leave `set_starting_profile` out of the cast block, because `characterProfile`, its revision and its edit history are already in the archive.
   - **Why:** almost every campaign will hold this command. A cast archive v8 would make every new archive unreadable to older installations, with no benefit to them.
   - **Cost if wrong:** one filter and one seeding step on each import path. Tests cover both.
5. **No new generation base identity.** The fingerprint and `characterProfileRevision` are computed from the view and give the same values as before. Queued jobs stay valid through the upgrade, and stale-job detection keeps working.
6. **The migration skips campaigns with an unfinished generation.** Adding an event raises the cast revision, which the V4 and V5 identities freeze. Skipped campaigns keep reading the column (Ruling 3) and move at their next profile save. 9c moves the rest.
7. **Combined saves write two events in one transaction.** A section can hold lasting fields (effective turn 0) and situation fields (effective at the current turn). One event has one effective turn.
8. **The fallback name becomes `Unnamed character`.** Today a Starting Character without a usable name reads as "Main character", a retired term (D28). Other characters already use `Unnamed character`. The text is computed when the cast is read, so no stored profile changes.
   - **Cost if wrong:** an unfinished generation of such a campaign becomes stale once. The runbook says so.

## Global Constraints

- **Migrations** take the next free number when the task starts (`0145` on 2026-12-06). Phase 8 expects to use none.
- **Every write** to the Starting Character's profile goes through `writeStartingCharacterProfile`. After 9b, no other code writes the command or the columns.
- **What each save does today stays:** it raises the revision by one, adds an edit record, deactivates cached model chains, writes the activity event and refuses during an unfinished generation.
- **Mechanics stay on the campaign.** `rpgStats`, `defaultTriggers` and `trackers` are not part of this move (D14, D15).
- **Lock first, then read.** A query that locks `campaigns` must not join the view. PostgreSQL re-reads only the locked row after a lock wait, so the joined profile could be older than the lock. Lock in one statement and read the view in the next.
- **Null stays null.** A campaign with no stored profile reads its world snapshot. No event is written until somebody edits. Legacy character text keeps working.
- **The Starting Character** still refuses remove, merge, ignore and promote, with `cast_starting_character_fixed`.
- **World versions are immutable.** The journal holds the campaign's copy. Nothing writes back to a world.
- **Rollback.** 9b can go back only to 9a. 9a can go back to the release before it. 9c can go back to 9b only by restoring the backup taken before it. No rolling deploys.

### Tests and CI

The gate is `ci-passed`. The [Phase 8 plan](2026-12-06-character-editor-phase-8-point-of-view.md#tests-and-ci) says which parts of the test redesign are on `main`, how to check, and which rules to follow in both cases.

- **This phase is mostly integration tests.** Put the migration, the view and portability into three new files, so the shards can separate them. Do not extend `system-archive-e2e.integration.test.ts`. It is one of the slowest files and has failed once for a reason nobody has found.
- **Lock tests** use two real connections, with the second one blocked on the campaign row.
- **The migration test** builds the older schema with the existing migration helpers (see `starting-character-cast-rows-migration.integration.test.ts`). It must work alone, in any shard, against its own database.
- **The browser needs two cases only:** a combined save and its Undo, once in each client. The existing character page tests prove the rest, because the route change is invisible to the player. Playwright is fully parallel, so each test makes its own campaign.
- **These stay in the pull request tier:** the migration, archive round trips, branch and transfer, ownership, stale-job detection and rollback. None of them may move to a nightly run. This phase adds no `@nightly` case.
- **Commands** are the same as in the [Phase 8 plan](2026-12-06-character-editor-phase-8-point-of-view.md#tests-and-ci).

## Review Focus

1. **A player edits the profile and rewinds.** The edit stays (Task 3).
2. **A player saves goals and clothing with a new background in one section, and another tab has changed the cast.** Nothing is saved, and the message shows what changed (Tasks 5 and 6).
3. **An operator upgrades while a story is being written.** The story commits, and the profile moves later (Task 4).
4. **An operator rolls back, a player edits, and the operator upgrades again.** The latest edit wins (Task 7).
5. **An archive made after the upgrade is imported into the previous release.** It imports with the right profile (Task 5a).
6. **A branch, a transfer to another world version, and a copy of a campaign that never edited its profile.** Each keeps today's behaviour, including the inherited snapshot (Task 5a).

## File structure

| File | Responsibility |
| --- | --- |
| Modify `packages/contracts/src/campaign-cast.ts` | The command, and the Starting Character block in the detail response. |
| Create `database/migrations/<next>_starting_profile_view.sql` (9a) | The view and its index. |
| Create `database/migrations/<next>_starting_profile_journal.sql` (9b) | Moves existing profiles. |
| Create `packages/database/src/starting-profile-repository.ts` | `readStartingProfile`, `writeStartingCharacterProfile` and the import seeding step. |
| Modify the readers listed in Task 2 | Read the view. |
| Modify `packages/database/src/{campaign-cast-portability,campaign-cast-lifecycle}.ts` | Leave the command out of archives, branches and transfers. |
| Modify `services/api/src/campaign-cast-routes.ts` | The combined save. |
| Modify `packages/client-core/src/characters/sheet-changes.ts` | One request for a section. |
| Create `tests/integration/starting-profile-{view,journal-migration,portability}.integration.test.ts` | One concern each. |

---

## Release 9a: readers

### Task 1: The command and the view

**Files:**
- Modify: `packages/contracts/src/campaign-cast.ts`, `packages/domain/src/campaign-cast-references.ts`, `packages/database/src/campaign-cast-repository.ts` (fold and command guard), `packages/database/src/campaign-cast-portability.ts`, `packages/database/src/campaign-cast-lifecycle.ts`
- Create: the view migration, `packages/database/src/starting-profile-repository.ts`
- Test: `tests/unit/campaign-cast-contract.test.ts`, `tests/unit/campaign-cast-references.test.ts`, `tests/integration/starting-profile-view.integration.test.ts`

**Interfaces:**
```ts
// castCommandSchema gains:
{ kind: "set_starting_profile", characterId: uuid, profileRevision: int >= 1,
  campaignProfile: campaignCharacterProfileSchema,            // { name, profile }
  editSource: "world_version_seed" | "manual" | "ai_organized" | <the other values the edits table allows> }
// starting-profile-repository.ts
export type StartingProfile = { stored: CampaignCharacterProfile | null; revision: number; snapshot: unknown;
  effective: ReturnType<typeof effectiveCampaignCharacter> };
export function readStartingProfile(client, scope): Promise<StartingProfile>;
```
```sql
CREATE INDEX campaign_cast_events_starting_profile_idx ON campaign_cast_events (campaign_id, sequence DESC)
  WHERE payload @> '[{"command":{"kind":"set_starting_profile"}}]';
CREATE VIEW campaign_starting_profiles AS
SELECT c.id AS campaign_id, c.owner_user_id,
       CASE WHEN j.revision >= c.character_profile_revision THEN j.profile ELSE c.character_profile END AS character_profile,
       GREATEST(COALESCE(j.revision, 0), c.character_profile_revision) AS character_profile_revision
  FROM campaigns c
  LEFT JOIN LATERAL (
    SELECT item->'command'->'campaignProfile' AS profile, (item->'command'->>'profileRevision')::integer AS revision
      FROM campaign_cast_events e CROSS JOIN LATERAL jsonb_array_elements(e.payload) item
     WHERE e.campaign_id = c.id AND e.owner_user_id = c.owner_user_id
       AND e.payload @> '[{"command":{"kind":"set_starting_profile"}}]'
       AND item->'command'->>'kind' = 'set_starting_profile'
     ORDER BY e.sequence DESC LIMIT 1) j ON true;
```

**Decisions:**
- Copy the `editSource` values from the check constraint on `campaign_character_profile_edits`. Do not shorten the list.
- The fold treats the command as a revision change on the Starting Character's row. The name, aliases and profile keep coming from `protagonistProfile`, which now takes the view's profile. Any other character id in the command is invalid.
- The portable cast schema refuses the command in every format version. An archive never carries it (Ruling 4). Exports filter it out now, in 9a, so a 9b database opened by 9a still makes valid archives. An event that holds nothing else is dropped.
- **Branch and transfer leave it out from 9a as well.** The filter in `copyCampaignCast` (`packages/database/src/campaign-cast-lifecycle.ts`) would otherwise copy it, because its effective turn is 0. After a rollback from 9b to 9a, a branch would hold revision 7 in the journal and 1 in the column, and every later edit would stay hidden. An event that holds nothing else is not copied.
- The view's columns keep the names the readers use today, so most changes are one join.
- Before creating the view, check whether the current fixture or restore tools copy views. System Archive and the portability registry list tables and columns, so register the view if they count views.

- [x] **Step 1: Write the failing tests:** `parses the command and refuses it for another character`; `an archive with the command is refused`; `an export of a campaign with the command imports cleanly`; `a branch and a transfer of a campaign with the command at revision 7 show an edit made afterwards on the column`; `the view returns the column without an event, the journal when equal, and whichever has the higher revision`; `null profile and revision 0 stay so`; `two owners never see each other's rows`; `the query plan uses the index on a campaign with 5,000 events` (assert the index name in `EXPLAIN (FORMAT JSON)` with sequential scans disabled).
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement,** with a Down migration that drops the view and the index.
- [x] **Step 4: Run the files and `pnpm check`.** **Step 5: Commit.** `feat(cast): read the Starting Character profile from the journal`

**As built:** `StartingProfile.stored` is the raw stored object, not a parsed profile, because each reader already decides what an invalid profile means. `persistBatch` refuses the command, so Task 3 must open that door for its own writer only. The portable schema refuses the command for every character. The System Archive registry names tables and columns, so the view needs no registration.

### Task 2: Move the readers

**Files (all reads of `character_profile` and `character_profile_revision`):**
- `packages/database/src`: `campaign-cast-candidate-repository.ts`, `campaign-cast-chronicle-metadata.ts`, `campaign-cast-profile-proposal-split.ts`, `campaign-cast-repository.ts`, `campaign-state-repository.ts`, `campaign-transfer-character-repository.ts`, `chronicle-context-repository.ts`, `chronicle-entity-catalog.ts`, `chronicle-generation-context.ts`, `generation-authority.ts`, `generation-execution-repository.ts`, `system-archive-export-repository.ts`, `world-repository.ts`
- `packages/database/src/campaign-archive-export-repository.ts`, which reads the columns through `SELECT c.*`. A search for `character_profile` does not find it, and after 9c it would silently return nothing.
- `services/runtime/src`: `campaign-archive-export-composition.ts`, `provider-character-organization-adapter.ts`, and the illustration adapters or Phase 8's `turn-visual-reference.ts`
- Phase 8's `point-of-view-repository.ts`, if it reads the columns
- Test: the existing suites, plus `tests/integration/starting-profile-view.integration.test.ts`

**Decisions:**
- **Authority comes from the view. Writes and locks stay on `campaigns`.** Split every query that does both, under the lock rule above. `lockCampaign` in `campaign-cast-repository.ts`, `loadChronicleEntityCatalog` and `updateCampaignCharacterProfile` are three of them.
- `generation-authority.ts` must give the same fingerprint for the same profile. JSON from the journal and from the column can differ in key order, so the fingerprint must come from the parsed and stably serialised value. Check this first. If it hashes raw JSON today, hash the same canonical form the column gives.
- **Retrieval must not change.** `loadContextCampaign` gives the retrieval catalog its profile. The Starting Character's aliases, and the old `character:<snapshot id>` in `equivalentIds`, must be the same from the view as from the column. The snapshot id comes from `character_snapshot`, which stays on `campaigns`.
- Leave the write sites alone in this release: `INSERT INTO campaigns`, the imports and the branch copy.

- [x] **Step 1: Record the baseline.** A test that captures `generation_base_identity` for the same campaign, once with the profile in the column and once with the equal profile in the journal, and expects equal `characterProfileRevision` and `characterProfileFingerprint`, plus an equal `pointOfViewProfileFingerprint` for V5. The cast revision and fingerprint of V4 and V5 do differ, because the journal has one more event. Run it and confirm that it fails.
- [x] **Step 2: Write one failing test per reader group** that puts a newer revision in the journal and expects it: prompt authority, cast projection, Organize, entity catalog, archive field, illustration reference, profile proposals, transfer preview, and the retrieval catalog (a direction with the new name finds a turn that character led). Add `a save that waited for another save's lock gets the revision conflict, not a server error`.
- [x] **Step 3: Implement.** Check every result of `rg "character_profile\b|character_profile_revision"` and of `rg "c\.\*|campaigns\.\*|campaign\.\*"` in `packages` and `services`. Allowed leftovers: writes to `campaigns`, reads from the view, `starting-profile-repository.ts`, `campaign_character_profile_edits`, and keys with the same name in prompts and token reports. Put the list in the pull request text.
- [x] **Step 4: Run** `pnpm check`, `pnpm test:unit` and `pnpm test:integration`.
- [x] **Step 5: Runbook:** 9a has no writers and can go back to the previous release. **Commit.** `refactor(cast): read every Starting Character profile through one view`. Review, then ask the user before pushing.

**As built:**
- The fingerprint already came from the parsed value through `stableStringify`, so nothing changed there.
- `lockCampaign` locks, then calls a new lock-free `readCampaign`, which the three unlocked reads share. Profile saves use `lockStartingProfile` the same way.
- `loadExecutionPayload` joins the view in a query that locks only the job row, as it joined `campaigns` before. No query that locks `campaigns` joins the view.
- `campaign-cast-context-preview.ts` selects `c.*` but uses no profile column, so it stays.
- `unswitched-retrieval.json` changed in its first query only, because that query now joins the view.
- Merged as PR 253 on 2026-12-07.

---

## Release 9b: writer

Do not release until 9a is deployed wherever 9b will go. The user asked to build it earlier, on 2026-12-07.

### Task 3: One writer

**Files:**
- Modify: `packages/database/src/{starting-profile-repository,campaign-transfer-character-repository,world-repository,campaign-state-repository,campaign-cast-repository}.ts`
- Test: `tests/integration/campaign-transfer-character-repository.integration.test.ts`, `tests/integration/world-campaign-repository.integration.test.ts`

**Interfaces:**
```ts
/** The only writer. Caller holds the campaign lock. Appends the command, updates the copy, records the edit. */
export function writeStartingCharacterProfile(client, scope, next: CampaignCharacterProfile, editSource, organizerProtocolVersion?): Promise<{ profileRevision: number; castRevision: number }>;
/** Puts an imported or migrated column profile into the journal at its existing revision. Does nothing when the journal is current. */
export function adoptStartingProfile(client, scope): Promise<void>;
```

**Decisions:**
- The event has effective turn 0, the current timeline revision, and the key `starting-profile:{profileRevision}`. The normal batch writer insists on the current turn, so add one internal path for this command. Do not loosen the public check.
- **Only the stored effective turn is 0.** `persistBatch` also projects the cast at the batch's turn and rewrites the cached profiles from it. For this command, the projection, the cache and the receipt use the active turn. Otherwise one profile save would replace the cache with the cast as it was at turn 0.
- The new revision is the view's revision plus one, not the column's.
- Campaign creation writes the seed as revision 1 through this function, in place of its own two inserts.
- Accepting a Profile Edit Proposal for the Starting Character already calls this function. Keep it so.
- Each write refreshes the cast projection and the Chronicle name metadata, as a cast edit does. Today a profile save does not. Check whether the renamed character is found by its new name in retrieval, and keep the current result if a test already fixes it. Run Phase 8's `point-of-view-retrieval` and `chronicle-generation-recall` integration files before and after.

- [x] **Step 1: Write the failing tests:** `a save appends one event and updates the copy to the same value and revision`; `an edit made at turn 5 survives a rewind to turn 2`; `later Observations and characters are still in the cached cast after a profile save`; `creation seeds revision 1`; `a campaign without a stored profile has no event until the first edit`; `a save during an unfinished generation is refused`; `two saves with the same expected revision: one wins`; `a rejected save leaves the journal, the copy and the edits table unchanged`.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run the files, plus `campaign-cast-starting-character-rules` and `campaign-cast-repository` integration files.**
- [x] **Step 5: Commit.** `feat(cast): write the Starting Character profile to the journal`

**As built:**
- `appendStartingProfileWithClient` in `campaign-cast-repository.ts` is the one internal path. `persistBatch` refuses the command from everybody else.
- For `world_version_seed` the writer records no activity event and leaves the model chains alone, because the campaign is new.
- Every profile save now raises the cast revision. A page that saved through the old route therefore holds an old cast revision until it reads the character again.

### Task 4: Move existing campaigns

**Files:**
- Create: the journal migration
- Test: `tests/integration/starting-profile-journal-migration.integration.test.ts`

**Decisions:**
- For each campaign with a stored profile, a Starting Character cast row and no unfinished generation, insert one event and raise the cast revision by one. "Unfinished" is the status list that `updateCampaignCharacterProfile` uses.
- The event uses the column's profile and revision, the source of the latest edit record, and the key `starting-profile:{revision}`. Its receipt must satisfy `castBatchReceiptSchema`, with `revision` equal to the new cast revision and no `result`. `request_hash` is a SHA-256 in the stored format.
- The migration can run twice without adding rows.
- A profile that does not satisfy the contract must not stop the upgrade. Skip it, and raise a notice with a count. Those campaigns keep reading the column. Use only checks that SQL can make: an object with a string `name` and an object `profile`.
- Down: delete events that hold only this command. The copy has the same value, so nothing is lost. Refuse if any campaign's journal revision is higher than its column's.

- [x] **Step 1: Write the failing tests:** `moves an edited profile with its revision`; `leaves inherited and legacy-text campaigns alone`; `skips a queued and a recoverable generation, whose jobs then commit`; `running it twice adds nothing`; `a malformed profile is skipped and the migration succeeds`; `the migrated journal passes the TypeScript parser and exports`; `down then up gives the same view rows`; `the profile revision and fingerprint in the base identity are equal before and after` (the cast fields change).
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run the file and the other `*migration*` integration files.**
- [x] **Step 5: Commit.** `feat(database): move Starting Character profiles into the cast journal`

**As built:**
- `0146_starting_profile_journal`. Its check is stricter than planned: a temporary function follows the whole of `campaignCharacterProfileSchema`, with its lengths and list limits. One event that the application cannot parse would make the campaign's whole cast unreadable, so a doubtful profile stays on the row.
- "Whose jobs then commit" is tested through the base identity, cast revision included. It is equal before and after the migration, and that is what a commit compares.

### Task 5: The combined save

**Files:**
- Modify: `packages/contracts/src/{campaign-cast,client-api}.ts`, `packages/database/src/campaign-cast-repository.ts`, `packages/application/src/campaign-cast/ports.ts`, `services/runtime/src/campaign-cast-composition.ts`, `services/api/src/{campaign-cast-routes,server}.ts`, `packages/client-web/src/api-client.ts`
- Test: `tests/integration/campaign-cast-starting-character-rules.integration.test.ts`, `tests/unit/campaign-cast-api.test.ts`

**Interfaces:**
```ts
// PUT /api/v1/campaigns/:campaignId/cast/:characterId/starting-profile
editStartingProfileSchema = z.object({ ...castWriteBase, expectedProfileRevision: int >= 0,
  name, profile: characterProfileSchema, editSource: z.enum(["manual", "ai_organized"]), organizerProtocolVersion: z.string().optional(),
  situation: z.array(z.discriminatedUnion("action", [{ action: "set", field, value }, { action: "clear", field }])).max(5).optional() }).strict()
// the cast detail of the Starting Character gains
startingProfile: { revision, name, profile, inheritedFromSnapshot: boolean, legacyCharacterText: string }
```

**Decisions:**
- One transaction, one campaign lock: check the cast revision, the boundary and the profile revision, write the profile event, then the situation event. Any refusal leaves both unwritten.
- An unchanged profile writes no profile event. An unchanged situation writes no situation event.
- The route refuses another character with `cast_not_starting_character`. It needs cast editing. With cast editing off, clients use the old route, because the profile was always editable.
- **`GET` and `PUT /character-profile` stay for one release.** They read the view and call the one writer, and their responses do not change. `PUT` gains a `Deprecation` header. Organize keeps its own route, because it only proposes.
- `editorDestination` keeps its value in this release.

- [x] **Step 1: Write the failing tests:** `saves profile and situation together and returns one new revision`; `a stale cast revision, boundary or profile revision saves nothing`; `clearing a State Edit and changing the background in one request`; `a Supporting Character's id is refused`; `another owner gets 404`; `the old route and the new route see each other's saves`; `an older client's PUT body still works`.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run and `pnpm check`.**
- [x] **Step 5: Commit.** `feat(api): save the Starting Character in one request`

**As built:**
- Sending the same request again returns the stored result. A save without State Edits has no event under the request's own key, so it is found by `starting-profile:{N+1}` and the request hash.
- A profile that cannot be shown is left out of the detail. The client then loads it with the old route, as before.
- The stale revisions all answer `cast_revision_conflict`, so a change in the cast can refuse a save of profile fields only. Compare latest handles it.

### Task 5a: Portability

**Files:**
- Modify: `packages/database/src/{portable-import-family-repository,system-archive-import-repository,campaign-transfer-character-repository,campaign-state-repository,campaign-cast-lifecycle}.ts`
- Test: `tests/integration/starting-profile-portability.integration.test.ts`

**Decisions:**
- Every path that creates a campaign from outside calls `adoptStartingProfile` after the campaign row and its cast exist: Campaign Archive import, both portable import families, System Archive import, transfer and campaign copy.
- **`adoptStartingProfile` prepares its own ground.** It first ensures the cast state and the Starting Character row, because an archive may have no cast block and `importCampaignCast` then does nothing. In a System Archive, call it after the loop that imports the casts, which runs after all other records.
- **Branch and transfer do not copy the command.** `copyCampaignCast` has left it out since 9a, and `adoptStartingProfile` writes it at the destination's column revision. Today both paths keep the latest profile and restart its history at revision 1, with one edit record.
  - **Why:** copying revision 7 beside a column at 1 would hide every edit made after a rollback. It would also make System Archives invalid, because the preview needs an edit record for the current revision.
- **Transfer to another world version** may replace or keep the profile. Follow what it does to the column today, and write the result through the one writer.
- The importer's numbers stay: an imported profile at revision 7 stays at 7, with its edit history.

- [x] **Step 1: Write the failing tests:** for Campaign Archive and System Archive, `keeps the profile, revision and history`; for branch and transfer, `keeps the profile and restarts at revision 1 with one edit record`; `a branch of a campaign at revision 7, edited on the column only, shows that edit`; `a branched campaign survives a System Archive round trip`; `an archive without a cast block gets its profile in the journal`; `a campaign with an inherited profile stays inherited`; `an archive from 9b has cast format 7 or lower and no new command`, then parse it with a schema fixture saved from 9a; `an archive from before this phase imports into the journal`; `two imports of one archive do not share ids`.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run the file, then `campaign-archive`, `campaign-cast-portability`, `campaign-transfer`, `source-world-portability` and `system-archive` integration files.**
- [x] **Step 5: Commit.** `feat(portability): carry the Starting Character profile through the journal`

**As built:**
- `adoptStartingProfile` runs in both portable import families, the System Archive import, the branch and the transfer. `campaign-cast-lifecycle.ts` did not change.
- The 9a shape is saved as a JSON Schema in `tests/fixtures/starting-profile/`. It was generated from 9a's `portableCampaignCastSchema`, so it holds the shape and not the relationship checks. The rehearsal in Task 7 ran 9a's own importer.

### Task 6: Client saves

**Files:**
- Modify: `packages/client-core/src/characters/{sheet-changes,subject}.ts`, `apps/web/src/campaign-cast-panel.ts` and its save session, `apps/web-next/src/campaign-characters.ts`
- Test: `tests/unit/character-write-router.test.ts`, `tests/unit/character-sheet-changes.test.ts`, one case each in `tests/e2e/campaign-characters-page.e2e.test.ts` and `tests/e2e/web-next-campaign-characters-page.e2e.test.ts`

**Decisions:**
- `sectionRequests` returns one `startingProfile` request for a section that mixes lasting and situation fields. It falls back to the old profile request when cast editing is off.
- Undo of a combined save is one request with the earlier profile and the earlier situation values.
- A conflict shows the existing conflict view for the whole section. It no longer needs to explain that half was saved. Remove that message and its tests.
- The generation lock, its recheck button and the Organize flow keep their behaviour.

- [x] **Step 1: Write the failing unit tests:** `a mixed section makes one request`; `a profile-only and a situation-only section`; `Undo restores both`; `with cast editing off it uses the profile route`; `a fence mismatch keeps the typed values`. Browser: `edit background and clothing together, save, undo`.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Run them, then the two whole browser files and `nexus-protagonist-workspace`.**
- [x] **Step 5: Commit.** `feat(web): save a Starting Character section in one step`

**As built:**
- With its cast detail loaded, the Starting Character saves every section that has a profile field with the new request. A section with State Edits only stays a cast edit.
- Organize with AI still saves with the old route. A cast change during the slow AI call would otherwise refuse its result.
- The message about a half-saved section stays, because a Starting Cast Character's section can still need two requests. The Starting Character's tests for it are gone.
- The panel tells its host about each saved profile (`onProfileSaved`), because the Story page keeps its own copy.
- The existing "mixed Story save, Undo and Organize" journeys are the one browser case per client. They now expect one request.

### Task 7: Name fallback, rollback rehearsal and documentation

**Files:** `packages/database/src/campaign-cast-repository.ts`, the three runbook and ADR files below, `tests/integration/starting-profile-journal-migration.integration.test.ts`

- [x] **Step 1: Fallback name.** Failing test first: `a Starting Character whose name is not fiction reads as Unnamed character`. Then change it, and search the repository for other uses of "Main character" in code and tests. Leave migrations and old archives alone.
- [x] **Step 2: Automated rehearsal.** A test that runs 9b writes, then changes only the column at revision +1 as 9a would, then reads through 9b and expects the column's value, then saves again through 9b and expects journal and column equal.
- [ ] **Step 3: Manual rehearsal,** with the packaged images and a copy of a real database, never the original:
  1. Back up, start 9a, record the profile of three campaigns: edited, inherited, legacy text.
  2. Upgrade to 9b. Compare the three. Play one turn in each.
  3. Go back to the 9a image without running a Down migration. Edit one profile. Play a turn.
  4. Upgrade to 9b again. Check that the edit from step 3 is shown and reaches the prompt.
  5. Put the times, the commands and the results in the runbook.
- [x] **Step 4: Documentation.** `docs/runbooks/campaign-cast.md`: the new route, the copy and the higher-revision rule. `docs/runbooks/deployment.md`: the boundary and how to find campaigns that have not moved. Add the next ADR, "The cast journal owns the Starting Character profile", with Rulings 1 to 6 as its decision.
- [x] **Step 5: Commit.** `docs: record the Starting Character authority move`

**As built:**
- The fallback name was also in `point-of-view-repository.ts`.
- The automated rehearsal is `roll back, edit, upgrade again: the latest edit wins`.
- **The manual rehearsal is not done.** It needs the packaged images, a copy of a real database and a text provider. In its place, 9a's code from `main` (`7baffdfa`) and this branch ran in turn on one synthetic database, on 2026-12-07. All checks passed: the same profile and prompt after the upgrade; 9a starts on the upgraded database and shows a 9b edit in the editor, the cast and the prompt; 9a imports a 9b Campaign Archive; 9b shows the edits 9a made, also the first edit of an inherited profile; and the next 9b save makes the row and the journal equal. The migration took 32 ms. No turn was played.

### Task 8: The 9b gate

- [x] **Step 1:** `pnpm check`, `pnpm test:unit`, `pnpm test:integration`, `pnpm test:e2e`, `pnpm --dir docs build`.
- [x] **Step 2:** On a campaign with at least 5,000 cast events, compare the time of the character list and of one prompt assembly with `main`. Report both. More than 10% slower needs a reason or a fix.
- [ ] **Step 3:** Review the branch against the Review Focus list. Ask the user before pushing. On the pull request, check that the three new integration files are in different shards or that no shard passes its 20-minute limit.

**As built:**
- The type check, the docs build and the whole integration suite were run on the finished product code. The integration suite found three test expectations to update, and those files pass now. One unit test still expected the old save route and was updated.
- Five unit tests and four browser tests failed in the full runs on the development machine and pass when their files run alone. The browser files passed twice.
- Time on a campaign with 6,000 cast events, as the median of each run in milliseconds, 9a then 9b: character list 42.2 and 39.6, then 41.5 and 37.0. Loading the authority and context for one prompt 13.7 and 12.7, then 13.3 and 12.6. Character detail 142 and 132, then 130 and 135. No read is more than 10% slower.
- A profile save went from about 11 ms to 55 to 59 ms on that campaign. It now projects the journal, as every other cast write does. It happens once for each save by the player, so it stays.
- The branch was reviewed against the Review Focus list. Each item has a test. Open in Step 3: the push, and the shard times on the pull request.
- Found, and not changed: the rank limits in `point-of-view-retrieval.integration.test.ts` hold for the test's own vector noise. With other noise the led turn is still found, but at rank 8 to 14 instead of at most 3 or 10. The noise depends on the length of the query text, so a change of wording can fail these tests.

---

## Release 9c: cleanup

### Task 9: Remove the copy

**Do not start until** 9b has run for one release in every environment the user keeps, and the user confirms.

**Files:** a third migration; `services/api/src/{server,request-admission}.ts`; `packages/contracts/src/client-api.ts`; `packages/client-web/src/api-client.ts`; the column writes in the writer and the import paths; `packages/application/src/system-archives/portability-registry.ts`

**Decisions:**
- The migration moves the remaining campaigns first. It **refuses to run** while any campaign that still needs moving has an unfinished generation. The message says to let it finish or discard it.
- It then redefines the view without the column, drops `character_profile` and `character_profile_revision`, and keeps `campaign_character_profile_edits`. Archives still export the edit history. Removing that table needs an archive version and has no benefit now.
- A malformed profile that Task 4 skipped stops this migration, with the campaign's id. An operator must decide. Deleting it silently would lose data.
- Remove `GET` and `PUT /character-profile`, the client fallback and `editorDestination`. With cast editing off, the new route must then accept profile-only saves.
- `cast_protagonist_read_only` was kept for one release after Phase 3. Remove it here if it is still emitted.

- [x] **Step 1: Write the failing tests:** `moves the rest and drops the columns`; `refuses with an unfinished generation and changes nothing`; `refuses a malformed profile and names the campaign`; `the removed route returns 404`; `profile saves work with cast editing off`; the portability file from Task 5a again, against the new schema.
- [x] **Step 2: Run and confirm they fail.** **Step 3: Implement.** **Step 4: Full gate, as in Task 8.**
- [x] **Step 5: Runbook:** this boundary needs a restored backup to go back. **Commit.** `refactor(cast): remove the old Starting Character profile storage`. Review, then ask the user before pushing.

#### As built (9c)

- **Built before its condition is met.** The user asked on 2026-12-08 for one pull request for every remaining phase. The code is on `feat/starting-profile-cleanup`, after 10d, as a draft. The condition above now applies to the merge: 9b has run for one release in every environment the user keeps, and the user confirms.
- The migration is `0154_drop_campaign_character_profile_columns`. It also gives cast rows to a campaign without them, because `0146` moved only campaigns that had them. Its readable-profile check is the one in `0146`.
- A profile in the journal has revision 1 or higher. An old Campaign Archive can hold a profile at revision 0, and an import stores it at 1. System Archives already refused revision 0.
- Every import, branch and transfer stores the profile with `adoptStartingProfile`, once the cast exists.
- The page reads the profile from the cast detail and the stats from `GET .../state`. With cast editing off, it finds the character with the list filter `main`.
- With cast editing off, the route saves the profile only. With `situation` or `draftEvidenceFences` it returns 503 `cast_editing_disabled`.
- `POST .../character-profile/organize` stays. It proposes values and saves nothing.
- `cast_protagonist_read_only` was still returned. All its uses are now `cast_starting_character_fixed`, without an `editorDestination`.
- The tests store and read the profile with `tests/helpers/starting-profile.ts`. The browser fixtures use `tests/e2e/helpers/starting-character-cast.ts`.

## Carry forward

- **Phase 10** saves accepted Flesh out values for the Starting Character through `writeStartingCharacterProfile`. Because that function exists before and after this phase, Phase 10 does not need to wait for 9c.
- **Not in this phase:** per-character stats (D14), replacing the Starting Character, and merging its editor rules with promotion.
