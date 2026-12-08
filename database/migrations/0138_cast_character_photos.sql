-- Up Migration
-- Reference photo links per Cast character, with history (spec 7D: one current photo per character, with history).
-- One row per link: superseded_at IS NULL marks the current link, and a partial unique index allows at most one per character.
-- Not part of the cast journal: rewind leaves rows in place, so the character id has no foreign key and readers ignore
-- a link whose character is absent from the projection.
CREATE TABLE campaign_cast_character_photos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  character_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('uploaded','generated','library')),
  set_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  superseded_at timestamptz,
  CONSTRAINT campaign_cast_character_photos_history_order CHECK (superseded_at IS NULL OR superseded_at >= set_at),
  FOREIGN KEY (campaign_id, owner_user_id) REFERENCES campaigns (id, owner_user_id) ON DELETE CASCADE,
  FOREIGN KEY (asset_id, owner_user_id) REFERENCES assets (id, owner_user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX campaign_cast_character_photos_current_idx ON campaign_cast_character_photos (campaign_id, character_id)
  WHERE superseded_at IS NULL;
CREATE INDEX campaign_cast_character_photos_history_idx ON campaign_cast_character_photos (campaign_id, character_id, set_at);
CREATE INDEX campaign_cast_character_photos_asset_idx ON campaign_cast_character_photos (owner_user_id, asset_id);

-- Down Migration
-- Dropping the table would lose every current and historical link, so refuse while any row exists.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM campaign_cast_character_photos) THEN
    RAISE EXCEPTION 'cast character photos in use';
  END IF;
END $$;
DROP TABLE campaign_cast_character_photos;
