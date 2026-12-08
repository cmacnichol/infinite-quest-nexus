# Character Editor Phase 7a — Confident Matching, Server Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Returning characters attach automatically when the match is safe, every such match can be undone, and everything else reaches review with a suggested answer. Each campaign can choose *Automatic when confident* or *Always ask*.

**Architecture:**
- A pure name-matching module in `packages/domain` holds the new rules: name parts, role and kinship phrases, Non-character rules, teachable forms and suggestions. The discovery validator, the publication step, the review read and undo all call it.
- The validator gains a `confident_v3` branch. `strict` and `unique_name` keep their exact behaviour, because frozen admissions replay under them.
- Publication writes the existing Attachment record for every v3 match. A match the user confirms in review writes the same record, with a `learn_alias` command in the same event, so the existing detach path undoes both kinds.
- The policy is chosen per campaign when discovery is admitted, capped by `CAST_AUTO_MATCH_ENABLED`.

**Tech Stack:** TypeScript ESM, Zod v4 contracts, PostgreSQL, Fastify routes, Vitest unit and integration suites, VitePress docs.

**Spec:** [character editor redesign](../specs/2026-12-02-character-editor-redesign-design.md) §7.5, §7.4 and §9 row 7 (7a), with decisions D-R8, D-R9, D-R10, D-R16, D-R17, D-R18, D-R24, B-1 and B-2. [ADR 0048](../../architecture/0048-confident-character-matching.md) extends [ADR 0041](../../architecture/0041-campaign-cast-unique-name-matching.md).

## Rulings made while planning

1. **A null campaign setting means *Automatic when confident*, capped by the installation.**
   - **Why:** it switches existing campaigns on upgrade (D-R9) and gives new ones the D38 default without a migration that writes `character_matching`. New campaigns stay null, so they do not need campaign payload v7 just for the default.
   - **Cost if wrong:** "never chose" and "chose the default" differ only in storage.
2. **Nothing new is admitted under `unique_name`.** Queued and frozen `unique_name` work still runs. With the ceiling off, or with *Always ask*, admissions are `strict`.
3. **The persisted Attachment shape does not change.** `castAttachmentSchema.basis` is strict and older binaries parse it for every event, so v3 matches reuse `unique_name` and `unique_world_name`.
4. **Every match confirmed in review writes a `learn_alias` command in the match's own event.**
   - When the matched form can be taught, the alias is that form. Otherwise it is the character's current name, which the existing fold ignores. That command is how readers tell a confirmed match from an automatic one.
   - **Why:** imports and branches rewrite idempotency keys, so a key prefix cannot carry this. The payload survives both.
   - **Cost if wrong:** a campaign with a confirmed match exports as cast archive v7, which Phase 2 and later binaries read.
5. **A form is not taught when it would hurt later matching:** pronouns, and any form equal to another identity's name or alias or to a world-only name.
6. **A partial match needs a bare name part.** "Vane" can match Aldous Vane. "Mrs Vane" goes to review, because an honorific often points at a relative.
7. **Non-character rules are read when results are published, not frozen with the admission.** They apply under every policy. The list is empty before this release, so old admissions replay unchanged. The built-in role and kinship filter applies under `confident_v3` only.
8. **A *Not a character* answer writes only the rule.** The review read hides every pending identity the rule blocks, including the one answered. Removing the rule brings back those still pending. The ADR 0044 dismissal journal is not touched.
9. **The upgrade switch has three cases.**
   - *Environment mode:* the default becomes on. An explicit `CAST_AUTO_MATCH_ENABLED=false` keeps it off.
   - *Local single-user settings:* the stored `false` came from the seed, and the panel could never change it. It reads as on unless a settings change to this field was saved, or the environment says `false`. The field becomes editable in the panel.
   - *Operator-managed policy file:* unchanged. The reviewed policy and revision count as explicitly saved. The runbook says how to turn it on.
10. **Release 7a together with 7b.** 7a turns automatic matching on, and *Always ask* has no control until 7b. 7a can be merged and tested alone, but should not reach production first. The API accepts the setting in the meantime.

## Global Constraints

- **Policy values:** `strict`, `unique_name`, `confident_v3`. Prompt ids: v1, v2 and v3 respectively. The text of the v1 and v2 prompts, and the provider input built for them, stay byte-identical.
- **Frozen per admission:** policy and prompt id. Old admissions replay unchanged.
- **Ambiguity is never auto-merged.** A mention is not presence.
- **Automatic matches never teach aliases** (D-R17). Removing a Learned alias affects future turns only (D-R24).
- **A Non-character rule** blocks only its exact phrase, case-insensitively and ignoring one leading article. It never blocks a known name or alias, and never a longer phrase that contains it (D-R18). Limits: 500 rules, 120 characters each.
- **Uniqueness** is checked against the complete campaign snapshot, including ignored, removed and omitted-hint identities, plus world-only roster names (B-2).
- **The Starting Character** can be the target of automatic and confirmed matches, and can hold Learned aliases (§7.4).
- **Copy:** option labels are **Automatic when confident** and **Always ask**. Limit copy for `auto_match_disabled`: `Automatic matching is turned off for this installation.`
- **No migration is expected.** If one is needed it is `0145`.
- **Rollback boundary.** 7a is the first writer of `confident_v3`, `learn_alias`, `character_matching` and `non_character_rules`. Roll back only to a binary with the Phase 2 readers, which holds v3 jobs queued. No rolling deploys.
- **No UI** beyond the one label in Task 5. The feed, grouping, bulk accept and settings section are 7b.
- **Commands:**
  - Unit: `pnpm vitest run <files>`.
  - Integration: `env -u INFINITEQUEST_TEST_DATABASE_URL pnpm vitest run --config vitest.integration.config.ts <files>`.
  - Types: `pnpm check`. Docs: `pnpm --dir docs build`.

