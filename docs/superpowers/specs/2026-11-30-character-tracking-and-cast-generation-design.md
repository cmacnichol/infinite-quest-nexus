# Character tracking, cast generation and POV readiness — preliminary design brief

Status: **Built.** R0 and R1 are merged. R2 to R4 are releases 10a to 10d of the [Phase 10 plan](../plans/2026-12-06-character-editor-phase-10-tracking-r2-r4.md), which also records what was built differently. Date: 2026-11-30. Baseline: `main` at `60a987ad`.

> **Partly superseded (2026-12-02).** The [character editor redesign](2026-12-02-character-editor-redesign-design.md) withdraws the two §4 non-goals on merging the Starting Character's editor and on the point-of-view selector, and supersedes D8, D19, D28 (UI label) and D52 (web-next deferral). See [ADR 0047](../../architecture/0047-one-campaign-character-editor.md), [ADR 0048](../../architecture/0048-confident-character-matching.md) and [ADR 0049](../../architecture/0049-point-of-view-candidates-and-selection.md).
Source review: [character tracking and automation review](../../review/2026-11-30-character-tracking-automation-review.md).

This brief records the decisions for this work and the follow-up projects deliberately left out. It is not yet a plan. Items marked *(proposal)* were filled in during discussion and accepted as recommendations; they can still be revised.

## 1. Intent

Make the Cast easy to build and keep current across a whole campaign, for three groups of characters:

1. **The Starting Character** — the playable character chosen from the world when the campaign begins (today called the Main Character).
2. **Starting Cast Characters** — world NPCs present at the start.
3. **Discovered and Added Characters** — NPCs that appear or are created as the campaign advances.

Today, profiles stay thin and go stale: the fact validator rejects most ordinary prose, nothing generates characters inside a campaign, the Starting Character's situation is not tracked structurally at all, and the feature is off by default behind five flags.

The system must also be ready for the player to **switch point of view** to another character for a chapter, even though the switch itself is postponed.

## 2. Decisions so far

