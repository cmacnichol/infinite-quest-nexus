-- Up Migration
-- Point-of-View Character of an accepted turn. No foreign key: cast rows are rebuilt by rewind and remapped by branch.
ALTER TABLE turns ADD COLUMN pov_character_id uuid NULL;
CREATE INDEX turns_campaign_pov_character_idx ON turns (campaign_id, pov_character_id);

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM turns WHERE pov_character_id IS NOT NULL) THEN
    RAISE EXCEPTION 'turn point-of-view characters in use';
  END IF;
END $$;
DROP INDEX turns_campaign_pov_character_idx;
ALTER TABLE turns DROP COLUMN pov_character_id;
