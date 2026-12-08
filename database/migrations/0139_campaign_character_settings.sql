-- Up Migration
-- Campaign Character tracking settings. NULL tracking means legacy: follow the installation flags.
ALTER TABLE campaigns ADD COLUMN character_tracking text NULL
  CONSTRAINT campaigns_character_tracking_check CHECK (character_tracking IN ('off','track','track_and_use'));
ALTER TABLE campaigns ADD COLUMN auto_flesh_out_new_characters boolean NOT NULL DEFAULT false;
ALTER TABLE campaigns ADD COLUMN auto_photo_new_characters boolean NOT NULL DEFAULT false;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM campaigns WHERE character_tracking IS NOT NULL OR auto_flesh_out_new_characters OR auto_photo_new_characters) THEN
    RAISE EXCEPTION 'campaign character settings in use';
  END IF;
END $$;
ALTER TABLE campaigns DROP COLUMN auto_photo_new_characters;
ALTER TABLE campaigns DROP COLUMN auto_flesh_out_new_characters;
ALTER TABLE campaigns DROP COLUMN character_tracking;
