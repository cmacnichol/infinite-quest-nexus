# Current capabilities

This page summarizes behavior implemented in the current repository. It is not a roadmap.

## Platform and persistence

- PostgreSQL 18-compatible local deployment with pgvector 0.8.6
- Idempotent initial-user bootstrap through the stable `initial-owner` system key
- Automatic online schema migrations coordinated with PostgreSQL advisory locking
- File-based secret inputs for database and credential-encryption values
- User ownership and campaign/world isolation constraints
- Content-addressed generated-asset storage
- Slim universal navigation across Dashboard, Story, Setup, and About, with Story-only Markdown and illustrated PDF export

## Nexus dashboard

- Activity summary for available worlds, open campaigns, accepted turns, and provider-reported API fees
- Searchable horizontal world and campaign card carousels
- World details with direct handoff to World Management
- Basic campaign creation with name and character selection while other settings use system defaults
- Advanced-creation handoff to Campaign Management
- Immediate Story launch and opening-turn submission after basic campaign creation
- Campaign-card resume at the latest accepted scene
- Generated world covers displayed in world cards; campaign-card artwork remains deferred

## World Library

- Editable world drafts with optimistic revisions
- Structured overview, lore, rules, entities, relationships, events, statistics, trackers, and playable-character rosters
- Manual and provider-assisted reviewed character authoring
- Immutable numbered world-version publication
- Version history with version numbers that are never reused
- Safe deletion of unused published versions
- Fork provenance and independent editable forks
- Archive, restore, guarded permanent deletion, and portable export/import
- Infinite Worlds JSON and TXT import workflows with preview and validation
- Infinite Worlds character profiles filled from the source, marks for characters that need expansion, and the original file kept with the world

## Campaigns

- Campaign creation from an exact immutable world version
- Selected playable-character snapshots isolated from later world edits
- Campaign switching and latest-turn resume in the player experience
- Independent default story response length
- Campaign turn-control styles for Actions only, Action, and Story Direction
- Frozen policy provenance retained across retry, branch, and portable export
- Explicit campaign migration to a newer version of the same world
- Append-only accepted-turn history across migration
- Archive, guarded deletion, rewind, and branch workflows
- Credential-free portable campaign export
- Provider-reported campaign cost ledger when a provider supplies cost data
- Separate text-generation, image-generation, and Chronicle-memory campaign cost categories

## Story interface transition

- The replacement Fold-out Story interface is available at `/app/story` and `/app/story/:campaignId`.
- The legacy Story Player remains available at `/story` and `/story/:campaignId` during the coexistence period; neither route redirects to the other.
- Both interfaces use the server-authoritative campaign, accepted-turn, generation, state, and illustration contracts. Replacement presentation policies are shared through `@infinite-quest/client-core` and browser API adapters through `@infinite-quest/client-web`.
- A future cutover requires recorded disposable-runtime parity evidence from [the Story interface smoke test](../workflows/story-interface-smoke-test.md), including legacy and replacement views of the same campaign. Until then, the legacy route is neither deprecated nor removed.

## Chronicle

- Accepted-turn ledger as the recovery source of truth
- Fiction-only Chronicle records derived from accepted action and narration
- Complete, balanced, compact, summary, and automatic context modes
- Typed living summaries, canonical facts, open threads, and summary checkpoints
- Budgeted world canon, campaign canon, and current-scene prompt scopes
- PostgreSQL full-text, entity, recency, relevance, and chronology retrieval
- Optional campaign-scoped semantic retrieval with lexical fallback
- Independent embedding provider, model, task-prefix, batch, health, and reindex configuration
- Durable replica-safe Chronicle rebuild and embedding jobs
- Context metrics and sanitized context preview

## Story Engine

- Durable PostgreSQL-backed generation jobs with leases and idempotency keys
- Database-state prompt bootstrap for every turn and model switch
- Typed private assessment, percentile resolution, triggers, and retry-stable mechanics
- Strict structured-output validation and mechanic-leak detection
- Output-limit recovery and recoverable job states
- Atomic accepted-turn, campaign-state, and Chronicle commits
- Pending-job resume after a browser refresh
- Typed Action and Story Direction prompt contracts; Story Direction skips RPG,
  event, and independent scene-coverage stages while preserving dormant state
- Four distinct generated directions plus a bounded choice-only repair path
- Live streaming of provisional narration text to the Story Player during generation, where the provider supports it — token deltas are persisted to `generation_jobs.partial_output` and pushed to the browser over SSE (`GET /generation-jobs/:jobId/stream`), rendered as draft text until the accepted turn commits (see `docs/operations/deferred-improvements.md` "Stream provisional story narration during generation" for what's still missing from the target architecture)
- Rejected or incomplete generations cannot mutate accepted campaign state

## Providers

- User-owned encrypted provider profiles
- Separate roles for story text, Chronicle embeddings, and illustrations
- An optional Auxiliary model for Flesh out, scene character suggestions, picture prompts, single world characters, character tracking, and the choices and picture prompts of Storyteller turns, with the story model as the fallback and a choice for each campaign. See [Auxiliary model](../nexus-guide/providers/auxiliary.md).
- LM Studio native text generation and loaded-model discovery
- OpenRouter, Manifest, and generic OpenAI-compatible text adapters
- LM Studio and compatible embedding requests
- OpenRouter image generation, separate asynchronous Sogni Creative Workflow and Sogni Supernet SDK illustration adapters, and generic compatible image endpoints
- Independent endpoints, credentials, models, health, timeouts, and defaults for every role
- Safe transport diagnostics that exclude credentials and prompt bodies

## Illustrations

- Optional accepted-turn image jobs and provisional streaming illustration jobs; see the [lifecycle and open validation-boundary conflict](../concepts/illustration-pipeline.md#provisional-streaming-path-and-open-contract-conflict)
- Direct turn illustrations use the requested image profile or the campaign image assignment, including before a campaign saves segment settings.
- Segment settings keep their own image profile and model, format, size, aspect, quality, retry policy and image count. Automatic generation requires an explicit segment provider. Before the first save, the campaign editor uses the effective image provider’s default count.
- Durable world-cover generation through the default image provider from new-world and edit-world workflows
- Adapter-specific Sogni profile defaults and recovery: Creative Workflow uses caller-controlled idempotency; Supernet SDK adds network/model controls and has a documented submit-boundary recovery limitation. See [Sogni configuration](../nexus-guide/providers/sogni.md).
- Replica-safe retries that never rerun or reject story narration
- Fiction-only image prompts that exclude mechanics, scratchpads, and private reasoning
- Base64 and restricted-download PNG, JPEG, and WebP signature validation, with temporary provider URLs excluded from durable metadata
- Stored-asset display, prompt editing, and regeneration
- Successful story completion when images are disabled or generation fails

## Deployment

- Local two-container Compose steady state: `infinitequest-app` and PostgreSQL
- Combined `all` role plus explicit `api`, `worker`, and `migrate` roles
- Liveness and database/pgvector readiness endpoints
- Swarm stack with independently scalable API and worker services
- External PostgreSQL and Swarm-secret configuration
- Shared generated-asset path and conservative rolling update policies
- VitePress documentation validation on pull requests and automatic GitHub Pages deployment from `main`

## Deliberate current limitations

- Interactive login and OIDC are deferred; deployments must remain on the intended trusted network.
- Image and embedding providers are optional and never required for accepted text generation.
- The root legacy source is retained only as an unshipped historical reference; `/` and `/index.html` enter the active Nexus application.
