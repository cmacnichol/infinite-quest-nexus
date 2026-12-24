import { CampaignCastError, type CastFleshOutContext } from "../../application/src/campaign-cast/ports.js";
import type { CastCharacter, CastScope } from "../../contracts/src/campaign-cast.js";
import { castPortraitAbout, castPortraitAppearance, hasPortraitAppearance, type PortraitStarting } from "../../domain/src/character-portrait.js";
import { readCastFleshOutContextWithClient, readCastSnapshotWithClient, startNewCharacterPortrait } from "./campaign-cast-repository.js";
import { queueAutomaticFleshOut } from "./campaign-cast-flesh-out-repository.js";
import { readCastPhotoHistory, readCurrentPhotoAssetId } from "./campaign-cast-photo-repository.js";
import { insertPortraitJob, readLatestPortraitJob, type PortraitProvider } from "./character-portrait-job-repository.js";
import { captureImageActivity } from "./illustration-activity.js";
import { withTransaction, type DatabaseClient, type DatabasePool } from "./pool.js";

const ENDED = ["completed", "recoverable", "failed", "cancelled", "expired"];

/** The picture is made for every character the setting covers, also when nobody has described it yet. */
const wants = (person: CastCharacter) => person.automation?.autoPhoto === true && !person.removed && !person.mergedIntoCharacterId;

/** The same choice as a click on Generate: the campaign's profile, or else the owner's default or only one. */
async function readProvider(client: DatabaseClient, scope: CastScope): Promise<(PortraitProvider & { worldContent: unknown }) | null> {
  const rows = (await client.query<{ id: string; default_model: string; is_default: boolean; chosen: boolean; content: unknown }>(`SELECT p.id,p.default_model,p.is_default,c.image_provider_profile_id IS NOT NULL AS chosen,w.content
    FROM campaigns c JOIN world_versions w ON w.id=c.world_version_id JOIN provider_profiles p ON p.owner_user_id=c.owner_user_id AND p.provider_role='image' AND p.enabled
      AND (c.image_provider_profile_id IS NULL OR p.id=c.image_provider_profile_id)
    WHERE c.id=$1 AND c.owner_user_id=$2 ORDER BY p.is_default DESC,p.name,p.id LIMIT 2`, [scope.campaignId, scope.ownerUserId])).rows;
  const row = rows[0] && (rows[0].chosen || rows.length === 1 || rows[0].is_default) ? rows[0] : null, model = row?.default_model.trim();
  return row && model ? { providerProfileId: row.id, model, worldContent: row.content } : null;
}

/** A scan of earlier turns goes on by itself, so it may still find out more about a character that it brought in. */
export async function isReadingEarlierStory(client: DatabaseClient, scope: CastScope): Promise<boolean> {
  return (await client.query("SELECT 1 FROM campaign_cast_scans WHERE campaign_id=$1 AND owner_user_id=$2 AND (status IN ('queued','running') OR status='paused' AND pause_reason='provider_wait') LIMIT 1",
    [scope.campaignId, scope.ownerUserId])).rowCount === 1;
}

/**
 * Runs after a cast write, in its transaction, for the characters the write touched. It queues a portrait when the checkbox
 * is on, there is no photo, and no automatic portrait was ever sent. A portrait of a character that nobody had described is
 * made again once, when the appearance is known and the player has not changed the photo. While earlier turns are read, a
 * character the story brought in waits for its description until the reading ends. A missing provider writes nothing, so a
 * later change can start it.
 */
