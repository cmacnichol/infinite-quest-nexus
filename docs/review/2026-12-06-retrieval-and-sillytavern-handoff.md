# Story memory findings for Phase 8 planning (2026-12-06)

This page is for the agent that owns the [Phase 8 plan](../superpowers/plans/2026-12-06-character-editor-phase-8-point-of-view.md). It comes from a read-only review of our story memory and a comparison with SillyTavern. It says what to change in the plan, what belongs in a separate pull request, and what is later work. Each finding has its source.

- **Baseline:** `main` at `59ffec93`. Line numbers refer to that commit.
- **Plan version read:** the uncommitted draft saved on 2026-12-06 at 23:04.
- **Status:** nothing here has been implemented in this repository. The retrieval repair has its own [plan with tested patches](../superpowers/plans/2026-12-06-chronicle-retrieval-repair.md). The user asked for these findings to be incorporated into the plan, and decided on 2026-12-06 that the retrieval repair goes in before 8a and applies to all campaigns at once. The other recommendations are not confirmed.
- **If a finding conflicts with the spec or a user decision,** the [spec](../superpowers/specs/2026-12-02-character-editor-redesign-design.md) and the decision win.

## What to do

1. **Change the Phase 8 plan** for findings P1 to P5. They are gaps in Tasks 1, 5 and 14 that appear only after a player switches character.
2. **Make the [retrieval repair plan](../superpowers/plans/2026-12-06-chronicle-retrieval-repair.md) a prerequisite of 8a.** It covers R1 to R3 as a separate pull request, so do not plan that work again. In the Phase 8 plan:
   - Link it in Delivery, before 8a.
   - Record the Task 4 and Task 5 fixtures from a `main` that contains it.
   - Say in Global Constraints that the promise of unchanged ranking starts from the release that contains it.
   - Expect `chronicle-context-repository.ts` to have changed when you write the P1 steps. The entity signal itself does not change.
