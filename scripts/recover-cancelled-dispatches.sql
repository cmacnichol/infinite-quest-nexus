-- Offline psql maintenance for provider attempts that were cut off. Pass manifest (reviewed JSON array) and reference via -v.
-- docs/runbooks/instance-settings.md has the procedure. The script only adds receipts. It never changes an attempt or its job.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL lock_timeout='5s';
LOCK TABLE api_admission_leases, authoring_jobs, campaign_cast_discovery_jobs, cancelled_dispatch_recoveries,
  generation_jobs, illustration_prompt_jobs, instance_settings_runtime_reports, prepared_text_physical_attempts,
  text_provider_capacity_leases IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE reviewed_dispatches (
  attempt_id uuid PRIMARY KEY, parent_job uuid NOT NULL, kind text NOT NULL,
  parent_status text NOT NULL,
  row_fingerprint text NOT NULL CHECK (row_fingerprint ~ '^[0-9a-f]{32}$')
) ON COMMIT DROP;
INSERT INTO reviewed_dispatches
SELECT attempt_id,parent_job,kind,parent_status,row_fingerprint
FROM jsonb_to_recordset(:'manifest'::jsonb) AS m(
  attempt_id uuid,parent_job uuid,kind text,parent_status text,row_fingerprint text);
DO $$
BEGIN
  IF EXISTS (SELECT FROM instance_settings_runtime_reports WHERE heartbeat_at>now()-interval '30 seconds')
    OR EXISTS (SELECT FROM api_admission_leases WHERE request_running OR expires_at>now())
    OR EXISTS (SELECT FROM text_provider_capacity_leases WHERE expires_at>now()) THEN
    RAISE EXCEPTION 'Stop all runtimes and drain active work before recovery';
  END IF;
  IF NOT EXISTS (SELECT FROM reviewed_dispatches) OR EXISTS (
    SELECT FROM reviewed_dispatches m WHERE NOT EXISTS (
      SELECT FROM unresolved_text_attempts e JOIN prepared_text_physical_attempts a ON a.id=e.attempt_id
      WHERE e.attempt_id=m.attempt_id AND e.recoverable AND e.parent_job_id=m.parent_job::text AND e.logical_kind=m.kind
        AND e.parent_status=m.parent_status AND md5(to_jsonb(a)::text)=m.row_fingerprint)
  ) THEN RAISE EXCEPTION 'Manifest does not match unresolved attempts below finished jobs'; END IF;
END $$;
INSERT INTO cancelled_dispatch_recoveries(attempt_id,owner_user_id,parent_job_id,logical_kind,parent_status,attempt_columns,attempt_sha256,maintenance_reference)
SELECT a.id,a.owner_user_id,m.parent_job,a.logical_kind,m.parent_status,covered.columns,text_attempt_sha256(a,covered.columns),:'reference'
FROM reviewed_dispatches m JOIN prepared_text_physical_attempts a ON a.id=m.attempt_id
CROSS JOIN LATERAL (SELECT array_agg(key ORDER BY key) AS columns FROM jsonb_object_keys(to_jsonb(a)) key) covered;
COMMIT;
