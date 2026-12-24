-- Up Migration
-- The Auxiliary model that a picture prompt was queued with (ADR 0060). The story model of the job stays in the columns that
-- every job has, because it does the work when the Auxiliary model cannot. NULL: the job was queued without an Auxiliary model.
ALTER TABLE illustration_prompt_jobs
  ADD COLUMN auxiliary_source text,
  ADD COLUMN auxiliary_provider_profile_id uuid,
  ADD COLUMN auxiliary_requested_model text,
  ADD COLUMN auxiliary_text_execution_snapshot jsonb,
  -- Who is asked now, and who wrote the prompt of a completed job.
  ADD COLUMN prompt_model_role text;
ALTER TABLE illustration_prompt_jobs ADD CONSTRAINT illustration_prompt_jobs_auxiliary_check CHECK (
  CASE WHEN auxiliary_source IS NULL
    THEN num_nonnulls(auxiliary_provider_profile_id, auxiliary_requested_model, auxiliary_text_execution_snapshot, prompt_model_role) = 0
    ELSE auxiliary_source IN ('campaign_auxiliary', 'default_auxiliary') AND auxiliary_requested_model IS NOT NULL
      AND prompt_model_role IS NOT NULL AND prompt_model_role IN ('auxiliary', 'story') END);
ALTER TABLE illustration_prompt_jobs ADD CONSTRAINT illustration_prompt_jobs_auxiliary_provider_fkey
  FOREIGN KEY (auxiliary_provider_profile_id, owner_user_id) REFERENCES provider_profiles(id, owner_user_id)
  ON DELETE SET NULL (auxiliary_provider_profile_id);

-- Down Migration
-- A character job keeps its Auxiliary model inside its execution snapshot, which an older version cannot read.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM authoring_jobs WHERE execution_snapshot ? 'auxiliary') THEN
    RAISE EXCEPTION 'Character jobs with an Auxiliary model in use; apply or discard them first';
  END IF;
END $$;
-- An unfinished picture prompt goes on with its story model.
ALTER TABLE illustration_prompt_jobs DROP CONSTRAINT illustration_prompt_jobs_auxiliary_provider_fkey;
ALTER TABLE illustration_prompt_jobs DROP CONSTRAINT illustration_prompt_jobs_auxiliary_check;
ALTER TABLE illustration_prompt_jobs
  DROP COLUMN auxiliary_source, DROP COLUMN auxiliary_provider_profile_id, DROP COLUMN auxiliary_requested_model,
  DROP COLUMN auxiliary_text_execution_snapshot, DROP COLUMN prompt_model_role;
