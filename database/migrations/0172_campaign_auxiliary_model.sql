-- Up Migration
-- Which Auxiliary model a campaign uses (ADR 0060): the owner's default, none so that its story model does the work, or a named profile.
ALTER TABLE campaigns ADD COLUMN auxiliary_model_choice text NOT NULL DEFAULT 'default'
  CONSTRAINT campaigns_auxiliary_model_choice_check CHECK (auxiliary_model_choice IN ('default', 'story', 'profile'));
ALTER TABLE campaigns ADD COLUMN auxiliary_provider_profile_id uuid;
ALTER TABLE campaigns ADD CONSTRAINT campaigns_auxiliary_model_profile_check
  CHECK ((auxiliary_model_choice = 'profile') = (auxiliary_provider_profile_id IS NOT NULL));
-- Deleting a named profile has to set its campaigns to 'story' first. A plain delete is refused.
ALTER TABLE campaigns ADD CONSTRAINT campaigns_auxiliary_provider_owner_fk
  FOREIGN KEY (auxiliary_provider_profile_id, owner_user_id) REFERENCES provider_profiles(id, owner_user_id);
CREATE INDEX campaigns_auxiliary_provider_idx ON campaigns (auxiliary_provider_profile_id)
  WHERE auxiliary_provider_profile_id IS NOT NULL;
-- The campaign's choice when the job was queued: 'default', 'story' or the ID of the profile. NULL: queued before this column existed.
ALTER TABLE campaign_cast_flesh_out_jobs ADD COLUMN auxiliary_model_choice text;

-- Down Migration
-- Without these columns the default Auxiliary model would get the text of these campaigns.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM campaigns WHERE auxiliary_model_choice <> 'default')
    OR EXISTS (SELECT 1 FROM campaign_cast_flesh_out_jobs WHERE auxiliary_model_choice <> 'default' AND status IN ('queued', 'running')) THEN
    RAISE EXCEPTION 'campaign Auxiliary model choices in use';
  END IF;
END $$;
ALTER TABLE campaign_cast_flesh_out_jobs DROP COLUMN auxiliary_model_choice;
DROP INDEX campaigns_auxiliary_provider_idx;
ALTER TABLE campaigns DROP CONSTRAINT campaigns_auxiliary_provider_owner_fk;
ALTER TABLE campaigns DROP CONSTRAINT campaigns_auxiliary_model_profile_check;
ALTER TABLE campaigns DROP COLUMN auxiliary_provider_profile_id;
ALTER TABLE campaigns DROP COLUMN auxiliary_model_choice;
