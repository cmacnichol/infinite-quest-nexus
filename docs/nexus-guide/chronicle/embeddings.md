# Configure semantic Chronicle retrieval

New campaigns created from a world use the enabled default Chronicle embeddings profile and its configured model automatically. Changing the model on that profile also [moves the campaigns that use it](../providers/embeddings.md#change-the-embedding-model). Check indexing progress on the campaign's **Chronicle** page. To configure a campaign manually, follow these steps.

1. Create an enabled provider profile with the **Chronicle embeddings** role.
2. Open **Campaigns**, then the campaign, then **Chronicle**.
3. Turn on **Semantic Retrieval**.
4. Select the **Embedding provider** and enter or choose the **Embedding model**.
5. Review the optional **Document prefix** and **Query prefix**.
6. Check the **Batch size** against the endpoint's limits.
7. Open **Indexing details** and review **Production implementation** and **Compare both implementations**, which turns on shadow comparison. New campaigns created from a world default to **Chunked hybrid** with shadow comparison enabled. Existing settings are preserved.
8. Select **Save and index** to persist the selected configuration. Chunked or shadow-enabled configuration queues `index_memory_chunks_v2`; legacy-only configuration uses legacy embedding work. Until the chunk readiness gate passes, chunked selection uses the complete legacy fallback.
9. If staging an existing legacy campaign, select **Chunked hybrid** after the index is ready and shadow diagnostics are acceptable. A new campaign already configured for chunked retrieval begins using it when readiness passes; other existing campaigns are not converted.

The prefixes and the batch size are under **Indexing details** too.

**Compare both implementations** controls diagnostics in explicit Chronicle context previews. A preview honors the saved setting and can compare retrieval implementations without replacing the production context. Ordinary turn generation runs only the configured production implementation and its readiness/fallback path, even with this comparison enabled. This does not change saved defaults or the chunk-index jobs queued by **Save and index**.

Leave prefixes blank to use model-aware defaults when available. Override them only when the embedding model documents another instruction format.

If the campaign used a text profile for embeddings, Chronicle now uses lexical retrieval. Select an enabled [embedding profile](../providers/embeddings.md) and model, then save and index. This change preserves existing memory and stored vectors.

## Understand health

| Health state | Meaning and response |
| --- | --- |
| `chronicle_available` | Chronicle is available but no semantic configuration exists. Configure embeddings only if semantic retrieval is wanted. |
| `semantic_disabled` | Semantic retrieval is intentionally off. Lexical/entity retrieval remains available. |
| `indexing` | A current chunk job is queued or running. Wait for durable progress to finish. |
| `healthy` | The current configuration has complete compatible coverage and no active fallback. |
| `partially_indexed` | Some current parents lack compatible embedded chunks. Continue or rebuild indexing before production opt-in. |
| `provider_degraded` | Provider health is degraded. Story generation falls open to the complete legacy path when needed. |
| `provider_unavailable` | The independent embedding provider is disabled, missing, or unavailable. Check its profile and worker reachability. |
| `fallback_active` | The latest current production retrieval used a recorded fallback. Inspect the fixed fallback code and provider health. |
| `chunk_protocol_outdated` | Current parents have incomplete or outdated chunk-protocol coverage. Rebuild the derived chunk index. |
| `rebuild_required` | Current configuration and compatible vectors do not form a usable index, or a current job failed. Correct the cause and rebuild. |

Coverage is configuration-specific: provider, model, dimensions, embedding protocol, content hash, provider fingerprint, campaign, and world version must match production retrieval. A displayed 100% is not sufficient if any of those compatibility fields are stale.

## Readiness and fallback

Chunked production requires 100% terminal coverage: every current parent hash has at least one current `chronicle-chunk-v1` chunk in terminal `embedded` or sanitized `skipped` status, every current chunk is terminal, at least one current chunk is embedded, and the latest chunk job is completed or absent. A fully sanitized-skipped index uses the complete legacy path with the existing `chunk_index_not_ready` fallback. Until the gate is met, `chunked_hybrid` falls open to the complete legacy implementation; it never combines a partial chunk index with production results.

Indexing is incremental. A job only re-embeds parents whose current content is not already
terminally chunked, so an accepted turn costs work proportional to what changed rather than a
full campaign re-embed. Long campaigns therefore keep reaching the readiness gate while being
actively played. If an accepted turn arrives during a long initial backfill, the job resumes
from its durable cursor whenever the already-processed parents are unchanged, and restarts only
when one of them was edited.

Embedding requests are batched. Providers that do not declare a batch limit are assumed to accept
16 documents per request; the campaign batch size lowers this, and `embeddingMaxBatchItems: 1`
restores one request per document for providers that require it. A response that does not return
one vector per requested document is always rejected rather than trusted.

A skipped chunk always records one sanitized reason from the closed set `semantic_retrieval_disabled`, `chunk_exceeds_provider_capacity`, or `chunk_embedding_skipped`. Every member counts as terminal for the readiness gate, and provider text, endpoints, and credentials are never stored in the reason. `chunk_exceeds_provider_capacity` marks a chunk that could not fit one provider request; its sibling chunks still index normally.

Disabling or losing the embedding provider does not block story generation. Chronicle uses lexical/entity, relevance, recency, and chronology signals and reports the degradation in health. Re-enable the provider and select **Save and index** to rebuild derived chunks; do not repair them by changing story history.

## Turn-history retrieval audit

Each newly accepted turn can retain a privacy-safe record of the retrieval path
that actually supplied its prompt context. A missing `chronicleRetrieval` value
means the provenance is unknown because the turn is historical, imported, or
contains malformed legacy metadata; do not infer or backfill it from the current
embedding configuration. Reindexing changes only derived memory and never
changes the audit stored with an accepted turn.