## Review Focus

Each line has its test in the task named.

1. **Names that are also words or roles.** A character named "Will Hunter", "Smith" or "The Grey Man" must not match the word "will", lose their name to the role filter, or match on "Man" (Task 1).
2. **Two people share a surname, and one is only in the world roster or is ignored or removed.** "Vane" must go to review, not attach to the visible one (Tasks 1 and 2).
3. **The user forgets or undoes an alias while discovery for the next turn is in flight.** Publication checks the current cast, so the old alias must not attach (Task 5).
4. **The user rewinds, branches or imports after a confirmed match.** The alias and its undo must follow the retained history (Task 5).
5. **An installation that deliberately turned matching off upgrades.** It must stay off in every settings mode (Task 9).

## File structure

| File | Responsibility |
| --- | --- |
| Create `packages/domain/src/campaign-cast-name-matching.ts` | Pure name rules and suggestions. No I/O. |
| Modify `packages/domain/src/campaign-cast-discovery.ts` | `confident_v3` branch and provider input. |
| Modify `packages/contracts/src/prompt-library.ts` | Prompt v3. |
| Modify `packages/contracts/src/campaign-character-settings.ts` | Matching resolver. |
| Modify `packages/database/src/campaign-cast-discovery-publication.ts` | Attach v3 matches and apply rules. |
| Create `packages/database/src/campaign-cast-review-read.ts` | The one read behind the list, the counts and the badge. Replaces `campaign-cast-current-review.ts`. |
| Create `packages/database/src/campaign-cast-matching-repository.ts` | Matches feed, forget alias and Non-character rules. |
| Create `tests/fixtures/cast-matching/confident-v3.v1.json` | Labelled matching cases. |

---

### Task 1: Name rules

**Files:**
- Create: `packages/domain/src/campaign-cast-name-matching.ts`
- Modify: `packages/domain/src/campaign-cast-mentions.ts` (export `commonWordNames` and `sentenceInitial` for reuse)
- Test: `tests/unit/campaign-cast-name-matching.test.ts`

**Interfaces:**
- Consumes: `normalizeEntityTerm` from `entity-references.ts`; `castEffectiveAliases` and `normalizeNonCharacterPhrase` from contracts.
- Produces:
  ```ts
  type NamedIdentity = { characterId: string; names: string[] };            // name first, then aliases, Learned aliases, historical names
  type WorldName = { entityId: string; names: string[]; characterId?: string }; // characterId set when a Cast member represents it
  type PartialNameMatch = { kind: "none" } | { kind: "unique"; characterId: string } | { kind: "ambiguous"; characterIds: string[] };
  matchPartialName(form: string, cast: readonly NamedIdentity[], world: readonly WorldName[]): PartialNameMatch
  nameParts(name: string): string[]                 // first and last part only, at most two
  partStandsAlone(text: string, part: string): boolean
  isGenericPersonPhrase(phrase: string): boolean    // role nouns, kinship and relational phrases
  isPronounForm(form: string): boolean
  isBlockedByNonCharacterRule(form: string, rules: readonly string[], knownNames: readonly string[]): boolean
  isTeachableForm(form: string, characterId: string, cast: readonly NamedIdentity[], world: readonly WorldName[]): boolean
  matchedForm(quote: string, names: readonly string[]): string  // longest full name in the quote, else a name part in it, else names[0]
  ```

**Rules the signatures do not decide:**
- **Name parts.**
  - Drop leading honorifics: Mr, Mrs, Ms, Miss, Dr, Doctor, Sir, Lady, Lord, Captain, Father, Mother, Brother, Sister, King, Queen, Prince, Princess, Master.
  - At least two tokens must remain. A name that starts with an article has no parts.
  - A part has at least three letters, starts with a capital, and is not a role or kinship noun.
- **`matchPartialName`.**
  - The form must be a single token. It is compared with `nameParts` of each identity's `names[0]` through `normalizeEntityTerm`.
  - Uniqueness is stricter than matching: any other identity that has the token anywhere in any of its names makes the result `ambiguous`.
  - So does a world name that has the token, unless its `characterId` is the matched one.
- **`partStandsAlone`.** False if any occurrence of the part sits next to another capitalised word, as in "Elena Vane". A capitalised word before it counts only when it does not start a sentence. For a part in `commonWordNames`, at least one occurrence must not start a sentence.
- **`isGenericPersonPhrase`.**
  - Shape: an optional determiner or possessive (`a an the my your his her their our this that another some`, or any word ending `'s` or `’s`), then up to two lower-case modifiers, then a head noun.
  - The head noun is a role noun (guard, manager, soldier, merchant, innkeeper, keeper, stranger, captain, doctor, servant, driver, clerk, priest, man, woman, boy, girl, child, person, figure, voice) or a kinship noun (father, mother, parent, brother, sister, son, daughter, uncle, aunt, cousin, wife, husband, grandfather, grandmother, mum, mom, dad, friend, boss), singular or plural.
  - The head must be lower-case. The one exception is a bare kinship word such as "Father" or "Mum".
  - A bare capitalised role word ("Smith", "Hunter") is a name.

- [ ] **Step 1: Write the failing tests**

