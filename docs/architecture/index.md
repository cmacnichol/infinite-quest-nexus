# Architecture decisions

Architecture decision records (ADRs) preserve consequential design decisions and their tradeoffs. Concept pages synthesize current behavior across the complete decision history; later decisions may refine a compatibility detail from an earlier record.

See also [Repository Overview](./repository-overview.md) for project-goal/naming/target-architecture/repo-structure context (moved out of `AGENTS.md` on 2026-08-01), [../runbooks/deployment.md](../runbooks/deployment.md) for the Compose/Swarm deployment runbook, and [../workflows/testing.md](../workflows/testing.md) for the detailed test matrix.

## Cross-cutting guidance

- [Identity and ownership, including deferred OIDC design](../concepts/identity-and-ownership.md)
- [Scene context and mechanics: pending review](./scene-context-mechanics-review.md)

## Persistence, jobs, and migrations

- [ADR 0001: PostgreSQL owns campaigns and Chronicle memory](./0001-postgresql-chronicle.md)
- [ADR 0002: PostgreSQL provides the initial durable worker queue](./0002-postgresql-worker-jobs.md)
- [ADR 0009: Automatic coordinated schema migrations](./0009-automatic-schema-migrations.md)
- [ADR 0030: Separate System Archives from disaster recovery](./0030-separate-system-archives-from-disaster-recovery.md)
- [ADR 0031: Import System Archives only into empty destinations](./0031-empty-destination-system-imports.md)
- [ADR 0032: System Archives preserve portable authority and original assets](./0032-system-archives-preserve-portable-authority.md)
- [ADR 0033: System Archives use versioned deterministic logical contracts](./0033-versioned-deterministic-system-archives.md)
- [ADR 0034: System transfers are durable, staged, and auditable](./0034-durable-staged-system-transfers.md)
- [ADR 0035: Unify portable data transfer without removing specialized formats](./0035-unified-data-transfer-experience.md)
- [ADR 0036: Disaster recovery is an operator-managed isolated restore](./0036-operator-managed-disaster-recovery.md)
- [ADR 0037: Every persisted domain has an explicit portability classification](./0037-exhaustive-portability-classification.md)
- [ADR 0038: Durable AI authoring proposals have bounded operational retention](./0038-durable-ai-authoring-retention.md)
- [ADR 0056: Campaign deletion keeps import records](./0056-campaign-deletion-keeps-import-records.md)

## Story Engine and Chronicle

- [ADR 0003: The worker owns text generation](./0003-worker-owned-story-engine.md)
- [ADR 0004: Player and Story Engine bridge](./0004-player-story-engine-bridge.md)
- [ADR 0005: Typed private story orchestration](./0005-typed-private-story-orchestration.md)
- [ADR 0006: Campaign-scoped semantic Chronicle](./0006-campaign-scoped-semantic-chronicle.md)
- [ADR 0010: Dynamic Chronicle context](./0010-dynamic-chronicle-context.md)
- [ADR 0011: Provider-reported campaign costs](./0011-provider-reported-campaign-costs.md)
- [ADR 0012: Provider transport deadlines](./0012-provider-transport-deadlines.md)
- [ADR 0017: Staged latest-turn replacement](./0017-staged-latest-turn-replacement.md)
- [ADR 0018: Canonical facts use structured, rebuildable projections](./0018-structured-canonical-fact-projections.md)
- [ADR 0024: Chronicle entity identity is scoped and derived](./0024-scoped-chronicle-entity-identity.md)
- [ADR 0029: Chronicle turn retrieval audits are versioned, atomic provenance](./0029-chronicle-turn-retrieval-audit.md)
- [ADR 0020: Retire the legacy player from the runtime](./0020-retire-legacy-player-runtime.md)
- [Story-only campaign policy](./story-only-campaign-policy.md)
- [ADR 0021: Typed turn input and optional intent classification](./0021-turn-input-intent-classification.md)
- [ADR 0024: Central Prompt Library](./0024-central-prompt-library.md)
- [ADR 0039: Implicit Prompt Override Acknowledgement](./0039-implicit-prompt-override-acknowledgement.md)
- [ADR 0040: Versioned history-coverage context enrollment](./0040-history-coverage-context.md)
- [ADR 0052: Stable-prefix story context](./0052-stable-prefix-story-context.md)
- [ADR 0041: Graduated campaign cast identity matching](./0041-campaign-cast-unique-name-matching.md)
- [ADR 0048: Confident character matching](./0048-confident-character-matching.md)
- [Task 10 B1 generation boundary completion audit](../review/2026-08-03-task-10-b1-completion.md)

