import type { CastScope } from "../../contracts/src/campaign-cast.js";
import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import { effectiveCampaignCharacter } from "../../domain/src/world-characters.js";
import type { DatabaseClient } from "./pool.js";

export type StartingProfile = {
  /** As stored, so the caller decides what an invalid profile means. Null when the campaign still reads its world snapshot. */
  stored: Record<string, unknown> | null;
  revision: number;
  snapshot: unknown;
  effective: ReturnType<typeof effectiveCampaignCharacter>;
};

/**
 * The Starting Character's profile from the campaign row or the cast journal, whichever is newer.
 * To read it under the campaign lock, take the lock in an earlier statement: a statement that waits for a lock
 * still reads the journal as it was before the wait.
 */
export async function readStartingProfile(client: DatabaseClient, scope: CastScope): Promise<StartingProfile> {
  const row = (await client.query<{ stored: Record<string, unknown> | null; revision: number; snapshot: unknown }>(
    `SELECT starting.character_profile AS stored, starting.character_profile_revision AS revision, c.character_snapshot AS snapshot
       FROM campaigns c
       JOIN campaign_starting_profiles starting ON starting.campaign_id=c.id AND starting.owner_user_id=c.owner_user_id
      WHERE c.id=$1 AND c.owner_user_id=$2`, [scope.campaignId, scope.ownerUserId])).rows[0];
  if (!row) throw new CampaignCastError("cast_not_found");
  return { ...row, effective: effectiveCampaignCharacter(row.stored, row.snapshot) };
}