```ts
const cast = [{ characterId: A, names: ["Aldous Vane", "the Grey Fox"] }, { characterId: B, names: ["Mara Venn"] }];
it("matches a first or last name part of exactly one identity", () => {
  expect(matchPartialName("Vane", cast, [])).toEqual({ kind: "unique", characterId: A });
  expect(matchPartialName("aldous", cast, [])).toEqual({ kind: "unique", characterId: A });
  expect(matchPartialName("Fox", cast, [])).toEqual({ kind: "none" });
  expect(matchPartialName("Mrs Vane", cast, [])).toEqual({ kind: "none" });
});
it("is ambiguous when any other identity or world-only name has the token", () => {
  expect(matchPartialName("Vane", [...cast, { characterId: C, names: ["Elena Vane"] }], []).kind).toBe("ambiguous");
  expect(matchPartialName("Vane", cast, [{ entityId: "w1", names: ["Corin Vane"] }]).kind).toBe("ambiguous");
  expect(matchPartialName("Vane", cast, [{ entityId: "w1", names: ["Aldous Vane"], characterId: A }]).kind).toBe("unique");
});
it.each([["The Grey Man", []], ["Captain Aldous Vane", ["Aldous", "Vane"]], ["Smith", []], ["Will Hunter", ["Will", "Hunter"]]])("nameParts(%s)", (name, parts) => expect(nameParts(name)).toEqual(parts));
it.each(["your father", "the manager", "a guard", "the old innkeeper", "Mara's brother", "Father"])("%s is generic", p => expect(isGenericPersonPhrase(p)).toBe(true));
it.each(["Smith", "Hunter", "Father Aldous", "the Hunter", "the Black Knight", "Aldous"])("%s is a name", p => expect(isGenericPersonPhrase(p)).toBe(false));
it("checks that a part stands alone", () => {
  expect(partStandsAlone("Then Vane nodded.", "Vane")).toBe(true);
  expect(partStandsAlone("He saw Elena Vane nod.", "Vane")).toBe(false);
  expect(partStandsAlone("Will you come?", "Will")).toBe(false);
});
it("blocks only the exact phrase", () => {
  expect(isBlockedByNonCharacterRule("The Manager", ["manager"], [])).toBe(true);
  expect(isBlockedByNonCharacterRule("the manager's daughter", ["manager"], [])).toBe(false);
  expect(isBlockedByNonCharacterRule("The Manager", ["manager"], ["the manager"])).toBe(false);
});
it("does not teach pronouns or another identity's name", () => {
  expect(isTeachableForm("he", A, cast, [])).toBe(false);
  expect(isTeachableForm("Mara Venn", A, cast, [])).toBe(false);
  expect(isTeachableForm("your father", A, cast, [])).toBe(true);
});
it("finds the matched form", () => {
  expect(matchedForm("Vane nodded.", ["Aldous Vane"])).toBe("Vane");
  expect(matchedForm("She nodded.", ["Aldous Vane"])).toBe("Aldous Vane");
});
```

- [ ] **Step 2: Run** `pnpm vitest run tests/unit/campaign-cast-name-matching.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement the module** with the signatures and rules above. `isGenericPersonPhrase` and `matchPartialName` share one noun list constant each, exported only for tests.
- [ ] **Step 4: Run** the new test and `pnpm vitest run tests/unit -t mention`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(domain): name-part, generic phrase and non-character rules for cast matching`

---

### Task 2: `confident_v3` validation, provider input and prompt

**Files:**
- Modify: `packages/domain/src/campaign-cast-discovery.ts` (`buildCastDiscoveryInput`, `DiscoveryValidationInput`, `validateDiscovery`)
- Modify: `packages/contracts/src/prompt-library.ts` (`CAST_DISCOVERY_SYSTEM_PROMPT_V3`, `castDiscoveryTrustedPrompt`)
- Test: `tests/unit/campaign-cast-discovery.test.ts`, `tests/unit/cast-identity-policy-v3-reader.test.ts` (rename to `cast-identity-policy-v3.test.ts`)

**Interfaces:**
- Consumes: everything from Task 1.
- Produces:
  - `DiscoveryValidationInput` gains `nonCharacterRules?: readonly string[]` and `worldIdentityOwners?: readonly { entityId: string; characterId: string }[]`.
  - `buildCastDiscoveryInput` gains `identityPolicy?: CastIdentityPolicy`.
  - New rejection codes: `non_character_phrase` and `non_character_rule`.

**Decisions:**
- **v3 order in the validator.**
  1. Replace each known character's `aliases` with `castEffectiveAliases(person)`.
  2. Run the existing citation, instruction, fiction, support and prospective checks unchanged.
  3. Look for exact matches as today.
  4. With no exact match, call `matchPartialName`.
  5. With neither, and `existingCharacterId` null and no world match, apply `isGenericPersonPhrase`. A hit is **rejected**, not held, so it never reaches review.
- **Rules apply under every policy.** Reject a candidate with no exact match and a null `existingCharacterId` when `isBlockedByNonCharacterRule` is true. Known names are all cast names, effective aliases, historical names and world names.
- **A partial match is accepted only when all hold:**
  - `existingCharacterId` equals the unique id;
  - the target is not removed;
  - no other candidate in the output has the token in its name or aliases, or the same `existingCharacterId`;
  - `partStandsAlone` is true for every identity quote.

  Otherwise it is held as `identity_needs_review`. This includes a null `existingCharacterId`, because the model declined.