export async function queueAutomaticPhoto(client: DatabaseClient, scope: CastScope, person: CastCharacter, starting: PortraitStarting | null): Promise<void> {
  if (!wants(person)) return;
  const appearance = castPortraitAppearance(person, starting?.profile), described = hasPortraitAppearance(appearance);
  const row = (await client.query<{ dispatched: boolean; described: boolean; status: string | null; asset_id: string | null }>(`SELECT a.dispatched_at IS NOT NULL AS dispatched,a.described,j.status,j.asset_id FROM campaign_cast_auto_photos a
    LEFT JOIN image_jobs j ON j.id=a.image_job_id WHERE a.campaign_id=$1 AND a.owner_user_id=$2 AND a.character_id=$3 FOR UPDATE OF a`, [scope.campaignId, scope.ownerUserId, person.id])).rows[0];
  // A job that was never sent and is gone or cancelled does not count. One that waits is looked at again before it is sent.
  if (row && !row.dispatched && row.status && !ENDED.includes(row.status)) return;
  const again = row?.dispatched === true;
  if (again && (row.described || !described || !["completed", "failed"].includes(row.status ?? ""))) return;
  const current = await readCurrentPhotoAssetId(client, scope, person.id), subject = { campaignId: scope.campaignId, characterId: person.id };
  if (current !== (again ? row.asset_id : null) || (await readLatestPortraitJob(client, scope.ownerUserId, subject))?.status === "running") return;
  if (!described && person.origin.kind === "discovered" && await isReadingEarlierStory(client, scope)) return;
  const provider = await readProvider(client, scope);
  if (!provider) return;
  let jobId: string;
  try {
    jobId = (await insertPortraitJob(client, scope.ownerUserId, subject, { name: person.name, appearance, about: castPortraitAbout(person, starting), worldContent: provider.worldContent,
      expectedAssetId: current, requestKey: null, provider })).id;
  } catch (error) {
    // A refused prompt must not stop the change that the player or the story made.
    if (error instanceof CampaignCastError) return;
    throw error;
  }
  await client.query(`INSERT INTO campaign_cast_auto_photos(owner_user_id,campaign_id,character_id,image_job_id,described) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT (campaign_id,character_id) DO UPDATE SET image_job_id=EXCLUDED.image_job_id,described=EXCLUDED.described,
      earlier_calls=campaign_cast_auto_photos.earlier_calls+(campaign_cast_auto_photos.dispatched_at IS NOT NULL)::int,dispatched_at=NULL,outcome=NULL,updated_at=clock_timestamp()`,
  [scope.ownerUserId, scope.campaignId, person.id, jobId, described]);
}

/** After an automatic portrait arrived: what the story said about the character in the meantime may ask for the described one. */
export async function followAutomaticPhoto(client: DatabaseClient, scope: CastScope, characterId: string): Promise<void> {
  if (!(await client.query("SELECT 1 FROM campaign_cast_auto_photos WHERE campaign_id=$1 AND owner_user_id=$2 AND character_id=$3 AND NOT described", [scope.campaignId, scope.ownerUserId, characterId])).rowCount) return;
  let context;
  try { context = await readCastFleshOutContextWithClient(client, scope, characterId); }
  catch (error) { if (error instanceof CampaignCastError) return; throw error; }
  await queueAutomaticPhoto(client, scope, context.character, context.starting);
}

/**
 * An imported story has a Starting Character that no setting for new characters ever reached. They get their portrait with
 * the others, once the story is read: not after a choice about it, and not when they ever had a photo. A campaign that has
 * no character yet has nobody to draw.
 */
export async function startStartingCharacterPortrait(client: DatabaseClient, scope: CastScope): Promise<void> {
  const starting = (await readCastSnapshotWithClient(client, scope)).characters.find((person) => person.origin.kind === "protagonist");
  if (!starting || starting.removed || (await readCastPhotoHistory(client, scope, starting.id)).length) return;
  const chosen = await client.query(`SELECT 1 FROM campaign_cast_events e CROSS JOIN LATERAL jsonb_array_elements(e.payload) item
    WHERE e.campaign_id=$1 AND e.owner_user_id=$2 AND item->'command'->>'kind'='set_automation' AND item->'command'->>'characterId'=$3 LIMIT 1`, [scope.campaignId, scope.ownerUserId, starting.id]);
  if (chosen.rowCount) return;
  const context = await readCastFleshOutContextWithClient(client, scope, starting.id);
  if (!context.starting?.name && !context.starting?.legacyCharacterText && !hasPortraitAppearance(castPortraitAppearance(context.character, context.starting?.profile))) return;
  await startNewCharacterPortrait(client, scope, starting.id, context.boundary);
}

