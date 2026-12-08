-- Up Migration
-- Lets the queue hold character portraits. Nothing writes one yet, and this build's claim queries do not run one.
ALTER TABLE image_jobs DROP CONSTRAINT image_jobs_target_scope_check, DROP CONSTRAINT image_jobs_target_type_check;
ALTER TABLE image_jobs
  ADD CONSTRAINT image_jobs_target_type_check CHECK (target_type IN
    ('turn_illustration', 'world_cover', 'streaming_illustration', 'character_portrait', 'world_character_portrait')),
  ADD CONSTRAINT image_jobs_target_scope_check CHECK (
    (target_type = 'turn_illustration' AND campaign_id IS NOT NULL AND turn_id IS NOT NULL AND world_id IS NULL)
    OR (target_type = 'world_cover' AND campaign_id IS NULL AND turn_id IS NULL AND world_id IS NOT NULL)
    OR (target_type = 'streaming_illustration' AND campaign_id IS NOT NULL AND turn_id IS NULL AND world_id IS NULL AND generation_job_id IS NOT NULL)
    OR (target_type = 'character_portrait' AND campaign_id IS NOT NULL AND turn_id IS NULL AND world_id IS NULL)
    OR (target_type = 'world_character_portrait' AND campaign_id IS NULL AND turn_id IS NULL AND world_id IS NOT NULL));

-- Down Migration
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM image_jobs WHERE target_type IN ('character_portrait', 'world_character_portrait')) THEN
    RAISE EXCEPTION 'Cannot remove the character portrait targets: image_jobs still has a portrait job.';
  END IF;
END;
$$;
ALTER TABLE image_jobs DROP CONSTRAINT image_jobs_target_scope_check, DROP CONSTRAINT image_jobs_target_type_check;
ALTER TABLE image_jobs
  ADD CONSTRAINT image_jobs_target_type_check CHECK (target_type IN ('turn_illustration', 'world_cover', 'streaming_illustration')),
  ADD CONSTRAINT image_jobs_target_scope_check CHECK (
    (target_type = 'turn_illustration' AND campaign_id IS NOT NULL AND turn_id IS NOT NULL AND world_id IS NULL)
    OR (target_type = 'world_cover' AND campaign_id IS NULL AND turn_id IS NULL AND world_id IS NOT NULL)
    OR (target_type = 'streaming_illustration' AND campaign_id IS NOT NULL AND turn_id IS NULL AND world_id IS NULL AND generation_job_id IS NOT NULL));