| # | Decision | Source |
| --- | --- | --- |
| D1 | The story updates the Starting Character's **current situation only** (location, condition, clothing, goals) automatically. Lasting changes (scars, titles, allegiance) become reviewed profile-edit proposals. | User (option A) |
| D2 | **Flesh out** is on-click by default. Each NPC has an **Auto flesh out** option that drafts by provider call when enabled. | User |
| D3 | A campaign setting turns Auto flesh out on for new NPCs; auto drafts go to the review inbox, not applied silently. | Proposal, accepted |
| D4 | Every character (NPC and playable) has one **reference photo**: uploaded, generated, or selected from the image library. | User |
| D5 | Per-character **Auto-generate photo** switch, off by default, plus a campaign setting for new NPCs. Generation builds its prompt from appearance fields. | Proposal, accepted |
| D6 | A world character's photo carries into every campaign that uses that character. | Proposal, accepted |
| D7 | "Main Character" is conceptually the **Starting Character**. Any valid character may later become the **Point-of-View (POV) Character** for a chapter. | User |
| D8 | POV switching UI is postponed. The tracking model must be POV-ready now. | User; **superseded 2026-12-02**: built by the redesign (D-R3, ADR 0049) |
| D9 | Every accepted turn records its POV character id (always the Starting Character until switching exists). | Proposal, accepted |
| D10 | Context selection takes "the POV character" as an input rather than hard-coding the protagonist; that character's current situation is always supplied, outside the NPC budget. | Proposal, accepted |
| D11 | Stats and mechanics are resolved by separating campaign play into **Game** and **Storyteller** modes, building on the existing Action vs Story Direction input modes. | User |
| D12 | Illustrations matching the reference photo is a **later, separate** project. | Proposal, accepted |
| D13 | **Game** and **Storyteller** are presentations of the existing campaign turn-control styles: Game = `action_only` / `flexible_action`; Storyteller = `flexible_scene` (play mode `story_only`). No new mode is built. | Proposal, accepted |
| D14 | Direction for mechanics: **each playable character owns their own stats** (option A). A POV switch in Game mode activates that character's set. | User |
| D15 | In scope: the mode separation and a clear rule for how each mode uses stats. Out of scope: per-character stat ownership, storage and tracking. | User |
| D16 | **Storyteller mode is the focus.** Every prompt and provider generation in this work (discovery, Flesh out, New character for this scene, photo generation, POV context) must work without any game functions: no stats, triggers, trackers, assessments or mechanics in its input or output. | User |
| D17 | Generated photos use **one portrait style per world**, so a world's cast looks consistent. The style is not user-editable in this work; making it a changeable setting is future work. | User |
| D18 | Portrait style = fixed portrait template + world genre and tone, frozen per world version. The campaign illustration `artStyle` is not applied. Generation uses the owner's configured illustration image provider and model; with none configured, Generate is unavailable and upload/library still work. | Proposal, accepted |
| D19 | In Storyteller mode any Cast member who is not removed or ignored is a valid POV character. A thin profile prompts **Flesh out** first but does not block. | Proposal, accepted; **superseded 2026-12-02**: eligibility is now an explicit Point-of-View Candidate setting (D-R12, ADR 0049); the Flesh out prompt is kept |
| D20 | No chapter record yet. Each turn's POV character id is the only stored POV data; chapters can later be derived from runs of the same POV. | Proposal, accepted |
| D21 | Starting Character **lasting** fields = every authored appearance and story field except goals; changes to them go to review. Location, condition, clothing and goals update automatically. | Proposal, accepted |
| D22 | Flesh out follows world premise and tone plus the campaign's prompt and style settings, and never includes game data. | Proposal, accepted |
| D23 | World authors can set character photos in world authoring. Published world versions freeze them; a campaign copies the photo when it seeds that character and may override it. | Proposal, accepted |
| D24 | This work delivers the single **Character tracking** setting, and lexical mentions run whenever character editing is enabled (part of workstream A). | Proposal, accepted |
| D25 | **Character tracking defaults to *Track and use in story*** for new campaigns, accepting one discovery provider call per accepted turn. Existing campaigns keep their current effective behaviour. | User |
| D26 | **In-band cast updates** (the story turn reporting character changes itself) are **out of scope** and recorded as follow-up work (section 12). | User |
| D27 | **Campaign trackers are disabled in Storyteller mode**: not sent to any provider, `tracker_updates` neither requested nor applied, and hidden in the UI. They stay stored and become active again if the campaign switches to Game mode. | User |

### Review round 1 (2026-11-30)

| # | Decision | Source |
| --- | --- | --- |
| D28 | Glossary: retire **Main Character**. Use **Starting Character** (fixed, chosen at start) and **Point-of-View Character** (controlled this turn; equals the Starting Character until a switch). UI may keep the label "Main character" for the POV Character. See [CONTEXT.md](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/CONTEXT.md). | Accepted; **superseded 2026-12-02**: the UI uses the badges *Started as* and *Point of view* (ADR 0047); the glossary part stands |
| D29 | **Supporting Character** = every Cast member except the Starting Character, including while serving as POV. | Accepted |
| D30 | **Game / Storyteller** name the **Play Mode**; **Action / Story Direction** name the turn input. Storyteller accepts Story Direction only. | Accepted |
| D31 | Campaign trackers are **Game Trackers** (Game only); the feature is **Character tracking**. UI label becomes "Game trackers". | Accepted |
| D32 | Installation defaults flip **on** for cast editing, discovery, context and presets; history scan stays off. Operator flags act as a ceiling; unavailable campaign options show why. Existing installations keep current values until an operator changes them. | Accepted |
| D33 | The POV block is supplied even when Story Memory is off; NPC context stays Story Memory only, and the setting says so. | Accepted |
| D34 | The cast state and Starting Character cast row are created at campaign creation regardless of tracking setting; new turns always have a POV id. Existing campaigns get the row by migration. | Accepted |
| D35 | The POV block is dated ("as of turn N"); the latest accepted narration wins over older recorded state; a user State Edit wins until a later turn replaces it. | Accepted |
| D36 | **Flesh out** replaces Draft from story: one action, each proposal tagged "From the story" (quote-backed, existing rules) or "Suggested" (creative), accepted per field. | Accepted |
| D37 | Workstream B ships only if, on a ≥100-paragraph labelled fixture set, state-field false-fact rate ≤ 5%, stable-field precision does not regress, and inbox items per turn do not increase. | Accepted |
| D38 | New campaigns default to `unique_name` identity matching; frozen admissions keep their policy; ambiguous names still go to review. | Accepted |
| D39 | **New character for this scene** creates an Added Character, pinned for the next turn, not injected into the direction; it unpins once the story mentions it. | Accepted |
| D40 | **Play Mode is locked** once the first turn is accepted. Game ↔ Storyteller can change only during setup. Within Game, Action-only ↔ Flexible stays changeable. Enforced in the single campaign-update path ([world-repository.ts:1317](../../../packages/database/src/world-repository.ts)); the mode control is disabled in legacy Story, Nexus and web-next editors. Existing campaigns lock in their current mode; history is unchanged. Replaces round-1 Q8 (stale trackers after a switch), which no longer arises. | User |

