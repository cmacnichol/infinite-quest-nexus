import { describe, expect, it, vi } from "vitest";
import type { ChronicleEmbeddingProviderPort } from "../../services/runtime/src/chronicle-platform-adapter.js";
import { createPostgresChronicleGenerationTransactionPort } from "../../packages/database/src/chronicle-repository.js";
import type { DatabaseClient } from "../../packages/database/src/pool.js";

const scope = { ownerUserId: "owner-id", campaignId: "campaign-id", worldVersionId: "wv-1" };

describe("Semantic memory on campaign creation", () => {
  it("preserves disabled settings on branches and imports without reading provider defaults or enqueuing work", async () => {
    const database = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM campaigns")) return { rows: [{ world_version_id: scope.worldVersionId }] };
        if (sql.includes("FROM campaign_memory_configs")) return { rows: [] };
        throw new Error(`Unexpected automatic configuration: ${sql}`);
      })
    } as unknown as DatabaseClient;
    const embeddings = { resolve: vi.fn() } as unknown as ChronicleEmbeddingProviderPort;
    const memory = createPostgresChronicleGenerationTransactionPort({ embeddings });
    await expect(memory.autoEnableCampaignEmbedding(database, scope)).resolves.toMatchObject({
      enabled: false, providerProfileId: null, model: ""
    });
    expect(embeddings.resolve).not.toHaveBeenCalled();
  });
});
