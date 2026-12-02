# Character tracking and automation review

Review date: 2026-11-30. Baseline: `main` at `60a987ad`. Scope: how supporting characters get **created** for a campaign's Cast and how they are **kept current** as the story progresses, compared against the [campaign cast runbook](../runbooks/campaign-cast.md), the [November revamp review](2026-11-06-character-revamp-review.md), the [character tracker conformance review](2026-11-14-character-editor-tracker-conformance.md), [ADR 0041](../architecture/0041-campaign-cast-unique-name-matching.md) and the glossary in [CONTEXT.md](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/CONTEXT.md).

This is a source review. No code was changed, no tests were run, and no live provider output was measured. Where a finding predicts user-visible behaviour, it is derived from the validator logic, not from observed campaigns.

## Summary

The infrastructure around tracking is mature: durable jobs, evidence with source hashes, rewind/branch/archive portability, review inbox, undo, merge, scans. The part that feels "basic" is the **front of the pipeline**: what gets accepted as a fact automatically, which fields exist to hold it, and how much is switched on by default. Today, almost every route to a richer character goes through a strict lexical validator or a manual review step, and the whole feature is off until five flags are set.

The highest-leverage changes, in order:

1. **Relax the automatic fact validator** so ordinary prose (pronouns, dialogue in the same paragraph, possessives) can produce facts, keeping the strict path for stable traits only.
2. **Let the story model report cast changes in its own turn response** and validate that delta, instead of relying only on a second, after-the-fact discovery call.
3. **Collapse the flags into one Character tracking setting** with sensible defaults, and decouple free lexical mentions from auto-match.
4. **Widen the tracked field set** (status, attitude to the Main Character, affiliation, structured appearance).
5. **Add in-campaign character generation**: "Flesh out" for thin Discovered Characters and "Create a character for this scene" for new ones, as reviewed creative proposals.

## How it works today

