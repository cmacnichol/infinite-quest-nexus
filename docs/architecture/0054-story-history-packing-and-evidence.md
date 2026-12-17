# ADR 0054 · Story history packing and evidence

## Status

Accepted for new Story Memory jobs on 16 December 2026.

## Decision

Append and replace-latest freeze `context_options.historyRevision = 2` whenever the job has a Story Memory policy. This includes campaigns with character tracking off. Only jobs with history coverage also freeze [the stable prefix](0052-stable-prefix-story-context.md) as `contextLayout = "stable-prefix-v1"`. Other policies retain their existing key order and omit the ledger and protected-fact sections. The existing cache breakpoints and frozen writer and reviewer limits still apply.

The server owns these markers. A job without a revision retains its original selection and evidence manifest, including a job that already has the stable layout. A worker refuses unknown revisions, a revision without a policy, and layouts inconsistent with a revision 2 policy before contacting a provider.

1. Protect the base scene. For append this is the latest accepted turn. For replacement it is the predecessor of the turn being replaced. Reserve eligible facts and ledger directions. Measure the net additional cost of the newest contiguous earlier narrations against that reservation. Stop on a gap or the first binding limit.
2. Remove a represented ledger direction only when its source, mode, turn and bounded intent agree. Count it separately from budget omissions. Distinguish uninspected older turns, missing rows inside the inspected window, unsafe directions and oversized sources. A ledger entry describes intent.
3. Retrieve candidates against the reserved IDs. Whole accepted turns carry independently identified intent and effective narration. Keep the full searchable document in Chronicle. Suppress equivalent intent already sent and redundant continuity records. Preserve distinct historical outcomes and intentional clears. Use the same projected content in planning and review.
4. After whole-record packing, history coverage tries up to eight eligible narrative excerpts in rank order. Other policies retain their existing retry pass. Check certified source hashes and spans, narration boundaries and the complete writer and reviewer envelopes. Leave canonical facts whole. Expose the measurement guard separately from measured overflow.
5. Bind the typed evidence to its producing request with `generation-evidence-v2`. Intent and open threads cannot establish object possession. An ambiguous citation is uncertain. The accepted turn ledger, effective corrections and campaign state continue to own the facts.

On a sanitized 33-turn fixture the writer retained all 33 directions and outcomes at 32k while serialized size fell from 48,800 to 42,505 bytes. At 12k the same 22 directions fit alongside 16 outcomes, up from 14. These are serializer measurements.

## Effective options and observability

The campaign supplies the context target. The output reserve and complete provider envelope cap the usable space. Generation asks Chronicle for full parent records using a retrieval recency parameter of eight. This parameter neither sets the size of the entire retrieval pool nor chooses the writer's recent narration. History coverage can capture eleven earlier turns. The policy targets one or three turns including the base scene. Only a policy with verified spans allows excerpts.

The append and replacement APIs still validate deprecated `context.budgetTokens`, `context.compression` and `context.recentTurns` and preserve the previous defaults in the idempotency fingerprint. New clients send an empty context unless they have a model-window override. New jobs store the campaign budget and policy. Enqueue and duplicate responses expose `effectiveContext`. The optional model window remains a limit.

The queue records `context_options.routeSettingsSource` for prepared routes. Only a matching profile, model and revision with a profile-derived route may supply cached limits, response formats and the cache marker to preview. Jobs submitted with one-off overrides and historical jobs without provenance cannot establish these defaults.

The [Story preview](../nexus-guide/chronicle/context-preview.md) estimates the next append using the authority snapshot and the same two planning passes. It can use the saved embedding configuration without submitting a Story turn. The accepted view reads only completed results joined to the current campaign, world version, owner and accepted turn. It validates the serialized body hash and returns fixed section labels, counts and retrieval metadata. Provider prompt reuse is a reported count. Comparing message sections identifies where two inputs diverge, without explaining a provider's eviction or scheduling decisions.

The [token calibration report](../review/2026-12-16-story-token-estimates.md) records the held-out oMLX checks. The existing estimates and safety allowances remain in force. Dense identifiers can exceed the estimate even with that allowance.

## Deployment

Drain pending jobs before upgrading the API and workers together. Older drafts that omitted fact IDs from split requests can fail the revised binding check. Drain jobs before downgrading. A worker predating this decision cannot interpret the new evidence or the shared request reference described in [Story context integrity](story-context-integrity.md). See the [deployment runbook](../runbooks/deployment.md#stable-prefix-story-context-rollback-boundary). No accepted turns, prompts in historical jobs or database tables need rewriting.
