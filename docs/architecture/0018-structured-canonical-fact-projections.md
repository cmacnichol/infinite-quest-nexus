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

Until now, any invalid ID in `supersedes_fact_ids` failed the commit (requirement R4 of the [prompt and memory remediation specification](../superpowers/plans/2026-09-05-nexus-prompt-memory-subagent-remediation-spec.md)). A finished turn was then lost over one reference.

The known cause was in the story prompt itself. At that time, it showed each recorded character field with an `evidenceId` of the form `<observation ID>:<field>`, for example for a character's current clothing. When the turn changes that field, a model can write the change as a canonical fact update and name the observation ID in `supersedes_fact_ids`. Two turns that failed in a live test on 2026-12-26 named such an ID. That ID was sent, but as the evidence of a character field and not as a fact, so it is not among the sent fact IDs. A model can also garble or invent an ID, also with an enforced response schema.

The commit now leaves out an ID that was not sent to the provider as a fact and matches no fact of this campaign, active or not. Such an ID can supersede nothing. The commit does not change the character observation either; its value is replaced only through character tracking or an edit. The update itself stays, as a plain addition when no other ID remains, and the accepted snapshot stores only the remaining IDs, so a rebuild gives the same result. If the model garbled the ID of a real fact, the older fact stays active beside the new one until a later turn or the user corrects it. The log event `unknown_superseded_fact_ids_ignored` carries counts and record identifiers, no story text and no fact ID. The raw provider answer stays with the generation attempt.

The commit still refuses the whole turn with `invalid_fact_supersession` in these cases:

- The ID was sent, but its fact is no longer active, belongs to another world version, or is outside this campaign.
- The ID matches a fact of this campaign that was not sent.
- The IDs sent to the provider were not recorded.

The lookup for an unsent ID stays inside the owner and campaign. An unsent ID that happens to name a fact of another campaign is therefore treated like any other unknown ID: it is left out and changes nothing there, and the outcome does not reveal that the fact exists.

## Amendment 2026-12-26: The story prompt has no evidence IDs of character fields

The amendment above keeps a turn that names the evidence ID of a character field. This one removes the cause: new jobs no longer show that ID to the story model.

**Nothing in the prompt needs it.** No instruction mentions `evidenceId`, and no output field accepts one. The only reader is the evidence manifest for the [continuity review](story-context-integrity.md), which used to take the ID from the sent context. It now takes the ID from the character selection that the planner makes from the frozen snapshot. The manifest entry keeps the same source ID, role and priority. The reviewer still gets the value, authority and source of the field and cites the hash ID of the entry, so its prompt loses the evidence ID as well.

**The job freezes the change** as `context_options.castWireRevision = 2`. Append and replace-latest write it when the frozen policy sends the captured character fields (`cast-context-v2` or later). A client cannot set it.

- A job without the marker sends the same bytes as before, because a validated draft is bound to the exact request that produced it.
- A worker refuses a job with an unknown revision, or with a revision and an older character context, before any provider call. The job stops as `recoverable` with `generation_checkpoint_incompatible`.
- The marker is separate from the context protocol and from the key order, for the reason in point 5 of [ADR 0052](0052-stable-prefix-story-context.md). The order of the keys and the cache breakpoints do not change.

**The token budget for characters measures the text that is sent.** Without the IDs, three synthetic characters with eight fields each take 29% less text (3,932 instead of 5,552 characters). With twelve such characters and a budget of 3,000 tokens, 67 fields fit instead of 51.

These alternatives were refused:

- **A short label instead of the ID.** The model has no use for it, so it would only cost tokens.
- **The ID with an instruction not to use it as a fact ID.** The prompt already says that `supersedes_fact_ids` may contain only exact IDs copied from visible canonical facts, and the two turns failed all the same.
- **A new context protocol or a second stable layout.** Each would double the existing combinations or give the layout a second meaning.

The commit still leaves out an ID that belongs to no fact. Older jobs show the evidence IDs until they finish, the prompt has other record IDs such as `characterId`, and a model can garble or invent an ID.

## Consequences

- Paraphrased corrections can retire the intended fact without relying on string equality.
- Fact history and provenance remain inspectable while normal retrieval returns only facts active at the requested point in time.
- Chronicle can be deleted and rebuilt without losing canonical campaign state.
- Legacy imports require a bounded text-matching compatibility path until their snapshots are upgraded.
- Schema, contracts, validation, rebuild logic, and retrieval tests must evolve together, including owner, campaign, and historical-cutoff isolation tests.
