# Character Editor, automatic matching and point-of-view redesign

Status: **Approved 2026-12-02** after design review (§11) and two grilling rounds (§8). All phases are built. Release 9c, the last part of Phase 9, waits for 9b to run for one release. The [handoff](../../review/2026-12-06-character-editor-redesign-handoff.md) has the state of each pull request. Baseline: `main` at `2fb32003`.

This brief starts a complete redesign of character editing, automatic character matching and point-of-view switching, with one aim: make them easier to use. It gathers every character change since the unified editor work (2026-11-08) and the R0 reader release (#221–#223), reverses several earlier decisions, and proposes a phased plan. Task-level implementation plans follow per phase once this brief is approved.

Terms follow `CONTEXT.md` → *Characters and cast*. Prose says "point of view" or "Point-of-View Character"; `pov` appears only in identifiers.

## 1. Scope

| Surface | In scope | What it is for |
| --- | --- | --- |
| **World editor — character roster** | Yes, redesigned | Author the world's characters: the **eligible Starting Characters** a new campaign can begin as, and the **Starting Cast** a campaign begins with. |
| **Campaign Characters workspace** | Yes, redesigned | One editor for every Cast member of a running campaign, the Starting Character included. |
| **Automatic matching and review** | Yes, redesigned | How story-found characters are matched to known ones, and how the user handles what could not be matched. |
| **Point-of-view selector** | Yes, new | A selector in the story viewer (Storyteller mode) listing the characters marked *Available as point of view*. The chosen character is identified to the provider as the Point-of-View Character without the player writing it. |
| **Campaign creation character selector** | **No — stays as it is** | Only picks the Starting Character (and ticks Starting Cast) from what the world authored. It is a picker, not an editor. |

## 2. Decisions this brief reverses or supersedes

From the [character tracking design](2026-11-30-character-tracking-and-cast-generation-design.md) (2026-11-30):

| Earlier decision | Now |
| --- | --- |
| §4 non-goal: *Merging the Starting Character's profile editor into the Supporting Character editor.* | **Withdrawn.** In a campaign, the Starting Character and Supporting Characters are edited in one editor. |
| §4 non-goal: *The POV selection dialog and chapter switching flow*; §7E lists the dialog under Later. | **Withdrawn for the selector** (§7.7). Chapter records stay out of scope (D20). |
| **D8**: switching UI postponed. | **Superseded** by D-R3: the story-viewer selector is built here. |
| **D19**: any Cast member not removed or ignored is a valid Point-of-View Character; a thin profile prompts Flesh out. | **Superseded** by D-R12: eligibility is an explicit *Available as point of view* setting. The Flesh out prompt is kept: choosing a thin-profile character in the selector offers Flesh out without blocking. |
| **D52**: web-next shared-editor adoption stays deferred. | **Superseded** by D-R7: web-next adopts the shared editor in this redesign, after Nexus in each phase. |
| **D28**: UI may keep the label "Main character" for the Point-of-View Character. | **Superseded**: the UI uses the badges *Started as* and *Point of view*. |

From ADRs: ADR 0042's "context-specific adapters" become one field policy (§7.1); ADR 0041's rule that identity matching "does not alter aliases" is superseded by D-R16 (§7.5).

Why the editor split no longer holds:

- The Starting Character is only the character the campaign *began* with (D7, D28), not "the player" for the whole campaign.
- In Storyteller mode the player can switch the point of view to another character. A separate main-character editor would then edit the wrong person.
- The Starting Character already has a cast row and will, from tracking R1, receive state Observations (D41) and review proposals for lasting changes (D43), like a Starting Cast Character with an authored profile. R0 only reads these shapes; turns record a point-of-view id only once the R1 writer ships (ADR 0046).
- The 2026-12-01 [UI review](../../review/2026-12-01-character-tracking-ui-review.md) found several doors to one person in both apps (§4.2).

Unchanged: the Starting Character is fixed per campaign (ADR 0046), cannot be removed or merged, and its authored profile outranks story Observations for lasting fields (D1, D21, D43).

## 3. Changes this redesign must incorporate

Nothing below may regress.

| Source | What it gave |
| --- | --- |
| [Unified editor and starting cast](2026-11-08-unified-character-editor-and-starting-cast-design.md), ADR 0042 | One field registry; Character use `campaignUse` (playable / supporting / both); `startingCastDefault`, `alwaysInContext`; Starting Cast with authored origin + campaign edits; editor contexts `world-draft`, `campaign-main`, `campaign-preset`, `campaign-supporting`. |
| [Nexus authoring workspace](2026-11-14-nexus-character-authoring-workspace-design.md) | Registry-grouped sections, Organize, retained guidance, duplicate-name protection. |
| [Review dismissal and retraction](2026-11-14-character-review-dismissal-and-retraction-design.md), ADR 0044 | Source-scoped dismissals and restore; Retraction with preview. |
| [Editor usability](2026-11-15-character-editor-usability-design.md) (#213), ADR 0045 | Roster badges (B4), tracking status (B5), live search (B6), edit on the sheet with per-path write routing (B7), fenced Undo (B8), provenance (B9), *This is wrong* (B10), conflict picker (B11), State Edit precedence (B1). Follow-ups: dirty tracking, inline sheet disposal, navigation guard, save-completion guard. |
| AI help | *Refine one section with AI* (both world editors); world *Suggest cast*; Draft from story (to be replaced by Flesh out, D36). |
| Web-next world workspace | Mechanics table editor, registry field guidance, Use and context flags on Identity, open existing characters on Review. |
| Matching: ADR 0041, auto-match plan, #208, #212 | `unique_name` identity policy; detach (undo an automatic attachment); deterministic mentions; merge/promote with preview; installation Settings for matching and merging; review decisions. |
| R0 readers (#221, ADR 0046) | Readers for: point-of-view id per turn, Starting Character state Observations, structured appearance and `state.status`, campaign and world photo links, campaign character settings, cast archive v6. |
| #222, #223 | Readable unique field labels, current last-seen for the Starting Character, review counts that agree, web-next tab titles; tracking continues after a permanently failed turn. |
| Tracking design R1–R4 | Point-of-view-aware context (D10), Starting Character situation (A), relaxed validation (B), Flesh out (C), photos (D), Character tracking setting (D24), Storyteller hides mechanics (§8). |

## 4. Current state and problems

### 4.1 World editor roster

- Nexus authors world characters in the legacy `nexus.js` character dialog (`characterCampaignUse`, `characterStartingCastDefault`, `characterAlwaysInContext` at [nexus.js:3145](../../../apps/web/src/nexus.js)), wrapped by `character-editor/workspace.ts`. **The same dialog also hosts the Nexus campaign main-character editor** (`openCampaignCharacterDialog`, [nexus.js:4588](../../../apps/web/src/nexus.js), mounting `mountMainCharacterWorkspace` at line 4684). Web-next uses `character-workspace-page.ts` / `world-editor-character-workspace.ts`.
- The roster is one flat list. Whether a character is a possible Starting Character, a Starting Cast Character or both is a select inside each form, so an author cannot see who a new campaign can start as and who it starts with.
- Adding a Starting Cast Character and adding a playable character use the same path; the author must change Character use afterwards. Suggest cast creates supporting entries; AI character generation creates playable ones.
- Mechanics are shown for supporting entries although they are applied only to a selected Starting Character.

### 4.2 Campaign editor split

| Concern | Starting Character | Supporting Characters |
| --- | --- | --- |
| Storage | `campaign.character_profile` (own revision), mirrored into its cast row ([campaign-cast-repository.ts:128](../../../packages/database/src/campaign-cast-repository.ts)) | Cast journal |
| Write endpoint | `PUT /api/v1/campaigns/:id/character-profile` (+ `/organize`) ([server.ts:1505](../../../services/api/src/server.ts)) | Cast routes |
| Server guard | Cast mutations throw `cast_protagonist_read_only` (repository lines 881, 941, 1121, 1185, 1281, 1299, 1438); candidate review allows only `dismiss` ([campaign-cast-candidate-repository.ts:131](../../../packages/database/src/campaign-cast-candidate-repository.ts)). The 422 response carries `editorDestination` ([campaign-cast-routes.ts:70-73](../../../services/api/src/campaign-cast-routes.ts)). | — |
| Generation lock | Profile saves are refused while a generation is active ([story.js:5925](../../../apps/web/src/story.js)); jobs freeze `characterProfileRevision` and fingerprint (`GenerationBaseIdentityV3` and the cast-aware `GenerationBaseIdentityV4`, [generation-authority.ts](../../../packages/database/src/generation-authority.ts)) | Cast writes refuse with `cast_generation_active` |
| Editor context | `campaign-main` ([editor-model.ts:5](../../../packages/client-core/src/characters/editor-model.ts)) | `campaign-preset`, `campaign-supporting` |
| Nexus doors | 1. Story *Edit Character Profile* dialog ([story.js:5922](../../../apps/web/src/story.js), [story.html:40](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/apps/web/public/story.html)) using `createCampaignMainController` / `createCharacterProfileForm` from `character-editor/campaign-main-form.ts`. 2. Nexus campaign dialog `openCampaignCharacterDialog` reusing the world `characterDialog` with `mountMainCharacterWorkspace`. 3. "Edit main character" (`openProtagonist`) in the Characters panel ([campaign-cast-panel.ts:410](../../../apps/web/src/campaign-cast-panel.ts)). | Characters panel |
| web-next doors | Folio *Character* page (`character-profile-form.ts`, `campaign-editor-page.ts`) and a `kind: "main"` branch in [characters-workspace.ts](../../../apps/web-next/src/characters-workspace.ts) | Characters dialog under Campaign Tools |
| Provenance / lifecycle | None | Badges; Pin, Ignore, Remove, Restore, Merge, Undo merge, Add to world draft |

Plus the UI review's findings: Characters hidden in Setup / Campaign Tools; bare-button lists; up to 15 per-field Edit buttons and a separate "Edit character"; actions before information; no status, photo or point-of-view indicator.

### 4.3 Story generation assumes the Starting Character is "you"

- Every story prompt sends the Starting Character's full authored profile as protected authority (`selectedCharacterAuthority`, rank 0, `semanticRole: "character_authority"`; [generation-context-planner.ts:79-82, 240-263](../../../services/runtime/src/generation-context-planner.ts), [chronicle-generation-context.ts:165-168](../../../packages/database/src/chronicle-generation-context.ts)), built from `campaign.character_profile`.
- Cast context, lexical mentions and entity references exclude the Starting Character ([campaign-cast-context.ts:57, 186](../../../packages/domain/src/campaign-cast-context.ts), [campaign-cast-mentions.ts:31](../../../packages/domain/src/campaign-cast-mentions.ts), [entity-references.ts:175](../../../packages/domain/src/entity-references.ts)).
- Illustrations always use the Starting Character's visual reference ([illustration-image-job-adapter.ts:410, 453](../../../services/runtime/src/illustration-image-job-adapter.ts), [generation-executor-adapter.ts:3078](../../../services/runtime/src/generation-executor-adapter.ts)).

Tracking R1 (D10) makes context selection take a point-of-view id and adds a situation block, but with the id always equal to the Starting Character. Nothing yet swaps the protected authority when the point of view is someone else.

### 4.4 Automatic matching and review

- **Matching is installation-wide and off by default.** The identity policy is chosen only from the installation flag `CAST_AUTO_MATCH_ENABLED` (`unique_name` when on, else `strict`; [provider-application-composition.ts:410](../../../services/runtime/src/provider-application-composition.ts)). It defaults to `false` ([config.ts:311](../../../packages/database/src/config.ts)) and was not among the flags D32 turns on. There is no per-campaign matching setting, and D38 (new campaigns default to `unique_name`) is not implemented.
- **Strict needs corroboration** that ordinary prose almost never gives, so most returning characters land in review.
- **Review is a wall.** 25 items as chip buttons; duplicates (a first name next to the full name, the same person twice) and non-characters ("your father", "manager") are listed like real people.
- **One at a time, no suggestion.** A free-text box plus a separate dropdown; no likely match pre-selected.
- **Automatic attachments are invisible.** Detach exists, but nothing lists what was matched automatically.
- **Settings are scattered** across installation Settings and per-campaign tracking options.

## 5. Goals

1. **World editor shows the campaign's starting line-up.** *Can start as* and *Starts in the story* groups, each with its own Add, so authors add an eligible Starting Character or a Starting Cast Character directly.
2. **One campaign editor.** Every Cast member opens the same page in one Characters workspace, reached from a visible control in the story view of both apps.
3. **Differences are field policy, not editor type.** Visibility, ownership and save target are decided per field from origin, Play Mode and capabilities — never from "is this the main character".
4. **Point-of-view-ready everywhere.** *Started as* and *Point of view* are independent. Neither the editor nor story generation treats the Starting Character as the controlled character once the point of view moves.
5. **Read-first pages** with one editing model and rare actions in an overflow menu.
6. **Matching needs less of the user.** Confident matches happen automatically and are visible and undoable; uncertain ones arrive grouped, with a suggested answer, and can be settled in bulk; non-characters do not reach review.
7. **Switch point of view without writing it.** In Storyteller mode the player picks from a selector in the story viewer; the provider is told who the Point-of-View Character is.
8. **Shared everywhere.** World and campaign editors render from the same `client-core` model and components; Nexus and web-next reach parity, web-next in its own design system.

## 6. Non-goals

- Changing the campaign creation selector (§1).
- Point-of-view switching in Game mode (needs per-character stats, D14).
- Chapter records (D20); runs of the same point-of-view id remain the only chapter data.
- Per-character stats (D14, D15). Mechanics stay campaign-owned this round.
- Making the Starting Character removable, mergeable or replaceable in a campaign.
- Changing world-version immutability or the world roster storage name (`playableCharacters`, ADR 0042).
- In-band cast updates from the story turn (tracking design §12).
- Relaxed fact validation itself (workstream B); matching here concerns *identity*, not field facts.

## 7. Proposed design

### 7.1 One shared editor, three hosts

| Host | Characters | Context |
| --- | --- | --- |
| World editor | Roster entries of a world draft | `world` |
| Campaign Characters workspace | Cast members | `campaign` |
| Review | A candidate being matched or created | `campaign` (create / attach preview) |

`campaign-main`, `campaign-preset` and `campaign-supporting` collapse into `campaign`. A pure function decides each field:

```
fieldPolicy(host, character, path, { playMode, capabilities, castVersion, generationActive })
  → { visible, editable, kind: "authored" | "correction" | "state", writeTarget, provenance, lockedReason }
```

- **Authored origin** (Starting Character, Starting Cast): stable fields are authored-profile edits with *Reset to world* where an origin value exists; story disagreements become review proposals (D43).
- **No authored origin** (Discovered, Added): stable fields are Corrections with "Story differs · Use story value" (B9).
- **State fields** (`state.location`, `state.condition`, `state.clothing`, `story.goals`, `state.status`): State Edits with B1 precedence for every origin. Status follows D49.
- **Mechanics**: in the world host, only when Character use is playable or both; in a campaign, only in Game mode on the Starting Character ("Campaign stats", D-R6). Hidden, never deleted, otherwise.
- **Generation lock**: fields that feed a frozen job identity (today the Starting Character's stable fields; after §7.7 also the current Point-of-View Character's) are locked while a generation is active, matching `story.js:5925`.
- In the world host, origin-dependent rows do not apply; the policy keys on Character use instead.

### 7.2 World editor roster

- **Can start as** and **Starts in the story** lists, with *Both* characters in each, marked once. Each list has its own **Add** (blank, from AI concept, or *Suggest cast* for the second), which presets Character use and `startingCastDefault`.
- A collapsed third list, **Available to the story**, holds supporting entries with Starting Cast default off.
- Moving a character between lists is a Character use change with an inline note on what it affects (selectable at campaign creation, ticked by default, mechanics applied).
- Same sections as the campaign editor: Identity, Appearance, Story, Mechanics (playable only), Notes, photo (D23). Refine with AI and Organize per section. Duplicate-name protection across lists.
- **Available as point of view** checkbox (D-R12, D-R14), stored as `pointOfViewEligible` on the roster entry. Defaults: absent means *false* for supporting entries and *true* for playable or both entries; the editor writes it only when the author changes it, so old world versions need no migration. A *Can start as* character shows it checked; that is the stored default, not a lock, because the lock applies only once a campaign starts as that character (D-R13).
- Validation: at least one *Can start as* character before publishing (surfaced in the editor). A name-only *Can start as* character is allowed with a "thin profile" warning and a Refine with AI shortcut (D-R11).
- Nexus moves **world mode** off the legacy `nexus.js` dialog onto shared components. The legacy dialog stays for **campaign mode** (`openCampaignCharacterDialog`) until Phase 5 retires it.

### 7.3 Campaign Characters workspace

- **Entry:** a visible *Characters* control in the story view. All three Nexus doors (§4.2) and the web-next folio editor close; the folio *Character* page becomes a link to the Starting Character's page; Characters leaves Campaign Tools.
- **List:** cards with photo or initials, name, role line, badges — *Started as*, *Point of view*, status, Pinned, Needs review (n), Conflict (n) — and "Last seen turn N". Instant search; filter chips. The Starting Character is listed first; no "Main" filter (D-R2).
- **Page:** summary header (photo, name, status, badges, current situation as of turn N) → Appearance → Story → Identity → Mechanics (Game only) → Notes. Section-level Edit (D-R4). Identity holds **Available as point of view** (locked on for the Starting Character).
- **Pin and Ignore (D-R5):** "is the Point-of-View Character" means the selector's current value (the latest accepted turn's recorded id unless the player has changed it). Pin is hidden for that character and shown for others; the Starting Character never offers Ignore.
- **Overflow menu:** Merge, Remove/Restore, Add to world draft, Undo merge, Ignore — each hidden where §7.4 forbids it. Tracking failures show as a banner with the untracked turn range and Retry.
- **One write router** in `client-core` maps `(character, path)` to a request. Until Phase 9 it hides the two storage authorities and splits any section save that spans profile-revision and cast-revision fields into ordered writes, or refuses it with a clear message. Undo (B8), fences, 409 *Compare latest*, dirty tracking, the navigation guard and the generation lock live in the router/controller.

### 7.4 Server rules for the Starting Character

Replace the blanket `cast_protagonist_read_only` with field- and action-level rules.

| Rule | Delivered by |
| --- | --- |
| State Observations on the Starting Character's cast row | Tracking R1 (§7A) |
| State Edits on its situation fields, with B1 precedence | Tracking R1 (§7A) |
| Profile edit proposals for lasting changes, accepted through the profile authority | Tracking R1 (§7A) |
| Status, photo, Flesh out acceptance | Tracking R1–R4 |
| State Edit **Undo**, **Retraction** of its Observations, review **accept/confirm** (not only dismiss) | **This brief** |
| Being the target of an automatic or reviewed match (records a mention or state Observation) | **This brief** (with §7.5) |
| Writing *Available as point of view* (always true for the Starting Character) | **This brief** |
| Refuse Remove, Merge (either side), Ignore, Promote, identity reassignment and detach of its identity with **`cast_starting_character_fixed`** | **This brief** |

Stable fields route to the profile authority (facade) until Phase 9.

**Retiring `cast_protagonist_read_only`:** keep emitting it, with its `editorDestination` payload, for one release after the new rules ship, for requests from older clients that still send protagonist writes the new rules refuse. Update the 422 mapping list (`campaign-cast-routes.ts:70`), the runbook rows ([campaign-cast.md:51, 60](../../runbooks/campaign-cast.md)) and the integration tests in the same phase.

### 7.5 Automatic matching and review

**Matching rules (server; frozen per admission, ADR 0041):**

- **Confident → attach automatically:**
  - exact unique name or alias match (`unique_name`);
  - **unique partial name**: a first or last name token that matches exactly one identity in the **complete campaign identity snapshot** (including ignored and omitted-hint identities) and no world-only roster name, and no other candidate in the passage. On by default from its first release (D-R8); the labelled fixture set measures it, it does not gate it;
  - **Learned alias**: only when the user confirms a match in review is the matched form added to the character's aliases (D-R16, D-R17). Automatic matches never teach aliases; a unique name part keeps matching through the partial-name rule. This supersedes ADR 0041's "does not alter aliases". Learned aliases are cast journal values with provenance ("Learned from turn N"), shown on the page and removable. Removing one affects future turns only; matches already made through it stay and remain individually undoable in *Matched automatically* (D-R24).
  - Every Automatic match keeps its evidence and is undoable (detach). Undoing a confirmed match also removes the Learned alias it taught.
- **Uncertain → review with a suggestion:** ambiguous names, model-declined matches, partial names with more than one candidate. The server returns a ranked suggested target and the reason.
- **Not a character → filtered:** role nouns and kinship or relational phrases ("your father", "the manager", "a guard") are not admitted as new identities. They may still record a mention when they resolve to a known character by alias. A user's *Not a character* answer becomes a per-campaign Non-character rule, listed and removable in matching settings (D-R10). A rule blocks only that exact phrase (case-insensitive, ignoring a leading article) from being proposed as a new character; it never blocks a phrase equal to a known name or alias, and never filters longer phrases that contain it (D-R18).
- The new rules form identity policy **`confident_v3`** with a new discovery prompt identifier. `castIdentityPolicySchema` gains the value in Phase 2 (readers) so frozen admissions decode after a rollback. Old admissions replay unchanged. Ambiguity is never auto-merged.

**Settings — matching becomes per campaign (new):**

- One *Character tracking and matching* section per campaign: tracking level (D24) and matching **Automatic when confident** (`confident_v3`) / **Always ask** (`strict`). Stored in campaign character settings (a new field beside `characterTracking`).
- `CAST_AUTO_MATCH_ENABLED` stays as the installation **ceiling**. Its default (B-1, approved) becomes **on**, and the upgrade that ships Phase 7 turns it on for existing installations unless an operator has explicitly saved it as off. This is a deliberate exception to D32's "existing installations keep current values", required by D-R9. When the ceiling is off, the campaign option shows why it is unavailable.
- New campaigns default to *Automatic when confident* (this implements D38). Existing campaigns are switched on upgrade (D-R9), for admissions after the upgrade only; the upgrade notice and the setting say so, and *Always ask* stays one click away.

**Review experience (both apps):**

- **Matched automatically** feed in the Characters workspace: recent automatic attachments and learned aliases, with the quote, the target and one-click *Not this person* (detach → back to review).
- **Needs attention** grouped by likely person, each group with its quotes and a pre-selected answer (*Same as {name}* / *New character* / *Not a character*). *Accept all suggestions* and per-group accept or dismiss; one item at a time remains available.
- Creating a new character from review: *New character* opens a short form with the name filled in and the story's details listed. *Create character* then opens the new character's page, which is the shared editor already filled from the evidence (the same path as Phase 5's *Add character*). There is no whole-page editor in create mode and no unsaved whole-page draft. *Accept all suggestions* creates *New character* groups under the proposed name without opening the form.
- Counts come from one server read so list, badge and pass progress agree (#222).
- Dismissals and restores keep ADR 0044 semantics.

### 7.6 Point-of-view eligibility

- Every Cast member has **Available as point of view**, a cast journal value. When a Starting Cast Character is seeded at campaign creation, or added from the world by the user, its world entry's value (stored or defaulted, §7.2) is copied. Discovered Characters start unchecked, and so do Added characters created by name. Cast rows that predate the field read as *false*, except the Starting Character.
- The Starting Character is always eligible: the value is not stored for it, the server treats it as true, and the checkbox is shown checked and locked (D-R13).
- Game campaigns hide the checkbox and keep stored values; the world editor always shows it (D-R26).
- Unticking the current Point-of-View Character is allowed with a warning; the next turn's selector falls back per §7.7 and past turns are unchanged (D-R23).
- An eligible character can be chosen unless removed or merged away. Dead, missing or departed characters stay selectable with their status shown (D-R15, D49).

### 7.7 Point-of-view selector and generation

**Selector (D-R3).**

- In Storyteller campaigns, the story viewer shows a **Point of view** selector beside the Story Direction input in both apps, listing eligible characters (photo or initials, name, status) and marking the current one. Choosing a thin-profile character offers Flesh out without blocking (D19's prompt kept). Until Flesh out ships, it shows a notice instead, "Only a name so far. The narrator will invent the rest.", with a link to the character's page (D-R29).
- The list updates as the cast changes. Each entry shows the character's last known location and the turn it dates from (D-R22).
- The selector shows the current Point-of-View Character (photo or initials and name), and the Story Direction placeholder names them: "What does Mara do?" (D-R25).
- Switching to a character who is elsewhere is allowed: the switch note carries their last known situation, dated, and the narrator moves the story to them (D-R22). No presence check is made; a mention is not presence (ADR 0041).
- Default value: the latest accepted turn's recorded id (null → Starting Character, ADR 0046). If that character is no longer eligible (unticked, removed, merged), the default falls back to the merge target when merged and eligible, otherwise to the Starting Character, with a notice.
- Game mode hides the selector.
- **Switching requires character context (D-R27).** The campaign needs Story Memory on and character context in effect: the installation flags and the campaign's Character tracking setting must both allow it. Without it the selector shows the Starting Character, cannot be changed, and says what to turn on. If context is turned off after a switch, the next turn falls back to the Starting Character with a notice; past turns are unchanged. Stored *Available as point of view* values are kept.

**Submission and server validation.**

- The chosen id is sent with every turn submission as `pointOfViewCharacterId`. Retry and regenerate of a turn reuse the id frozen in that turn's job; *Continue* sends the selector's current value.
- At submission and again at commit, the server checks, under the campaign lock: the id is a cast character of this campaign; it is eligible; it is not removed or merged away; and the campaign is in Storyteller mode. In Game mode any id other than the Starting Character's is refused. At submission, any id other than the Starting Character's is also refused when the job would be frozen without character context (D-R27); the commit uses the context policy frozen in the job. Codes: `pov_not_in_cast`, `pov_not_eligible`, `pov_character_unavailable`, `pov_game_mode`, `pov_context_unavailable`. A concurrent untick, removal or merge between submission and commit fails the commit as a recoverable job with `pov_character_unavailable`; the story text is not lost and the player can resubmit.
- The id is frozen into the generation job and written to `turns.pov_character_id` at commit. No mutable campaign pointer is added (ADR 0046).
- **History after a merge:** recorded ids are never rewritten. Readers resolve a merged-away id to its merge target for display; *Undo merge* restores the original display. Rewind and branch keep recorded ids.

**How the provider learns the Point-of-View Character** (split with tracking R1):

| Part | Delivered by |
| --- | --- |
| Context selection takes a point-of-view id; situation block for that character, outside the Supporting Character budget (D10, D33, D35) | Tracking R1 |
| "You"/"your" in narration resolve to the turn's recorded id for situation fields (D41) | Tracking R1 |
| Second-person narration always addresses the turn's Point-of-View Character; after a switch, the previous one is narrated in third person (D-R20) | Prompt wording: this brief |
| **Protected character authority follows the Point-of-View Character**: `selectedCharacterAuthority` is built from the Point-of-View Character's profile (Starting Character: profile authority; others: their projected cast profile), still rank 0 and protected | **This brief** |
| **The Starting Character is treated like other non-point-of-view Cast members** when it is not the Point-of-View Character: it enters cast context, lexical mentions and entity references under the normal budget. It remains the Starting Character, never a Supporting Character (D-R19) | **This brief** |
| A switch adds one line to the turn context: "Point of view changes to {name}." | **This brief** |
| Illustrations use the **Point-of-View Character's** visual reference (photo or appearance fields); the Starting Character's is used only when it is the Point-of-View Character | **This brief** |
| New context policy and story prompt identity versions, frozen per job; jobs frozen under older versions replay unchanged | **This brief** |
| The generation base identity freezes the Point-of-View Character's id and profile fingerprint in place of (or alongside) `characterProfileRevision`, so stale-job detection still works after a switch (the next version after the existing cast-aware `GenerationBaseIdentityV4`, here called V5) | **This brief** |
| Storyteller prompts carry no game data (D16), including from the new authority source | Both; tests here |

### 7.8 Copy

Badges **Started as** and **Point of view**; checkbox **Available as point of view**; world lists **Can start as**, **Starts in the story**, **Available to the story**; review answers **Same as {name}**, **New character**, **Not a character**; feed **Matched automatically**. Editor copy stops saying "main character".

## 8. Decisions (2026-12-02)

| # | Decision | Source |
| --- | --- | --- |
| D-R1 | Move the Starting Character's stable profile from `campaign.character_profile` into the cast journal, as the **last** phase, behind a write facade until then. | User |
| D-R2 | Drop the "Main" filter; list the Starting Character first. | User |
| D-R3 | Build point-of-view switching in this redesign as a **selector of eligible characters in the story viewer**, Storyteller mode only, changeable as the story progresses. Supersedes D8. No *Make point of view* action on the character page. | User |
| D-R4 | **Per-section Edit** on the character page, keeping per-path save routing, Undo and fences inside each section. | User |
| D-R5 | Pin hidden for the current Point-of-View Character (the selector's value), shown otherwise; the Starting Character never offers Ignore. | User; "current" defined in review |
| D-R6 | Campaign stats show on the Starting Character's page in Game mode, labelled "Campaign stats". | User |
| D-R7 | Nexus first in each phase; web-next follows in the same release train. Supersedes D52's deferral. | User |
| D-R8 | Unique partial-name matching attaches **automatically from its first release**, undoably. The fixture set measures it; it does not gate it. | User |
| D-R9 | Existing campaigns are **switched** to *Automatic when confident* on upgrade, for admissions after the upgrade only. | User |
| D-R10 | *Not a character* answers become a per-campaign rule, visible and removable in matching settings. | User |
| D-R11 | A *Can start as* world character with only a name may be published, with a warning. | User |
| D-R12 | Point-of-view eligibility is an explicit **Available as point of view** checkbox. Supersedes D19 (its Flesh out prompt is kept). The chosen character is identified to the provider without the player writing it. | User |
| D-R13 | The Starting Character is always eligible (checkbox locked on). | User |
| D-R14 | World authors set the checkbox in the world editor; it is the campaign default when the character is seeded and can be changed in the campaign. | User |
| D-R15 | Eligible characters are selectable unless removed or merged away; dead, missing and departed stay selectable with status shown. | User |
| D-R16 | Confirmed matches teach Learned aliases, with provenance, visible and removable; undoing the match removes them. Supersedes ADR 0041's alias clause. | User (confirmed 2026-12-02) |
| B-1 | `CAST_AUTO_MATCH_ENABLED` defaults on and is turned on at upgrade unless explicitly saved off (exception to D32). | User (approved 2026-12-02) |
| B-2 | Partial-name uniqueness is checked against the complete identity snapshot and world-only names, not only the passage. | User (confirmed 2026-12-02) |
| B-3 | The protected character authority, cast context, mentions and illustration reference follow the Point-of-View Character; this brief owns those changes, R1 owns the point-of-view-aware selection and situation block. | User (confirmed 2026-12-02) |

### Grilling round 1 (2026-12-02)

| # | Decision | Source |
| --- | --- | --- |
| D-R17 | Only user-confirmed matches teach Learned aliases; Automatic matches never do. | User |
| D-R18 | A Non-character rule blocks only its exact phrase as a new character, never a known name or alias, and never longer phrases containing it. | User |
| D-R19 | The Starting Character never becomes a Supporting Character. When it is not the Point-of-View Character, story context treats it like other non-point-of-view Cast members. | User |
| D-R20 | Second person always follows the Point-of-View Character; the switch note is the only marker of a switch. | User |
| D-R21 | Glossary adds Playable Character, Point-of-View Candidate, Automatic match, Learned alias and Non-character rule, and redefines Point-of-View Character and Supporting Character (`CONTEXT.md`). UI labels stay separate from these terms. | User |

### Grilling round 2 (2026-12-02)

| # | Decision | Source |
| --- | --- | --- |
| D-R22 | Switching to a character elsewhere cuts the story to them, using their dated last known situation; the selector shows each candidate's last known location and turn. No presence check. | User |
| D-R23 | Unticking the current Point-of-View Character is allowed with a warning; the selector falls back on the next turn. | User |
| D-R24 | Removing a Learned alias affects future turns only; past matches stay individually undoable. | User |
| D-R25 | The selector shows who the player is controlling, and the Story Direction placeholder names them. | User |
| D-R26 | *Available as point of view* is hidden in Game campaigns (values kept); the world editor always shows it. | User |

### Phase 8 planning (2026-12-06)

| # | Decision | Source |
| --- | --- | --- |
| D-R27 | Choosing a Point-of-View Character other than the Starting Character requires Story Memory and character context, because every character who can be chosen needs context. Campaigns without them stay with the Starting Character. | User; the selector, fallback and error code details in §7.7 are the agent's |
| D-R28 | Consistent appearance of other recurring characters in illustrations gets its own plan. Phase 8 only makes the existing visual reference follow the Point-of-View Character. | User |
| D-R29 | Choosing a character with a thin profile warns and is allowed. Until Flesh out ships, the notice links to the character's page. A Cast member is thin when it has nothing beyond a name. | User; the copy and the definition are the agent's proposal |

## 9. Phased plan

Each phase gets its own implementation plan in `docs/superpowers/plans/`, test-first, with review. "Rollback boundary" means the first writer of a new persisted shape (D50).

| Phase | Scope | Exit criteria |
| --- | --- | --- |
| **0. Record** | ADR 0047 (one campaign editor; supersessions in §2; amends ADR 0042). ADR 0048 (matching policy `confident_v3`, learned aliases superseding ADR 0041's clause, partial-name uniqueness, non-character rules, per-campaign matching, flag ceiling and upgrade switch). ADR 0049 (point-of-view eligibility, per-turn selection, validation codes, authority swap; extends ADR 0046). Update `CONTEXT.md` (Point-of-View Character chosen from eligible characters; Learned alias) and the tracking brief. | ADRs accepted; this brief Approved. |
| **1. Shared model** | `client-core`: `fieldPolicy`, `world` / `campaign` contexts, write router over both endpoints with split/refuse for mixed saves and the generation lock, unified sheet builder (drop `protagonist` / `main` branches in `sheet.ts`, `sheet-changes.ts`, `editor-model.ts`, `roster-presentation.ts`), shared section components. | Policy table tests for 4 origins × 2 Play Modes in the campaign host and 3 Character use values in the world host; review host create/attach cases; existing sheet, Undo and conflict tests unchanged in behaviour. Done (commit `3e1aafd2`). |
| **2. Readers** | Parse, carry, archive, branch, transfer, sync and import, with **no writers**: world `pointOfViewEligible` (System Archive world roster schema is `.strict()`, [system-archives.ts:383](../../../packages/contracts/src/system-archives.ts), so it must be added there); cast `pointOfViewEligible` and learned aliases (**cast archive v7**); campaign matching setting and *Not a character* rules; identity policy `confident_v3` in `castIdentityPolicySchema` and its prompt identifier; `pointOfViewCharacterId` job input; the new context policy and prompt identities; `GenerationBaseIdentityV5`. | Round-trip tests for Campaign Archive, System Archive, branch, transfer and sync; older-version refusal messages; rollback runbook entry. Done (commit `3935000c`). |
| **3. Server rules** | §7.4 rows owned by this brief, after or with tracking R1. `cast_starting_character_fixed`; compatibility window for `cast_protagonist_read_only`. | Integration tests per action × origin; runbook and 422 mapping updated. Done (commit `ea78bf80`). |
| **4. World editor** | Grouped lists and per-group Add in Nexus world mode (legacy dialog kept for campaign mode) and web-next; mechanics only for playable; `pointOfViewEligible` writer (**rollback boundary**); publish validation and thin-profile warning. | One-step Add for each list; campaign creation selector and starting-cast ticks behave exactly as before (regression tests). Done (commit `5ce9f463`). |
| **5. Campaign editor, Nexus** | Characters from the story view; cards; read-first page; section Edit; overflow menu; tracking banner; cast `pointOfViewEligible` writer (**rollback boundary**). Remove all three Nexus doors: the Story dialog and `campaign-main-form.ts`, `openCampaignCharacterDialog` with `mountMainCharacterWorkspace`, and `openProtagonist` in the Characters panel — once the router covers their saves (Organize included). | No second editor reachable; journeys for all four origins using Phase 3 rules; 390 / 1366 / 200 % zoom screenshots. Requires Phase 3 deployed. Done (commits `d6744198` and `73c727ce`). |
| **6. Campaign editor, web-next** | Same page in the web-next design system; folio *Character* becomes a link; Characters out of Campaign Tools. | Parity checklist against Phase 5. Done (commit `17e0cbb1`). |
| **7. Matching and review** | 7a server: `confident_v3` (partial names on, learned aliases, non-character filter and rules), suggested targets, single count read, per-campaign setting, flag ceiling default and upgrade switch (**rollback boundary**). 7b UI (Nexus, then web-next): Matched automatically feed, grouped Needs attention, bulk accept, create-from-review in the shared editor, settings section with the upgrade notice, and the Phase 5 and 6 follow-ups listed below this table. | Every automatic attachment and learned alias undoable; fixture metrics reported (review items per turn, wrong attachments); old admissions replay unchanged. 7a done (commit `3b34e71a`). 7b done (commit `73ceb773`). |
| **8. Point-of-view selector and generation** | §7.7: selector (Nexus, then web-next); submission, validation and codes; job freeze and commit write; authority swap, Starting Character in cast context, switch note, illustration reference; new context policy, prompt identity and `GenerationBaseIdentityV5` (**rollback boundary**). Requires tracking R1. | A switched turn's prompt carries the chosen character as protected authority and the Starting Character treated like other non-point-of-view Cast members (D-R19); illustrations use the chosen reference; validation, race, Game-mode and missing-context (D-R27) refusal tests; retry/regenerate reuse the frozen id; rewind, branch and merge display tests; D16 tests still pass. 8a merged as PR 251 and 8b, the selector, as PR 252 (both 2026-12-07). |
| **9. Consolidate authority** | Starting Character profile into the cast journal (D-R1); migrate readers (prompt authority, mechanics, archives, branch, transfer) and the generation base identity (keep stale-job detection; old identities replay); old route as a facade for one release. | Archive round-trip, branch and System Archive tests; stale-job detection tests; rehearsed rollback. Release 9a, the readers, merged as PR 253. Release 9b, the writer, is built on `feat/starting-profile-writer`. |
| **10. R2–R4 slots** | Flesh out, photos, Auto toggles and status behaviour land in their reserved slots as each tracking writer release ships. | Covered by those plans. |

**Follow-ups from Phases 5 and 6, done in Phase 7b (commit `73ceb773`).** All are in the shared Characters panel unless noted.

1. *Organize with AI* is disabled while a generation is running. Today it looks enabled and refuses to write.
2. With cast editing off, an open Starting Character page shows the generation lock when it starts, not only on Save.
3. *Add from world* does not overwrite a stored *Available as point of view* untick.
4. The Add form asks before it discards an unsaved name.
5. Text typed in the character search just before opening *Add from world* is still there on return.
6. web-next: a `#characters` link survives a panel that fails to open and the tools reload path, so a retry still opens it.
7. web-next: dark theme uses a dark `--shadow`.
8. Tests: the web-next story header is covered between 1081 and 1300px, and the opt-in world-library browser proof (`NEXUS_CAST_BROWSER_PROOF=1`) is repaired or removed.

The "Main character" fallback name became "Unnamed character" in Phase 9b. It is computed when the cast is read, so no stored profile changed.

Ordering: Phase 1 and the presentation parts of Phase 4 need no new persisted formats and can start before tracking R1. Every writer waits for Phase 2 readers to be deployed. Phases 3, 5, 7a and 8 change Starting Character write rules, admission policy or job input, so they land with or after R1.

## 10. Risks

- **Hotspots:** `apps/web-next/src/story-player-page.ts`, `services/api/src/server.ts`, `tests/unit/web-next-story-page.test.ts`, `tests/unit/story-player-ui.test.ts`, `packages/database/src/campaign-cast-repository.ts`, `services/runtime/src/generation-context-planner.ts`. Run `get_risk` before each phase touches them.
- **Legacy DOM:** the shared `nexus.js` character dialog serves world and campaign modes; Phase 4 must split them without breaking campaign mode, and Phase 5 must keep the generation-lock and recheck controls (`characterStatus`, `recheckCampaignCharacterGeneration`) when it removes the campaign path.
- **Two authorities until Phase 9:** mixed-revision section saves must be split or refused (§7.3).
- **Wrong automatic matches** are worse than extra review. Partial names and learned aliases are on from their first release (D-R8), so detach must be prominent in the Matched automatically feed and fixture metrics watched after release.
- **Prompt authority swap:** Phase 8 changes what the model treats as "you". Frozen jobs must replay under their captured versions; a wrong swap would rewrite the story's voice.
- **Compatibility:** four rollback boundaries (Phases 4, 5, 7a, 8) plus the Phase 9 migration; each needs a runbook entry. Older binaries reject the new world field in System Archives and cast archive v7.
- **Copy drift:** several suites assert "main character" strings; update deliberately.

## 11. Review record

A fresh-context review on 2026-12-02 (commit `cf6dad1e`) found one blocker and eight major issues, all addressed here: how the provider learns the Point-of-View Character (§4.3, §7.7, B-3); server rules needed before the editor phases (§7.4, Phase 3); the three Nexus doors and the shared legacy dialog (§4.2, Phases 4–5); missing readers (Phase 2); matching being installation-wide today (§4.4, §7.5, B-1); ADR 0041 alias and uniqueness rules (D-R16, B-2); point-of-view validation and history (§7.7); unrecorded supersessions (§2); and the generation base identity (§7.7, Phase 9). Minor fixes: point-of-view defaults and writers (§7.2, §7.6), factual corrections (§2, §4.2), `cast_protagonist_read_only` retirement (§7.4), terminology, and D-R5's meaning of "current".
