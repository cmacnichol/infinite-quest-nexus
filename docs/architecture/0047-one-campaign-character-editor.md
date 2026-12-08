# ADR 0047: One campaign character editor

## Status

Accepted 2026-12-02. No code implements it yet; the phases of the [character editor redesign](../superpowers/specs/2026-12-02-character-editor-redesign-design.md) deliver it. It supersedes the [character tracking design](../superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md)'s §4 non-goal "Merging the Starting Character's profile editor into the Supporting Character editor", the part of D28 that let the UI "keep the label 'Main character'", and D52's deferral of web-next shared-editor adoption. It amends [ADR 0042](./0042-unified-character-editor-and-starting-cast.md): its context-specific adapters become one field policy. Terms follow [CONTEXT.md](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/CONTEXT.md).

## Context

A campaign edits its Starting Character in one editor and its Supporting Characters in another. The split no longer holds.

The Starting Character is only the character the campaign began with (D7, D28). In Storyteller mode the player will be able to switch the Point-of-View Character to another Cast member ([ADR 0046](./0046-point-of-view-character-per-turn.md), [ADR 0049](./0049-point-of-view-candidates-and-selection.md)). A separate editor tied to the Starting Character would then edit the wrong person.

The Starting Character already has a cast row. From tracking R1 it receives state Observations (D41) and review proposals for lasting changes (D43), like a Starting Cast Character with an authored profile.

Both apps also offer several doors to the same person. Nexus has three, and web-next has a folio *Character* page beside its Characters dialog.

## Decision

In a campaign, every Cast member, the Starting Character included, is edited in one editor inside one Characters workspace, reached from a visible control in the story view. The Starting Character is listed first; there is no separate filter for it (D-R2). Each page edits one section at a time and keeps per-path save routing, Undo and fences inside the section (D-R4).

One shared editor serves three hosts: the world editor (context `world`), the campaign Characters workspace and review (both context `campaign`). The contexts `campaign-main`, `campaign-preset` and `campaign-supporting` collapse into `campaign`. Differences between characters come from a pure field policy keyed on host, origin, Play Mode and capabilities, never from editor type. Characters with an authored origin take authored-profile edits on stable fields; characters without one take Corrections; every origin takes State Edits with the precedence of [ADR 0045](./0045-current-state-edits-yield-to-newer-story-evidence.md). In Game mode the Starting Character's page shows campaign mechanics as "Campaign stats" (D-R6).

The Starting Character stays fixed for the campaign. It cannot be removed, merged on either side, ignored or promoted, and never becomes a Supporting Character (D-R19). Its authored profile outranks story Observations for lasting fields. Pin is hidden only for the current Point-of-View Character (D-R5).

The server replaces the blanket `cast_protagonist_read_only` guard with field- and action-level rules. Tracking R1 delivers state Observations, State Edits and profile proposals for the Starting Character. This decision adds State Edit Undo, Retraction, review accept and confirm, being the target of a match, and writing *Available as point of view*. Remove, Merge, Ignore, Promote, identity reassignment and detach of its identity are refused with `cast_starting_character_fixed`. The old code, with its `editorDestination` payload, is still emitted for one release for older clients that send writes the new rules refuse.

Two storage authorities remain for now: `campaign.character_profile` for the Starting Character's stable fields and the cast journal for everything else. One client write router in `client-core` hides them. It splits a section save that spans both revisions into ordered writes or refuses it, and owns the generation lock, Undo and conflict handling. The final phase moves the Starting Character profile into the cast journal (D-R1).

Nexus adopts each change first; web-next follows in the same release train (D-R7).

## Alternatives rejected

- **Keep separate editors.** Once the Point-of-View Character can switch, the dedicated editor no longer edits the controlled character.
- **Make Supporting Character mean "any Cast member that is not the Point-of-View Character".** Rejected by D-R19: the Starting Character would change category with each switch, and its authored-profile precedence and lifecycle rules would become unstable.
- **Consolidate storage first.** Moving the profile into the cast journal needs a migration, a generation base identity change and a rehearsed rollback. Doing it before the editor and server rules exist would make the riskiest step the first one.

## Consequences

- Clients drop the `protagonist` and `main` branches in the sheet and editor model, and both apps close every second door to the Starting Character. The web-next folio *Character* page becomes a link.
- The server rules ship in Phase 3, with or after tracking R1, and before the campaign editor phases. The 422 mapping, [campaign cast runbook](../runbooks/campaign-cast.md) rows and integration tests change in the same phase, and tests cover each action against each origin.
- Consolidation (Phase 9) needs its own migration, generation base identity change that keeps stale-job detection, and rollback rehearsal. The old profile route stays as a facade for one release.
- Rollback boundaries follow the redesign's phase plan. The Nexus campaign editor phase is one, because it first writes the cast *Available as point of view* value.
- The campaign creation selector is unchanged. It still only picks the Starting Character and ticks the Starting Cast.
