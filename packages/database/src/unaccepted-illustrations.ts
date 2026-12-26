import { captureImageActivity } from "./illustration-activity.js";
import type { DatabaseClient } from "./pool.js";

/**
 * True for a job whose passage belongs to a generation that is not writing now. The work would be thrown away, so the job waits
 * until the turn is accepted or the generation goes on. Closing the generation ends the job.
 */
export const passageWaitsForGenerationSql = (table: "illustration_prompt_jobs" | "illustration_resolution_jobs") => `EXISTS (
  SELECT 1 FROM turn_illustration_segments waiting
    JOIN generation_jobs parent ON parent.id = waiting.generation_job_id AND parent.owner_user_id = waiting.owner_user_id
   WHERE waiting.id = ${table}.segment_id AND waiting.owner_user_id = ${table}.owner_user_id AND waiting.turn_id IS NULL
     AND parent.status NOT IN ('assessing', 'generating', 'validating', 'committing'))`;

type UnacceptedReason = Readonly<{ code: string; message: string }>;

/**
 * Stops the unfinished children of sets whose text did not become a turn, and takes the sets out of use. Finished pictures
 * stay in the library. A generation that is tried again starts a new set.
 */
export async function closeUnacceptedIllustrationSets(
  client: DatabaseClient, ownerUserId: string, setIds: readonly string[], status: "superseded" | "orphaned", reason: UnacceptedReason,
): Promise<void> {
  if (!setIds.length) return;
  const cancelledImages = await client.query<{ id: string }>(
    `UPDATE image_jobs jobs SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
            error_code = $3, error_message = $4, completed_at = now(), updated_at = now()
       FROM turn_illustration_segments segments
      WHERE jobs.segment_id = segments.id AND jobs.owner_user_id = segments.owner_user_id
        AND segments.illustration_set_id = ANY($1::uuid[]) AND segments.owner_user_id = $2
        AND jobs.status IN ('queued', 'generating', 'provider_pending', 'downloading')
      RETURNING jobs.id`,
    [setIds, ownerUserId, reason.code, reason.message]
  );
  for (const image of cancelledImages.rows) await captureImageActivity(client, image.id, ownerUserId, "image.cancelled");
  await client.query(
    `UPDATE illustration_prompt_jobs prompts SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
            error_code = $3, error_message = $4, completed_at = now(), updated_at = now()
       FROM turn_illustration_segments segments
      WHERE prompts.segment_id = segments.id AND prompts.owner_user_id = segments.owner_user_id
        AND segments.illustration_set_id = ANY($1::uuid[]) AND segments.owner_user_id = $2
        AND prompts.status IN ('queued', 'refining', 'recoverable')`,
    [setIds, ownerUserId, reason.code, reason.message]
  );
  await client.query(
    `DELETE FROM asset_references refs USING illustration_resolution_jobs resolutions, turn_illustration_segments segments
      WHERE resolutions.segment_id = segments.id AND resolutions.owner_user_id = segments.owner_user_id
        AND segments.illustration_set_id = ANY($1::uuid[]) AND segments.owner_user_id = $2
        AND refs.owner_user_id = segments.owner_user_id AND refs.campaign_id = segments.campaign_id
        AND refs.asset_id = resolutions.selected_asset_id AND refs.turn_id IS NULL
        AND refs.asset_role = 'turn_illustration'`,
    [setIds, ownerUserId]
  );
  await client.query(
    `UPDATE illustration_resolution_jobs resolutions SET status = 'cancelled', reason_code = $3,
            lease_owner = NULL, lease_expires_at = NULL, completed_at = now(), updated_at = now()
       FROM turn_illustration_segments segments
      WHERE resolutions.segment_id = segments.id AND resolutions.owner_user_id = segments.owner_user_id
        AND segments.illustration_set_id = ANY($1::uuid[]) AND segments.owner_user_id = $2
        AND resolutions.status IN ('queued', 'matching', 'recoverable', 'generation_queued')`,
    [setIds, ownerUserId, reason.code]
  );
  await client.query(
    "UPDATE turn_illustration_sets SET is_active = false, status = $3 WHERE id = ANY($1::uuid[]) AND owner_user_id = $2",
    [setIds, ownerUserId, status]
  );
}

/** For a generation that ended without a turn, or whose turn does not need these pictures. */
export async function closeIllustrationsOfGeneration(
  client: DatabaseClient, ownerUserId: string, generationJobId: string, reason: UnacceptedReason,
): Promise<void> {
  const sets = await client.query<{ id: string }>(
    `SELECT id FROM turn_illustration_sets
      WHERE generation_job_id = $1 AND owner_user_id = $2 AND turn_id IS NULL AND status NOT IN ('orphaned', 'superseded')
      FOR UPDATE`,
    [generationJobId, ownerUserId]
  );
  await closeUnacceptedIllustrationSets(client, ownerUserId, sets.rows.map((set) => set.id), "orphaned", reason);
}
