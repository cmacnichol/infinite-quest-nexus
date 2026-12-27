# Inspect Chronicle health

Open **Campaigns**, then the campaign, then **Chronicle**.

The status can be **Chronicle available**, **Semantic Retrieval off**, **Indexing**, **Ready**, **Partially indexed**, **Provider degraded**, **Provider unavailable**, **Fallback active**, **Chunk protocol outdated**, or **Rebuild required**. The figures show the accepted turns, the tokens of the whole story, the memories, and how many of them are searchable by meaning. The lines below them show the coverage, the production implementation, shadow comparison, the index job, the provider, and the reason for a fallback.

Chronicle is campaign-scoped. A campaign's records must never appear in another campaign's prompt, even when both use the same world or provider.

Embeddings and summaries are derived. The accepted-turn ledger and campaign state remain authoritative.
