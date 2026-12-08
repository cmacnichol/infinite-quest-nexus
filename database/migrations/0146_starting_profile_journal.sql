-- Up Migration
-- Moves each campaign's Starting Character profile from the campaign row into the cast journal, at the revision it has.
-- The columns stay and hold the same value, so release 9a can still read and edit the profile.
-- Safe to run again: a campaign is moved only when its row is newer than its journal.

-- The journal refuses a profile that the application cannot read, and one such event would make the whole cast unreadable.
-- These checks mirror campaignCharacterProfileSchema. A profile that fails them stays on the campaign row, where it is read as before.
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

DO $$
DECLARE
  waiting integer;
  unreadable integer;
BEGIN
  CREATE TEMPORARY TABLE starting_profile_moves ON COMMIT DROP AS
  SELECT c.id AS campaign_id, c.owner_user_id, gen_random_uuid() AS event_id, state.revision + 1 AS cast_revision, state.timeline_revision,
         c.character_profile_revision AS profile_revision,
         pg_temp.starting_profile_is_readable(c.character_profile) AS readable,
         -- An unfinished generation holds the cast it was queued with. Such a campaign moves at its next profile save.
         EXISTS (SELECT 1 FROM generation_jobs job WHERE job.campaign_id = c.id AND job.owner_user_id = c.owner_user_id
           AND job.status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable')) AS waiting,
         jsonb_build_array(jsonb_build_object('command', jsonb_build_object(
           'kind', 'set_starting_profile', 'characterId', person.id, 'profileRevision', c.character_profile_revision,
           'campaignProfile', c.character_profile,
           'editSource', COALESCE((SELECT edit.edit_source FROM campaign_character_profile_edits edit
             WHERE edit.campaign_id = c.id AND edit.owner_user_id = c.owner_user_id ORDER BY edit.revision DESC LIMIT 1), 'imported')))) AS payload
    FROM campaigns c
    JOIN campaign_cast_state state ON state.campaign_id = c.id AND state.owner_user_id = c.owner_user_id
    JOIN campaign_cast_characters person ON person.campaign_id = c.id AND person.owner_user_id = c.owner_user_id AND person.origin->>'kind' = 'protagonist'
   WHERE c.character_profile IS NOT NULL AND c.character_profile_revision > 0
     AND c.character_profile_revision > COALESCE((SELECT max((item->'command'->>'profileRevision')::integer)
       FROM campaign_cast_events e CROSS JOIN LATERAL jsonb_array_elements(e.payload) item
      WHERE e.campaign_id = c.id AND e.payload @> '[{"command":{"kind":"set_starting_profile"}}]'
        AND item->'command'->>'kind' = 'set_starting_profile'), 0);

  SELECT count(*) FILTER (WHERE readable AND starting_profile_moves.waiting), count(*) FILTER (WHERE NOT readable)
    INTO waiting, unreadable FROM starting_profile_moves;

  INSERT INTO campaign_cast_events (id, owner_user_id, campaign_id, effective_turn_number, timeline_revision, idempotency_key, request_hash, payload, receipt)
  SELECT event_id, owner_user_id, campaign_id, 0, timeline_revision, 'starting-profile:' || profile_revision, canonical_jsonb_sha256(payload), payload,
         jsonb_build_object('eventId', event_id, 'revision', cast_revision, 'characterIds', '[]'::jsonb, 'observationIds', '[]'::jsonb)
    FROM starting_profile_moves move WHERE move.readable AND NOT move.waiting;

  UPDATE campaign_cast_state state SET revision = move.cast_revision
    FROM starting_profile_moves move
   WHERE move.readable AND NOT move.waiting AND state.campaign_id = move.campaign_id AND state.owner_user_id = move.owner_user_id;

  DROP TABLE starting_profile_moves;
  IF waiting > 0 THEN RAISE NOTICE '% campaign(s) with an unfinished generation keep their Starting Character profile on the campaign row until its next save.', waiting; END IF;
  IF unreadable > 0 THEN RAISE NOTICE '% campaign(s) with an unreadable Starting Character profile keep it on the campaign row.', unreadable; END IF;
END;
$$;

DROP FUNCTION pg_temp.starting_profile_is_readable(jsonb);

-- Down Migration
-- The campaign row holds the same profile, so the events can go. Refuse when one holds a profile the row does not have.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM campaigns c JOIN campaign_cast_events e ON e.campaign_id = c.id AND e.owner_user_id = c.owner_user_id
      CROSS JOIN LATERAL jsonb_array_elements(e.payload) item
     WHERE e.payload @> '[{"command":{"kind":"set_starting_profile"}}]' AND item->'command'->>'kind' = 'set_starting_profile'
       AND (item->'command'->>'profileRevision')::integer > c.character_profile_revision) THEN
    RAISE EXCEPTION 'Cannot remove Starting Character profiles from the cast journal: a campaign row has an older profile than its journal.';
  END IF;
  DELETE FROM campaign_cast_events e
   WHERE e.payload @> '[{"command":{"kind":"set_starting_profile"}}]'
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(e.payload) item WHERE item->'command'->>'kind' <> 'set_starting_profile');
END;
$$;
