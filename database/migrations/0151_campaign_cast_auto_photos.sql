-- Up Migration
-- One automatic portrait for each character, for ever. `dispatched_at` is the limit. An image job cannot hold it,
-- because deleting a provider profile deletes its jobs. For the same reason the job has no foreign key here.
CREATE TABLE campaign_cast_auto_photos (
  owner_user_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  character_id uuid NOT NULL,
  image_job_id uuid NOT NULL UNIQUE,
  dispatched_at timestamptz,
  outcome text CHECK (length(outcome) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (campaign_id, character_id),
  FOREIGN KEY (campaign_id, owner_user_id) REFERENCES campaigns (id, owner_user_id) ON DELETE CASCADE
);

-- Down Migration
DROP TABLE campaign_cast_auto_photos;
