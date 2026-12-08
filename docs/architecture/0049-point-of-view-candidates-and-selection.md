# ADR 0049: Point-of-View Candidates and per-turn selection

## Status

Accepted 2026-12-02. Extends [ADR 0046](./0046-point-of-view-character-per-turn.md). Supersedes D8 and D19 of the [character tracking design](../superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md). The readers shipped in Phase 2, the candidate writers in Phases 4 and 5, and the server side of switching in Phase 8a (2026-12-07; see [As shipped](#as-shipped-in-phase-8a)). The selector is Phase 8b (2026-12-07; see [As built in Phase 8b](#as-built-in-phase-8b)). Records §7.6–§7.7 of the [character editor redesign brief](../superpowers/specs/2026-12-02-character-editor-redesign-design.md); terms follow [CONTEXT.md](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/CONTEXT.md).

## Context

ADR 0046 records each turn's Point-of-View Character id, but D8 postponed switching. D19 made every Cast member not removed or ignored a valid choice, bystanders included.

Generation also assumes the Starting Character is "you". `selectedCharacterAuthority` is always built from `campaign.character_profile` as rank-0 protected authority ([generation-context-planner.ts](../../services/runtime/src/generation-context-planner.ts), lines 79–82 and 240–263). Cast context excludes the Starting Character ([campaign-cast-context.ts](../../packages/domain/src/campaign-cast-context.ts)). Illustrations read only the campaign's profile and snapshot ([illustration-image-job-adapter.ts](../../services/runtime/src/illustration-image-job-adapter.ts)). Jobs freeze `characterProfileRevision` and its fingerprint in `GenerationBaseIdentityV3` ([generation-authority.ts](../../packages/database/src/generation-authority.ts)).

## Decision

**Point-of-View Candidates.** Each Cast member carries an explicit candidate value in the cast journal (D-R12). World roster entries store `pointOfViewEligible`; absent means false for supporting entries and true for playable or both entries, so old world versions need no migration. Seeding a Starting Cast Character copies its world value. Discovered and Added Characters start false. Cast rows that predate the field read as false. The Starting Character is always a candidate: nothing is stored, the server treats it as true and the UI shows it locked (D-R13). Game campaigns hide the setting and keep stored values (D-R26). Unticking the current Point-of-View Character is allowed with a warning; the next turn falls back and past turns are unchanged (D-R23). Dead, missing or departed candidates stay selectable with their status shown (D-R15).

**Selection.** Storyteller campaigns only (D-R3), and only with Story Memory on and character context in effect (D-R27, added 2026-12-06). Without that context the campaign stays with the Starting Character. A story-viewer selector lists the candidates with their last known location and its turn (D-R22, D-R25). Its default is the latest accepted turn's recorded id. If that character is no longer a candidate, the default falls back to the merge target when merged and a candidate, otherwise to the Starting Character. Each submission sends `pointOfViewCharacterId`. Retry and regenerate reuse the id frozen in that turn's job.

**Validation.** At submission and again at commit, under the campaign lock, the server requires a cast character of this campaign (`pov_not_in_cast`), a candidate (`pov_not_eligible`), not removed or merged away (`pov_character_unavailable`), and Storyteller mode for any id other than the Starting Character's (`pov_game_mode`). At submission, such an id also requires a job frozen with character context (`pov_context_unavailable`); the commit uses the job's frozen context policy. A concurrent untick, removal or merge fails the commit as a recoverable job with `pov_character_unavailable`; the story text is kept for resubmission. The id is written to `turns.pov_character_id`. There is still no mutable campaign pointer; the per-turn id remains the only stored point-of-view history. Recorded ids are never rewritten: readers display a merged-away id as its merge target, and *Undo merge* restores the original. Switching to a character elsewhere needs no presence check; the switch note carries their dated last known situation.

**Generation.** Tracking R1 delivers point-of-view-aware context selection, the situation block outside the Supporting Character budget (D10, D33, D35), and resolution of narration "you" to the recorded id (D41). This decision adds the rest (B-3):

- Protected character authority follows the Point-of-View Character: the Starting Character's profile authority, or another character's projected cast profile, still rank 0 and protected.
- When the Starting Character is not the Point-of-View Character, cast context, lexical mentions and entity references treat it like any other non-point-of-view Cast member under the normal budget. It remains the Starting Character and never becomes a Supporting Character (D-R19).
- Second person always addresses the Point-of-View Character. A switch adds one line, "Point of view changes to {name}.", and is otherwise unmarked (D-R20).
- Illustrations use the Point-of-View Character's visual reference.
- New context policy and story prompt identity versions are frozen per job; older jobs replay unchanged.
- A new generation base identity, `GenerationBaseIdentityV5` (after the existing cast-aware `generation-base-v4` in [generation-context.ts](../../packages/application/src/memory/generation-context.ts)), freezes the Point-of-View Character's id and profile fingerprint so stale-job detection survives a switch.
- Storyteller prompts carry no game data, including from the new authority source (D16).

## As shipped in Phase 8a

Where this differs from the decision above, this section is current.

- **Only a switch changes a job.** The new protocol, context policies and base identity are frozen only when the chosen character is not the Starting Character, or when an earlier accepted turn was led by somebody else. Every other job is byte-identical to the previous release.
- **The model is told who led which turns.** "You" in an old passage means that turn's character. Each switched request carries a short history of who led the turns and names the character of the latest scene.
- **Chronicle finds turns by their leader.** A led turn rarely names its own character, so a direction that names them also searches the turns they led ([ADR 0028](./0028-chunked-chronicle-retrieval.md#turns-found-by-their-leader-2026-12-07)).
- **The check runs at claim too,** not only at submission and commit. A job that fails it cannot be retried. The player's direction is kept; the generated text is not added to the story.
- **A replacement repeats a past choice.** It follows a merge and does not need the candidate tick, but the character must exist at the turn before it.
- **Illustrations use the turn's character as they looked then,** and never fall back to the Starting Character.

## As built in Phase 8b

- **One control, both clients.** The Nexus Story page and both presentations of the web-next Story page use the same selector element and the same state (`packages/client-core/src/characters/point-of-view-selector.ts`). Only their styles differ.
- **The player's choice lives on the page.** It is kept across refreshes while the character is still offered, and it is not stored. A reload during generation takes it from the saved submission.
- **Choices belong to their turn's character.** They are hidden while another character is selected.
- **Pin stays hidden on the Starting Character,** whoever is current, because the server refuses it.

## Alternatives rejected

- **Any Cast member is a candidate (D19).** It floods the selector with incidental characters and gives authors no say.
- **A mutable campaign pointer.** Rejected again for the reasons in ADR 0046: it loses per-turn history.
- **Only characters present in the scene.** A mention is not presence ([ADR 0041](./0041-campaign-cast-unique-name-matching.md)), so any presence check would be guesswork.
- **Third-person narration, or narration person chosen per campaign.** Second person addressing the controlled character keeps one voice and one meaning of "you" for tracking.
- **Keeping the Starting Character's profile as protected authority after a switch.** The model would write the wrong person as "you".

## Consequences

- New persisted shapes and job inputs: world and cast `pointOfViewEligible` (System Archive roster schema and cast archive v7), the `pointOfViewCharacterId` job input, the new context policy and prompt identities, and the new base identity. Phase 2 ships their readers with no writers. The world editor writer (Phase 4), the cast writer (Phase 5) and Phase 8 are each a rollback boundary with a runbook entry; Phase 8 also requires tracking R1.
- Older binaries refuse the new world field and cast archive v7.
- Game mode is untouched. Switching there waits for per-character stats (D14).
- Tests must cover: a switched turn's protected authority and cast context; the illustration reference; each validation code, the commit race and Game-mode refusal; retry and regenerate reusing the frozen id; older-job replay; rewind, branch and merge display; and D16.