## World Library and characters

- [ADR 0007: World Library versioning](./0007-world-library-versioning.md)
- [ADR 0013: Playable-character rosters and campaign snapshots](./0013-playable-character-rosters.md)
- [ADR 0014: Roster-only world character guidance](./0014-roster-only-world-character-guidance.md)
- [ADR 0015: Deletable unused world versions](./0015-deletable-unused-world-versions.md)
- [ADR 0016: Reviewed character authoring](./0016-reviewed-character-authoring.md)
- [ADR 0019: Cross-world campaign transfer creates an independent copy](./0019-cross-world-campaign-transfer.md)
- [ADR 0023: Structured world and campaign character profiles](./0023-structured-character-profiles.md)
- [ADR 0042: Unified character editor and starting cast](./0042-unified-character-editor-and-starting-cast.md)
- [ADR 0043: Shared campaign cast reference translation](./0043-shared-campaign-cast-reference-translation.md)
- [ADR 0046: Point-of-View Character recorded per turn](./0046-point-of-view-character-per-turn.md)
- [ADR 0047: One campaign character editor](./0047-one-campaign-character-editor.md)
- [ADR 0049: Point-of-View Candidates and per-turn selection](./0049-point-of-view-candidates-and-selection.md)
- [ADR 0050: LM Studio structured output transport](./0050-lm-studio-structured-output.md)
- [ADR 0051: The cast journal owns the Starting Character profile](./0051-cast-journal-owns-starting-character-profile.md)
- [ADR 0055: An imported Infinite Worlds world keeps its original file](./0055-infinite-worlds-original-source.md)
- [ADR 0057: An illustration prompt describes the people of its passage](./0057-illustration-cast-list.md)
- [ADR 0058: Portraits go with a picture request as reference photos](./0058-illustration-reference-photos.md)
- [ADR 0059: A generated character comes back complete](./0059-complete-generated-characters.md)
- [ADR 0060: An Auxiliary model does supporting work](./0060-auxiliary-model.md)
- [ADR 0061: A compatible profile can name its server](./0061-named-compatible-server.md)
- [ADR 0062: Reported context limits keep their meaning](./0062-reported-context-limits.md)
- [ADR 0063: Tracking records whole outfits, and a picture decides clothes per person](./0063-tracked-outfits.md)
- [ADR 0064: A picture is read by its content when its file has moved](./0064-restored-picture-files.md)
- [ADR 0065: A receipt for an interrupted provider attempt names what it covers](./0065-receipts-for-interrupted-provider-attempts.md)
- [ADR 0066: The new interface at the start address](./0066-new-interface-at-the-start-address.md)

ADR 0014 supersedes only the backward-compatibility portions of ADR 0013 that allowed legacy top-level character guidance to remain authoritative. It does not supersede structured rosters or campaign character snapshots.

## Illustrations

- [ADR 0008: Independent durable illustration pipeline](./0008-independent-illustration-pipeline.md)
- [ADR 0023: Structured world and campaign character profiles](./0023-structured-character-profiles.md)
- [Proposal: Context-aware image library and PhotoSwipe browser](./image-library-enhancement-proposal.md)
- [Future enhancement: Image Library Phase 6](./image-library-phase-6-future-enhancement.md)

## Client and application boundaries

- [ADR 0028: Modular client and application boundaries](./0028-modular-client-and-application-boundaries.md)

## Operating guidance

The ADRs define the System Archive, specialized-format, and disaster-recovery boundaries. For the current default-off release status, exact environment variables, transfer procedure, acknowledgements, and recovery checklist, use [System data transfer](../nexus-guide/operations/system-data-transfer.md). For exact-installation recovery, use [Back up and restore Nexus](../operations/backup-restore.md).

## Reading historical decisions

Some early ADRs refer to the legacy player bridge or to provider work that was implemented later. Preserve that chronology when reading the records. For current deployment and product behavior, use the active guides and concept pages and follow their links back to the relevant decisions.

ADR 0020 supersedes ADR 0004's runtime-routing decision. ADR 0004 remains the historical record of the temporary migration bridge.

The [Story-only campaign policy](./story-only-campaign-policy.md) supersedes
ADR 0021 for active turn handling. ADR 0021 remains the historical record of
the retired Auto-classifier design and older persisted rows.

ADR numbers are not unique across the full history: `0011` and `0024` each name two distinct records, and ADR 0028 was renumbered from a third collision at `0026`. Cite ADRs by filename rather than by number.