- **The v3 identity basis** for an existing character is `unique_name`, even when corroborated, so it always gets an undoable Attachment. The exception is a second-person ("you") identity, which stays `corroborated`: the turn's recorded Point-of-View id names it. A world match is `unique_world_name`.
- **Provider input under v3** also sends a known character when a name part or Learned alias appears in the narration, and lists effective aliases. The 24-identity and 2000-token limits stay.
- **The attribution check** (`directlyAttributes`) already uses the candidate's own name, so it works for "Vane" unchanged.
- **Prompt v3** is built from v2 with two `.replace` calls.
  - After the sentence that ends "or the match is uncertain." add: `A first or last name that fits exactly one supplied campaign person also supports that person; report the name exactly as the narration writes it.`
  - Replace `Report named identifiable people and consequential unnamed individuals using their exact evidence-based labels. Skip incidental crowds.` with `Report named identifiable people. Report someone known only by a role or relation, such as "the manager" or "your father", only when that phrase is a supplied name or alias. Skip incidental crowds.`

- [ ] **Step 1: Write the failing tests.** Reuse the file's `source()` and `known()` helpers. One test each for:
  - "Vane nodded." with Aldous Vane's id → accepted, `identityBasis: "unique_name"`;
  - the same with a null id → `identity_needs_review`;
  - a second "Elena Vane" who is **ignored**, then **removed**, then **world-only** → `identity_needs_review` each time;
  - the output also contains a candidate "Elena Vane" → held;
  - a Learned alias "your father" on Aldous with his id → accepted under v3, held under `unique_name`;
  - "the manager", null id → rejected `non_character_phrase` under v3, accepted as `new_identity` under `unique_name`;
  - rule `["beacon"]` and candidate "The Beacon" → rejected `non_character_rule` under all three policies; accepted as before when a Cast member has the alias "the Beacon" and the model gave that id;
  - a corroborated exact match → basis `unique_name` under v3 and `corroborated` under `strict`;
  - a "you" identity → basis `corroborated` under v3;
  - `buildCastDiscoveryInput` sends Aldous Vane for "Vane nodded." under v3, and its output for `strict` and `unique_name` equals the output without `identityPolicy`, with a cast that has Learned aliases;
  - the SHA-256 of the v1 and v2 prompts equals a literal recorded from `main` before this change;
  - `castDiscoveryTrustedPrompt("cast-discovery-prompt-v3")` returns text that contains both new sentences.
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/campaign-cast-discovery.test.ts tests/unit/cast-identity-policy-v3.test.ts`. Expected: the new cases FAIL with `CastDiscoveryPolicyUpgradeRequiredError`.
- [ ] **Step 3: Implement.** Remove the v3 throw from `validateDiscovery` and the prompt. Keep `CastDiscoveryPolicyUpgradeRequiredError` only if something still throws it after Task 3; otherwise delete it there.
- [ ] **Step 4: Run** both files again and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(domain): confident_v3 discovery validation and prompt`

---

### Task 3: Run and publish `confident_v3` work

**Files:**
- Create: `packages/database/src/campaign-cast-matching-repository.ts` (only `readCampaignMatchingSettings` in this task)
- Modify: `packages/database/src/campaign-cast-job-repository.ts:65-74,131-134,269,285` (remove `runnableHere` and `isHeldForNewerBinary`)
- Modify: `packages/database/src/campaign-cast-backfill-repository.ts:95-96`
- Modify: `packages/database/src/campaign-cast-discovery-publication.ts`
- Modify: `services/runtime/src/campaign-cast-discovery-adapter.ts` (`prepareCastDiscoveryExecution`, extractor)
- Test: `tests/integration/campaign-cast-discovery.integration.test.ts`

**Interfaces:**
- Consumes: Task 2's validator inputs.
- Produces:
  - `prepareCastDiscoveryExecution({ …, identityPolicy?: CastIdentityPolicy })`, which freezes the matching prompt id for all three policies;
  - `readCampaignMatchingSettings(client: DatabaseClient | DatabasePool, scope: CastScope): Promise<{ characterMatching: CharacterMatchingSetting | null; nonCharacterRules: string[] }>`, exported from `campaign-cast-matching-repository.ts`. It throws `CampaignCastError("cast_not_found")` for a missing campaign.

**Decisions:**
- Publication reads the rules once per chunk and passes them, and `worldIdentityOwners` built from `captured.representedWorldCharacters`, to **both** validation passes.
- The second pass uses the current cast. A forgotten alias or a new namesake therefore sends the match to review.
- The `resolvedOutput` step that fills in historical names stays as it is.
- `automatic` already covers both attachment bases, so v3 matches get Attachments with no new code there.

- [ ] **Step 1: Write the failing integration tests**, using the file's existing job helpers:
  - a queued v3 job is claimed and completes. This replaces the two "held for a newer binary" tests;
  - a v3 "Vane" match on an existing character writes an event with `attachment.basis = "unique_name"` and the quote's range, and `detachAttachment` undoes it;
  - the same match on the **Starting Character** attaches and undoes;
  - a namesake created after capture and before publication → a pending candidate, and no attachment;
  - a rule set before publication → no candidate and no character, and `validation_summary.rejected` holds `non_character_rule`;
  - a frozen `unique_name` job on a campaign with Learned aliases and an empty rule list gives the same accepted and unresolved results as before;
  - a correction that re-enqueues a v3 job keeps its frozen execution, and a v3 history scan is scheduled.
