# Configure an embedding provider

Create an enabled profile with the **Chronicle embeddings** role. Configure its endpoint and credentials independently of Story text. Both profiles can point to the same service, but selecting a text profile never authorizes embedding requests.

To start indexing automatically for new campaigns created from a world, set this profile as the default and save an embedding model on it. Indexing can incur provider charges. Existing campaigns keep their settings.

## Configure one campaign manually

1. Open **Settings → Campaign → Chronicle** and turn on **Semantic Retrieval**.
2. Select an embedding profile, even if it is the default or the only one. Choose **Load embedding models** or enter a model ID that supports embeddings. Changing profiles clears the model selection.
3. Review the batch size and task prefixes. Select **Save & index**, then check the indexing status in Chronicle.

## Existing campaigns

If a campaign previously used its text profile for embeddings, Chronicle keeps the saved records and vectors. It uses lexical retrieval until you explicitly select an eligible embedding profile and model. Story generation can continue. After changing the profile or model, rebuild the index. Chronicle excludes stale vectors from retrieval.

## Endpoint compatibility

LM Studio exposes compatible embeddings through `/v1/embeddings`. Other compatible services may require a different base URL. Each returned vector needs a unique, zero-based integer index matching its input, even for a single item. Vectors in a batch must have the same dimensions and contain only finite numbers. Chronicle rejects a malformed batch before saving any of its vectors.
