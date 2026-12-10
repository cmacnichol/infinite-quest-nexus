-- Up Migration
-- The provider profile that tracks characters for this campaign. NULL: the story text provider does.
ALTER TABLE campaigns ADD COLUMN character_tracking_provider_profile_id uuid;
ALTER TABLE campaigns ADD CONSTRAINT campaigns_character_tracking_provider_owner_fk
  FOREIGN KEY (character_tracking_provider_profile_id, owner_user_id) REFERENCES provider_profiles(id, owner_user_id);
CREATE INDEX campaigns_character_tracking_provider_idx ON campaigns (character_tracking_provider_profile_id)
  WHERE character_tracking_provider_profile_id IS NOT NULL;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM campaigns WHERE character_tracking_provider_profile_id IS NOT NULL) THEN
    RAISE EXCEPTION 'campaign character tracking providers in use';
  END IF;
END $$;
DROP INDEX campaigns_character_tracking_provider_idx;
ALTER TABLE campaigns DROP CONSTRAINT campaigns_character_tracking_provider_owner_fk;
ALTER TABLE campaigns DROP COLUMN character_tracking_provider_profile_id;
