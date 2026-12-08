-- Up Migration
-- The cast journal alone holds the Starting Character's profile. Moves every profile that is still on a campaign row only, then drops
-- character_profile and character_profile_revision. The edit history in campaign_character_profile_edits stays.
-- Going back needs a backup: the release before this one reads and writes the dropped columns.

-- A save that commits between the move and the drop would be lost.
LOCK TABLE campaigns IN ACCESS EXCLUSIVE MODE;

-- As in 0146: these checks mirror campaignCharacterProfileSchema.
CREATE FUNCTION pg_temp.starting_profile_is_readable(value jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  section jsonb;
  list jsonb;
  long_fields constant text[] := ARRAY['face','hair','clothing','equipmentAndAccessories','otherVisualDetails'];
BEGIN
  IF jsonb_typeof(value) <> 'object' OR value - 'name' - 'profile' <> '{}'::jsonb
    OR jsonb_typeof(value->'name') IS DISTINCT FROM 'string' OR length(btrim(value->>'name', E' \t\n\r')) NOT BETWEEN 1 AND 200
    OR jsonb_typeof(value->'profile') IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  FOREACH section IN ARRAY ARRAY[value->'profile'->'identity', value->'profile'->'story', value->'profile'->'appearance'] LOOP
    IF COALESCE(jsonb_typeof(section), 'object') <> 'object' THEN RETURN false; END IF;
  END LOOP;
  FOREACH list IN ARRAY ARRAY[value->'profile'->'identity'->'aliases', value->'profile'->'appearance'->'distinguishingFeatures'] LOOP
    IF list IS NULL THEN CONTINUE; END IF;
    IF jsonb_typeof(list) <> 'array' THEN RETURN false; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(list) item
      WHERE jsonb_typeof(item) <> 'string' OR btrim(item#>>'{}', E' \t\n\r') = '' OR length(item#>>'{}') > 2000) THEN RETURN false; END IF;
  END LOOP;
  IF COALESCE(jsonb_array_length(value->'profile'->'identity'->'aliases'), 0) > 20
    OR COALESCE(jsonb_array_length(value->'profile'->'appearance'->'distinguishingFeatures'), 0) > 50
    OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(value->'profile'->'identity'->'aliases', '[]'::jsonb)) alias WHERE length(alias) > 200)
    OR length(value->'profile'->'identity'->>'pronouns') > 2000 OR length(value->'profile'->>'unclassifiedNotes') > 200000
    OR EXISTS (SELECT 1 FROM jsonb_each_text(COALESCE(value->'profile'->'story', '{}'::jsonb)) field WHERE length(field.value) > 20000)
    OR EXISTS (SELECT 1 FROM jsonb_each_text(COALESCE(value->'profile'->'appearance', '{}'::jsonb)) field
      WHERE field.key <> 'distinguishingFeatures' AND length(field.value) > CASE WHEN field.key = ANY (long_fields) THEN 20000 ELSE 2000 END)
    THEN RETURN false; END IF;
  RETURN true;
END;
$$;

-- 0146 moves only campaigns that have their cast rows. Any other campaign gets them here, as in 0144.
INSERT INTO campaign_cast_state (owner_user_id, campaign_id)
SELECT c.owner_user_id, c.id FROM campaigns c
ON CONFLICT (campaign_id) DO NOTHING;

INSERT INTO campaign_cast_characters (owner_user_id, campaign_id, origin, first_observed_turn)
SELECT c.owner_user_id, c.id, jsonb_build_object('kind', 'protagonist', 'selectedCharacterId', c.selected_character_id), 0
FROM campaigns c
ON CONFLICT (campaign_id) WHERE origin ->> 'kind' = 'protagonist' DO NOTHING;

DO $$
DECLARE
  refused text;
