import { randomUUID } from "node:crypto";
import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import type { CastPhotoJob } from "../../contracts/src/campaign-cast-photos.js";
import { DEFAULT_ILLUSTRATION_NEGATIVE_PROMPT } from "../../contracts/src/generation.js";
import { characterPortraitPrompt, type PortraitAbout, type PortraitAppearance } from "../../domain/src/character-portrait.js";
import { containsMechanicsLanguage, sha256 } from "../../domain/src/text.js";
import { captureImageActivity } from "./illustration-activity.js";
import type { DatabaseClient } from "./pool.js";

type JobRow = { id: string; status: string; asset_id: string | null; waiting?: boolean };
export type PortraitSubject = { campaignId: string; characterId: string } | { worldId: string; characterKey: string };
export type PortraitProvider = { providerProfileId: string; model: string };

const ACTIVE = ["queued", "generating", "provider_pending", "downloading"];
/** An automatic portrait that waits for a provider which is switched off. It must not keep the player from asking for a picture. */
const WAITING = "status='queued' AND next_attempt_at>now() AND portrait_request_key IS NULL AS waiting";
const publicPortraitJob = (row: JobRow): CastPhotoJob => ({ id: row.id, assetId: row.asset_id, status: ACTIVE.includes(row.status) && !row.waiting ? "running" : row.status === "completed" ? "completed" : "failed" });

/** A cancelled job is left out: it was an automatic one that nobody wanted any more. */
export async function readLatestPortraitJob(client: DatabaseClient, ownerUserId: string, subject: PortraitSubject): Promise<CastPhotoJob | null> {
  const row = (await client.query<JobRow>("campaignId" in subject
    ? `SELECT id,status,asset_id,${WAITING} FROM image_jobs WHERE owner_user_id=$1 AND campaign_id=$2 AND character_id=$3 AND status<>'cancelled' ORDER BY created_at DESC LIMIT 1`
    : "SELECT id,status,asset_id FROM image_jobs WHERE owner_user_id=$1 AND world_id=$2 AND character_key=$3 AND status<>'cancelled' ORDER BY created_at DESC LIMIT 1",
  [ownerUserId, "campaignId" in subject ? subject.campaignId : subject.worldId, "campaignId" in subject ? subject.characterId : subject.characterKey])).rows[0];
  return row ? publicPortraitJob(row) : null;
}

/** Queues one square picture with the default settings. Without a request key the job is an automatic one. */
export async function insertPortraitJob(client: DatabaseClient, ownerUserId: string, subject: PortraitSubject, input: { name: string; appearance: PortraitAppearance; about?: PortraitAbout; worldContent: unknown;
  expectedAssetId: string | null; requestKey: string | null; provider: PortraitProvider }): Promise<CastPhotoJob> {
  const world = (input.worldContent as { world?: { genre?: unknown; tone?: unknown } } | null)?.world;
  const words = (value: unknown) => typeof value === "string" ? value : "";
  const prompt = characterPortraitPrompt({ name: input.name, appearance: input.appearance, genre: words(world?.genre), tone: words(world?.tone), ...(input.about ? { about: input.about } : {}) }).trim();
  if (!prompt || containsMechanicsLanguage(prompt)) throw new CampaignCastError("cast_photo_prompt_refused");
  const inCampaign = "campaignId" in subject;
  const row = (await client.query<JobRow>(`INSERT INTO image_jobs(id,owner_user_id,campaign_id,world_id,target_type,image_count,provider_profile_id,requested_model,prompt,prompt_hash,
      size,aspect_ratio,quality,output_format,max_attempts,provider_type,provider_request_metadata,negative_prompt,character_id,character_key,character_name,expected_photo_asset_id,portrait_request_key)
    SELECT $1::uuid,$2,$3,$4,$5,1,$6,$7,$8,$9,'1024x1024','1:1','auto','png',$10,provider_type,
      jsonb_build_object('idempotencyKey',($1::uuid)::text||':0','requestedModel',$7::text,'targetType',$5::text,'segmentId',NULL,'targetVariantIndex',NULL),$11,$12::uuid,$13,$14,$15::uuid,$16::uuid
    FROM provider_profiles WHERE id=$6 AND owner_user_id=$2 RETURNING id,status,asset_id`,
  [randomUUID(), ownerUserId, inCampaign ? subject.campaignId : null, inCampaign ? null : subject.worldId, inCampaign ? "character_portrait" : "world_character_portrait", input.provider.providerProfileId, input.provider.model,
    prompt, sha256(prompt), input.requestKey ? 3 : 1, DEFAULT_ILLUSTRATION_NEGATIVE_PROMPT, inCampaign ? subject.characterId : null, inCampaign ? null : subject.characterKey, input.name, input.expectedAssetId, input.requestKey])).rows[0];
  // The profile was deleted after it was chosen.
  if (!row) throw new CampaignCastError("cast_photo_provider_missing");
  await captureImageActivity(client, row.id, ownerUserId, "image.queued");
  return publicPortraitJob(row);
}

/** The job of a repeated request, or the one that is still running. */
export async function findPortraitJob(client: DatabaseClient, ownerUserId: string, subject: PortraitSubject, requestKey: string): Promise<CastPhotoJob | null> {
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
