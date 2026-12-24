import { CampaignCastError } from "../../../packages/application/src/campaign-cast/index.js";
import type { CastScope } from "../../../packages/contracts/src/campaign-cast.js";
import type { CastPhotoGeneration, CastPhotoJob } from "../../../packages/contracts/src/campaign-cast-photos.js";
import { readCastFleshOutContextWithClient } from "../../../packages/database/src/campaign-cast-repository.js";
import { readCurrentPhotoAssetId } from "../../../packages/database/src/campaign-cast-photo-repository.js";
import { lockPhotoCampaign, readPhotoCharacter } from "../../../packages/database/src/character-photo-repository.js";
import { withTransaction, type DatabaseClient, type DatabasePool } from "../../../packages/database/src/pool.js";
import { lockWorldPhotoDraft, type WorldPhotoDraft, type WorldPhotoScope } from "../../../packages/database/src/world-character-photo-repository.js";
import { castPortraitAbout, castPortraitAppearance, hasPortraitAppearance, profilePortraitAppearance } from "../../../packages/domain/src/character-portrait.js";
import { findPortraitJob, insertPortraitJob, readLatestPortraitJob } from "../../../packages/database/src/character-portrait-job-repository.js";
import type { IllustrationProviderCollaborators } from "./provider-application-composition.js";

export type ImageProviderResolver = Pick<IllustrationProviderCollaborators["resolution"], "resolveDirect">;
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
    return insertPortraitJob(client, scope.ownerUserId, subject, { name: character.name, appearance: castPortraitAppearance(character, starting?.profile), about: castPortraitAbout(character, starting), worldContent,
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
