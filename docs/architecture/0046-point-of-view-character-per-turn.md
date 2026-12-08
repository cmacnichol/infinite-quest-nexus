# ADR 0046: Point-of-View Character recorded per turn

## Status

Accepted 2026-11-30. Release R0 shipped the readers: it parses, carries and archives the recorded id. The writer ships in release R1b: migration `0144` backfills every null id with the Starting Character's cast id, and the generation commit writes the id and fills any earlier null (see [Campaign cast operations](../runbooks/campaign-cast.md#character-tracking-r1b-writers)). It is part of release R1 of the [character tracking design](../superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md). The design reserved the number 0045, which [ADR 0045](./0045-current-state-edits-yield-to-newer-story-evidence.md) had already taken, so this record is 0046.

## Context

Character tracking must work for a story told from more than one character's view. The glossary separates the Starting Character, which is fixed for the campaign, from the Point-of-View Character, which is the Cast member the player controls for a turn (design D7, D28, D29). Switching the Point-of-View Character in the UI is postponed (D8), but the tracking model has to be ready for it so that history written now stays correct later.

## Decision

The Starting Character is fixed per campaign. Each accepted turn records the id of its Point-of-View Character (D9). Until switching exists, that id is always the Starting Character.

Character tracking and generation context take the Point-of-View Character id as an input and do not hard-code the Starting Character (D10). The current situation of that character is always supplied, outside the Supporting Character budget.

"You" and "your" in narration resolve to the turn's Point-of-View Character, through the turn's recorded id, for situation fields (D41). "You" inside dialogue is excluded by the sentence-scoped speech rule, and lasting details phrased with "you" still go to review. The speech rule is specified in the design's [relaxed fact validation](../superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md#b-relaxed-fact-validation) workstream.

The id is stored as `turns.pov_character_id` (migration 0137). It is a plain column with no foreign key, so rewinding, branching and archive restore never fail on a cast row that is not yet present. A null id marks a turn whose writer did not record a Point-of-View Character. This includes turns accepted by R0 during a binary rollback. Whether a null was written before R1 is not a reliable predicate, because an R0 node can accept a turn after a rollback. The R1-or-later migration (0144) therefore backfills all existing nulls with the Starting Character's cast id once, after that row exists for every campaign (design section 7A and D34). Readers still treat a null id as the Starting Character, for example for a turn accepted by an R0 node after a rollback, so code that reads the id keeps that fallback.

## Alternatives rejected

- A single mutable protagonist pointer on the campaign. It loses history, because a past turn could no longer say whose view it was told from, and switching would force a backfill of earlier turns.
- Chapter records now. The design defers them (D20): each turn's id is the only stored Point-of-View data, and chapters can later be derived from runs of the same id.

## Consequences

- Branch, transfer, Campaign Archive and System Archive carry the id. The System Archive emits it only when non-null, so an archive of a campaign without recorded ids is unchanged. System Archive import defers cast import and the id remap to the end of the import, so the remap also works when turns and cast fall in different domain shards.
- Migration 0144 backfills once and does not run again. A turn accepted by an R0 node after a rollback keeps a null id until the R1 generation commit accepts the campaign's next turn, which fills every earlier null in that campaign with the Starting Character's cast id.
- The Starting Character restriction on situation fields and the protagonist observe rule are writer rules for R1. The archive and the readers do not enforce them. Both rules are specified in the design's [uniform character tracking](../superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md#a-uniform-character-tracking-and-pov-readiness) workstream.
- R0 builds readers only (D50). The first R1 writer is a rollback boundary; see [Campaign cast operations](../runbooks/campaign-cast.md#character-tracking-r0-readers) and the [deployment runbook](../runbooks/deployment.md#character-tracking-r0-reader-rollout-and-rollback).
