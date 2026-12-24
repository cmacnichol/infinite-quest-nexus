-- Up Migration
-- Off until the player allows that portraits leave the server with a picture request.
ALTER TABLE campaign_illustration_configs ADD COLUMN reference_photos boolean NOT NULL DEFAULT false;

-- The portraits planned for this request and what became of them. NULL: the request has no portraits.
ALTER TABLE image_jobs ADD COLUMN reference_photos jsonb;
ALTER TABLE image_jobs ADD CONSTRAINT image_jobs_reference_photos_object
  CHECK (reference_photos IS NULL OR jsonb_typeof(reference_photos) = 'object');

-- Down Migration
-- Finished pictures stay. An unfinished one is made without portraits.
ALTER TABLE image_jobs DROP CONSTRAINT image_jobs_reference_photos_object;
ALTER TABLE image_jobs DROP COLUMN reference_photos;
ALTER TABLE campaign_illustration_configs DROP COLUMN reference_photos;