BEGIN
  CREATE TEMPORARY TABLE starting_profile_moves ON COMMIT DROP AS
  SELECT c.id AS campaign_id, c.owner_user_id, gen_random_uuid() AS event_id, state.revision + 1 AS cast_revision, state.timeline_revision,
         target.revision AS profile_revision,
         pg_temp.starting_profile_is_readable(c.character_profile) AS readable,
         EXISTS (SELECT 1 FROM generation_jobs job WHERE job.campaign_id = c.id AND job.owner_user_id = c.owner_user_id
           AND job.status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable')) AS waiting,
         jsonb_build_array(jsonb_build_object('command', jsonb_build_object(
           'kind', 'set_starting_profile', 'characterId', person.id, 'profileRevision', target.revision,
           'campaignProfile', c.character_profile,
           'editSource', COALESCE((SELECT edit.edit_source FROM campaign_character_profile_edits edit
             WHERE edit.campaign_id = c.id AND edit.owner_user_id = c.owner_user_id ORDER BY edit.revision DESC LIMIT 1), 'imported')))) AS payload
    FROM campaigns c
    JOIN campaign_cast_state state ON state.campaign_id = c.id AND state.owner_user_id = c.owner_user_id
    JOIN campaign_cast_characters person ON person.campaign_id = c.id AND person.owner_user_id = c.owner_user_id AND person.origin->>'kind' = 'protagonist'
    -- A journal profile has revision 1 or higher. An import could leave a profile on the row at revision 0.
    CROSS JOIN LATERAL (SELECT GREATEST(c.character_profile_revision, 1) AS revision) target
    LEFT JOIN LATERAL (SELECT max((item->'command'->>'profileRevision')::integer) AS revision
       FROM campaign_cast_events e CROSS JOIN LATERAL jsonb_array_elements(e.payload) item
      WHERE e.campaign_id = c.id AND e.owner_user_id = c.owner_user_id AND e.payload @> '[{"command":{"kind":"set_starting_profile"}}]'
        AND item->'command'->>'kind' = 'set_starting_profile') journal ON true
   WHERE CASE WHEN journal.revision IS NULL THEN c.character_profile IS NOT NULL ELSE c.character_profile_revision > journal.revision END;

  SELECT string_agg(campaign_id::text, ', ' ORDER BY campaign_id) INTO refused FROM starting_profile_moves WHERE NOT readable;
  IF refused IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot remove the old Starting Character profile columns: the stored profile of these campaigns is not valid: %', refused
      USING HINT = 'Nothing was changed. Start the previous release, correct or clear campaigns.character_profile, then upgrade again.';
  END IF;
  -- An unfinished generation holds the cast it was queued with, and the move would change it.
  SELECT string_agg(campaign_id::text, ', ' ORDER BY campaign_id) INTO refused FROM starting_profile_moves WHERE waiting;
  IF refused IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot remove the old Starting Character profile columns: these campaigns have an unfinished generation: %', refused
      USING HINT = 'Nothing was changed. Start the previous release, let each generation finish or discard it, then upgrade again.';
  END IF;

  INSERT INTO campaign_cast_events (id, owner_user_id, campaign_id, effective_turn_number, timeline_revision, idempotency_key, request_hash, payload, receipt)
  SELECT event_id, owner_user_id, campaign_id, 0, timeline_revision, 'starting-profile:' || profile_revision, canonical_jsonb_sha256(payload), payload,
         jsonb_build_object('eventId', event_id, 'revision', cast_revision, 'characterIds', '[]'::jsonb, 'observationIds', '[]'::jsonb)
    FROM starting_profile_moves;

  UPDATE campaign_cast_state state SET revision = move.cast_revision
    FROM starting_profile_moves move
   WHERE state.campaign_id = move.campaign_id AND state.owner_user_id = move.owner_user_id;

  DROP TABLE starting_profile_moves;
END;
$$;

DROP FUNCTION pg_temp.starting_profile_is_readable(jsonb);

-- The one place to read the Starting Character's profile. Without an event the campaign reads its world snapshot, at revision 0.
-- Never join this view in a statement that locks campaigns: see 0145.
CREATE OR REPLACE VIEW campaign_starting_profiles AS
SELECT c.id AS campaign_id, c.owner_user_id, j.profile AS character_profile, COALESCE(j.revision, 0) AS character_profile_revision
  FROM campaigns c
  LEFT JOIN LATERAL (
    SELECT item->'command'->'campaignProfile' AS profile, (item->'command'->>'profileRevision')::integer AS revision
      FROM campaign_cast_events e CROSS JOIN LATERAL jsonb_array_elements(e.payload) item
     WHERE e.campaign_id = c.id AND e.owner_user_id = c.owner_user_id
       AND e.payload @> '[{"command":{"kind":"set_starting_profile"}}]'
       AND item->'command'->>'kind' = 'set_starting_profile'
     ORDER BY e.sequence DESC LIMIT 1) j ON true;

ALTER TABLE campaigns DROP COLUMN character_profile, DROP COLUMN character_profile_revision;

-- Down Migration
-- The journal holds every profile, so the columns can be filled again.
ALTER TABLE campaigns
  ADD COLUMN character_profile jsonb,
  ADD COLUMN character_profile_revision integer DEFAULT 0 NOT NULL,
  ADD CONSTRAINT campaigns_character_profile_object_check CHECK (character_profile IS NULL OR jsonb_typeof(character_profile) = 'object'),
  ADD CONSTRAINT campaigns_character_profile_revision_check CHECK (character_profile_revision >= 0);
COMMENT ON COLUMN campaigns.character_profile IS 'Mutable campaign-owned full copy of the selected character name and structured profile.';
COMMENT ON COLUMN campaigns.character_profile_revision IS 'Optimistic concurrency revision for explicit campaign character profile edits.';

UPDATE campaigns c SET character_profile = starting.character_profile, character_profile_revision = starting.character_profile_revision
  FROM campaign_starting_profiles starting WHERE starting.campaign_id = c.id AND starting.character_profile IS NOT NULL;

CREATE OR REPLACE VIEW campaign_starting_profiles AS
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
