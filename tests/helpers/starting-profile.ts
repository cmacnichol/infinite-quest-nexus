import type { DatabasePool } from "../../packages/database/src/pool.js";

type Queryable = Pick<DatabasePool, "query">;

/**
 * Gives a fixture campaign its Starting Character profile, as its only one. It writes the journal event directly and does not raise
 * the cast revision, so a fixture can set the profile at any time. Null takes the profile away. Tests of a save use the real writer.
 */
export async function storeStartingProfile(database: Queryable, campaignId: string, profile: unknown, revision = 1): Promise<void> {
  await database.query("DELETE FROM campaign_cast_events WHERE campaign_id=$1 AND payload @> '[{\"command\":{\"kind\":\"set_starting_profile\"}}]'", [campaignId]);
  if (profile === null) return;
  await database.query("INSERT INTO campaign_cast_state(owner_user_id,campaign_id) SELECT owner_user_id,id FROM campaigns WHERE id=$1 ON CONFLICT (campaign_id) DO NOTHING", [campaignId]);
  await database.query(`INSERT INTO campaign_cast_characters(owner_user_id,campaign_id,origin,first_observed_turn)
    SELECT owner_user_id,id,jsonb_build_object('kind','protagonist','selectedCharacterId',selected_character_id),0 FROM campaigns WHERE id=$1
    ON CONFLICT (campaign_id) WHERE origin ->> 'kind' = 'protagonist' DO NOTHING`, [campaignId]);
  await database.query(`INSERT INTO campaign_cast_events(id,owner_user_id,campaign_id,effective_turn_number,timeline_revision,idempotency_key,request_hash,payload,receipt)
    SELECT event.id,state.owner_user_id,state.campaign_id,0,state.timeline_revision,'starting-profile:'||$3::integer,canonical_jsonb_sha256(event.payload),event.payload,
           jsonb_build_object('eventId',event.id,'revision',state.revision,'characterIds','[]'::jsonb,'observationIds','[]'::jsonb)
      FROM campaign_cast_state state
      JOIN campaign_cast_characters person ON person.campaign_id=state.campaign_id AND person.origin->>'kind'='protagonist'
      CROSS JOIN LATERAL (SELECT gen_random_uuid() AS id, jsonb_build_array(jsonb_build_object('command',jsonb_build_object('kind','set_starting_profile',
        'characterId',person.id,'profileRevision',$3::integer,'campaignProfile',$2::jsonb,'editSource','manual'))) AS payload) event
     WHERE state.campaign_id=$1`, [campaignId, JSON.stringify(profile), revision]);
}

/** The stored profile and its revision, as every reader gets them. */
export async function storedStartingProfile(database: Queryable, campaignId: string): Promise<{ character_profile: any; character_profile_revision: number }> {
  return (await database.query("SELECT character_profile,character_profile_revision FROM campaign_starting_profiles WHERE campaign_id=$1", [campaignId])).rows[0];
}

/** A change that another request made meanwhile: the profile's revision goes up by one. */
export async function raiseStartingProfileRevision(database: Queryable, campaignId: string): Promise<void> {
  const current = await storedStartingProfile(database, campaignId);
  await storeStartingProfile(database, campaignId, current.character_profile ?? { name: "Edited elsewhere", profile: {} }, current.character_profile_revision + 1);
}

/** Takes every cast row away, the Starting Character profile included, as in a new campaign that an import or a branch fills. */
export async function removeCast(database: Queryable, campaignId: string): Promise<void> {
  for (const table of ["campaign_cast_events", "campaign_cast_characters", "campaign_cast_state"]) await database.query(`DELETE FROM ${table} WHERE campaign_id=$1`, [campaignId]);
}
