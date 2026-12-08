-- Up Migration
-- A failed discovery turn the player cleared. The job stays failed, so it can still be retried;
-- it only stops counting as a failure and as a tracking gap.
ALTER TABLE campaign_cast_discovery_jobs ADD COLUMN dismissed_at timestamptz;
-- Clearing must refresh the cached workspace status.
DROP TRIGGER cast_workspace_update ON campaign_cast_discovery_jobs;
CREATE TRIGGER cast_workspace_update AFTER UPDATE ON campaign_cast_discovery_jobs FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.diagnostic_code IS DISTINCT FROM NEW.diagnostic_code OR OLD.dismissed_at IS DISTINCT FROM NEW.dismissed_at)
  EXECUTE FUNCTION bump_cast_workspace_revision_row();

-- Down Migration
DROP TRIGGER cast_workspace_update ON campaign_cast_discovery_jobs;
CREATE TRIGGER cast_workspace_update AFTER UPDATE ON campaign_cast_discovery_jobs FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.diagnostic_code IS DISTINCT FROM NEW.diagnostic_code)
  EXECUTE FUNCTION bump_cast_workspace_revision_row();
ALTER TABLE campaign_cast_discovery_jobs DROP COLUMN dismissed_at;
