-- Up Migration
-- A provider attempt that was cut off stays open in the ledger, and an open attempt stops every activation of Settings. A receipt
-- says that an operator reviewed it. Receipts used to compare the whole row, so each new column made them all worthless, and they
-- were only possible below a cancelled job. The outcome of the attempt stays unknown: a receipt never changes the ledger.

-- The states in which no worker takes the job by itself. Retry can start a failed one again, and a new scan a cancelled one. The
-- receipt then counts only when the job has the reviewed state again. A new run records its own attempts.
-- Deleting a campaign deletes its jobs and keeps their attempts: 'deleted'.
CREATE FUNCTION public.text_attempt_parent_is_final(logical_kind text, parent_status text) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT coalesce(parent_status = ANY (CASE logical_kind
    WHEN 'story' THEN ARRAY['completed','failed','discarded','cancelled','deleted']
    WHEN 'cast_discovery' THEN ARRAY['complete','failed','cancelled','deleted']
    WHEN 'authoring' THEN ARRAY['applied','expired','failed','cancelled','deleted']
    WHEN 'illustration' THEN ARRAY['completed','fallback','failed','cancelled','deleted']
  END), false)
$$;

-- Hashes the named columns only. With all columns of a row it is the hash that receipts had before this migration.
CREATE FUNCTION public.text_attempt_sha256(attempt public.prepared_text_physical_attempts, covered_columns text[]) RETURNS bytea
    LANGUAGE sql STABLE
    SET timezone TO 'UTC'
    AS $$
  SELECT sha256(convert_to((SELECT jsonb_object_agg(field.key, field.value) FROM jsonb_each(to_jsonb(attempt)) field
    WHERE field.key = ANY (covered_columns))::text, 'UTF8'))
$$;

-- An older receipt does not say which columns it covers. The table had three sets of columns while such receipts were written:
-- the baseline, with openrouter_error_type (0140), and with manifest_routing as well (0165). This list is complete and never grows.
CREATE FUNCTION public.text_attempt_matches_receipt(attempt public.prepared_text_physical_attempts, receipt_sha256 bytea, covered_columns text[]) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT CASE WHEN covered_columns IS NOT NULL THEN public.text_attempt_sha256(attempt, covered_columns) = receipt_sha256
    ELSE EXISTS (
      SELECT 1 FROM (VALUES (ARRAY[]::text[]), (ARRAY['openrouter_error_type']), (ARRAY['openrouter_error_type','manifest_routing'])) later(columns)
      WHERE public.text_attempt_sha256(attempt, ARRAY[
        'id','owner_user_id','logical_kind','reservation_key','logical_reservation','plan_hash','requested_preset_slug',
        'requested_preset_version_id','requested_preset_config_hash','candidate_ordinal','requested_model','provider_policy',
        'request_payload_hash','request_body','status','outcome','failure_reason','provider_response_id','returned_model',
        'returned_provider_route','emitted_output','usage','reported_cost','reserved_at','dispatched_at','response_started_at',
        'completed_at','failure_diagnostic'] || later.columns) = receipt_sha256)
  END
$$;

-- Every older receipt belongs to a cancelled job. Adding the columns does not touch the receipts themselves, which cannot be changed.
ALTER TABLE cancelled_dispatch_recoveries
  ADD COLUMN parent_status text NOT NULL DEFAULT 'cancelled',
  ADD COLUMN attempt_columns text[],
  DROP CONSTRAINT cancelled_dispatch_recoveries_logical_kind_check,
  ADD CONSTRAINT cancelled_dispatch_recoveries_parent_status_check CHECK (public.text_attempt_parent_is_final(logical_kind, parent_status)),
  -- An attempt can need a second review, for example when its failed job was started again and is complete now.
  DROP CONSTRAINT cancelled_dispatch_recoveries_pkey,
  ADD CONSTRAINT cancelled_dispatch_recoveries_pkey PRIMARY KEY (attempt_id, recorded_at);
COMMENT ON TABLE cancelled_dispatch_recoveries
  IS 'Immutable operator receipts for provider attempts that were cut off. The name is from the time when only cancelled jobs could have one.';
COMMENT ON COLUMN cancelled_dispatch_recoveries.attempt_columns
  IS 'The columns of the attempt that attempt_sha256 covers. NULL on receipts from before 0177.';

