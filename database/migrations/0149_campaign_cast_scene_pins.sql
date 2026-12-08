-- Up Migration
-- A character added for a scene is pinned until a turn mentions them. The pin itself is in the cast journal.
CREATE TABLE campaign_cast_scene_pins (
  campaign_id uuid NOT NULL,
  character_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (campaign_id, character_id),
  FOREIGN KEY (character_id, campaign_id, owner_user_id) REFERENCES campaign_cast_characters (id, campaign_id, owner_user_id) ON DELETE CASCADE
);

-- Down Migration
DROP TABLE campaign_cast_scene_pins;
