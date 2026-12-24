-- Up Migration
-- A picture prompt keeps the text route it was queued with. The fence of 0133 compared that route with the one of its generation on every
-- change, so a turn that stored a route after its first prompt had been queued made that prompt immutable: no worker could claim it,
-- the accepted turn could not take it over, and it could not be cancelled. This also frees the prompts that are stuck now.
CREATE OR REPLACE FUNCTION public.fence_illustration_prompt_text_plan_protocol() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  parent_snapshot jsonb;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.text_plan_protocol = 2 AND NEW.text_plan_protocol IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'illustration text plan protocol cannot be downgraded';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.text_execution_snapshot IS NOT NULL
     AND NEW.text_execution_snapshot IS DISTINCT FROM OLD.text_execution_snapshot THEN
    RAISE EXCEPTION 'illustration text execution snapshot is immutable';
  END IF;
  -- Only a new prompt, or a new link, has to copy the route. A route that the turn stores later is not the fault of a prompt that is there already.
  IF NEW.generation_job_id IS NOT NULL
     AND (TG_OP = 'INSERT'
       OR NEW.generation_job_id IS DISTINCT FROM OLD.generation_job_id
       OR NEW.text_execution_snapshot IS DISTINCT FROM OLD.text_execution_snapshot) THEN
    SELECT streaming_segments_state->'illustrationTextExecutionSnapshot'
      INTO parent_snapshot
      FROM generation_jobs
     WHERE id = NEW.generation_job_id
       AND streaming_segments_state ? 'illustrationTextExecutionSnapshot';
    IF FOUND THEN
      IF NOT valid_streaming_illustration_text_snapshot(parent_snapshot) THEN
        RAISE EXCEPTION 'generation illustration text execution snapshot is invalid';
      END IF;
      IF NEW.text_execution_snapshot IS DISTINCT FROM parent_snapshot THEN
        RAISE EXCEPTION 'illustration child must copy the generation text execution snapshot';
      END IF;
    END IF;
  END IF;
  IF NEW.text_plan_protocol = 2 OR illustration_snapshot_requires_text_plan_protocol(NEW.text_execution_snapshot) THEN
    NEW.text_plan_protocol := 2;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.text_plan_protocol = 2
     AND NOT text_plan_protocol_is_current()
     AND NEW.status = 'refining'
     AND NEW.attempts = OLD.attempts + 1
     AND NEW.lease_owner IS NOT NULL
     AND NEW.lease_expires_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

-- Down Migration
-- The fence of 0133 refuses every change of a prompt whose route differs from the one of its generation. A turn that is not written to
-- its end needs these prompts. All others do without the link, because only the acceptance of a turn uses it.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM illustration_prompt_jobs prompts JOIN generation_jobs generations ON generations.id = prompts.generation_job_id
     WHERE generations.streaming_segments_state ? 'illustrationTextExecutionSnapshot'
       AND prompts.text_execution_snapshot IS DISTINCT FROM generations.streaming_segments_state->'illustrationTextExecutionSnapshot'
       AND prompts.turn_id IS NULL AND generations.status NOT IN ('failed', 'discarded', 'cancelled')
  ) THEN
    RAISE EXCEPTION 'picture prompts with a text route of their own in use';
  END IF;
END $$;
UPDATE illustration_prompt_jobs prompts SET generation_job_id = NULL
  FROM generation_jobs generations
 WHERE generations.id = prompts.generation_job_id
   AND generations.streaming_segments_state ? 'illustrationTextExecutionSnapshot'
   AND prompts.text_execution_snapshot IS DISTINCT FROM generations.streaming_segments_state->'illustrationTextExecutionSnapshot';
CREATE OR REPLACE FUNCTION public.fence_illustration_prompt_text_plan_protocol() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  parent_snapshot jsonb;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.text_plan_protocol = 2 AND NEW.text_plan_protocol IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'illustration text plan protocol cannot be downgraded';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.text_execution_snapshot IS NOT NULL
     AND NEW.text_execution_snapshot IS DISTINCT FROM OLD.text_execution_snapshot THEN
    RAISE EXCEPTION 'illustration text execution snapshot is immutable';
  END IF;
  IF NEW.generation_job_id IS NOT NULL THEN
    SELECT streaming_segments_state->'illustrationTextExecutionSnapshot'
      INTO parent_snapshot
      FROM generation_jobs
     WHERE id = NEW.generation_job_id
       AND streaming_segments_state ? 'illustrationTextExecutionSnapshot';
    IF FOUND THEN
      IF NOT valid_streaming_illustration_text_snapshot(parent_snapshot) THEN
        RAISE EXCEPTION 'generation illustration text execution snapshot is invalid';
      END IF;
      IF NEW.text_execution_snapshot IS DISTINCT FROM parent_snapshot THEN
        RAISE EXCEPTION 'illustration child must copy the generation text execution snapshot';
      END IF;
    END IF;
  END IF;
  IF NEW.text_plan_protocol = 2 OR illustration_snapshot_requires_text_plan_protocol(NEW.text_execution_snapshot) THEN
    NEW.text_plan_protocol := 2;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.text_plan_protocol = 2
     AND NOT text_plan_protocol_is_current()
     AND NEW.status = 'refining'
     AND NEW.attempts = OLD.attempts + 1
     AND NEW.lease_owner IS NOT NULL
     AND NEW.lease_expires_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;
