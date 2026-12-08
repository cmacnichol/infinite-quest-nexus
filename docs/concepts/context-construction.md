# Context construction

Every story request bootstraps from three controlled scopes.

```mermaid
flowchart LR
  World["World canon: immutable version"] --> Budget["Hard prompt budget"]
  Campaign["Campaign canon: state, facts, threads, accepted events"] --> Budget
  Scene["Current scene: action, entities, location, recent turns"] --> Budget
  Budget --> Prompt["Fiction-only narrative prompt"]
```

Each campaign owns its Story context budget. Campaign Management controls use 32K by default and offer fixed targets through 1M; the server, rather than either Story Player, resolves that setting when creating a request and snapshots it with the durable generation job. API callers may use any validated value in the existing contract range only where the campaign configuration allows it.

The requested budget is distinct from the provider/model context window. Before retrieval, the runtime takes the smaller applicable window, reserves provider output and protocol overhead, then derives the effective Chronicle budget. High-priority authoritative context is retained while lower-priority derived material is compressed or omitted. If fixed authority cannot fit, generation reports the existing context-budget error rather than silently dropping it.

The current turn is typed before prompt construction. Action asks the model to
resolve and narrate intent. An explicit Story Direction in a flexible Action
campaign uses the legacy scene contract; a job queued while the campaign setting
is Story Direction uses the story-only policy. That policy supplies its frozen
fiction direction contract, skips RPG assessment, event evaluation, and
independent semantic scene coverage, and still retains authoritative world and
campaign context, corrected continuity, retrieval, budgets, and validation.

Compression modes range from complete selected memories to summary-plus-recent context. Automatic mode chooses the least compressed form that fits.

No provider-payload context knob is required. Infinite Quest assembles and trims the fiction-only prompt before dispatching it to the text provider.

Retrieval can combine semantic similarity, entity and keyword matches, recency, chronology, and open-thread relevance. Selected memory identifiers and hashes are recorded for diagnostics without logging private prompts.

Story requests never depend on a provider conversation. Each one is complete, also a recovery request, and does not send `previous_response_id`. Provider response IDs are kept for diagnostics only.

Many providers reuse the start of a recent prompt when the next one starts the same way. With `STABLE_PREFIX_CONTEXT_ENABLED`, new jobs with history coverage send facts and the story ledger before the parts that change on each turn, so more of the prompt can be reused. The content is the same. See [ADR 0052](../architecture/0052-stable-prefix-story-context.md) and [Turn on the stable-prefix order](../runbooks/story-memory-rollout.md#turn-on-the-stable-prefix-order).