### Review round 2 (2026-11-30)

Narration is second person ([story-prompt.ts:106](../../../packages/contracts/src/story-prompt.ts)), so most Starting Character facts read "You …". *(Builder call)* The POV block carries only the current situation fields; the protagonist profile already reaches the story prompt through its existing path.

| # | Decision | Source |
| --- | --- | --- |
| D41 | "You"/"your" in narration resolve to that turn's POV Character (via the turn's POV id) for situation fields. "You" inside dialogue is excluded by the sentence-scoped speech rule. Lasting details phrased with "you" still go to review. | Accepted |
| D42 | Add **structured appearance** (existing authored sub-paths: hair, eyes, build, distinguishing features, etc.) to tracked fields for every character, and a **status** field (alive / dead / missing / departed). Dead or departed characters leave NPC context unless directly referenced; a later observation cannot silently revert dead. Attitude toward the POV Character and affiliation are follow-up work. Requires a cast archive version bump, readers before writers. | Accepted |
| D43 | Any character with an **authored profile** (Starting Character and Starting Cast) gets lasting changes as review proposals; situation fields update automatically. Discovered and Added Characters keep automatic lasting-detail publication under strict rules. | Accepted |
| D44 | Auto flesh out runs once when the character is created, from world, current scene and the first quote; invented values are tagged "Suggested". It never re-runs automatically. | Accepted |
| D45 | Auto photo waits until the character has at least one appearance value (story or accepted Flesh out). Manual Generate with no appearance warns, then allows. | Accepted |
| D46 | No spending cap in this work. At most one automatic Flesh out and one automatic photo per character, through the optional lane, never auto-retried. The Characters workspace shows automatic call counts per campaign. A spending cap is follow-up work. | Accepted |
| D47 | Accepted Flesh out values follow the existing rewind rule. Photos survive rewind unless the character only existed after the rewind point. | Accepted |
| D48 | Campaign character photos are stored at campaign scope with **Save to my library**; world-authoring photos at world scope, frozen per published version. Library selections are linked, not copied, and travel with branches and archives like illustrations. | Accepted |

### Review round 3 (2026-11-30)

| # | Decision | Source |
| --- | --- | --- |
| D49 | **Status** updates automatically for every character, including authored ones. Review is required to revert from dead, and for any status change supported only by a speaker's claim. A dead or missing Starting Character still receives the POV block; ending the campaign is the user's decision. | Accepted |
| D50 | **Release order:** one readers-only release first (all new formats parsed, archived, imported: POV id, Starting Character observations, new fields, photos, `story-only-v2`), then one writer release per workstream in order A → B → C → D, each behind its gate, each a backup/rollback boundary. | Accepted |
| D51 | Existing `appearance.description` values are not split or sent to a provider. They appear as a derived, read-only **Other visual details** value; Flesh out can sort them into structured fields; photo generation falls back to them when structured fields are empty. | Accepted |
| D52 | UI surfaces: Flesh out, photos, status, POV situation and the tracking setting go in the shared Characters workspace (both Story clients). World photos go in the Nexus world editor. Campaign creation in both clients gets Play Mode and the tracking setting. Web-next shared-editor adoption stays deferred. | Accepted; **superseded 2026-12-02**: web-next adopts the shared editor, Nexus first (D-R7, ADR 0047) |

## 3. Goals

