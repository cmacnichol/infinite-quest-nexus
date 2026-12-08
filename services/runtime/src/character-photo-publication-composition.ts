import { randomUUID } from "node:crypto";
import { bindPrivateNormalizedAssetPublicationRequest } from "../../../packages/application/src/assets/private-normalized-asset-publication.js";
import { toAssetMutationIdempotencyKey } from "../../../packages/application/src/assets/types.js";
import { CampaignCastError } from "../../../packages/application/src/campaign-cast/index.js";
import { withTransaction, type DatabasePool } from "../../../packages/database/src/pool.js";
import { createPrivateNormalizedAssetPublicationComposition } from "./normalized-asset-publication-composition.js";
import type { CharacterPhotoPublication, CharacterPhotoTarget } from "./character-photo-composition.js";
import type { PrivateNormalizedImageArtifact } from "./private-image-normalization.js";

/** Publishes uploaded photos. Automatic reuse is off, so library matching never puts one in a story turn. */
export async function createPrivateCharacterPhotoPublicationComposition(pool: DatabasePool,
  roots: Readonly<{ archiveRoot: string; assetRoot: string }>): Promise<CharacterPhotoPublication> {
  const normalized = await createPrivateNormalizedAssetPublicationComposition(pool, roots);
  return Object.freeze({
    async publish(target: CharacterPhotoTarget, name: string, artifact: PrivateNormalizedImageArtifact) {
      const uploadId = randomUUID(), intentKey = "character-photo-context", leaseOwner = `character-photo:${uploadId}`;
      try {
        const reservation = await normalized.publication.reserve({ leaseOwner, expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          request: bindPrivateNormalizedAssetPublicationRequest({
            owner: { ownerUserId: target.ownerUserId }, idempotencyKey: toAssetMutationIdempotencyKey(`character-photo:${uploadId}`),
            original: artifact.original, derivatives: [artifact.thumbnail],
            requestedLibrary: { title: `Photo of ${name}`.slice(0, 200), caption: "", notes: "", tags: ["character", "photo"], origin: "uploaded", reviewStatus: "eligible",
              reuseScope: target.campaignId ? "campaign" : "world", automaticReuseEnabled: false, contentCategories: [], favorite: false },
            sourceRecords: [], provenance: { kind: "upload", uploadId },
            contextIntents: [{ intentKey, targetType: "other", variantIndex: 0, campaignId: target.campaignId ?? null, worldId: target.worldId ?? null }],
            referencePolicy: { mode: "omit" } }) });
        let attached;
        try {
          attached = await withTransaction(pool, database => normalized.publication.attachInTransaction(database, reservation, async (result) => {
            const context = await database.query<{ id: string }>(`INSERT INTO asset_generation_contexts(owner_user_id,asset_id,created_by_user_id,campaign_id,world_id,target_type)
              VALUES($1,$2,$1,$3,$4,'other') RETURNING id`, [target.ownerUserId, result.assetId, target.campaignId ?? null, target.worldId ?? null]);
            return { contexts: [{ intentKey, contextId: context.rows[0]!.id }], references: [] };
          }));
        } catch (error) {
          await normalized.publication.discardAfterRollback(reservation).catch(() => undefined);
          throw error;
        }
        const final = await normalized.publication.finalize(attached.finalization, { leaseOwner, leaseSeconds: 30 });
        if (final.outcome !== "published") throw new Error(final.diagnostic);
        return final.result.assetId;
      } catch { throw new CampaignCastError("cast_photo_storage_failed"); }
    },
    close: () => normalized.close()
  });
}