COMMENT ON VIEW cancelled_dispatch_evidence
  IS 'Only for versions before 0177, so that they still work after a rollback of the image. Read unresolved_text_attempts instead.';

-- The activation check, the recovery script and the operator read this view, so they cannot disagree.
CREATE VIEW unresolved_text_attempts AS
SELECT attempt.id AS attempt_id, attempt.owner_user_id, attempt.logical_kind, attempt.status AS attempt_status,
       attempt.reserved_at, attempt.dispatched_at, reservation.job_id AS parent_job_id, parent.status AS parent_status,
       text_attempt_parent_is_final(attempt.logical_kind, parent.status) AS recoverable
FROM prepared_text_physical_attempts attempt
-- A direct request has no job, so it has no parent here.
CROSS JOIN LATERAL (SELECT attempt.logical_reservation->>(CASE attempt.logical_kind
    WHEN 'story' THEN 'generationJobId' WHEN 'cast_discovery' THEN 'jobId' WHEN 'authoring' THEN 'jobId'
    WHEN 'illustration' THEN 'promptJobId' END) AS job_id) reservation
-- 'other_owner' is no state of a job and never final. Such an attempt cannot be cleared.
LEFT JOIN LATERAL (
  SELECT coalesce(
    (SELECT CASE WHEN owner_user_id = attempt.owner_user_id THEN status ELSE 'other_owner' END FROM generation_jobs
      WHERE attempt.logical_kind = 'story' AND id::text = reservation.job_id),
    (SELECT CASE WHEN owner_user_id = attempt.owner_user_id THEN status ELSE 'other_owner' END FROM campaign_cast_discovery_jobs
      WHERE attempt.logical_kind = 'cast_discovery' AND id::text = reservation.job_id),
    (SELECT CASE WHEN owner_user_id = attempt.owner_user_id THEN status ELSE 'other_owner' END FROM authoring_jobs
      WHERE attempt.logical_kind = 'authoring' AND id::text = reservation.job_id),
    (SELECT CASE WHEN owner_user_id = attempt.owner_user_id THEN status ELSE 'other_owner' END FROM illustration_prompt_jobs
      WHERE attempt.logical_kind = 'illustration' AND id::text = reservation.job_id),
    'deleted') AS status
) parent ON reservation.job_id IS NOT NULL
WHERE attempt.status IN ('reserved','dispatched') AND NOT EXISTS (
  SELECT 1 FROM cancelled_dispatch_recoveries receipt
  WHERE receipt.attempt_id = attempt.id AND receipt.owner_user_id = attempt.owner_user_id AND receipt.logical_kind = attempt.logical_kind
    AND receipt.parent_job_id::text = reservation.job_id AND (parent.status = receipt.parent_status OR parent.status = 'deleted')
    AND text_attempt_matches_receipt(attempt, receipt.attempt_sha256, receipt.attempt_columns)
);
COMMENT ON VIEW unresolved_text_attempts
  IS 'Provider attempts without a known outcome and without a valid receipt. Each one stops the activation of Settings.';

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM cancelled_dispatch_recoveries WHERE parent_status <> 'cancelled' OR logical_kind NOT IN ('story','cast_discovery'))
    OR EXISTS (SELECT 1 FROM cancelled_dispatch_recoveries GROUP BY attempt_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Receipts for interrupted provider attempts are in use';
  END IF;
END $$;
DROP VIEW unresolved_text_attempts;
ALTER TABLE cancelled_dispatch_recoveries
  DROP CONSTRAINT cancelled_dispatch_recoveries_pkey,
  ADD CONSTRAINT cancelled_dispatch_recoveries_pkey PRIMARY KEY (attempt_id),
  DROP CONSTRAINT cancelled_dispatch_recoveries_parent_status_check,
  ADD CONSTRAINT cancelled_dispatch_recoveries_logical_kind_check CHECK (logical_kind IN ('story','cast_discovery')),
  DROP COLUMN attempt_columns,
  DROP COLUMN parent_status;
COMMENT ON TABLE cancelled_dispatch_recoveries IS NULL;
DROP FUNCTION text_attempt_matches_receipt(prepared_text_physical_attempts, bytea, text[]);
DROP FUNCTION text_attempt_sha256(prepared_text_physical_attempts, text[]);
DROP FUNCTION text_attempt_parent_is_final(text, text);
COMMENT ON VIEW cancelled_dispatch_evidence IS NULL;