- [ ] **Step 2: Run** the file. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the file and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(database): run and publish confident_v3 discovery`

---

### Task 4: Per-campaign matching setting

**Files:**
- Modify: `packages/contracts/src/campaign-character-settings.ts`, `packages/contracts/src/world-library.ts:305-338`, `packages/contracts/src/characters-workspace.ts`
- Modify: `packages/database/src/world-repository.ts` (read ~1171, create ~1267, update ~1459), `packages/database/src/campaign-cast-repository.ts` (`workspaceRead`)
- Modify: `services/runtime/src/provider-application-composition.ts:99,417-424`, `services/runtime/src/generation-executor-adapter.ts:288,5052`, `services/runtime/src/campaign-cast-composition.ts:36`, `services/runtime/src/campaign-cast-backfill-composition.ts:29`
- Test: `tests/unit/campaign-character-matching-settings.test.ts`, `tests/integration/campaign-cast-api.integration.test.ts`, `tests/integration/campaign-character-matching-settings.integration.test.ts`, `tests/integration/campaign-character-tracking-gates.integration.test.ts`

**Interfaces:**
- Consumes: `readCampaignMatchingSettings` and `prepareCastDiscoveryExecution` from Task 3.
- Produces:
  ```ts
  characterMatchingLimitSchema = z.enum(["auto_match_disabled"]);
  CHARACTER_MATCHING_LIMIT_COPY: Record<CharacterMatchingLimit, string>;
  resolveCharacterMatching(castAutoMatchEnabled: boolean, setting: CharacterMatchingSetting | null):
    { setting: CharacterMatchingSetting | null; effective: CharacterMatchingSetting; limitedBy: CharacterMatchingLimit | null };
  ```
  - Campaign create and update accept optional `characterMatching`. Campaign reads return it, nullable.
  - Workspace status gains `characterMatching`, the resolver's result.
  - The `prepareCastDiscoveryExecution` collaborator's input becomes `{ ownerUserId, campaignId, execution }`.

**Decisions:**
- The composition root reads the campaign setting when it prepares the execution, then passes the resolver's `effective` as `identityPolicy`. A failed read makes the admission `unavailable`, as any other preparation failure does.
- `limitedBy` is set only when the setting is null or `confident_v3` and the ceiling is off. `strict` is never limited.
- `null` cannot be written through the API, as with `characterTracking`.
- Add `c.character_matching` and `c.non_character_rules` to the workspace fingerprint, so a cached status never hides a change.
- `capabilities.autoMatch` keeps its meaning: the installation ceiling.

- [ ] **Step 1: Write the failing tests**
  - Resolver table: `(true,null)` → `confident_v3`, no limit; `(true,"strict")` → `strict`, no limit; `(false,null)` and `(false,"confident_v3")` → `strict`, `auto_match_disabled`; `(false,"strict")` → `strict`, no limit.
  - A new campaign stores null, and its admission freezes `confident_v3` with prompt v3.
  - Update to `strict`: the next admission freezes `strict` with prompt v1, and an already queued v3 job keeps v3.
  - All three admission paths honour the setting: an accepted turn, a retry that needs a new admission, and a history scan.
  - Workspace status changes on the first read after an update.
  - An update holding only `characterMatching` passes the "At least one field" check. `null` and `"unique_name"` are refused.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, the generation executor unit suites that construct this collaborator, and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: per-campaign character matching setting chooses the identity policy`

---

### Task 5: Confirmed matches teach an alias and can be undone

**Files:**
- Modify: `packages/database/src/campaign-cast-candidate-repository.ts` (`resolveCandidate`)
- Modify: `packages/database/src/campaign-cast-repository.ts` (batch guard ~833, `applyCommand` ~693, `detachAttachment` ~1513, detail `autoMatches` ~1712)
- Modify: `packages/database/src/campaign-cast-matching-repository.ts`, `packages/application/src/campaign-cast/ports.ts` and the cast application, `services/api/src/campaign-cast-routes.ts`
- Modify: `packages/contracts/src/campaign-cast.ts` (request schema, `autoMatches.confirmed`, the two "later phase" comments)
- Modify: `packages/domain/src/campaign-cast-mentions.ts` (use `castEffectiveAliases`)
- Modify: `apps/web/src/campaign-cast-panel.ts:710` (label only)
- Test: `tests/integration/campaign-cast-discovery.integration.test.ts`, `tests/integration/campaign-cast-api.integration.test.ts`, `tests/unit/campaign-cast-mentions.test.ts`

**Interfaces:**
- Consumes: `isTeachableForm` and `matchedForm` from Task 1.
- Produces:
  - `forgetCastAliasSchema = z.object({ ...castWriteBase, expectedCharacterRevision: ordinal, alias: name }).strict()`
  - `forgetAlias(scope, characterId, request): Promise<CastWriteResult>`, at `POST /cast/:characterId/forget-alias`
  - `autoMatches[].confirmed?: true`

**Decisions:**
- **On `attach`:**
  - The evidence batch gets a `learn_alias` command first (ruling 4), with `turnNumber` equal to the source turn.
  - It also gets an attachment with basis `unique_name` and ranges built the way publication builds them. Move that range helper to one shared function.
  - If a quote is not unique in its paragraph, resolve the match without an attachment or an alias, as today. A match that cannot be undone must not teach.
- **On `create`:** no change. The user removes a wrong character.
- **Guard:** `applyCastBatchWithClient` allows `learn_alias` only together with `options.attachment` for the same character. It still refuses `forget_alias` and `set_point_of_view_eligible`. Forget and undo go through `persistBatch` in their own fenced workflows.
- **`applyCommand`:** allow `learn_alias` and `forget_alias` for the Starting Character, and run `validateCastFiction` on a learned alias.
- **Undo:**
  - When the target event has a `learn_alias`, and the character still holds that Learned alias with the same `learnedFromTurn`, the detach batch also holds a `forget_alias`.
  - The re-created review item uses `matchedForm(quote, names)` as its name and `[]` as its aliases. Today it uses the character's full name, which is wrong for a partial or taught form.
- **`forgetAlias`** uses the same fences as `detachAttachment`: idempotency, editing enabled, revisions, boundary and no active generation. An alias that is not a Learned alias gives `cast_invalid_request`. Past matches are not touched.
- **Label:** the detail row reads `Confirmed by you · turn N: “quote”` when `confirmed` is true.

