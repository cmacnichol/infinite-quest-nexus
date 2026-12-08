-- Up Migration
-- A picture's publication mapping belongs to its image job. The mapping refused every deletion, so nothing that owns
-- a published picture could be removed: a campaign, a rewound or replaced turn, a world, or an image provider.
-- It now goes with its job. The asset and its publication request stay, and file recovery finishes a pending one.
ALTER TABLE image_job_asset_publications
  DROP CONSTRAINT image_job_asset_publications_image_job_id_owner_user_id_fkey,
  ADD CONSTRAINT image_job_asset_publications_image_job_id_owner_user_id_fkey
    FOREIGN KEY (image_job_id, owner_user_id) REFERENCES image_jobs (id, owner_user_id) ON DELETE CASCADE;

-- While the job exists, its mapping still cannot be removed. In a cascade the job is already gone.
CREATE FUNCTION guard_image_job_asset_publication_deletion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM image_jobs WHERE id = OLD.image_job_id AND owner_user_id = OLD.owner_user_id) THEN
    RAISE EXCEPTION 'image-job publication mapping is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER enforce_image_job_asset_publication_mapping_trigger ON image_job_asset_publications;
CREATE TRIGGER enforce_image_job_asset_publication_mapping_trigger BEFORE INSERT OR UPDATE ON image_job_asset_publications
  FOR EACH ROW EXECUTE FUNCTION enforce_image_job_asset_publication_mapping();
CREATE TRIGGER guard_image_job_asset_publication_deletion_trigger BEFORE DELETE ON image_job_asset_publications
  FOR EACH ROW EXECUTE FUNCTION guard_image_job_asset_publication_deletion();

-- Down Migration
DROP TRIGGER guard_image_job_asset_publication_deletion_trigger ON image_job_asset_publications;
DROP TRIGGER enforce_image_job_asset_publication_mapping_trigger ON image_job_asset_publications;
CREATE TRIGGER enforce_image_job_asset_publication_mapping_trigger BEFORE INSERT OR DELETE OR UPDATE ON image_job_asset_publications
  FOR EACH ROW EXECUTE FUNCTION enforce_image_job_asset_publication_mapping();
DROP FUNCTION guard_image_job_asset_publication_deletion();
ALTER TABLE image_job_asset_publications
  DROP CONSTRAINT image_job_asset_publications_image_job_id_owner_user_id_fkey,
  ADD CONSTRAINT image_job_asset_publications_image_job_id_owner_user_id_fkey
    FOREIGN KEY (image_job_id, owner_user_id) REFERENCES image_jobs (id, owner_user_id) ON DELETE RESTRICT;
