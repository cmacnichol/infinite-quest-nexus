-- Up Migration
-- The photos a world character had in the draft before its current one. A published version keeps its own photo,
-- but a photo that is replaced or removed before that would otherwise leave no trace.
-- `character_key` is the character's id in the world content, so it has no foreign key.
CREATE TABLE world_character_photo_history (
  owner_user_id uuid NOT NULL,
  world_id uuid NOT NULL,
  character_key text NOT NULL CHECK (length(character_key) BETWEEN 1 AND 200),
  asset_id uuid NOT NULL,
  replaced_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (world_id, character_key, asset_id),
  FOREIGN KEY (world_id, owner_user_id) REFERENCES worlds (id, owner_user_id) ON DELETE CASCADE,
  FOREIGN KEY (asset_id, owner_user_id) REFERENCES assets (id, owner_user_id) ON DELETE CASCADE
);
CREATE INDEX world_character_photo_history_asset_idx ON world_character_photo_history (owner_user_id, asset_id);

-- Down Migration
-- Dropping the table would lose the earlier photos, so refuse while any row exists.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM world_character_photo_history) THEN
    RAISE EXCEPTION 'world character photo history in use';
  END IF;
END $$;
DROP TABLE world_character_photo_history;
