import { randomUUID } from "node:crypto";
import sharp from "sharp";
import type { DatabasePool } from "../../packages/database/src/pool.js";
import type { PrivateIllustrationAssetPublicationCoordinator } from "../../packages/application/src/illustration/private-illustration-asset-publication.js";
import { createPrivateIllustrationAssetPublicationComposition } from "../../services/runtime/src/illustration-asset-publication-composition.js";
import { runImageJob } from "../../services/runtime/src/illustration-image-job-adapter.js";

export async function insertImageProvider(pool: DatabasePool, ownerUserId: string) {
  return (await pool.query<{ id: string }>(`INSERT INTO provider_profiles(owner_user_id,name,provider_type,provider_role,base_url,default_model)
    VALUES($1,$2,'openai_compatible','image','http://provider.invalid','portrait-model') RETURNING id`, [ownerUserId, `Portraits ${randomUUID()}`])).rows[0]!.id;
}
type ImageRequest = { prompt: string; providerProfileId: string; jobId: string };
/** One claim of the image lane, with a provider that answers one picture unless the test says otherwise. */
export function runPortraitJob(pool: DatabasePool, coordinator: PrivateIllustrationAssetPublicationCoordinator | null, executeImage?: (request: ImageRequest) => Promise<unknown>) {
  const answer = async (request: ImageRequest) => ({ status: "completed", providerRole: "image", providerProfileId: request.providerProfileId, model: "portrait-model", metadata: { responseId: randomUUID() },
    artifactDownloadTimeoutMs: 5_000, allowPrivateArtifactHosts: false, generationTimeoutMs: 60_000, artifacts: [{ source: "base64", base64: "ignored", mimeType: "image/png" }],
    usage: { quantity: 1, unit: "image", cached: false }, reportedCost: null });
  return runImageJob(pool, "portraits", 60, { imageProvider: { executeImage: executeImage ?? answer } } as never, coordinator as never);
}
/** Secure storage needs Linux. Every picture has its own bytes. */
export const portraitPublication = (pool: DatabasePool, root: string) => createPrivateIllustrationAssetPublicationComposition(pool, { archiveRoot: `${root}/archives`, assetRoot: `${root}/assets` }, {
  downloadArtifact: async () => ({ mimeType: "image/png", bytes: await sharp({ create: { width: 32, height: 32, channels: 3, background: `#${Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0")}` } }).png().toBuffer() }) });
