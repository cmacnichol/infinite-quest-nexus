import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import type { CastCharacter, CastScope } from "../../contracts/src/campaign-cast.js";
import type { CharacterProfile } from "../../contracts/src/world-library.js";
import { castPortraitAppearance, hasPortraitAppearance } from "../../domain/src/character-portrait.js";
import { readCastFleshOutContextWithClient } from "./campaign-cast-repository.js";
import { readCurrentPhotoAssetId } from "./campaign-cast-photo-repository.js";
import { insertPortraitJob, readLatestPortraitJob, type PortraitProvider } from "./character-portrait-job-repository.js";
import { captureImageActivity } from "./illustration-activity.js";
import { withTransaction, type DatabaseClient, type DatabasePool } from "./pool.js";

const ENDED = ["completed", "recoverable", "failed", "cancelled", "expired"];

const wants = (person: CastCharacter, starting: CharacterProfile | null) =>
  person.automation?.autoPhoto === true && !person.removed && !person.mergedIntoCharacterId && hasPortraitAppearance(castPortraitAppearance(person, starting));

/** The same choice as a click on Generate: the campaign's profile, or else the owner's default or only one. */
async function readProvider(client: DatabaseClient, scope: CastScope): Promise<(PortraitProvider & { worldContent: unknown }) | null> {
  const rows = (await client.query<{ id: string; default_model: string; is_default: boolean; chosen: boolean; content: unknown }>(`SELECT p.id,p.default_model,p.is_default,c.image_provider_profile_id IS NOT NULL AS chosen,w.content
    FROM campaigns c JOIN world_versions w ON w.id=c.world_version_id JOIN provider_profiles p ON p.owner_user_id=c.owner_user_id AND p.provider_role='image' AND p.enabled
      AND (c.image_provider_profile_id IS NULL OR p.id=c.image_provider_profile_id)
    WHERE c.id=$1 AND c.owner_user_id=$2 ORDER BY p.is_default DESC,p.name,p.id LIMIT 2`, [scope.campaignId, scope.ownerUserId])).rows;
  const row = rows[0] && (rows[0].chosen || rows.length === 1 || rows[0].is_default) ? rows[0] : null, model = row?.default_model.trim();
  return row && model ? { providerProfileId: row.id, model, worldContent: row.content } : null;
}

/**
 * Runs after a cast write, in its transaction, for the characters the write touched. It queues a portrait when the character
 * has an appearance, the checkbox is on, there is no photo, and no automatic portrait was ever sent. A missing provider
 * writes nothing, so a later change can start it.
 */
export async function queueAutomaticPhoto(client: DatabaseClient, scope: CastScope, person: CastCharacter, starting: CharacterProfile | null): Promise<void> {
  if (!wants(person, starting)) return;
  const row = (await client.query<{ dispatched: boolean; status: string | null }>(`SELECT a.dispatched_at IS NOT NULL AS dispatched,j.status FROM campaign_cast_auto_photos a
    LEFT JOIN image_jobs j ON j.id=a.image_job_id WHERE a.campaign_id=$1 AND a.owner_user_id=$2 AND a.character_id=$3 FOR UPDATE OF a`, [scope.campaignId, scope.ownerUserId, person.id])).rows[0];
  // A job that was never sent and is gone or cancelled does not count.
  if (row && (row.dispatched || row.status && !ENDED.includes(row.status))) return;
  const subject = { campaignId: scope.campaignId, characterId: person.id };
  if (await readCurrentPhotoAssetId(client, scope, person.id) || (await readLatestPortraitJob(client, scope.ownerUserId, subject))?.status === "running") return;
  const provider = await readProvider(client, scope);
  if (!provider) return;
  let jobId: string;
  try {
    jobId = (await insertPortraitJob(client, scope.ownerUserId, subject, { name: person.name, appearance: castPortraitAppearance(person, starting), worldContent: provider.worldContent,
      expectedAssetId: null, requestKey: null, provider })).id;
  } catch (error) {
    // A refused prompt must not stop the change that the player or the story made.
    if (error instanceof CampaignCastError) return;
    throw error;
  }
  await client.query(`INSERT INTO campaign_cast_auto_photos(owner_user_id,campaign_id,character_id,image_job_id) VALUES($1,$2,$3,$4)
    ON CONFLICT (campaign_id,character_id) DO UPDATE SET image_job_id=EXCLUDED.image_job_id,outcome=NULL,updated_at=clock_timestamp()`, [scope.ownerUserId, scope.campaignId, person.id, jobId]);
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
    const row = (await client.query<{ dispatched: boolean }>("SELECT dispatched_at IS NOT NULL AS dispatched FROM campaign_cast_auto_photos WHERE image_job_id=$1 FOR UPDATE", [job.id])).rows[0];
    if (row?.dispatched) return end("failed", "outcome_unknown", "The request may have reached the provider, so it is not sent again.");
    let wanted = false;
    if (row) {
      try {
        const context = await readCastFleshOutContextWithClient(client, scope, job.characterId);
        wanted = wants(context.character, context.starting?.profile ?? null) && await readCurrentPhotoAssetId(client, scope, job.characterId) === null;
      } catch (error) { if (!(error instanceof CampaignCastError)) throw error; }
    }
    if (!wanted) return end("cancelled", "not_wanted", "The picture is no longer wanted.");
    await client.query("UPDATE campaign_cast_auto_photos SET dispatched_at=clock_timestamp(),updated_at=clock_timestamp() WHERE image_job_id=$1", [job.id]);
    return "send";
  });
}

/** Does nothing for a portrait that the player started. */
export async function recordAutomaticPhotoOutcome(client: DatabaseClient, imageJobId: string, outcome: string): Promise<void> {
  await client.query("UPDATE campaign_cast_auto_photos SET outcome=$2,updated_at=clock_timestamp() WHERE image_job_id=$1", [imageJobId, outcome.slice(0, 200) || "unknown"]);
}
