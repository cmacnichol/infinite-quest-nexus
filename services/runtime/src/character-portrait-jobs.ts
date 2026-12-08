import { CampaignCastError } from "../../../packages/application/src/campaign-cast/index.js";
import type { CastScope } from "../../../packages/contracts/src/campaign-cast.js";
import type { CastPhotoGeneration, CastPhotoJob } from "../../../packages/contracts/src/campaign-cast-photos.js";
import { readCastFleshOutContextWithClient } from "../../../packages/database/src/campaign-cast-repository.js";
import { readCurrentPhotoAssetId } from "../../../packages/database/src/campaign-cast-photo-repository.js";
import { lockPhotoCampaign, readPhotoCharacter } from "../../../packages/database/src/character-photo-repository.js";
import { withTransaction, type DatabaseClient, type DatabasePool } from "../../../packages/database/src/pool.js";
import { lockWorldPhotoDraft, type WorldPhotoDraft, type WorldPhotoScope } from "../../../packages/database/src/world-character-photo-repository.js";
import { castPortraitAppearance, characterPortraitPrompt, hasPortraitAppearance, profilePortraitAppearance, type PortraitAppearance } from "../../../packages/domain/src/character-portrait.js";
import { insertImageJob, publicConfig } from "./illustration-image-job-adapter.js";
import type { IllustrationProviderCollaborators } from "./provider-application-composition.js";

export type ImageProviderResolver = Pick<IllustrationProviderCollaborators["resolution"], "resolveDirect">;
type JobRow = { id: string; status: string; asset_id: string | null };
type Subject = { campaignId: string; characterId: string } | { worldId: string; characterKey: string };

const ACTIVE = ["queued", "generating", "provider_pending", "downloading"];
const publicPortraitJob = (row: JobRow): CastPhotoJob => ({ id: row.id, assetId: row.asset_id, status: ACTIVE.includes(row.status) ? "running" : row.status === "completed" ? "completed" : "failed" });

export async function readLatestPortraitJob(client: DatabaseClient, ownerUserId: string, subject: Subject): Promise<CastPhotoJob | null> {
  const row = (await client.query<JobRow>("campaignId" in subject
    ? "SELECT id,status,asset_id FROM image_jobs WHERE owner_user_id=$1 AND campaign_id=$2 AND character_id=$3 ORDER BY created_at DESC LIMIT 1"
    : "SELECT id,status,asset_id FROM image_jobs WHERE owner_user_id=$1 AND world_id=$2 AND character_key=$3 ORDER BY created_at DESC LIMIT 1",
  [ownerUserId, "campaignId" in subject ? subject.campaignId : subject.worldId, "campaignId" in subject ? subject.characterId : subject.characterKey])).rows[0];
  return row ? publicPortraitJob(row) : null;
}

