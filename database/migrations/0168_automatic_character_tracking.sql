-- Up Migration
-- What the last check of a text provider's model found. One row for each profile and operation: a changed address, key,
-- model or request setting gives another `check_key`, and the next check replaces the row.
CREATE TABLE text_model_checks (
  provider_profile_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN ('cast_discovery')),
  check_key text NOT NULL CHECK (check_key ~ '^[a-f0-9]{64}$'),
  status text NOT NULL CHECK (status IN ('running','passed','failed')),
  records jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(records) = 'array'),
  failure_code text CHECK (length(failure_code) BETWEEN 1 AND 100),
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  retry_at timestamptz,
  lease_token uuid,
  lease_expires_at timestamptz,
  checked_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (provider_profile_id, operation),
  FOREIGN KEY (provider_profile_id, owner_user_id) REFERENCES provider_profiles (id, owner_user_id) ON DELETE CASCADE,
  CHECK ((status = 'running') = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK (status <> 'failed' OR failure_code IS NOT NULL),
  CHECK (status = 'passed' OR records = '[]'::jsonb)
);

-- How the automatic scan of earlier turns stands for a campaign. No row: it has not needed anything yet.
CREATE TABLE campaign_cast_auto_scans (
  campaign_id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL,
  -- The player cancelled the scan. Nothing starts by itself until the player asks for it.
  stopped boolean NOT NULL DEFAULT false,
  -- The player asked for the scan, so it also starts for a campaign that was not played lately. Cleared when it starts.
  requested_at timestamptz,
  problem text CHECK (length(problem) BETWEEN 1 AND 100),
  next_attempt_at timestamptz,
  lease_token uuid,
  lease_expires_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (campaign_id, owner_user_id) REFERENCES campaigns (id, owner_user_id) ON DELETE CASCADE,
  CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL))
);

-- Down Migration
DROP TABLE campaign_cast_auto_scans;
DROP TABLE text_model_checks;