/** When a scan of earlier turns ends or stops: the characters it brought in get what waited for that. The caller holds the campaign lock. */
export async function startWaitingAutomation(client: DatabaseClient, scope: CastScope, scanId: string): Promise<void> {
  const found = new Set((await client.query<{ id: string }>(`SELECT c.id FROM campaign_cast_characters c JOIN campaign_cast_scans s ON s.campaign_id=c.campaign_id AND c.created_at>=s.created_at
    WHERE s.id=$1 AND c.campaign_id=$2 AND c.owner_user_id=$3 AND c.origin->>'kind'='discovered'`, [scanId, scope.campaignId, scope.ownerUserId])).rows.map((row) => row.id));
  if (!found.size) return;
  for (const person of (await readCastSnapshotWithClient(client, scope)).characters) {
    if (!found.has(person.id) || person.removed || person.mergedIntoCharacterId) continue;
    if (person.automation?.autoFleshOut) await queueAutomaticFleshOut(client, scope, person.id);
    await queueAutomaticPhoto(client, scope, person, null);
  }
}

/**
 * The worker's question before it sends an automatic portrait. `send` has stored the dispatch, so no later claim sends it again.
 * With `stop` there is nothing left to do: the job was ended here, or another worker has it.
 */
export async function dispatchAutomaticPhoto(pool: DatabasePool, job: { id: string; ownerUserId: string; campaignId: string; characterId: string }, workerId: string): Promise<"send" | "stop"> {
  const scope = { ownerUserId: job.ownerUserId, campaignId: job.campaignId };
  return withTransaction(pool, async (client) => {
    if (!(await client.query("SELECT 1 FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE", [scope.campaignId, scope.ownerUserId])).rowCount) return "stop";
    const leased = (await client.query("SELECT 1 FROM image_jobs WHERE id=$1 AND lease_owner=$2 AND lease_expires_at>clock_timestamp() AND status='generating' FOR UPDATE", [job.id, workerId])).rowCount === 1;
    if (!leased) return "stop";
    const end = async (status: "failed" | "cancelled", code: string, message: string) => {
      await client.query("UPDATE image_jobs SET status=$2,error_code=$3,error_message=$4,lease_owner=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=$1", [job.id, status, code, message]);
      await captureImageActivity(client, job.id, job.ownerUserId, `image.${status}`, code);
      await recordAutomaticPhotoOutcome(client, job.id, code);
      return "stop" as const;
    };
    const row = (await client.query<{ dispatched: boolean; described: boolean; expected: string | null }>(`SELECT a.dispatched_at IS NOT NULL AS dispatched,a.described,j.expected_photo_asset_id AS expected
      FROM campaign_cast_auto_photos a JOIN image_jobs j ON j.id=a.image_job_id WHERE a.image_job_id=$1 FOR UPDATE OF a`, [job.id])).rows[0];
    if (row?.dispatched) return end("failed", "outcome_unknown", "The request may have reached the provider, so it is not sent again.");
    let context: CastFleshOutContext | null = null;
    if (row) {
      try { context = await readCastFleshOutContextWithClient(client, scope, job.characterId); }
      catch (error) { if (!(error instanceof CampaignCastError)) throw error; }
    }
    if (!row || !context || !wants(context.character) || await readCurrentPhotoAssetId(client, scope, job.characterId) !== row.expected) return end("cancelled", "not_wanted", "The picture is no longer wanted.");
    if (!row.described && hasPortraitAppearance(castPortraitAppearance(context.character, context.starting?.profile))) {
      // The story described the character while the job waited. The picture is made from that instead.
      await end("cancelled", "superseded", "A picture of the described character takes its place.");
      await queueAutomaticPhoto(client, scope, context.character, context.starting);
      return "stop";
    }
    await client.query("UPDATE campaign_cast_auto_photos SET dispatched_at=clock_timestamp(),updated_at=clock_timestamp() WHERE image_job_id=$1", [job.id]);
    return "send";
  });
}

/** The provider was not reached, so nothing was sent: the job waits and asks again before its next try. */
export async function takeBackAutomaticPhotoDispatch(client: DatabaseClient, imageJobId: string): Promise<void> {
  await client.query("UPDATE campaign_cast_auto_photos SET dispatched_at=NULL,updated_at=clock_timestamp() WHERE image_job_id=$1", [imageJobId]);
}

/** Does nothing for a portrait that the player started. */
export async function recordAutomaticPhotoOutcome(client: DatabaseClient, imageJobId: string, outcome: string): Promise<void> {
  await client.query("UPDATE campaign_cast_auto_photos SET outcome=$2,updated_at=clock_timestamp() WHERE image_job_id=$1", [imageJobId, outcome.slice(0, 200) || "unknown"]);
}
