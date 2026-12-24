import sharp from "sharp";
import type {
  IllustrationImageExecutionResult,
  IllustrationReferencePhoto,
  IllustrationReferencePhotoPort,
  IllustrationWorkerPorts
} from "../../../packages/application/src/index.js";
import { readIllustrationCast, type IllustrationDescribedPerson } from "../../../packages/contracts/src/illustration-cast.js";
import {
  readIllustrationReferencePhotos,
  type IllustrationReferencePerson,
  type IllustrationReferencePhotoProblem,
  type IllustrationReferencePhotos
} from "../../../packages/contracts/src/illustration-reference-photos.js";
import type { DatabaseClient, DatabasePool } from "../../../packages/database/src/pool.js";
import { readIllustrationCastSource } from "../../../packages/database/src/turn-illustration-cast.js";
import { describedIllustrationCast, illustrationPromptWithPhotos, planIllustrationReferencePhotos } from "../../../packages/domain/src/index.js";
import { logger } from "../../../packages/logger/src/index.js";
import { containsMechanicsLanguage, ProviderHttpError } from "../../../packages/story-engine/src/index.js";
import type { OriginalAssetRequest } from "./original-asset-bytes.js";

/** Enough to recognize a face, and small enough for four of them in one request. */
const REFERENCE_PHOTO_EDGE = 1_024;
const MAXIMUM_PORTRAIT_BYTES = 25 * 1024 * 1024;
const MAXIMUM_PORTRAIT_PIXELS = 40_000_000;

