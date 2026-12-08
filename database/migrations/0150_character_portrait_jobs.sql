-- Up Migration
-- What a portrait job shows, which photo it may replace, and the click that started it.
ALTER TABLE image_jobs
  ADD COLUMN character_id uuid,
  ADD COLUMN character_key text CHECK (length(character_key) BETWEEN 1 AND 200),
  ADD COLUMN character_name text CHECK (length(character_name) BETWEEN 1 AND 200),
  ADD COLUMN expected_photo_asset_id uuid,
  ADD COLUMN portrait_request_key uuid;
-- A build before this one never ran or wrote a portrait, so every stored job passes.
ALTER TABLE image_jobs ADD CONSTRAINT image_jobs_portrait_subject_check CHECK (
  (target_type = 'character_portrait' AND character_id IS NOT NULL AND character_key IS NULL AND character_name IS NOT NULL)
  OR (target_type = 'world_character_portrait' AND character_id IS NULL AND character_key IS NOT NULL AND character_name IS NOT NULL)
  OR (target_type NOT IN ('character_portrait', 'world_character_portrait') AND character_id IS NULL AND character_key IS NULL AND character_name IS NULL
    AND expected_photo_asset_id IS NULL AND portrait_request_key IS NULL));
CREATE UNIQUE INDEX image_jobs_portrait_request_idx ON image_jobs (owner_user_id, portrait_request_key) WHERE portrait_request_key IS NOT NULL;
CREATE INDEX image_jobs_campaign_portrait_idx ON image_jobs (campaign_id, character_id, created_at DESC) WHERE character_id IS NOT NULL;
CREATE INDEX image_jobs_world_portrait_idx ON image_jobs (world_id, character_key, created_at DESC) WHERE character_key IS NOT NULL;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM image_jobs WHERE target_type IN ('character_portrait', 'world_character_portrait')) THEN
    RAISE EXCEPTION 'Cannot remove the portrait columns: image_jobs still has a portrait job.';
  END IF;
END $$;
ALTER TABLE image_jobs DROP CONSTRAINT image_jobs_portrait_subject_check,
  DROP COLUMN character_id, DROP COLUMN character_key, DROP COLUMN character_name, DROP COLUMN expected_photo_asset_id, DROP COLUMN portrait_request_key;