- [ ] **Step 1: Write the failing tests**
  - Confirm "your father" as Aldous: `learnedAliases` is `[{ alias: "your father", learnedFromTurn: 3 }]`, and the detail's match has `confirmed: true`. The next v3 turn with "Your father…" and his id attaches automatically.
  - Undo that match: the alias is gone, the review item is back with the name "your father", and the later automatic match stays and is undoable on its own (D-R24).
  - Confirm an exact name, or "he": no Learned alias, `confirmed: true`, undo works.
  - Confirm "Mara" as Aldous when another Cast member is Mara: attaches and teaches nothing.
  - The alias is forgotten and taught again from turn 5. Undoing the turn 3 match keeps the turn 5 alias.
  - Forget by route: 200, then 422 for an alias not held, 409 for a stale revision, and 409 during a generation.
  - A v3 job captured before the forget and published after it → review, not an attachment.
  - Rewind to before the confirm: the alias is gone. Branch after it, and Campaign Archive round trip: the alias, `confirmed` and undo all work in the copy.
  - The Starting Character can be taught, can forget, and can undo.
  - An automatic match never adds a Learned alias.
  - `findCastMentions` records a mention for a Learned alias, and none when two characters share it.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, `tests/integration/campaign-cast-review-decisions.integration.test.ts`, `tests/integration/campaign-cast-repository.integration.test.ts` and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: confirmed matches teach removable aliases and can be undone`

---

### Task 6: One review read, with suggestions

**Files:**
- Create: `packages/database/src/campaign-cast-review-read.ts`
- Delete: `packages/database/src/campaign-cast-current-review.ts`
- Modify: `packages/database/src/campaign-cast-candidate-repository.ts` (`candidates`), `packages/database/src/campaign-cast-repository.ts` (`workspaceRead`, `detail`), `packages/database/src/campaign-cast-status-repository.ts`
- Modify: `packages/domain/src/campaign-cast-name-matching.ts`, `packages/contracts/src/campaign-cast-discovery.ts`
- Test: `tests/unit/campaign-cast-name-matching.test.ts`, `tests/integration/campaign-cast-review-decisions.integration.test.ts`

**Interfaces:**
- Produces:
  ```ts
  readCastReviewItems(client, scope, snapshot: CastSnapshot): Promise<CastReviewItem[]>
  type CastReviewItem = { id: string; characterId?: string; kind: "identity" | "details"; pendingIndexes: number[]; row: /* the selected columns */ };
  countCastReviewItems(items): { identities: number; details: number }   // details counts observations
  suggestCastIdentity(input: { form: string; proposedCharacterId: string | null; cast: readonly (NamedIdentity & { ignored: boolean; removed: boolean })[]; world: readonly WorldName[] }): CastIdentitySuggestion
  castIdentitySuggestionSchema = z.object({
    answer: z.enum(["same_as", "new_character", "not_a_character"]).nullable(),
    targets: z.array(z.object({ characterId: z.uuid(), reason: z.enum(["exact_name", "learned_alias", "proposed", "name_part"]) }).strict()).max(3)
  }).strict()
  ```
  - `castPendingCandidateSchema` gains optional `suggestion`, only for the `review` view and unresolved identities.
  - `castCandidateListSchema` gains optional `counts: { identities, details }`.

**Decisions:**
- **One filter.** An item is actionable when:
  - its source is current;
  - it is not dismissed;
  - its character is not removed;
  - it is an identity whose character is not ignored, or a resolved row with at least one visible pending detail;
  - it is not an unresolved identity with a null `existingCharacterId` that a Non-character rule blocks.

  These are today's `workspaceRead` rules plus the last one. The list, the counts, the per-character attention counts, `unresolvedCandidateIds` and `unresolvedCount` all come from it. `unresolvedCount` therefore starts to include re-opened matches, which have no job.
- **Paging** stays: ordered by id, cursor is the last id. Filter by view and slice in memory. The status read already loads every pending row on each change.
- **Ranking:** `exact_name`, `learned_alias`, `proposed`, `name_part`, then character id. Ignored and removed characters are never targets.
- **`answer`:**
  - `same_as` when there is a single best-ranked target;
  - `null` when the two best targets have the same rank, or the form is a pronoun with no target, so *Accept all suggestions* cannot settle an ambiguity;
  - `not_a_character` when there is no target and the form is a generic phrase;
  - otherwise `new_character`.
- `suggestedCharacterId` keeps its current rule, so today's clients do not change.

- [ ] **Step 1: Write the failing tests**
  - Unit, `suggestCastIdentity`: exact beats proposed; two exact namesakes → `answer: null` with both targets; "Vane" with two Vanes → both as `name_part`, `answer: null`; "the manager" → `not_a_character`; "Corin" → `new_character`; an ignored namesake is not a target.
  - Integration: one campaign with a dismissed identity, an identity for an ignored character, a removed character's item, a re-opened match, a resolved row with two pending details, and a Profile Edit Proposal. Assert that the `counts` in the list, the status `counts`, the sum of `attentionCounts` for items that have a character, and the item total from paging with `limit: 1` all agree.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them plus `campaign-cast-review-identity-continuity`, `campaign-cast-discovery`, `campaign-cast-api` and `campaign-cast-repository` integration files. Expected: PASS. If an existing assertion on `unresolvedCount` changes, the reason must be the re-opened match rule above.
- [ ] **Step 5: Commit** `feat: one cast review read with ranked suggestions and matching counts`

---

### Task 7: Non-character rules API

**Files:**
- Modify: `packages/contracts/src/campaign-character-settings.ts`, `packages/database/src/campaign-cast-matching-repository.ts`, `packages/application/src/campaign-cast/ports.ts` and the cast application, `services/api/src/campaign-cast-routes.ts`
- Test: `tests/integration/campaign-cast-api.integration.test.ts`

**Interfaces:**
- Consumes: `isBlockedByNonCharacterRule` (Task 1) and `readCastReviewItems` (Task 6).
- Produces:
  - `nonCharacterRuleRequestSchema = z.object({ phrase: z.string().trim().min(1).max(120) }).strict()`
  - `nonCharacterRuleListSchema = z.object({ rules: nonCharacterRulesSchema }).strict()`
  - `GET /cast/non-character-rules`, `POST /cast/non-character-rules`, `POST /cast/non-character-rules/remove`. All three return the list.
  - New error code `cast_non_character_known_name`, HTTP 422.

**Decisions:**
- Add and remove are idempotent by normalized phrase, so they need no revision fences and may run during a generation. Both lock the campaign row.
- A phrase equal to a known name, effective alias or world name is refused with the new code, because the rule could never apply. A 501st rule gives `cast_invalid_request`.
- Both writes need cast editing on. The read does not.

- [ ] **Step 1: Write the failing tests**
  - Adding "The manager" hides both pending "the manager" items, leaves "the manager's daughter" pending, and lowers the counts by 2. Adding "manager" again changes nothing. Removing it brings both items back.
  - Adding "Aldous Vane" or a Learned alias → 422 `cast_non_character_known_name`.
  - A later Cast member named "The Manager" makes the rule inert: the next item with that name reaches review.
  - Another owner gets 404, and editing off refuses writes with `cast_editing_disabled`.
  - The rules round-trip through a Campaign Archive. This extends the existing Phase 2 reader test to use the API as its writer.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): per-campaign non-character rules`