/** The campaign's image profile, or else the owner's default. The campaign's illustration switch does not matter here. */
export async function campaignImageProvider(client: DatabasePool, scope: CastScope, resolver: ImageProviderResolver | undefined) {
  const campaign = (await client.query<{ image_provider_profile_id: string | null }>("SELECT image_provider_profile_id FROM campaigns WHERE id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId])).rows[0];
  if (!campaign) throw new CampaignCastError("cast_not_found");
  return resolvePortraitProvider(resolver, scope.ownerUserId, campaign.image_provider_profile_id);
}
export async function resolvePortraitProvider(resolver: ImageProviderResolver | undefined, ownerUserId: string, selectedProviderProfileId: string | null = null) {
  const resolution = await resolver?.resolveDirect({ ownerUserId, providerRole: "image", ...(selectedProviderProfileId ? { selectedProviderProfileId } : {}) });
  return resolution?.status === "resolved" && resolution.model ? { providerProfileId: resolution.providerProfileId, model: resolution.model } : null;
}

export async function readPortraitGeneration(client: DatabaseClient, scope: CastScope, characterId: string, provided: boolean): Promise<CastPhotoGeneration> {
  const person = await readPhotoCharacter(client, scope, characterId), editable = !person.removed && !person.mergedIntoCharacterId;
  const context = editable ? await readCastFleshOutContextWithClient(client, scope, characterId) : null;
  return { available: editable && provided,
    hasAppearance: context !== null && hasPortraitAppearance(castPortraitAppearance(context.character, context.starting?.profile)),
    job: await readLatestPortraitJob(client, scope.ownerUserId, { campaignId: scope.campaignId, characterId }) };
}

/** Queues one picture. A second click, or a repeated request, returns the job that is already there. */
export async function insertPortraitJob(client: DatabaseClient, ownerUserId: string, subject: Subject, input: { name: string; appearance: PortraitAppearance; worldContent: unknown;
  expectedAssetId: string | null; requestKey: string | null; provider: { providerProfileId: string; model: string }; maxAttempts?: number }): Promise<CastPhotoJob> {
  const world = (input.worldContent as { world?: { genre?: unknown; tone?: unknown } } | null)?.world;
  const words = (value: unknown) => typeof value === "string" ? value : "";
  const job = await insertImageJob(client, { ownerUserId, ...("campaignId" in subject ? { campaignId: subject.campaignId, targetType: "character_portrait" as const } : { worldId: subject.worldId, targetType: "world_character_portrait" as const }),
    prompt: characterPortraitPrompt({ name: input.name, appearance: input.appearance, genre: words(world?.genre), tone: words(world?.tone) }),
    portrait: { ...("campaignId" in subject ? { characterId: subject.characterId } : { characterKey: subject.characterKey }), name: input.name, expectedAssetId: input.expectedAssetId, requestKey: input.requestKey },
    // The defaults are one square picture.
    config: { ...publicConfig(), ...input.provider, ...(input.maxAttempts ? { maxAttempts: input.maxAttempts } : {}) } });
  if (!job) throw new CampaignCastError("cast_photo_prompt_refused");
  return publicPortraitJob(job);
}

export async function findPortraitJob(client: DatabaseClient, ownerUserId: string, subject: Subject, requestKey: string): Promise<CastPhotoJob | null> {
  const repeated = (await client.query<JobRow & { campaign_id: string | null; character_id: string | null; world_id: string | null; character_key: string | null }>(
    "SELECT id,status,asset_id,campaign_id,character_id,world_id,character_key FROM image_jobs WHERE owner_user_id=$1 AND portrait_request_key=$2", [ownerUserId, requestKey])).rows[0];
  if (repeated) {
    const same = "campaignId" in subject ? repeated.campaign_id === subject.campaignId && repeated.character_id === subject.characterId : repeated.world_id === subject.worldId && repeated.character_key === subject.characterKey;
    if (!same) throw new CampaignCastError("cast_idempotency_conflict");
    return publicPortraitJob(repeated);
  }
  const latest = await readLatestPortraitJob(client, ownerUserId, subject);
  return latest?.status === "running" ? latest : null;
}

export async function enqueueCharacterPortrait(pool: DatabasePool, scope: CastScope, characterId: string, request: { expectedAssetId: string | null; idempotencyKey: string },
  resolver: ImageProviderResolver | undefined): Promise<CastPhotoJob> {
  const provider = await campaignImageProvider(pool, scope, resolver), subject = { campaignId: scope.campaignId, characterId };
  return withTransaction(pool, async client => {
    await lockPhotoCampaign(client, scope);
    const { character, starting, worldContent } = await readCastFleshOutContextWithClient(client, scope, characterId);
    const existing = await findPortraitJob(client, scope.ownerUserId, subject, request.idempotencyKey);
    if (existing) return existing;
    if (!provider) throw new CampaignCastError("cast_photo_provider_missing");
    if (await readCurrentPhotoAssetId(client, scope, characterId) !== request.expectedAssetId) throw new CampaignCastError("cast_photo_conflict");
    return insertPortraitJob(client, scope.ownerUserId, subject, { name: character.name, appearance: castPortraitAppearance(character, starting?.profile), worldContent,
      expectedAssetId: request.expectedAssetId, requestKey: request.idempotencyKey, provider });
  });
}

export async function readWorldPortraitGeneration(client: DatabaseClient, scope: WorldPhotoScope, draft: WorldPhotoDraft, provided: boolean): Promise<CastPhotoGeneration> {
  return { available: provided, hasAppearance: hasPortraitAppearance(profilePortraitAppearance(draft.character.profile)),
    job: await readLatestPortraitJob(client, scope.ownerUserId, { worldId: scope.worldId, characterKey: draft.character.id }) };
}

/** Uses the saved draft. The finished picture does not change the draft by itself, because that would end the revision an open editor holds. */
export async function enqueueWorldPortrait(pool: DatabasePool, scope: WorldPhotoScope, characterId: string, request: { expectedRevision: number; idempotencyKey: string },
  resolver: ImageProviderResolver | undefined): Promise<CastPhotoJob> {
  const provider = await resolvePortraitProvider(resolver, scope.ownerUserId), subject = { worldId: scope.worldId, characterKey: characterId };
  return withTransaction(pool, async client => {
    const draft = await lockWorldPhotoDraft(client, scope, characterId);
    const existing = await findPortraitJob(client, scope.ownerUserId, subject, request.idempotencyKey);
    if (existing) return existing;
    if (draft.revision !== request.expectedRevision) throw new CampaignCastError("cast_photo_draft_conflict");
    if (!provider) throw new CampaignCastError("cast_photo_provider_missing");
    return insertPortraitJob(client, scope.ownerUserId, subject, { name: draft.character.name, appearance: profilePortraitAppearance(draft.character.profile), worldContent: draft.content,
      expectedAssetId: draft.photoAssetId, requestKey: request.idempotencyKey, provider });
  });
}
