-- Up Migration
-- Campaign matching setting and Non-character rules. NULL matching means the installation decides.
ALTER TABLE campaigns ADD COLUMN character_matching text NULL
  CONSTRAINT campaigns_character_matching_check CHECK (character_matching IN ('confident_v3','strict'));
ALTER TABLE campaigns ADD COLUMN non_character_rules jsonb NOT NULL DEFAULT '[]'::jsonb
  CONSTRAINT campaigns_non_character_rules_check CHECK (jsonb_typeof(non_character_rules) = 'array');

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM campaigns WHERE character_matching IS NOT NULL OR non_character_rules <> '[]'::jsonb) THEN
    RAISE EXCEPTION 'campaign matching settings in use';
  END IF;
END $$;
ALTER TABLE campaigns DROP COLUMN non_character_rules;
ALTER TABLE campaigns DROP COLUMN character_matching;