3. **Follow the two decisions** under [Decisions by the user](#decisions-by-the-user). No question from this page is open.
4. **Keep the rest out of Phase 8.** [Later work](#later-work) lists it, with the points Phase 8 should not block.

## Changes to the Phase 8 plan

| Finding | Plan location | Change |
| --- | --- | --- |
| P1. Turns a character led cannot be found by that character's name | Task 5: Files, References, Step 1 | Add retrieval to the task and match on the recorded id |
| P2. The text most likely to say "you" has no turn number | Ruling 5; Task 1 contract text; Task 5 | Say who "you" is in undated text |
| P3. Player directions say "I", and the contract only explains "you" | Task 1 contract text | Cover the first person |
| P4. Retrieved memories call the turn number `ordinal` | Task 1 contract text | Name the field, or add the character's name to each record |
| P5. Nothing stops one character from using another's knowledge except an instruction | Task 14; Carry forward | Test it by playing, and record the limit |

### P1. Turns a character led cannot be found by that character's name

**Example.** Alden starts the campaign and hides a key in turn 12. The stored text is "I hide the silver key" and "You press the silver key into the hollow". The player switches to Mara and writes "I ask Alden where he hid the silver key." The query matches Alden, but turn 12 is not indexed under Alden.

**Why**

- A turn's `entity_ids` come only from names that appear in its text. See `resolveEntityMetadata` (`packages/domain/src/entity-references.ts:342`), called from `writeAcceptedFiction` (`packages/database/src/chronicle-repository.ts`, insert at 474).
- The entity search compares those ids (`packages/database/src/chronicle-context-repository.ts:1623`). It does not read `turns.pov_character_id`.
- This does little harm today, because one character is always "you". After a switch, it affects every character who has led a turn.

I confirmed the first point with the real functions. The turn above is tagged only with the gate. It is tagged with Alden only if somebody speaks his name in the text. [Reproduction](#led-turn-tagging).

**What the plan has.** Task 5 changes `selectedCharacterAliases`, the world references and the scoped catalog. Its file list does not include `packages/database/src/chronicle-context-repository.ts`, which builds its own catalog for retrieval at line 2391.

**Recommended change**

- Add `chronicle-context-repository.ts` to Task 5.
- For v10 and v11 jobs, let the entity signal also match turns whose `pov_character_id` is the matched character. Read the recorded id at query time. Follow merges, and treat null as the Starting Character.
- Do not write the leader into `entity_ids` instead. `refreshCastChronicleMetadata` (`packages/database/src/campaign-cast-chronicle-metadata.ts`) recomputes `campaign:` ids from the text, so it would remove them.
- Decide whether the legacy path (`legacy_hybrid`, and the fallback when the chunk index is not ready) gets the same rule. I recommend that it does.

**Watch for**

- **The Starting Character has two ids.** Retrieval knows them as `character:<snapshot id>`, and existing memories carry that id. If `includeStartingCharacter` makes them `campaign:<cast id>`, those memories stop matching unless the new reference lists the old id in `equivalentIds`.
- **Their name can be dropped from the query.** `cutoffSafeEntityCatalog` (line 1743) removes a `character` entry when no loaded memory contains the name. That is likely when every one of their turns says "you". `campaign` entries are exempt.
- **Queries must still filter** by owner, campaign, world version and turn cutoff.

**Tests to add**

- `finds a turn by the character who led it when the text never names them`
- `still finds memories tagged with the Starting Character's old id`
- `follows a merge when matching a turn's leader`
- `does not match a led turn after the cutoff or from another campaign`
- `a v19 job issues the same retrieval query as before`

### P2. The text most likely to say "you" has no turn number

Ruling 5 depends on recent turns, the ledger and retrieved excerpts carrying turn numbers. They do. These blocks do not:

| Block | Evidence |
| --- | --- |
| `currentScene`, the latest accepted turn | Its schema is strict and holds only `action`, `narration` and `inputMode` (`packages/application/src/memory/generation-context.ts:146`; sent at `services/runtime/src/generation-context-planner.ts:317`) |
| `currentContinuity`: the summary, open threads and scratchpad | The schema has no turn field (`packages/contracts/src/memory.ts:5`) |

`currentScene` is the last block in the history-coverage context (`packages/story-engine/src/prompt.ts:56`). On the first turn after a switch, it says "you" about the previous character and has nothing to look up in `pointOfViewHistory`.

**Recommended change.** Add a sentence to the v20 contract: in `currentScene` and `currentContinuity`, "you" means the character who led the latest accepted turn. A structured alternative is to put that name in the `pointOfViewHistory` block, for example as `latestTurnCharacter`. I prefer the structured form, because the planner can test it.

The summary may also hold older text about an earlier leader. The plan already leaves old summaries alone, so record that as a known limit.

**Test to add:** `names the character that the latest scene and continuity address`, for a switch and for a switch back.

### P3. Player directions say "I"

The v20 contract explains "you" in earlier records. Player directions are normally in the first person, and they appear in three places:

- the story ledger, as `direction`
- recent turns, as `intent`
- retrieved memories, as `Player action: …` (`packages/domain/src/chronicle-memory-helpers.ts:160`)

**Recommended change.** Widen the rule to: "you" in the narration, and "I", "me" or "my" in a player's direction, mean the character who led that turn. Words inside quoted dialogue still belong to the speaker.

### P4. Retrieved memories call the turn number `ordinal`

`pointOfViewHistory` uses `fromTurn` and `toTurn`. Recent turns, facts and the ledger use `turnNumber`. Retrieved memories use `ordinal` (`candidateRecord`, `generation-context-planner.ts:221`). A complete memory also begins with "Turn 12", but a shortened excerpt may not include that line.

**Recommended change.** State in the contract that a `chronicle` record's `ordinal` is its turn number. The alternative is to add the leader's name to each record under v10 and v11. That costs a few tokens for each record but needs no lookup by the model. Choose one, and cover it with a planner test that uses an excerpt.

### P5. Knowledge can leak between characters

The v20 contract says never to carry one character's memories or knowledge to another. The context still contains the whole campaign's facts, ledger and retrieved passages, whoever is "you". Nothing records who learned what, so the instruction is the only protection.

Phase 8 should not try to solve this. Two small changes would help:

- **Task 14, Step 2.** Add a secret to the playthrough. One character learns something alone, the player switches, and the new character is asked about it. Record what the model does in both directions.
- **Carry forward.** List character knowledge as a known limit and as later work.

## Separate pull request: retrieval repair

**Plan:** [Chronicle retrieval repair](../superpowers/plans/2026-12-06-chronicle-retrieval-repair.md). It has five tasks, and a tested patch for each code change.

These defects exist today and do not depend on Phase 8. After this page was first written, I reproduced R1 and R2 together on the real generation path, with real SQL and an invented 120-turn campaign. With 60 overflow facts, today's code found 0 to 3 of 12 old events in the semantic cases. With the repair it found all 12. Where the plan and the fixes first suggested here differ, the plan wins.

**Why before 8a**

- Phase 8 will be judged by whether the story stays consistent after a switch. With faulty retrieval, it is hard to tell which change caused a mistake.
- P1 adds a rule to the entity signal. R2 changes how that signal competes with the others.
- Tasks 4 and 5 record fixtures from `main`. R3 changes the planned request, so merging it first means recording them once.

### R1. Keyword search requires every word

`websearch_to_tsquery` receives the whole query, and it matches only text that contains every significant word. A normal sentence rarely matches.

| Query | Matches today | Matches if any word counts |
| --- | --- | --- |
| "silver key" | Yes | Yes |
| "I ask Mira whether she still remembers where she hid the silver key." | **No** | Yes |
| "I go back to the northern gate to retrieve the silver key" | **No** | Yes |

The test passage was: "You press the silver key into the hollow beneath the northern gate while Mira keeps watch." [Reproduction](#keyword-search).

- **Chunked path:** `chronicle-context-repository.ts:1575`, `1580` and `1581`.
- **Legacy path:** lines 573 and 574. The relevance score is zero unless every word matches. Cast aliases are sent as separate phrases, so they still match.
- **Effect:** named people and places are still found by the entity signal. Ordinary nouns are not. Campaigns without embeddings suffer most, because they have no semantic search.
- **Why tests miss it:** all 21 queries in `tests/fixtures/chronicle-retrieval-evaluation.v3.json` have one to four words.

**Fix (Task 2 of the repair plan).** Match any word, and weight each word by how rare it is in the campaign. I first suggested plain OR matching with `ts_rank_cd`. Testing showed that it is slower and lets common words compete with distinctive ones. On the legacy path it also hits the cap in the scoring formula, so keywords barely rank anything.

### R2. Recency is counted four times

Rank fusion combines eight signals. For story passages, four of them (recency, importance, kind and temporal) produce nearly the same newest-first list, whatever the player asked.

- **Added at** `chronicle-context-repository.ts:2058-2066`. Historical facts get the same four signals further down.
- **Weights:** the four total 3.75, against 1 for semantic search (`packages/domain/src/generated/chronicle-retrieval-profile-v2.ts`).
- **Importance is recency again.** For turns it is `0.5 + ordinal / 100`, capped at 1 (`packages/database/src/chronicle-repository.ts:480`).
- **Temporal is useful only when the player gives a time hint.** Without one, it is anchored to the present.

I simulated 120 older turns in which the right passage was the top semantic hit. The real fusion and selection functions ran 60 times for each case, with the history-coverage limit of 64 memories. The two figures in a cell are for 2 and 4 narration chunks per turn.

| Facts outside the protected block | Selected, semantic hit only | Selected, with a keyword hit too |
| --- | --- | --- |
| 0 | 60 and 60 of 60 | 60 and 60 of 60 |
| 20 | 60 and 60 of 60 | 60 and 60 of 60 |
| 60 | **0 and 9 of 60** | 60 and 60 of 60 |
| 200 | **0 and 5 of 60** | 60 and 60 of 60 |

Long campaigns on the default 32,000-token budget are the most exposed, because more facts fall outside the protected block. R1 makes this worse: a keyword hit rescued the passage in every case. [Reproduction](#rank-fusion).

The project's own benchmark is consistent with this. [ADR 0028](../architecture/0028-chunked-chronicle-retrieval.md) records recall of 0.71 at 10 results and 1.0 at 20.

**Fix (Task 3 of the repair plan)**

- Count recency once, for passages and facts. Use the temporal signal only when the player names a turn.
- A separate allowance for facts is not included. Facts can still crowd out passages at 1,000 turns under the standard 16-place limit. The plan records this under Carry forward.
- **No recalibration is needed.** After the repair, the benchmark's staleness check passes with the existing profile. On `main` that check already fails, and CI does not run it.
- **Recalibrating alone could not have fixed this.** The calibration grid varies recency and chronology together from 0.25 to 0.75, and it does not vary importance, kind or temporal (`scripts/lib/chronicle-retrieval-evaluator.ts:117-147`). Never edit the generated profile by hand.

### R3. Lore that is not named is chosen by file order

`packages/domain/src/world-fiction-reference.ts` treats a world entry as relevant if it shares any word longer than one letter with the scene (`terms`, line 35). "The" and "of" count. Entries that are not named are then sorted by their path in the file and cut at 24 (`ENTITY_LIMIT`, line 6; sort at line 86).

I tested a world with 40 coastal hamlets and one order of assassins who use nightshade and leave a grey feather. The direction was "I examine the grey feather and test the goblet for nightshade." The result was 24 hamlets and **not** the assassins. Naming the order selected it first. [Reproduction](#lore-selection).

This affects worlds with more than 24 entries, or a tight budget.

**Fix (Task 4 of the repair plan).** Rank unnamed entries by the rarity of the words they share with the scene. Use the author's order only to break ties. Which entries are eligible does not change. Searching lore by meaning is a better fix, but it is [later work](#later-work).

### Two related limits, not for this pull request

- **Facts are not searched by meaning during play.** Semantic queries leave out `canonical_fact` whenever a turn cutoff is set, and generation always sets one (`chronicle-context-repository.ts:1082` and `1416`). `docs/architecture/story-context-integrity.md` describes this as intended. It matters only when facts overflow the protected block.
- **There is no minimum similarity score.** The best results are used however weak they are.

### How to version the repair

**What a job freezes.** The Story Memory policy freezes the planner name (`balanced-v1`) and the aggregation name (`query_family_max_v1`), and it is hashed (`packages/contracts/src/story-memory-policy.ts:87-93`). It does not freeze the SQL, the fusion weights or the lore selector. Retrieval runs when the job runs, against the current index (`services/runtime/src/generation-executor-adapter.ts:2890`).

| Option | Result |
| --- | --- |
| **A. Change the code for all jobs (chosen by the user)** | One pull request and no new rollback boundary. A job queued before the upgrade may get different memories. ADR 0028 already treats the profile and planner as code that can be rolled back |
| B. Add new policy names and choose behaviour from them | Queued jobs keep the old behaviour. Older builds reject the new names, so this adds a rollback boundary and needs readers first |
| C. Put it behind v10 and v11 | **Do not do this.** Only campaigns that switch would benefit until Phase 10b |

Option A needs one change to the Phase 8 plan. Its Global Constraints say every protocol up to v19 keeps its exact prompt bytes, catalog and ranking. That promise now starts from the release that contains the repair. Say so in the plan.

### Tests and done criteria

These are in the [repair plan](../superpowers/plans/2026-12-06-chronicle-retrieval-repair.md). It replaces the earlier idea of adding benchmark cases. The benchmark uses the preview path, and it scores the same before and after the repair, so it cannot see these defects. The plan adds a recall test on the generation path instead.

## Decisions by the user

Both were made on 2026-12-06.

1. **The retrieval repair goes in before 8a,** as its own pull request, following the [repair plan](../superpowers/plans/2026-12-06-chronicle-retrieval-repair.md). The first estimate was one to two weeks. The code and tests now exist as patches, so what remains is mainly review, documentation and a wider test run. In the Phase 8 plan, list it as a prerequisite, and record the Task 4 and Task 5 fixtures from `main` after it has merged.
2. **The repair changes memory selection for every campaign at once** ([option A](#how-to-version-the-repair)). It adds no policy version. Turns already queued during the upgrade may get different memories.

P1 to P5 stay inside Phase 8's agreed scope. P1 extends D-R19 (the Starting Character is treated like other Cast members) to retrieval.

## Comparison with SillyTavern

I compared SillyTavern 1.19.1 and its storytelling extensions with this project. An earlier [memory comparison](2026-11-06-sillytavern-memory-comparison.md) and [character study](2026-11-06-sillytavern-characters.md) cover more ground.

**Keep our storage.** PostgreSQL with pgvector, in the same database as the story, is stronger than SillyTavern's store. That is a local file index per chat that searches by vector similarity alone. Exact search within one campaign is fast enough, so no approximate index is needed.

| Topic | SillyTavern | Infinite Quest | Verdict |
| --- | --- | --- | --- |
| Vector store | Vectra file index [S1] | PostgreSQL with pgvector | Ours is better |
| Chat memory | 3 messages found from the last 2, in chunks of 400 characters [S2] | Several queries, rank fusion, verified excerpts and a token budget | Ours is better once R1 and R2 are fixed |
| Minimum similarity | 0.25, but not applied to chat memory, because the server returns unfiltered hashes [S1] | None | Adopt later, measured for each embedding model |
| **Lore searched by meaning** | Yes, per entry or for all entries [S3] | No | **Adopt** |
| **Lore rules** | Keys, always on, priority, groups, sticky and cooldown [S4] | Names, aliases and shared words | **Adopt a small part** |
| **Alternative replies** | Every version is kept, and any can start a branch [S5] | A replaced turn is deleted | **Adopt** |
| **Standing note** | Author's Note per chat [S6] | A full campaign prompt override | **Adopt** a short note |
| Built-in embeddings | A local model is included [S7] | Needs a provider | Adopt later |
| **Layered summaries** | Extensions: Memory Books and Summaryception [E1, E2] | One summary, rewritten in full every turn | **Adopt the idea** |
| **Who knows what** | Extension: Smart Memory [E3] | Not tracked | **Adopt the idea** |
| Regenerate with a note | Extension: Guided Generations [E4] | Not available | **Adopt** |

**Do not adopt** time decay for memories (we already overweight recency), user scripts, raw prompt roles, or one generation per character in a scene.

**Licensing.** SillyTavern and most of these extensions use AGPL-3.0 or GPL-3.0. Take ideas and file formats, not code.

## Later work

None of this belongs in Phase 8. The last column says what Phase 8 should keep possible.

| Order | Work | Source of the need | What Phase 8 should keep possible |
| --- | --- | --- | --- |
| 1 | Search lore by meaning. World versions are immutable, so each is embedded once. Add a few rules: keys, always include, priority | R3; [S3], [S4] | Nothing |
| 2 | Keep alternative turns, regenerate with a note, campaign note | Audit item A4: turns are deleted at `generation-execution-repository.ts:1707` and `campaign-state-repository.ts:1387` | Each alternative needs its own `pov_character_id`. Ruling 4 fits this |
| 3 | Event memory: a short outcome per turn, then scenes and chapters linked to their source turns | [ADR 0040](../architecture/0040-history-coverage-context.md) defers it; [E1], [E2] | Outcomes must use names, as the v20 contract already requires |
| 4 | Character knowledge and relationships | P5; [E3]; section 12 of the [tracking brief](../superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md) lists relationship edges as follow-up work | Reliable `pov_character_id` values, because they show who was present as "you" |
| Later | Character card and lorebook import, built-in embeddings, read aloud | Comparison above | Nothing |

**Also recommended by the existing [handoff](2026-12-06-character-editor-redesign-handoff.md):** the user deploys Phase 7 outside production and plays a real campaign. Recording what retrieval selected during that play would give a real baseline for R1 to R3. Accepted turns already store a `chronicleRetrieval` audit in `model_metadata`.

## Limits of the evidence

- **No real campaign, live model, deployed setting or production data was used.** The defects are proven in the code. How often players meet them is not measured.
- **The R2 simulation uses invented rankings, and the repair plan's recall test uses an invented campaign.** They show how the code behaves, not a failure rate in real play.
- **P2 to P4 are gaps in the instructions and data.** No model was run to see how often it gets confused.
- **P1 was confirmed for tagging and query matching.** I read the retrieval SQL, but I did not run an end-to-end switched campaign, because switching does not exist yet.
- **The full test suite was not run.** CI on `main` was green at `59ffec93`. The repair patches passed all unit tests and 42 integration files in a scratch copy.
- **SillyTavern was read, not run.** The extensions were assessed from their documentation, so their claims are their own.
- **The plan draft may have changed** since it was read.

## Reproductions

Save each TypeScript block as a temporary `.mts` file in the repository root and run it with `pnpm exec tsx <file>`. Delete it afterwards. None of them needs a database or a model.

### Led-turn tagging

```ts
import { buildAcceptedTurnFictionMemory, buildChronicleEntityCatalog } from "./packages/domain/src/chronicle-memory-helpers.ts";
import { matchEntityReferences, resolveEntityMetadata } from "./packages/domain/src/entity-references.ts";

const catalog = buildChronicleEntityCatalog({
  worldContent: { entities: [{ id: "gate", name: "Northern Gate", description: "Old." }] },
  characterSnapshot: { id: "alden", name: "Alden" }
} as never);
const turn = buildAcceptedTurnFictionMemory({
  accepted: true,
  action: "I hide the silver key under the Northern Gate.",
  narration: "You press the silver key into the hollow and walk away."
}, 12)!;
console.log(resolveEntityMetadata(turn.content, catalog).entityIds); // [ 'world:gate' ]
console.log(matchEntityReferences("I ask Alden where he hid the silver key.", catalog)
  .map((match) => match.entity.id)); // [ 'character:alden' ]
```

### Keyword search

Run in any disposable PostgreSQL. I used `postgres:18-alpine`.

```sql
WITH chunk(body) AS (VALUES
  ('You press the silver key into the hollow beneath the northern gate while Mira keeps watch.')),
q(text) AS (VALUES ('silver key'),
  ('I ask Mira whether she still remembers where she hid the silver key.'),
  ('I go back to the northern gate to retrieve the silver key'))
SELECT q.text,
  to_tsvector('english', body) @@ websearch_to_tsquery('english', q.text) AS all_words,
  to_tsvector('english', body) @@ (SELECT to_tsquery('english', string_agg(quote_literal(t), ' | '))
     FROM unnest(tsvector_to_array(to_tsvector('english', q.text))) t) AS any_word
FROM q, chunk;
-- all_words: true, false, false. any_word: true, true, true.
```

### Rank fusion

```ts
import { selectDiverseChronicleParents } from "./packages/domain/src/chronicle-diversity.ts";
import { fuseChronicleRanks } from "./packages/domain/src/chronicle-rank-fusion.ts";
import { CHRONICLE_RETRIEVAL_PROFILE_V2 as profile } from "./packages/domain/src/generated/chronicle-retrieval-profile-v2.ts";

let seed = 7;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const turns = 120, trials = 60;

for (const narrationChunks of [2, 4]) for (const factCount of [0, 20, 60, 200]) for (const keywordHit of [false, true]) {
  let found = 0;
  for (let trial = 0; trial < trials; trial++) {
    const target = 20 + Math.floor(random() * 70);
    const chunks: any[] = [];
    for (let turn = 1; turn <= turns; turn++) for (let k = 0; k <= narrationChunks; k++) {
      chunks.push({ candidateId: `t${turn}-${k}`, parentMemoryId: `t${turn}`, parentTurnId: `t${turn}`,
        parentOrdinal: turn, memoryKind: "turn_fiction", activeFact: false, k });
    }
    const relevant = chunks.find((chunk) => chunk.parentOrdinal === target && chunk.k === 1);
    const facts = Array.from({ length: factCount }, (_, i) => ({ candidateId: `f${i}`, parentMemoryId: `f${i}`,
      parentTurnId: `t${turns - i}`, parentOrdinal: turns - i, memoryKind: "canonical_fact", activeFact: true }));
    const newest = [...chunks].sort((a, b) => b.parentOrdinal - a.parentOrdinal || a.k - b.k).slice(0, 16);
    const unrelated = () => chunks.filter((chunk) => chunk !== relevant).sort(() => random() - 0.5).slice(0, 15);
    const inputs: any[] = [
      { signal: "semantic", variant: "action", candidates: [relevant, ...unrelated()] },
      { signal: "semantic", variant: "scene", candidates: unrelated() },
      { signal: "semantic", variant: "open_thread", candidates: unrelated() },
      { signal: "chronology", variant: "action", candidates: chunks.slice(0, 16) },
      ...["recency", "importance", "kind", "temporal"].flatMap((signal) => [
        { signal, variant: "action", candidates: newest },
        ...(factCount ? [{ signal, variant: "action", candidates: facts }] : [])
      ]),
      ...(keywordHit ? [{ signal: "full_text", variant: "action", candidates: [relevant] }] : [])
    ];
    const fused = fuseChronicleRanks(inputs, { ...profile, rankAggregation: "query_family_max_v1" } as any);
    const selected = selectDiverseChronicleParents(fused.map((entry: any, index: number) => ({
      candidateId: entry.candidateId, parentMemoryId: entry.parentMemoryId, parentTurnId: entry.parentTurnId,
      ordinal: entry.parentOrdinal, memoryKind: entry.memoryKind, parentContent: entry.parentMemoryId,
      parentMetadata: {}, entities: [], entityIds: [], chunkOrdinal: 0, chunkKind: "turn_narration",
      chunkContent: entry.candidateId, embedding: null, fusedRank: index + 1
    })) as any, { ...profile.diversityPolicy, maximumParents: 64, maximumParentsPerTurn: 8 });
    if (selected.parents.some((parent) => parent.parentMemoryId === relevant.parentMemoryId)) found++;
  }
  console.log({ narrationChunks, factCount, keywordHit, selected: `${found}/${trials}` });
}
```

### Lore selection

```ts
import { selectWorldFictionReferences } from "./packages/domain/src/world-fiction-reference.ts";

const entities = [
  ...Array.from({ length: 40 }, (_, i) => ({ id: `e${i}`, name: `Place ${String.fromCharCode(65 + i % 26)}${i}`,
    description: "A quiet hamlet on the coast of the southern isles, known for salt and nets." })),
  { id: "target", name: "Order of the Ashen Veil",
    description: "Assassins who poison rulers with nightshade and leave a grey feather on the body." }
];
const result = selectWorldFictionReferences({
  worldVersionId: "w", worldContent: { entities, relationships: [] }, openThreads: [], selectedCharacterAliases: [],
  direction: "I examine the grey feather and test the goblet for nightshade.",
  currentScene: "The king lies dead at the table. A grey feather rests on the body."
});
console.log(result.entries.length, result.omissions.entityCapCount,
  result.entries.some((entry) => entry.document.identity === "target")); // 24 17 false
```

## Sources

### This repository

- [Chronicle retrieval repair plan](../superpowers/plans/2026-12-06-chronicle-retrieval-repair.md), with its patches and measurements, uncommitted
- [Phase 8 plan](../superpowers/plans/2026-12-06-character-editor-phase-8-point-of-view.md) and [Phase 10 plan](../superpowers/plans/2026-12-06-character-editor-phase-10-tracking-r2-r4.md), both uncommitted drafts
- [Redesign spec](../superpowers/specs/2026-12-02-character-editor-redesign-design.md) §7.6, §7.7 and §9
- [ADR 0028, chunked Chronicle retrieval](../architecture/0028-chunked-chronicle-retrieval.md)
- [ADR 0040, turn context history coverage](../architecture/0040-history-coverage-context.md)
- [Story context integrity](../architecture/story-context-integrity.md)
- [Story continuity audit, 2026-10-03](2026-10-03-story-continuity-audit.md), the source of item A4

### SillyTavern

Version 1.19.1, commit `82b64a45c34facbc98ff4b9f33c067d3ccab6a17`.

- **[S1]** [Vector server, lines 385 to 393](https://github.com/SillyTavern/SillyTavern/blob/82b64a45c34facbc98ff4b9f33c067d3ccab6a17/src/endpoints/vectors.js#L385-L393)
- **[S2]** Vector extension: [defaults from line 91](https://github.com/SillyTavern/SillyTavern/blob/82b64a45c34facbc98ff4b9f33c067d3ccab6a17/public/scripts/extensions/vectors/index.js#L91-L119) and [chat memory from line 776](https://github.com/SillyTavern/SillyTavern/blob/82b64a45c34facbc98ff4b9f33c067d3ccab6a17/public/scripts/extensions/vectors/index.js#L776)
- **[S3]** [Lore search by meaning, from line 1623](https://github.com/SillyTavern/SillyTavern/blob/82b64a45c34facbc98ff4b9f33c067d3ccab6a17/public/scripts/extensions/vectors/index.js#L1623)
- **[S4]** [Lore entry options, lines 4082 to 4124](https://github.com/SillyTavern/SillyTavern/blob/82b64a45c34facbc98ff4b9f33c067d3ccab6a17/public/scripts/world-info.js#L4082-L4124)
- **[S5]** [Alternative replies](https://github.com/SillyTavern/SillyTavern/blob/82b64a45c34facbc98ff4b9f33c067d3ccab6a17/public/script.js#L9954) and [branches](https://github.com/SillyTavern/SillyTavern/blob/82b64a45c34facbc98ff4b9f33c067d3ccab6a17/public/scripts/bookmarks.js#L187)
- **[S6]** [Author's Note](https://github.com/SillyTavern/SillyTavern/blob/82b64a45c34facbc98ff4b9f33c067d3ccab6a17/public/scripts/authors-note.js)
- **[S7]** [Built-in embedding model, line 308](https://github.com/SillyTavern/SillyTavern/blob/82b64a45c34facbc98ff4b9f33c067d3ccab6a17/default/config.yaml#L308)

### Extensions

Read from their documentation on 2026-12-06, at these commits.

- **[E1]** [Memory Books](https://github.com/aikohanasaki/SillyTavern-MemoryBooks/tree/31c10e7c2f42cb556fee99e836711a5f624320ba): scenes become editable entries, then arcs and chapters
- **[E2]** [Summaryception](https://github.com/Lodactio/Extension-Summaryception/tree/8b9d2e6c9c9be897687fc73632574a428cb7f998): older turns are compressed in layers
- **[E3]** [Smart Memory](https://github.com/senjinthedragon/Smart-Memory/tree/a7f6c8e67efb0442921d060e048b40fab00caa07): relationship history, and what each character knows or hides
- **[E4]** [Guided Generations](https://github.com/Samueras/GuidedGenerations-Extension/tree/64456d429bb67fd7a3f49e0bc4d88a7be53b51fb): regenerate with a note, and standing guides