/** Encodes a portrait again, which leaves out its metadata, such as the place where a photo was taken. */
export async function shrinkReferencePhoto(bytes: Uint8Array): Promise<IllustrationReferencePhoto> {
  const small = await sharp(bytes, { failOn: "error", limitInputPixels: MAXIMUM_PORTRAIT_PIXELS }).rotate()
    .resize({ width: REFERENCE_PHOTO_EDGE, height: REFERENCE_PHOTO_EDGE, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" }).jpeg({ quality: 90 }).toBuffer();
  return { bytes: small, mimeType: "image/jpeg" };
}

export function createReferencePhotoReader(readOriginalAsset: (request: OriginalAssetRequest) => Promise<Uint8Array>): IllustrationReferencePhotoPort {
  return {
    async loadReferencePhoto(asset) {
      try {
        return await shrinkReferencePhoto(await readOriginalAsset({ ...asset, maximumBytes: MAXIMUM_PORTRAIT_BYTES }));
      } catch (error) {
        logger.warn({ event: "illustration_reference_photo_unreadable", assetId: asset.assetId, reason: error instanceof Error ? error.message : "unknown" });
        return null;
      }
    }
  };
}

/**
 * The portraits for a new job of a passage. Null when the campaign has them switched off or nobody in the picture has one.
 * A prompt that was written again brings its own people, because the passage still has those of its first description.
 */
export async function planReferencePhotos(
  client: DatabaseClient, segment: Readonly<{ id: string; ownerUserId: string }>, prompt: string, described?: readonly IllustrationDescribedPerson[],
): Promise<IllustrationReferencePhotos | null> {
  const portraits = await client.query<{ campaign_id: string; turn_id: string | null; illustration_cast: unknown; character_id: string; asset_id: string }>(
    `SELECT segments.campaign_id, segments.turn_id, segments.illustration_cast, photos.character_id, photos.asset_id
       FROM turn_illustration_segments segments
       JOIN campaign_illustration_configs config
         ON config.campaign_id = segments.campaign_id AND config.owner_user_id = segments.owner_user_id AND config.reference_photos
       JOIN campaign_cast_character_photos photos
         ON photos.campaign_id = segments.campaign_id AND photos.owner_user_id = segments.owner_user_id AND photos.superseded_at IS NULL
      WHERE segments.id = $1 AND segments.owner_user_id = $2`,
    [segment.id, segment.ownerUserId]
  );
  const passage = portraits.rows[0];
  if (!passage) return null;
  const source = described && passage.turn_id
    ? await readIllustrationCastSource(client, { ownerUserId: segment.ownerUserId, campaignId: passage.campaign_id }, { turnId: passage.turn_id }) : null;
  const planned = planIllustrationReferencePhotos(
    described ? source && describedIllustrationCast(source.people, described) : readIllustrationCast(passage.illustration_cast), prompt,
    new Map(portraits.rows.map((row) => [row.character_id, row.asset_id]))
  );
  return planned.people.length ? { version: 1, outcome: "planned", ...planned } : null;
}

type PhotographedJob = Readonly<{
  id: string;
  owner_user_id: string;
  campaign_id: string | null;
  provider_profile_id: string;
  requested_model: string;
  prompt: string;
  reference_photos: unknown;
}>;
export type ReferencePhotoRequest = Readonly<{ prompt: string; referencePhotos: readonly IllustrationReferencePhoto[] }>;

/** The planned people whose portraits still belong to this campaign and owner. Null when the campaign was switched off since. */
async function allowedPeople(pool: DatabasePool, job: PhotographedJob, people: readonly IllustrationReferencePerson[]) {
  const linked = await pool.query<{ asset_ids: string[] }>(
    `SELECT ARRAY(
              SELECT photos.asset_id::text FROM campaign_cast_character_photos photos
               WHERE photos.campaign_id = config.campaign_id AND photos.owner_user_id = config.owner_user_id
                 AND photos.asset_id = ANY($3::uuid[])
            ) AS asset_ids
       FROM campaign_illustration_configs config
      WHERE config.campaign_id = $1 AND config.owner_user_id = $2 AND config.reference_photos`,
    [job.campaign_id, job.owner_user_id, people.map((person) => person.assetId)]
  );
  return linked.rows[0] ? people.filter((person) => linked.rows[0]!.asset_ids.includes(person.assetId)) : null;
}

/**
 * True when this model already refused the portraits of this campaign and then made the picture without them. Saving the picture
 * settings starts anew, because a server can be changed.
 */
async function wasRefused(pool: DatabasePool, job: PhotographedJob): Promise<boolean> {
  const refused = await pool.query(
    `SELECT 1 FROM image_jobs earlier
       JOIN campaign_illustration_configs config
         ON config.campaign_id = earlier.campaign_id AND config.owner_user_id = earlier.owner_user_id
      WHERE earlier.campaign_id = $1 AND earlier.owner_user_id = $2 AND earlier.provider_profile_id = $3 AND earlier.requested_model = $4
        AND earlier.status = 'completed' AND earlier.reference_photos->>'outcome' = 'refused' AND earlier.created_at > config.updated_at
      LIMIT 1`,
    [job.campaign_id, job.owner_user_id, job.provider_profile_id, job.requested_model]
  );
  return Boolean(refused.rowCount);
}

type PhotoPorts = Pick<IllustrationWorkerPorts, "imageProvider" | "referencePhotos">;
type Prepared = Readonly<{ request: ReferencePhotoRequest; certain: boolean }> | IllustrationReferencePhotoProblem | null;

async function prepareReferencePhotos(pool: DatabasePool, job: PhotographedJob, planned: IllustrationReferencePhotos, ports: PhotoPorts): Promise<Prepared> {
  const allowed = await allowedPeople(pool, job, planned.people);
  if (!allowed) return null;
  let limit: number | null = 0;
  try {
    if (ports.imageProvider.referencePhotoLimit) {
      limit = await ports.imageProvider.referencePhotoLimit({ ownerUserId: job.owner_user_id, providerProfileId: job.provider_profile_id, model: job.requested_model });
    }
  } catch {
    // A model that ignored them would get a prompt about pictures it never saw.
    return "unavailable";
  }
  if (limit === 0) return "unsupported";
  if (limit === null && await wasRefused(pool, job)) return "refused";
  const loaded: (IllustrationReferencePerson & { photo: IllustrationReferencePhoto })[] = [];
  for (const person of allowed) {
    if (limit !== null && loaded.length >= limit) break;
    const photo = await ports.referencePhotos?.loadReferencePhoto({ ownerUserId: job.owner_user_id, assetId: person.assetId });
    if (photo) loaded.push({ ...person, photo });
  }
  const absent = planned.people.filter((person) => !loaded.some((other) => other.characterId === person.characterId));
  const { prompt, shown } = illustrationPromptWithPhotos(job.prompt, loaded, [...planned.others, ...absent]);
  if (!shown.length || containsMechanicsLanguage(prompt)) return "unavailable";
  return { request: { prompt, referencePhotos: shown.map((person) => person.photo) }, certain: limit !== null };
}

/** The answers of a provider that cannot use the request as it is. A missing permission, a limit or an outage is something else. */
const REFUSALS = new Set([400, 404, 405, 413, 415, 422, 501]);

function isRefusal(error: unknown, certain: boolean): error is ProviderHttpError {
  // Some servers only fail when a model cannot use pictures. Where that is known not to be the reason, it is an outage.
  return error instanceof ProviderHttpError && (REFUSALS.has(error.statusCode) || !certain && error.statusCode === 500);
}

/**
 * Sends the portraits that were planned for a job. `send` gets null for a request without them, which is then the same as for
 * a job that never had any. A provider that refuses them is asked once more without them, and the job remembers it.
 */
export async function sendWithReferencePhotos(
  pool: DatabasePool, job: PhotographedJob, workerId: string, ports: PhotoPorts,
  send: (photos: ReferencePhotoRequest | null) => Promise<IllustrationImageExecutionResult>,
): Promise<IllustrationImageExecutionResult> {
  const planned = readIllustrationReferencePhotos(job.reference_photos);
  if (!planned || planned.outcome === "refused") return send(null);
  const settle = (outcome: IllustrationReferencePhotos["outcome"]) => pool.query(
    `UPDATE image_jobs SET reference_photos = jsonb_set(reference_photos, '{outcome}', to_jsonb($3::text)), updated_at = now()
      WHERE id = $1 AND lease_owner = $2 AND reference_photos IS NOT NULL`,
    [job.id, workerId, outcome]
  );
  const prepared = await prepareReferencePhotos(pool, job, planned, ports);
  if (prepared === null || typeof prepared === "string") {
    if (prepared) await settle(prepared);
    return send(null);
  }
  try {
    const result = await send(prepared.request);
    await settle("sent");
    return result;
  } catch (error) {
    if (!isRefusal(error, prepared.certain)) throw error;
    logger.warn({ event: "illustration_reference_photos_refused", imageJobId: job.id, campaignId: job.campaign_id,
      providerProfileId: job.provider_profile_id, providerStatusCode: error.statusCode, photoCount: prepared.request.referencePhotos.length });
    await settle("refused");
  }
  return send(null);
}