| Stage | Implementation | Notes |
| --- | --- | --- |
| Creation | Starting Cast from the world roster; Discovered Characters from discovery; Added Characters typed by the user | World-level **Suggest cast** exists only for world authoring ([provider-world-generation-adapter.ts:958](../../services/runtime/src/provider-world-generation-adapter.ts#L958)); nothing equivalent inside a campaign. |
| Discovery | Separate provider call per accepted turn, after commit, through a capacity-one worker lane | Prompt: [prompt-library.ts:32](../../packages/contracts/src/prompt-library.ts#L32). Validator: [campaign-cast-discovery.ts:213](../../packages/domain/src/campaign-cast-discovery.ts#L213). |
| Identity | Strict corroboration by default; `unique_name` only when `CAST_AUTO_MATCH_ENABLED` | [ADR 0041](../architecture/0041-campaign-cast-unique-name-matching.md). |
| Fields | 11 `castFieldSchema` paths ([campaign-cast.ts:26](../../packages/contracts/src/campaign-cast.ts#L26)) | Authored profiles have 23 paths, including 12 appearance sub-fields. |
| Mentions | Free lexical matcher ([campaign-cast-mentions.ts](../../packages/domain/src/campaign-cast-mentions.ts)) | Only runs when auto-match **and** discovery are on ([provider-application-composition.ts:414](../../services/runtime/src/provider-application-composition.ts#L414)). |
| Draft from story | Fills blank fields with exact quoted phrases; only `story.otherGuidance` may be creative ([cast-draft-preview.ts](../../services/runtime/src/cast-draft-preview.ts)) | Same `supportsCastDraftFact` strictness as discovery. |
| Story use | Ranked by direct reference → open thread → pinned/recent (≤2 turns); 3,000-token cap | [campaign-cast-context.ts:39](../../packages/domain/src/campaign-cast-context.ts#L39). |

## Findings

### 1. The automatic fact validator rejects most ordinary narration

`validateDiscovery` holds every observation unless all of these pass ([campaign-cast-discovery.ts:264-281](../../packages/domain/src/campaign-cast-discovery.ts#L264)):

- **Literal subject–predicate–value.** `directlyAttributes` ([line 129](../../packages/domain/src/campaign-cast-discovery.ts#L129)) requires the quote to contain `<Name> <one of ~25 fixed verbs> [a|an|the] <value>`. These all fail as `unsupported_subject`:
  - "She draws a curved blade." (pronoun)
  - "Mara, her braid streaked with grey, steps forward." (appositive)
  - "Mara's left hand is bandaged." (possessive)
  - "Captain Ilse Varn limps toward the gate." (verb outside the list)
- **Paragraph-wide speech veto.** Any quotation mark or "says/said/claims" anywhere in the *paragraph* turns every fact in it into `claim_not_fact` ([line 268](../../packages/domain/src/campaign-cast-discovery.ts#L268)). Story prose interleaves dialogue and action in most paragraphs, so this probably removes a large share of facts.
- **Paragraph-wide negation veto.** Any "not / never / without / no longer" anywhere in the paragraph rejects every fact in it ([line 269](../../packages/domain/src/campaign-cast-discovery.ts#L269)), even when the negation is about someone else.
- **Keyword field cues.** `state.condition` needs one of 11 words ([line 108](../../packages/domain/src/campaign-cast-discovery.ts#L108)); "collapses", "limps", "pale", "feverish" or "missing an arm" do not qualify.

Held observations land in the review inbox or are dropped. This is the main reason profiles stay sparse and why "keeping them updated" needs manual work.

**Recommendation.** Split validation by field volatility, which the domain already distinguishes (`isCastStateField`, Corrections vs State Edits):

- **State fields** (`state.*`, `story.goals`): accept when the quote is in the source, contains the value (or a close normalised form), and the character is the grammatical subject of the *sentence* — resolving a leading pronoun to the most recent named character in the same paragraph when only one candidate matches pronouns. Apply speech and negation checks to the **quoted sentence**, not the whole paragraph. These fields are already yield-on-later-evidence, so a wrong value self-corrects.
- **Stable fields** (background, personality, appearance, role): keep today's strict path, but likewise scope the speech/negation vetoes to the sentence.
- Replace the condition/clothing keyword lists with the model's own field assignment plus a sentence-scoped sanity check, or at minimum expand them.
- Measure before and after on a fixed fixture set: accepted facts per turn, inbox items per turn, and a hand-labelled false-fact rate. The revamp review already called for these metrics.

### 2. Tracking depends on a second model pass after every turn

Discovery re-reads narration the story model just wrote, in a separate paid call that queues behind a single worker slot. It adds cost, lag (profiles are always at least one turn behind), and a failure mode (`firstGap`, retries, exhausted allowances) that blocks the "tracked through" watermark and causes context to omit state fields.

**Recommendation.** Add an optional `castUpdates` block to the story turn response: for each character the model wrote about, the name/existing ID, and short field values with paragraph ID and quote. Feed it through the **same** `validateDiscovery` path (with a distinct prompt identifier and basis, frozen per admission like the discovery policy). Keep standalone discovery as the fallback for turns whose in-band delta is missing or invalid and for history scans. This removes most discovery calls, makes updates available on the next turn, and gives the story model a reason to name characters consistently. It touches the high-churn `story-player`/`server.ts` area and the generation contract, so it needs its own design and ADR.

### 3. Nothing tracks out of the box, and the free parts are gated behind the paid parts

`CAST_EDITING_ENABLED`, `CAST_DISCOVERY_ENABLED`, `CAST_CONTEXT_ENABLED`, `CAST_AUTO_MATCH_ENABLED` and `CAST_BACKFILL_ENABLED` all default to `false` and chain on each other ([config.ts:252-314](../../packages/database/src/config.ts#L252)). A user must find and set all of them to get "characters are tracked and used in the story". With auto-match off (the default), a returning character with an unchanged name still needs manual identity review.

The lexical mention matcher makes no provider call, yet it only runs when auto-match and discovery are both enabled. Mentions are what drive `lastMentionedTurn`, which drives context recency. So a user who enables context without discovery (`CAST_CONTEXT_WITHOUT_DISCOVERY_ENABLED`) gets no recency signal at all.

**Recommendation.**
- Present one **Character tracking** setting: *Off* / *Track characters* / *Track and use in story*, mapping to the existing flags. Keep the raw flags for operators.
- Run lexical mentions whenever editing is enabled; they are source-linked, free, and already guarded against common-word names and ambiguity.
- After measuring finding 1's false-match rate, make `unique_name` the default for **new** campaigns (old admissions keep their frozen policy, as ADR 0041 already requires).

### 4. The tracked field set is too narrow for what a story needs

Discovered and Added Characters have 11 fields. Missing, and often the first thing a story needs to stay consistent:

| Gap | Why it matters |
| --- | --- |
| **Status** (alive, dead, missing, departed, imprisoned) | Death is currently free text in `state.condition` and can be overwritten by a later "tired". A character who died should not keep being selected for context. |
| **Attitude toward the Main Character** (ally, hostile, indebted, wary) | The single most portrayal-relevant fact; explicitly forbidden by the discovery prompt ("Do not generate … relationships"). |
| **Affiliation / faction** | Needed to keep group membership consistent. |
| **Structured appearance** | Discovery only has `appearance.description`, while authored profiles have hair, eyes, build, distinguishing features, etc. This also blocks supporting-character illustrations (see the [illustration accuracy review](2026-10-13-illustration-accuracy-review.md); NPC illustration consistency is an explicit deferral in the conformance review). |
| **Possessions / notable items** | Commonly referenced plot objects. |

**Recommendation.** Add `state.status` as a constrained enum-plus-note field with its own precedence (a later "dead" should require review to revert), `story.attitudeToMain` as a state field with mode `claim` allowed, `story.affiliation`, and map discovery appearance into the authored appearance sub-paths that already exist. Relationship *edges* between supporting characters can stay deferred; attitude to the Main Character is a single field and much cheaper. Each new field needs a cast archive version bump and reader-before-writer rollout, as the runbook describes for v2–v4.

### 5. There is no way to generate a character inside a campaign

The user can (a) wait for discovery, (b) type an Added Character by hand, or (c) run Draft from story, which only copies exact phrases into blank fields. World-level **Suggest cast** generates concepts but only for world authoring.

So a Discovered Character first seen as "the ferryman, Oskar, who has a scarred lip" stays a two-field stub unless the user writes the rest.

**Recommendation.** Two reviewed creative actions, both consistent with [ADR 0016](../architecture/0016-reviewed-character-authoring.md) and the revamp review's automation table ("Generate a new biography … user-requested creative proposal with review before save"):

- **Flesh out** on any Supporting Character: propose values for blank stable fields using world premise/tone, current observations and the Main Character's situation. Saved values are recorded as `campaign_edit` (authored), never as Observations, so evidence-backed facts and later observations still take precedence. Reuse the existing Draft-from-story preview/accept UI and the `edit_authored_profile` command.
- **New character for this scene** from the Characters workspace: a campaign-scoped version of Suggest cast that takes the current scene and location, proposes 1–3 characters, and creates accepted ones as Added Characters. Optionally pin them so the next turn introduces them.
- Optionally, **Auto-flesh-out on discovery** behind its own setting: when a Discovered Character is created, queue a Flesh out proposal into the review inbox rather than applying it.

### 6. Unnamed and later-named characters fragment

The prompt asks for "consequential unnamed individuals", but alias linking only accepts explicit "X, also known as Y" / "X is called Y" patterns ([explicitlyLinksAlias, line 173](../../packages/domain/src/campaign-cast-discovery.ts#L173)), and generic labels such as "guard" or "captain" are excluded from mentions. "The ferryman" in turn 3 and "Oskar the ferryman" in turn 9 therefore become two records that need a manual merge.

**Recommendation.** Treat a descriptor label as a provisional identity, and offer a **"Is this the same as …?"** inbox item (not an automatic merge) when a newly named character's role or descriptor matches an unnamed one seen recently in the same location. The merge machinery already exists; this only adds a suggestion source.

### 7. Context selection forgets characters after two turns

A non-pinned character is supplied to the story only if named in the action/scene/open threads, or observed/mentioned within the last two turns ([campaign-cast-context.ts:63](../../packages/domain/src/campaign-cast-context.ts#L63) and [:194](../../packages/domain/src/campaign-cast-context.ts#L194)). Returning to the inn after five turns does not bring back the innkeeper unless the player types their name.

**Recommendation.** Add a location rank: a character whose effective `state.location` matches the current scene location (via the existing entity catalog) is selected after open threads. Exclude characters whose new `state.status` is dead/departed unless directly referenced. Both use already-captured snapshot data and need no provider call. Version the context policy as the existing v1→v3 changes did.

### 8. Smaller items

- **Explain selection in the UI.** `CastContextExplanation` already carries reasons and omissions; surfacing "Used in the next turn: Mara (named in your action), Oskar (same location)" is the cheapest way to make tracking feel alive.
- **Progress counts.** Show "3 new details, 1 new character" after each turn from the publication result, linking to the sheet. Today the user has to open the Characters panel to notice anything happened.
- **Inbox batching.** Allow "accept all details from this turn" for state fields that passed source and fiction checks but failed only the subject test.
- **Starting cast presets** are off by default (`CAST_PRESETS_ENABLED`); worlds that author supporting characters get no benefit until the operator turns this on.

## Suggested delivery order

| Phase | Work | Risk / dependencies |
| --- | --- | --- |
| 1 | Sentence-scoped speech/negation, pronoun subject for state fields, wider condition cues; fixture set and metrics | Domain-only; needs adversarial fixtures and a new frozen policy identifier |
| 1 | Run lexical mentions whenever editing is on; single Character tracking setting | Composition and settings UI only |
| 2 | Flesh out and New character for this scene (reviewed, authored provenance) | Reuses draft preview and authored edit commands |
| 2 | Location rank and selection explanation in UI | Context policy version bump |
| 3 | `state.status`, `story.attitudeToMain`, `story.affiliation`, structured appearance mapping | Cast archive version bump; reader-first rollout |
| 3 | In-band `castUpdates` from the story turn | Generation contract change; ADR; touches bug-magnet files |
| 4 | Descriptor-to-name identity suggestions; default `unique_name` for new campaigns | Needs phase 1 metrics first |

## Not covered

No browser or live-provider testing, no measurement of real inbox volume or fact acceptance rates, and no review of the protagonist profile editor or world roster authoring beyond what bears on supporting-character creation.