---

### Task 8: Matches feed read

**Files:**
- Modify: `packages/contracts/src/campaign-cast.ts`, `packages/database/src/campaign-cast-matching-repository.ts`, `packages/application/src/campaign-cast/ports.ts` and the cast application, `services/api/src/campaign-cast-routes.ts`
- Modify: `packages/database/src/campaign-cast-repository.ts` (`detail` uses the shared match reader)
- Test: `tests/integration/campaign-cast-api.integration.test.ts`

**Interfaces:**
- Consumes: Task 5's confirmed marker and `matchedForm`.
- Produces: `GET /cast/matches?cursor&limit` (limit 1–50, default 20), which returns
  ```ts
  castMatchPageSchema = z.object({ revision: ordinal, boundary: castBoundarySchema, nextCursor: z.uuid().nullable(),
    matches: z.array(z.object({ eventId: z.uuid(), characterId: z.uuid(), characterName: name, characterRevision: ordinal,
      kind: z.enum(["automatic", "confirmed"]), turnNumber: ordinal, quote: z.string(), matchedName: name,
      learnedAlias: name.nullable() }).strict()).max(50) }).strict()
  ```

**Decisions:**
- Newest event first. The cursor is the last `eventId`. A cursor that is no longer in the history gives `cast_invalid_request`.
- It includes automatic matches, and confirmed matches whose Learned alias is still held. Confirmed matches that taught nothing appear only on the character's page.
- Undone matches, matches with a stale source and matches of removed characters are left out. A merged character's match shows the effective character.
- `characterRevision`, `revision` and `boundary` are what `detachAttachment` needs, so 7b can undo from the feed without loading the page.
- Move the per-match source check out of `detail` into one function that both use, and load the source turns in one query.

- [ ] **Step 1: Write the failing tests**
  - Three automatic matches, one confirmed match with an alias and one without: the feed returns four, newest first, and `limit: 2` pages through all four once.
  - Calling `detachAttachment` with values from a feed item succeeds, and the item leaves the feed.
  - A corrected source turn and a removed character drop their items. A merge shows the target's name.
  - Another owner gets 404.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): matched automatically feed`

---

### Task 9: Installation default and upgrade switch

**Files:**
- Modify: `packages/database/src/config.ts:311`, `compose.yaml:57`, `deploy/swarm/stack.yaml:33,115`, `.env.example`
- Modify: `packages/domain/src/instance-settings.ts` (`deriveSettingsPolicyForLocalMode`, `LOCAL_PANEL_GATES`), `packages/database/src/instance-settings-repository.ts`
- Modify: the repository's callers: `services/runtime/src/instance-settings.ts:56`, `services/runtime/src/local-single-user-settings.ts`, `services/runtime/src/settings-operator-cli.ts:67`, `services/runtime/src/settings-rollback.ts:30`, `services/runtime/src/runtime-role.ts:224`, `services/runtime/src/local-settings-restart-store.ts:25`, `services/api/src/instance-settings-composition.ts:33`
- Test: `tests/unit/security-config.test.ts`, `tests/unit/instance-settings-rollout.test.ts`, `tests/integration/local-single-user-existing.integration.test.ts`, `tests/integration/local-single-user-startup.integration.test.ts`

**Interfaces:**
- Produces: `createInstanceSettingsRepository(pool, { …, upgradeAutoMatch?: boolean })`, and the same option on `readSettingsState` and `activateSettingsInTransaction`. Callers pass `true` only for an implicit local policy (`local-single-user` access mode with no policy file) when `bootstrap.castAutoMatchEnabled` is true.

**Decisions:**
- With `upgradeAutoMatch`, a stored snapshot whose `castAutoMatchEnabled` is false reads as true unless `instance_settings_events` has a row with `castAutoMatchEnabled` in `changed_keys` at or below that snapshot's revision.
  - Check the active and the requested revision separately, so a pending "off" does not change the running value before activation.
  - No stored revision is rewritten. An older binary still reads `false`.
- `propose` compares with the upgraded value. Turning the field off in the panel therefore records it in `changed_keys`, and it stays off.
- `deriveSettingsPolicyForLocalMode` returns `castAutoMatchEnabled: true` for an implicit local policy of any version. The stored policy and its digest do not change.
- The panel's "reset to default" value comes from the seed (`resetSource` in `services/api/src/instance-settings-composition.ts`). With `upgradeAutoMatch` it offers `true` for this field.
- Legacy (null) tracking campaigns also start to record text mentions, because `resolveCharacterTracking` ties those to auto-match. That is D24's intent, and the runbook says so.

- [ ] **Step 1: Write the failing tests**
  - Config: unset → true with discovery on; `false` → false; discovery off → false.
  - Local settings seeded with `false` before this release: effective true after startup, the stored snapshot is still false, and the policy digest still matches.
  - The same installation with `CAST_AUTO_MATCH_ENABLED=false` in the environment: stays false.
  - Turn it off in the panel, before and after activation: the running value changes only at activation, and stays false across a restart.
  - Change another setting first, then restart: auto-match stays on.
  - A managed policy file with the gate off: effective false, no `settings_deployment_divergence`, unchanged digest.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, every `instance-settings` and `settings-` unit and integration file, and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: automatic matching is on by default, with an upgrade switch`

