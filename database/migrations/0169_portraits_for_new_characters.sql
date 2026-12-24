-- Up Migration
-- A new character gets a portrait unless the player turned that off. The setting was off at first, so a campaign that
-- never had it on follows the new default. It stays off where automatic portraits were made before, and where the player
-- chose only its neighbour, Auto flesh out.
ALTER TABLE campaigns ALTER COLUMN auto_photo_new_characters SET DEFAULT true;
UPDATE campaigns SET auto_photo_new_characters=true
  WHERE NOT auto_photo_new_characters AND NOT auto_flesh_out_new_characters
    AND NOT EXISTS (SELECT 1 FROM campaign_cast_auto_photos made WHERE made.campaign_id=campaigns.id);

-- False: nobody had described the character, so the picture shows only what was known. It is made again once, when the
-- appearance becomes known. Every picture before this version was made from an appearance.
ALTER TABLE campaign_cast_auto_photos ADD COLUMN described boolean NOT NULL DEFAULT true;
-- The calls before the current job, so that a second picture does not hide the first one from the count.
ALTER TABLE campaign_cast_auto_photos ADD COLUMN earlier_calls integer NOT NULL DEFAULT 0 CHECK (earlier_calls >= 0);

-- Down Migration
ALTER TABLE campaign_cast_auto_photos DROP COLUMN earlier_calls;
ALTER TABLE campaign_cast_auto_photos DROP COLUMN described;
ALTER TABLE campaigns ALTER COLUMN auto_photo_new_characters SET DEFAULT false;
