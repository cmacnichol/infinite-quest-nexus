# ADR 0018: Canonical facts use structured, rebuildable projections

## Status

Accepted

## Context

Chronicle currently supersedes canonical facts by comparing normalized text. A correction expressed with different wording can therefore leave an obsolete or contradictory fact active. Facts must support precise correction without making a derived memory index authoritative or weakening campaign and ownership boundaries.

## Decision

Accepted turn state snapshots carry structured canonical fact updates with explicit `supersedesFactIds`. Chronicle deterministically derives a stable identifier for every projected fact from its campaign, source turn, fact index, and sanitized content. The application validates supersession references against facts visible to the same owner and campaign at that turn. Chronicle projects the snapshots into one record per fact, including its source turn, active or superseded status, replacement reference when present, entity references, and provenance.

Identifier-based supersession is the primary path. Normalized-text matching remains only as a compatibility fallback while importing or rebuilding legacy snapshots that predate stable fact identifiers; new accepted snapshots must not depend on it.

The accepted turn ledger and its typed state snapshots remain authoritative. Structured fact records are derived, rebuildable projections and never rewrite accepted history. Rebuilds reproduce identifiers and supersession relationships from the snapshots rather than asking a model to infer them again.

Every projection, lookup, supersession, and retrieval query is constrained by owner and campaign. Historical or replacement generation additionally selects only facts established at or before its turn cutoff and applies only supersession events visible by that cutoff. Reusable world canon remains separately scoped by world and immutable world version.

## Amendment 2026-12-26: IDs that belong to nothing

Until now, any invalid ID in `supersedes_fact_ids` failed the commit (requirement R4 of the [prompt and memory remediation specification](../superpowers/plans/2026-09-05-nexus-prompt-memory-subagent-remediation-spec.md)). Local models sometimes garble or invent an ID, also with an enforced response schema, and a finished turn was then lost over one reference.

The commit now leaves out an ID that was not sent to the provider and matches no fact of this campaign, active or not. Such an ID can supersede nothing. The update itself stays, as a plain addition when no other ID remains, and the accepted snapshot stores only the remaining IDs, so a rebuild gives the same result. If the model garbled the ID of a real fact, the older fact stays active beside the new one until a later turn or the user corrects it. The log event `unknown_superseded_fact_ids_ignored` carries counts and record identifiers, no story text and no fact ID. The raw provider answer stays with the generation attempt.

The commit still refuses the whole turn with `invalid_fact_supersession` in these cases:

- The ID was sent, but its fact is no longer active, belongs to another world version, or is outside this campaign.
- The ID matches a fact of this campaign that was not sent.
- The IDs sent to the provider were not recorded.

The lookup for an unsent ID stays inside the owner and campaign. An unsent ID that happens to name a fact of another campaign is therefore treated like any other unknown ID: it is left out and changes nothing there, and the outcome does not reveal that the fact exists.

## Consequences

- Paraphrased corrections can retire the intended fact without relying on string equality.
- Fact history and provenance remain inspectable while normal retrieval returns only facts active at the requested point in time.
- Chronicle can be deleted and rebuilt without losing canonical campaign state.
- Legacy imports require a bounded text-matching compatibility path until their snapshots are upgraded.
- Schema, contracts, validation, rebuild logic, and retrieval tests must evolve together, including owner, campaign, and historical-cutoff isolation tests.