- Facts about any character are picked up from normal narrative prose, not only from literal "Name is X" sentences.
- The Starting Character has a structured, dated, source-linked current situation the story model always receives.
- A thin NPC can become a usable profile in one click, and automatically when the user opts in.
- Every character can carry a reference photo, from any of three sources.
- No new code assumes there is exactly one protagonist for tracking or context purposes.

## 4. Non-goals (for this round)

- ~~The POV selection dialog and chapter switching flow.~~ Selector withdrawn from non-goals 2026-12-02 ([character editor redesign](2026-12-02-character-editor-redesign-design.md)); chapter records remain out of scope.
- Per-character stat ownership: moving campaign stats under a character, giving NPCs stats, or switching active stat sets (direction recorded in D14).
- Any Game-mode behaviour of the new features beyond "does not break Game campaigns".
- ~~Merging the Starting Character's profile editor into the Supporting Character editor.~~ Withdrawn 2026-12-02 ([character editor redesign](2026-12-02-character-editor-redesign-design.md), ADR 0047).
- Using reference photos as image-provider inputs for illustrations.
- A user-editable portrait style setting (D17).
- Relationship edges between supporting characters.

## 5. Anti-goals (would be a failure even if it works)

- The story silently rewrites the user's authored Starting Character profile.
- Generated (fleshed-out) content is recorded as if the story established it, overriding real evidence.
- A wrong automatic fact cannot be traced to its quote and undone.
- Auto features run paid provider calls the user did not opt into.
- POV readiness is faked: e.g. a `povCharacterId` column that later code ignores, forcing a backfill when switching ships.

## 6. Current state (relevant facts)

- **Starting Character**: has a cast row (`origin.kind = "protagonist"`) whose profile mirrors the separate campaign protagonist profile. Discovery is told not to edit it; observation writes are blocked ([campaign-cast-repository.ts:564](../../../packages/database/src/campaign-cast-repository.ts)); context selection excludes it. Its dynamic situation lives only in free-text continuity summary, canonical facts and trackers.
- **Starting Cast**: seeded at creation when selected, or on first narrated appearance; both require `CAST_PRESETS_ENABLED` (default off). World roster entries are marked Playable, Supporting or Both.
- **Fact validator**: literal subject–predicate–value matching; paragraph-wide speech and negation vetoes; keyword field cues ([campaign-cast-discovery.ts](../../../packages/domain/src/campaign-cast-discovery.ts)).
- **Generation**: Draft from story copies only exact quotes into blank fields; Suggest cast exists only at world level.
- **Images**: an asset library exists (origins generated/uploaded/imported; scopes campaign/world/owner_library/shared). No character–image link. Illustrations use a text visual reference only; image providers accept no reference image.
- **Turn modes**: each turn resolves to `action` (mechanics, RPG assessment) or `scene` (Story Direction) ([generation.ts:32](../../../packages/contracts/src/generation.ts)).

## 7. Workstreams and proposed approach

Build order: **A → B → C → D**, with E later. A comes first because it defines what a tracked "character" is for everything else.

### A. Uniform character tracking and POV readiness

