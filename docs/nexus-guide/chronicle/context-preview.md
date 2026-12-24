# Build a context preview

1. Open **Chronicle** in the campaign editor.
2. Enter the proposed **Next direction**. Leave **Context budget** at the saved campaign target or enter a trial limit.
3. Leave **Compare with turn** empty for the latest accepted turn or enter an earlier turn number.
4. Select **Preview Story context**. Expand either column to see section sizes and coverage.

The next-turn estimate uses the current default viewpoint, configured text route, saved Story Memory policy and retrieval settings. A later model or route selection, game assessment, correction or new turn can change the result. For a direct model without a matching saved route, the estimate uses configured limits. Presets and saved execution overrides need a matching saved route. A turn with one-off overrides cannot supply those settings. Generate a turn with the saved profile after upgrading or changing settings to refresh this evidence. A preview may perform a query embedding and update the derived query cache. It creates no Story job and changes no campaign state.

The latest scene is protected. With a three-turn target the writer can also receive the two immediately preceding narrations. A gap or a writer or reviewer limit can stop that selection. A ledger direction covered by a recent turn remains represented. Older unread history, missing rows, filtered directions and budget omissions have separate counts.

**Sent to writer** describes the recorded primary request for the selected accepted turn. Its section sizes are estimates. The cache panel uses provider-reported input. Reads and writes are already included in that total. A reported zero means zero reuse. An unavailable count cannot establish a hit or miss. The first changed section compares adjacent compatible appends. It cannot show why a provider kept or evicted a prefix. A retry, replacement, model change or route change breaks that comparison.

**Small checks** appears for a turn that was queued with an [Auxiliary model](../providers/auxiliary.md). It names the model whose answer counted for each check, for example **Events after the story**. When that was the story model, the reason follows: the Auxiliary model did not answer, gave no usable answer or was not available, or the request was too large for it. Without this part, the story model did every check. The story model always checks the text itself, so that check is not listed.

## Search Chronicle separately

Open **Chronicle retrieval only** and choose **Preview retrieval** to inspect matching fiction. In the original interface, use **Build context preview** under **Chronicle retrieval preview**. These searches use their own compression and presentation rules. Their records may differ from the final writer selection.

The budget, compression, and query are preview-only. They do not change the campaign's saved retrieval configuration or story-generation settings.

It excludes rolls, private mechanics records, scratchpads, rejected output, parser diagnostics, credentials, and raw provider responses. Treat the remaining fiction as private campaign content when sharing diagnostics.

## Interpret retrieval diagnostics

The preview's `retrieval` summary describes only the production path. It can report the effective implementation and mode, semantic availability, a fixed fallback reason, the count of scope-eligible candidates, embedded and ranked counts when applicable, query expansion, query-cache hit/request counters, and chunked diversity diagnostics. The selected `scopes.chronicle` entries expose the parent memory ID, turn and ordinal, kind, selection reason, bounded relevance values, entities, rendered fiction, and estimated tokens used by that preview.

The preview does not return shadow candidate lists, comparisons, or internal `selectedForProduction` flags. Those flags exist only in safe retained telemetry, where exactly one implementation is marked as production. Shadow lexical, legacy-hybrid, and chunked ranks cannot add, remove, or reorder the preview's production memories.

Safe retained diagnostics may include hashes, scoped IDs, ranks, fixed reasons and fallback codes, protocol/profile versions, latency and token estimates, provider fingerprints, selection flags, and cost identifiers. They do not store the raw retrieval query, current action, narration, prompt, response, credential, endpoint, or raw provider error. Cache hit/request counters describe the independently owned query-embedding cache and do not change ranking behavior.

When a preview falls back, compare the health state with the production implementation. An incomplete chunk index uses the complete legacy path, so production output never mixes partial chunk results with legacy candidates. There is no reranking stage; the chunked implementation uses weighted rank fusion and deterministic diversity controls.
