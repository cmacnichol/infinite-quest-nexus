-- Up Migration
-- The people an illustration may show and how they look, frozen with the passage. NULL: a passage from before cast lists.
ALTER TABLE turn_illustration_segments ADD COLUMN illustration_cast jsonb;
ALTER TABLE turn_illustration_segments ADD CONSTRAINT turn_illustration_segments_cast_object
  CHECK (illustration_cast IS NULL OR jsonb_typeof(illustration_cast) = 'object');

-- Down Migration
-- The finished prompts already carry the looks, so nothing is lost that a picture needs.
ALTER TABLE turn_illustration_segments DROP CONSTRAINT turn_illustration_segments_cast_object;
ALTER TABLE turn_illustration_segments DROP COLUMN illustration_cast;
