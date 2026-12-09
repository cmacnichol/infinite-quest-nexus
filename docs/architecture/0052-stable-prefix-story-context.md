# ADR 0052: Stable-prefix story context

## Status

Accepted 2026-12-08. The effect on live providers is not measured yet.

## Context

Many providers, and LM Studio, keep the start of a recent prompt. The next prompt costs less, or starts faster, as far as it repeats that start. The match ends at the first byte that differs.

A story request with history coverage sends `authoritative_context` in a fixed key order. In the original order, `cast` and `currentContinuity` came before `protectedFacts` and `storyLedger`. The first two change on each turn. The last two are large and mostly grow at their end, but they were never reused.

The table shows the share of a prompt that matches the previous turn from the start, with the system prompt. It is the mean of 628 pairs of consecutive turns stored in one local database, measured on 2026-12-07. The measurement only read sizes. "Switch" is the same pair with another `selectedCharacterId`, so it is simulated.

| Order | Same character | Same, turn 100 and later | Switch | Switch, turn 100 and later |
| --- | --- | --- | --- | --- |
| Original | 15% | 14% | 14% | 13% |
| Character, facts, ledger, the rest | 43% | 56% | 14% | 13% |
| **Facts, ledger, character, the rest** | **42%** | **55%** | **42%** | **55%** |

These are upper estimates. Providers also expire their caches, and can send a request to another machine. The stored requests used protocols v5 to v9. `current-continuity-v13` has the same keys in the same order.

## Decision

The layout `stable-prefix-v1` changes the order of the keys in `authoritative_context`, and nothing else:

```text
authoritativeRules, worldCanon,
protectedFacts, protectedFactsOmitted, storyLedger,
selectedCharacterId, selectedCharacterAuthority,
pointOfViewSituation, pointOfViewHistory,
cast, worldReferences, currentContinuity,
chronicle, recentTurns, (other keys), currentScene
```

1. **The content is the same.** Both layouts send deeply equal values. The fact allowlist and the review evidence are read by key, so they do not change.
2. **The character comes after the ledger.** A switch of the Point-of-View Character changes it. If it came first, each switch would lose the whole gain.
3. **Instructions, length, the current input and the task stay at the end.** They are small, and a model follows instructions near the end of a long prompt better.
4. **The job freezes its layout** as `context_options.contextLayout`. Jobs that were queued by an earlier build have no layout and keep the original order, because a validated draft is bound to the exact request that produced it. A worker refuses a job with an unknown layout before any provider call.
5. **The layout is not a context protocol.** The protocols v5 to v13 already combine cast, history, point of view and status, and one more choice would double them. `context_options.pointOfView` is the precedent for a separate marker.
6. **Only jobs with history coverage get it.** Other jobs have no `protectedFacts`.
7. **Every new job with history coverage gets it.** There is no setting. The content is the same, so an operator has no choice to make, and a switch would be used once. A client cannot set the layout.

This follows [ADR 0010](0010-dynamic-chronicle-context.md). The application sends no `previous_response_id` and keeps no provider conversation. Database state stays authoritative, and each request is complete without the cache.

## Alternatives

- **Ledger before facts:** 19%, and 15% from turn 100. The ledger grows on almost every turn, so the facts after it are not reused.
- **Facts and ledger in settled blocks of 16 turns, with or without a sorted Chronicle:** 45%, about one point more than the simple order in the same run. It would change the shape that the fact allowlist, the evidence manifest and the evaluators read.
- **A provider response chain:** refused by ADR 0010.
- **An operator setting, off until a trial:** it would add a second path to keep and document, for a single use.

## Consequences

A job without `contextLayout` sends the same bytes as before, under every protocol.

A new history protocol must be added to `isHistoryCoverageContextProtocol`, or its jobs get no layout. Both layouts send an unlisted key after `recentTurns`, so a new key cannot break the stable start by accident.

A correction or a superseded fact changes an earlier part of the prompt. That turn reuses less, and later turns recover.

A build without this layout ignores the marker and rebuilds the original order. If the job already has a validated draft, the request no longer matches, and the job stops with `generation_checkpoint_incompatible`. See the [rollback boundary](../runbooks/deployment.md#stable-prefix-story-context-rollback-boundary).
