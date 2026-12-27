# Configure an embedding provider

Open **Settings → Providers**, select **New provider profile**, and create an enabled profile with the **Chronicle embeddings** role. Configure its endpoint and credentials independently of Story text. Both profiles can point to the same service, but selecting a text profile never authorizes embedding requests.

To start indexing automatically for new campaigns created from a world, set this profile as the default and save an embedding model on it. Indexing can incur provider charges. Making another profile the default does not change existing campaigns.

## Change the embedding model

When you save a different model on an embedding profile, campaigns that use that profile with its previous model move to the new one and are indexed again. This can incur provider charges. Until indexing finishes, those campaigns use lexical retrieval. A campaign that uses a different model on the same profile keeps it.

Changing the endpoint, context window or advanced configuration also indexes every campaign on the profile again. Changing only the name, timeout or API key keeps the existing index.

## Configure one campaign manually

1. Open **Campaigns**, then the campaign, then **Chronicle**, and turn on **Semantic Retrieval**.
2. Select an embedding profile, even if it is the default or the only one. Choose **Load embedding models** or enter a model ID that supports embeddings. Changing profiles fills in the model saved on the new profile. If the campaign's model differs from its profile's model, select **Use this model**, then save.
3. Review the batch size and task prefixes. Select **Save and index**, then check the indexing status in Chronicle.

## Existing campaigns

If a campaign previously used its text profile for embeddings, Chronicle keeps the saved records and vectors. It uses lexical retrieval until you explicitly select an eligible embedding profile and model. Story generation can continue. After changing the profile or model, rebuild the index. Chronicle excludes stale vectors from retrieval.

## Endpoint compatibility

LM Studio exposes compatible embeddings through `/v1/embeddings`. Other compatible services may require a different base URL. Each returned vector needs a unique, zero-based integer index matching its input, even for a single item. Vectors in a batch must have the same dimensions and contain only finite numbers. Chronicle rejects a malformed batch before saving any of its vectors.