- Allow `observe` commands on the Starting Character's cast row **for state fields only** (`state.location`, `state.condition`, `state.clothing`, `story.goals`). Stable fields stay owned by the protagonist profile authority.
- Discovery input stops marking the protagonist as "do not edit"; validator accepts state observations for it under the same rules as NPCs.
- Lasting-change candidates for the Starting Character become inbox items of a new kind, **profile edit proposal**, whose accept action saves through the protagonist profile path.
- Add `povCharacterId` to accepted turns (default: Starting Character's cast id; migration fills existing turns with it).
- Refactor context selection to accept `povCharacterId`; emit a dedicated POV block (current situation + key authored fields) outside the NPC allocation. Version the context policy.
- User state edits on the Starting Character follow the existing State Edit precedence.
- Lexical mentions run whenever character editing is enabled, independent of auto-match (D24).
- One **Character tracking** setting (*Off* / *Track characters* / *Track and use in story*) maps onto the existing flags; raw flags remain for operators (D24).
- `povCharacterId` and Starting Character observations enter Campaign Archives, branches and transfers; this needs a cast/campaign archive version bump with readers deployed before writers.

### B. Relaxed fact validation

As in the review, finding 1: sentence-scoped speech and negation checks; pronoun subjects resolved within the paragraph for state fields when exactly one candidate matches; broader condition/clothing cues; stable fields keep strict attribution. New frozen policy identifier so existing admissions replay unchanged. Requires a labelled fixture set and before/after metrics (facts per turn, inbox items per turn, false-fact rate).

### C. In-campaign generation

- **Flesh out** (any character): one provider call proposes values for blank fields from world premise/tone, campaign prompt/style settings, current profile and evidence, and current scene (D22). Preview → accept/edit → saved as `campaign_edit` (authored provenance). Reuses Draft-from-story preview UI and `edit_authored_profile`. *(Builder call)* For the Starting Character, accepted values save through the protagonist profile path, matching D1.
- **Auto flesh out**: per-character flag + campaign default; triggers once on character creation (and optionally on explicit re-run). Output becomes an inbox item.
- **New character for this scene**: campaign-scoped Suggest cast using current scene/location; accepted suggestions become Added Characters.
- Provider calls go through the existing text capacity lane and are attributed to the campaign.

### D. Reference photos

- Character ↔ asset link (one current photo per character, with history) for cast characters and world roster characters.
- Sources: upload, library picker, generate (image provider, prompt from appearance fields, through the existing illustration safety path).
- Per-character Auto-generate flag + campaign default for new NPCs.
- World authoring gets a photo control per roster character; published world versions freeze the photo; campaigns copy it on seeding and may override (D23).
- Portrait style per D17/D18.
- Include in archives, branches and transfers like other campaign assets; world photos travel with System Archives.

### Mode presentation (alongside A)

Rename the styles to Game / Storyteller, audit Storyteller prompts for game data, and hide mechanics in Storyteller character sheets (section 8).

### E. Later

POV selection dialog; per-character stats (D14); editable portrait style; photo-conditioned illustrations; relationships.

## 8. Game vs Storyteller modes (D11, D13–D16)

**Existing mechanism.** Each campaign has a turn-control style, changeable at any time and snapshotted into each generation job ([story-only campaign policy](../../architecture/story-only-campaign-policy.md), [campaign-generation-policy.ts](../../../packages/contracts/src/campaign-generation-policy.ts)). `flexible_scene` runs the `story_only` play mode: no RPG assessment, no event evaluation, no mechanics in narration; stored stats, triggers and pending events stay durable but unused.

**Verified current behaviour of Storyteller (`story_only`) turns** (source review 2026-11-30, not a test run):

| Game function | Sent to the story provider? | Updated by the turn? | Evidence |
| --- | --- | --- | --- |
| RPG stats | No — stripped from fiction authority in every mode | No — locked to stored value | [generation-context-planner.ts:22](../../../services/runtime/src/generation-context-planner.ts), [generation-execution-repository.ts:1704](../../../packages/database/src/generation-execution-repository.ts) |
| RPG assessment and roll | No — stage disabled | No | [campaign-generation-policy.ts](../../../packages/domain/src/campaign-generation-policy.ts) `generationStagePolicy` |
| Event triggers and pending events | No — stripped; evaluation stage disabled | No — locked | [generation-execution-repository.ts:1644-1652](../../../packages/database/src/generation-execution-repository.ts) |
| **Campaign trackers** (named text values with update rules) | **Yes** — kept unless the entry contains mechanics language | **Yes** — `tracker_updates` is applied in every mode | [generation-context-planner.ts:36](../../../services/runtime/src/generation-context-planner.ts), [generation-execution-repository.ts:1628](../../../packages/database/src/generation-execution-repository.ts), [story-prompt.ts:110](../../../packages/contracts/src/story-prompt.ts) |

**Gap:** trackers are a game function still active in Storyteller mode. The story output contract asks for `tracker_updates` in every mode, and the commit applies them. This contradicts D16 and is closed by D27 in this work.

**Character tracking is not a game function.** Discovery, Starting Character situation, Flesh out and photos are fiction-only and stay active in Storyteller mode; they are the Storyteller replacement for tracker-style state.

**Mode rule (in scope).**

| | Game | Storyteller |
| --- | --- | --- |
| Turn-control styles | `action_only`, `flexible_action` | `flexible_scene` |
| Player input | Action (optionally Story Direction in flexible) | Story Direction only |
| Stats, triggers, assessments | Used for the POV character | Not sent, not updated (verified); retained untouched |
| Campaign trackers | Sent and updated | **Today: sent and updated (gap).** Target (D27): not sent, not requested, not applied, hidden; retained |
| POV switch (later) | Requires the target to have their own stats (D14) | Any valid character; no stat requirement |
| Character tracking, Flesh out, photos | Same fiction-only behaviour | Same fiction-only behaviour |

**Work in this round.**
- Rename the three styles in settings and player controls to **Game** (with an Action-only / Flexible sub-choice) and **Storyteller**. Stored enum values do not change.
- Lock Game ↔ Storyteller after the first accepted turn (D40), with a clear error code and disabled controls that explain why.
- **Disable trackers in Storyteller (D27):**
  - Exclude trackers from fiction authority when the frozen play mode is `story_only` ([generation-context-planner.ts](../../../services/runtime/src/generation-context-planner.ts)).
  - Remove `tracker_updates` from the Storyteller output contract and supplement, and add "trackers are inactive" to the system supplement. Because the frozen supplement and its hash change, introduce protocol `story-only-v2`; jobs frozen under `story-only-v1` replay unchanged.
  - At commit, keep stored trackers unchanged for `story_only` jobs, as stats and triggers already are; ignore and log any returned `tracker_updates` ([generation-execution-repository.ts:1628](../../../packages/database/src/generation-execution-repository.ts)).
  - Exclude trackers from continuity review and repair inputs for Storyteller jobs.
  - Hide tracker editing and display in Storyteller campaigns; switching to Game shows them again with their stored values.
  - Update the [story-only campaign policy](../../architecture/story-only-campaign-policy.md) record and campaign archive provenance for the new protocol value.
- Add tests that fail if stats, triggers, assessments or trackers reach any Storyteller prompt: the story turn, choice repair, continuity review, discovery, Flesh out, New character for this scene, photo generation and the POV context block. The Starting Character profile's mechanics must be excluded explicitly.
- Add a commit-level test that a Storyteller turn leaves stats, triggers and trackers unchanged even when the provider returns `tracker_updates`, and that a Game turn still applies them.
- In Storyteller campaigns, hide stats/trackers/mechanics sections in the character sheet and editor; never delete them.

**Later (D14).** Stats become owned per playable character; today's campaign-level stats migrate to the Starting Character. Not designed here.

## 9. Open questions

None. Review rounds 1–3 resolved every open branch (D28–D52).

## 10. Constraints carried from the existing system

Owner/campaign/world-version isolation; append-only accepted turns; timeline-aware invalidation on rewind and correction; frozen authority per generation job; branch/transfer/archive portability with versioned readers deployed before writers; optional jobs never reject an accepted story; no silent paid provider calls.

## 11. Left to the builder

Table and column names, inbox item schema details, exact policy/prompt identifiers, UI layout within the existing Characters workspace, and test fixture composition — subject to the constraints above.

## 12. Follow-up work (out of scope, separate projects)

| Follow-up | Why deferred | Prerequisite |
| --- | --- | --- |
| **In-band cast updates** — the story turn response includes a validated `castUpdates` block; standalone discovery becomes the fallback (review finding 2). | Changes the story response contract in high-churn generation files; needs its own design and ADR. | Workstreams A and B, so the delta targets the uniform model and relaxed validator. |
| **POV selection dialog and chapter switching** | Postponed by D8. | Workstream A (`povCharacterId`, POV context input). |
| **Per-character stats** — stats owned by each playable character; Game-mode POV switch activates them (D14). | Out of scope by D15. | Mode presentation work in this brief. |
| **Editable portrait style** | Out of scope by D17. | Workstream D. |
| **Photo-conditioned illustrations** | D12; image providers accept no reference image today. | Workstream D. |
| **Relationship edges between characters** | Explicit non-goal. | — |
| **Attitude toward the POV Character and affiliation fields** | D42 limits new fields to structured appearance and status. | Workstream A field changes. |
| **Spending cap for automatic provider calls** | D46. | Workstreams C and D. |
| **Choose a different Play Mode when branching** | Gives a clean way to change mode after D40's lock; branches already copy the mode. | D40. |
