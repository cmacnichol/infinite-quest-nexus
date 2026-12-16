# ADR 0011: Provider-reported campaign cost ledger

## Status

Accepted.

## Decision

Infinite Quest Nexus stores provider-reported charges in the append-only `provider_cost_events` ledger. Every row is owner- and campaign-scoped and may additionally reference an accepted turn and the generation, image, or Chronicle job that caused the call.

The ledger prefers an explicit, valid cost returned by the provider, including zero. Only the `entered` and `listed` pricing capabilities permit a computed charge. Missing accounting data never creates a zero-cost row.

Anthropic and OpenAI declare `prices: "entered"` in `packages/contracts/src/text-provider-capabilities.ts`. They report no cost and list no prices, so the user enters prices per model on the profile (`configuration.modelPrices`, US dollars per token as decimal strings, the unit of a model list's prices). The text provider seam (`callTextProvider`) returns the calculated cost through the same path as a reported cost. For Anthropic, the Messages adapter calculates that cost while it still has the per-lifetime counts and exact outbound cache controls. It omits calculated charges if the response identifies an unrelated model. Uncached input is the prompt less the tokens read from and written to the cache, and each part is charged at its own price. A model without a price, or a call that used the cache in a way the model has no price for, records no cost. A provider that reports cost is never given an entered price. Prices are a Portable Setting and are left out of a profile's execution identity, so a price change does not invalidate queued work.

Anthropic profiles use separate rates for uncached input, output, cache reads, five-minute writes (`cacheWrite5m`) and one-hour writes (`cacheWrite1h`). Both write rates start unset. There are no previous Anthropic rates to migrate. The single `cacheWrite` setting remains available to other providers. An explicit gateway charge takes precedence, including zero. Otherwise, use the reported five-minute and one-hour token counts when available. For an aggregate write count, use the cache controls on the exact request sent. An ephemeral marker without a TTL means five minutes. A queued Story request and a dedicated reviewer can therefore use different rates even after a profile edit. Omit the calculated cost if the counts conflict, a used rate is absent or the write lifetime is ambiguous. Price changes leave recorded history intact.

Manifest declares `prices: "listed"` under [#326](https://github.com/cmacnichol/infinite-quest-nexus/issues/326). After a successful response with usage and no charge, Nexus requests `/models?cost=true&capabilities=true` from the same gateway with the same credential. It allows up to three seconds for this optional lookup. Only a single listing whose ID exactly matches `X-Manifest-Model` can supply rates. The requested model, `auto`, a body alias and the original fallback target cannot substitute for a missing match. This includes custom routes named by UUID. Nexus converts both listed USD rates per million tokens to decimal prices per token before computing the charge. A listed zero is valid. Missing rates, ambiguous IDs, unpriced cache use and inventory failures leave cost unknown. The listing reflects prices at lookup time. Gateway dashboard estimates and hidden retries are outside the calculation.

Both pricing methods require complete, valid input and output counts. Preserve partial observations on successful and failed attempts without substituting zeros in the ledger. A malformed cache count or a contradictory total prevents a computed charge. An explicit provider charge takes precedence even when usage is incomplete.

Story turn cost includes all reported calls attributed to the accepted generation job, including private assessment, event evaluation, narration, repair/recovery, context retrieval, and optional extension calls. Completed illustrations and unambiguously single-turn memory embedding batches also attach directly to the turn. Billed work that never produces an accepted turn remains campaign-level so campaign totals reflect actual spend.

Authoritative server-side rewinds (`POST /campaigns/:id/rewind`) power all client undo (`undoLatest`) and retry (`retryLatest`) operations. Rewinding a campaign clears deleted turn references through `ON DELETE SET NULL` (`turn_id IS NULL`) but retains the historical campaign charge under the original campaign ID without creating duplicate replacement campaigns or branching. To protect against race conditions, clients pass `expectedCurrentTurnNumber`; mismatches return HTTP 409 without mutating local state. Rewinds targeting turn zero (`targetTurnNumber: 0`) restore the `initial_state_snapshot` recorded at campaign creation or import (`campaign_state.initial_state_snapshot`), allowing fresh turn 1 generation while maintaining historical cost ledger entries. Creating a separate campaign via explicit branching (`choice === "copy"`) does not copy cost events because copied story content does not represent newly incurred spend.

API amounts are decimal strings. The campaign cost summary (`getCampaignCostSummary()`) surfaces discrete turn amounts, total campaign spend, and separate `story`, `image`, and `memory` category totals. Campaign list data also includes per-currency text-generation, image-generation, memory, and total amounts. Surviving non-turn or rewound charges remain grouped under `historicalAndUnattributedOperations`. Current UI displays category amounts, historical/unattributed operations, and campaign totals; a dedicated cost reporting page is intentionally deferred and must use the same ledger rather than introducing new counters.

## Consequences

- Campaign totals can exceed the sum of visible accepted turns because rewound turns (`turn_id IS NULL`), failed generations, context previews, and mixed-turn reindex batches remain campaign-only under `historicalAndUnattributedOperations`.
- Authoritative server-side rewinding preserves exact ledger auditing across undo and retry operations while preventing duplicate campaigns and client-database divergence.
- Historical text charges cannot be reliably backfilled because earlier adapters discarded cost fields.
- Provider response IDs and local call IDs make worker persistence idempotent without collapsing distinct billed retries.
- Cost telemetry stays independent from authoritative story state and never prevents unsupported local providers from generating stories.
- World-cover image jobs have no campaign scope, so their provider-reported charge is retained with the job but intentionally excluded from campaign cost events and campaign totals.
