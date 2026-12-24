import type { CastScope, CastWriteResult } from "../../contracts/src/campaign-cast.js";
import { campaignCharacterProfileSchema, type CampaignCharacterProfile } from "../../contracts/src/world-library.js";
import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import { effectiveCampaignCharacter } from "../../domain/src/world-characters.js";
import { appendStartingProfileWithClient } from "./campaign-cast-repository.js";
import type { DatabaseClient } from "./pool.js";

export type StartingProfile = {
  /** As stored, so the caller decides what an invalid profile means. Null when the campaign still reads its world snapshot. */
  stored: Record<string, unknown> | null;
  revision: number;
  snapshot: unknown;
  effective: ReturnType<typeof effectiveCampaignCharacter>;
};

/**
 * The Starting Character's profile from the cast journal.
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

type StartingProfileEditSource = Parameters<typeof appendStartingProfileWithClient>[2]["editSource"];

/**
 * The only writer of the Starting Character's profile. The caller holds the campaign row lock and has refused the save when
 * a generation is unfinished.
 */
export async function writeStartingCharacterProfile(client: DatabaseClient, scope: CastScope, next: CampaignCharacterProfile,
  editSource: StartingProfileEditSource, organizerProtocolVersion?: string, requestHash?: string): Promise<{ profileRevision: number; castRevision: number; result?: CastWriteResult | undefined }> {
  const current = await readStartingProfile(client, scope);
  const campaignProfile = campaignCharacterProfileSchema.parse(next), profileRevision = current.revision + 1;
  const { castRevision, result } = await appendStartingProfileWithClient(client, scope, { profileRevision, campaignProfile, editSource }, requestHash, editSource === "world_version_seed");
  await client.query("UPDATE campaigns SET updated_at=now() WHERE id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId]);
  await client.query(`INSERT INTO campaign_character_profile_edits(owner_user_id,campaign_id,revision,previous_profile,next_profile,edit_source)
    VALUES($1,$2,$3,$4,$5,$6)`, [scope.ownerUserId, scope.campaignId, profileRevision,
    current.stored ? JSON.stringify(current.stored) : null, JSON.stringify(campaignProfile), editSource]);
  // A new campaign's first profile comes with its creation. It is not an update, and there is no model chain yet.
  if (editSource === "world_version_seed") return { profileRevision, castRevision, result };
  await client.query("UPDATE model_chains SET active=false,updated_at=now() WHERE campaign_id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId]);
  await client.query(`INSERT INTO activity_events(owner_user_id,campaign_id,event_type,correlation_id,details)
    VALUES($1,$2,'campaign_character_profile_updated',$3,$4)`, [scope.ownerUserId, scope.campaignId, scope.campaignId, JSON.stringify({
    characterProfileRevision: profileRevision, editSource,
    organizerProtocolVersion: editSource === "ai_organized" ? organizerProtocolVersion ?? null : null })]);
  return { profileRevision, castRevision, result };
}

/**
 * Gives a campaign that was just imported, branched or transferred its profile, at the revision it had. Call it once, after the
 * cast exists and the edit history is stored. Without a profile the campaign reads its world snapshot.
 */
export async function adoptStartingProfile(client: DatabaseClient, scope: CastScope, stored: unknown, revision: number): Promise<void> {
  if (stored === null) return;
  const campaignProfile = campaignCharacterProfileSchema.parse(stored);
  const edit = (await client.query<{ edit_source: StartingProfileEditSource }>(`SELECT edit_source FROM campaign_character_profile_edits
    WHERE campaign_id=$1 AND owner_user_id=$2 ORDER BY revision DESC LIMIT 1`, [scope.campaignId, scope.ownerUserId])).rows[0];
  // Older exports can hold a profile at revision 0. A stored profile starts at 1.
  await appendStartingProfileWithClient(client, scope, { profileRevision: Math.max(1, revision), campaignProfile, editSource: edit?.edit_source ?? "imported" });
}
