-- Up Migration
-- Reference photo link per Cast character. Not part of the cast journal: rewind leaves rows in place, so the character
-- id has no foreign key and readers ignore a photo whose character is absent from the projection.
CREATE TABLE campaign_cast_character_photos (
  owner_user_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  character_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('uploaded','generated','library')),
  set_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (campaign_id, character_id),
  FOREIGN KEY (campaign_id, owner_user_id) REFERENCES campaigns (id, owner_user_id) ON DELETE CASCADE,
  FOREIGN KEY (asset_id, owner_user_id) REFERENCES assets (id, owner_user_id) ON DELETE CASCADE
);
CREATE INDEX campaign_cast_character_photos_asset_idx ON campaign_cast_character_photos (owner_user_id, asset_id);

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM campaign_cast_character_photos) THEN
    RAISE EXCEPTION 'cast character photos in use';
  END IF;
END $$;
DROP TABLE campaign_cast_character_photos;
