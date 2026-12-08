-- Up Migration
-- The one place to read the Starting Character's profile. It lives on the campaign row, or in the cast journal as a
-- set_starting_profile command. The higher profile revision wins, and the journal wins when both are equal.
-- Never join this view in a statement that locks campaigns: after a lock wait PostgreSQL rereads the locked row only,
-- so the profile could come from before the other writer's commit. Lock in one statement, then read the view in the next.

CREATE INDEX campaign_cast_events_starting_profile_idx ON campaign_cast_events (campaign_id, sequence DESC)
  WHERE payload @> '[{"command":{"kind":"set_starting_profile"}}]';

CREATE VIEW campaign_starting_profiles AS
SELECT c.id AS campaign_id, c.owner_user_id,
       CASE WHEN j.revision >= c.character_profile_revision THEN j.profile ELSE c.character_profile END AS character_profile,
       GREATEST(COALESCE(j.revision, 0), c.character_profile_revision) AS character_profile_revision
  FROM campaigns c
  LEFT JOIN LATERAL (
    SELECT item->'command'->'campaignProfile' AS profile, (item->'command'->>'profileRevision')::integer AS revision
      FROM campaign_cast_events e CROSS JOIN LATERAL jsonb_array_elements(e.payload) item
     WHERE e.campaign_id = c.id AND e.owner_user_id = c.owner_user_id
       AND e.payload @> '[{"command":{"kind":"set_starting_profile"}}]'
       AND item->'command'->>'kind' = 'set_starting_profile'
     ORDER BY e.sequence DESC LIMIT 1) j ON true;

-- Down Migration
DROP VIEW campaign_starting_profiles;
DROP INDEX campaign_cast_events_starting_profile_idx;
