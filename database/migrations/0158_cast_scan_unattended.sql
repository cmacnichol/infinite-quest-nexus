-- Up Migration
ALTER TABLE campaign_cast_scans
  ADD COLUMN follow boolean NOT NULL DEFAULT false,
  ADD COLUMN pause_reason text CONSTRAINT campaign_cast_scans_pause_reason_check
    CHECK (pause_reason IS NULL OR pause_reason = ANY (ARRAY['user','provider_wait','budget','tracking_off'])),
  ADD COLUMN resume_at timestamptz,
  ADD COLUMN provider_failures integer NOT NULL DEFAULT 0 CONSTRAINT campaign_cast_scans_provider_failures_check CHECK (provider_failures >= 0),
  ADD COLUMN request_budget integer CONSTRAINT campaign_cast_scans_request_budget_check CHECK (request_budget IS NULL OR request_budget >= 1);
-- A scan that was paused before this release was paused by its user.
UPDATE campaign_cast_scans SET pause_reason = 'user' WHERE status = 'paused';
ALTER TABLE campaign_cast_scans
  ADD CONSTRAINT campaign_cast_scans_pause_check CHECK (pause_reason IS NULL OR status = 'paused'),
  ADD CONSTRAINT campaign_cast_scans_resume_check CHECK (resume_at IS NULL OR pause_reason = 'provider_wait');
ALTER TABLE campaign_cast_scan_sources
  ADD COLUMN automatic_retries integer NOT NULL DEFAULT 0 CONSTRAINT campaign_cast_scan_sources_automatic_retries_check CHECK (automatic_retries >= 0),
  ADD COLUMN diagnostic_code text;
-- Scan progress and the request budget count a scan's dispatched requests through its jobs.
CREATE INDEX prepared_text_physical_attempts_cast_job_idx ON prepared_text_physical_attempts ((logical_reservation->>'jobId'))
  WHERE logical_kind = 'cast_discovery';

-- Down Migration
DROP INDEX prepared_text_physical_attempts_cast_job_idx;
ALTER TABLE campaign_cast_scan_sources DROP COLUMN diagnostic_code, DROP COLUMN automatic_retries;
ALTER TABLE campaign_cast_scans DROP CONSTRAINT campaign_cast_scans_resume_check, DROP CONSTRAINT campaign_cast_scans_pause_check,
  DROP COLUMN request_budget, DROP COLUMN provider_failures, DROP COLUMN resume_at, DROP COLUMN pause_reason, DROP COLUMN follow;