---

### Task 10: Fixture metrics, runbooks and full verification

**Files:**
- Create: `tests/fixtures/cast-matching/confident-v3.v1.json`, `tests/unit/cast-matching-fixtures.test.ts`, `scripts/report-cast-matching.ts`, `scripts/lib/cast-matching-metrics.ts`
- Create: `docs/review/2026-12-06-confident-matching-metrics.md`
- Modify: `docs/runbooks/campaign-cast.md` (~120–132 and the tracking table ~358), `docs/runbooks/instance-settings.md`, `docs/runbooks/deployment.md`, `docs/architecture/0048-confident-character-matching.md` (status line: implemented by 7a), `CONTEXT.md` only if a term changed

**Interfaces:**
- Produces: `measureCastMatching(cases, policy): { turns: number; attached: number; wrongAttachments: number; reviewItems: number; reviewItemsPerTurn: number; filtered: number; created: number }`

**Decisions:**
- A fixture case has an id, roster, world names, rules, narration, the model's output, and the expected outcome per `localKey`: `attach:<characterId>`, `review`, `filter` or `create`.
- Write at least 30 cases. Cover exact names, Learned aliases, name parts, shared surnames, honorifics, role and kinship phrases, names that are ordinary words, world-only namesakes, the Starting Character and pronouns.
- The test checks each case's v3 outcome and that the fixture is well formed. Metrics are **reported, not gated** (D-R8). A case known to be wrong is marked `"knownWrong": true` with a reason. It still counts in the metrics.
- The report compares `strict`, `unique_name` and `confident_v3` on the same cases. It says plainly that the model output is hand-written, so it measures the rules and not the provider.

- [ ] **Step 1: Write the fixture and the failing test.** Run `pnpm vitest run tests/unit/cast-matching-fixtures.test.ts`. Expected: FAIL, `measureCastMatching` not found.
- [ ] **Step 2: Implement** the metrics library and the script. Run the test. Expected: PASS.
- [ ] **Step 3: Run** `pnpm tsx scripts/report-cast-matching.ts` and put its table in the review document, with one line for each wrong attachment.
- [ ] **Step 4: Update the runbooks:**
  - the rules, the campaign setting and its API values;
  - the new default, and how each settings mode upgrades or stays off (ruling 9);
  - mentions for legacy campaigns;
  - undo, and forgetting an alias;
  - Non-character rules;
  - the rollback boundary: v3 jobs wait on a Phase 2–6 binary, down migration `0142` refuses, no rolling deploys, and cast archives with a confirmed match are v7;
  - release with 7b (ruling 10).
- [ ] **Step 5: Run everything:** `pnpm check`, `pnpm test`, `pnpm --dir docs build`, and the Playwright suites whose names match `campaign-cast` and `web-next-campaign-characters`. Expected: PASS.
- [ ] **Step 6: Commit** `docs: confident matching metrics and runbooks`

---

## Carry-forward to Phase 7b

- The Matched automatically feed (Task 8), grouped Needs attention with `suggestion`, *Accept all suggestions*, and create-from-review.
- The settings section: tracking level, matching, the Non-character rule list and the upgrade notice, with the `auto_match_disabled` copy.
- Learned aliases on the character page with "Learned from turn N" and a remove action.
- The old review copy "Unique-name matching is on…" (`apps/web/src/cast-review-queue.ts:126`).
- The Phase 5 and 6 follow-ups listed in §9 of the spec.
- Page the feed's source checks in batches before the feed ships. Today each page hashes every cited turn before the cursor.
- A pending item that a Non-character rule hides costs a world read on every review read.
- A rule does not hide an item with a model-proposed character id, so *Not a character* must also dismiss the item.
- Undo can return `removed: true` for a character that cannot be restored; the client must not offer *Restore* for it.
- Pending details of a character that left the cast can only be dismissed.
- Undo of a match that cites two passages returns only the first passage to review.
- `packages/client-web` needs methods for the new routes: the matches feed, forget-alias and the Non-character rules.
- A Learned alias survives a correction of the turn that taught it. The user can forget it.

Not planned anywhere: when characters are merged, the source's Learned aliases do not move to the target. The user can confirm the form again.
