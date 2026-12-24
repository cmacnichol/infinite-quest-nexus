-- Up Migration
-- Who tracks characters for a campaign that names no tracking provider (ADR 0060): the default order, which begins with the Auxiliary
-- model, or always the story model. A profile in character_tracking_provider_profile_id comes before both.
-- No check ties the two columns together, because an older release has to be able to write the profile without this column.
ALTER TABLE campaigns ADD COLUMN character_tracking_provider_choice text NOT NULL DEFAULT 'default'
  CONSTRAINT campaigns_character_tracking_provider_choice_check CHECK (character_tracking_provider_choice IN ('default', 'story'));
-- 'story' stands beneath a named profile. When that profile goes, the story model tracks, as it did before, and not an Auxiliary model that nobody chose.
UPDATE campaigns SET character_tracking_provider_choice = 'story' WHERE character_tracking_provider_profile_id IS NOT NULL;
-- The story model that takes over when the default Auxiliary model could not read a turn: {"source", "execution"}. It is frozen with the
-- job or the scan, and it is NULL when there is nothing to take over or it already did. It stands beside execution_snapshot, whose keys are fixed.
ALTER TABLE campaign_cast_discovery_jobs ADD COLUMN story_fallback jsonb
  CONSTRAINT campaign_cast_discovery_jobs_story_fallback_check CHECK (jsonb_typeof(story_fallback) = 'object');
ALTER TABLE campaign_cast_scans ADD COLUMN story_fallback jsonb
  CONSTRAINT campaign_cast_scans_story_fallback_check CHECK (jsonb_typeof(story_fallback) = 'object');

-- Down Migration
-- Without this column a later upgrade would send the text of these campaigns to the Auxiliary model.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM campaigns WHERE character_tracking_provider_choice = 'story' AND character_tracking_provider_profile_id IS NULL) THEN
    RAISE EXCEPTION 'campaign character tracking choices in use';
  END IF;
END $$;
ALTER TABLE campaign_cast_scans DROP COLUMN story_fallback;
ALTER TABLE campaign_cast_discovery_jobs DROP COLUMN story_fallback;
ALTER TABLE campaigns DROP COLUMN character_tracking_provider_choice;
