-- Up Migration
-- One automatic Flesh out run for each character, for ever. The unique key is the limit, so a failed job is kept.
CREATE TABLE campaign_cast_flesh_out_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  character_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','ready','failed','resolved','cancelled')),
  source_turn_number integer NOT NULL CHECK (source_turn_number >= 0),
  timeline_revision integer NOT NULL CHECK (timeline_revision >= 0),
  execution_snapshot jsonb,
  dispatched_at timestamptz,
  proposals jsonb,
  -- The answer to a dismissal, which writes no cast event: {requestHash, result}. A repeated request gets it again.
  dismissal_receipt jsonb,
  diagnostic_code text,
  lease_token uuid,
  lease_owner text,
  lease_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (campaign_id, character_id),
  FOREIGN KEY (campaign_id, owner_user_id) REFERENCES campaigns (id, owner_user_id) ON DELETE CASCADE,
  CHECK ((status = 'running') = (lease_token IS NOT NULL AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK (status <> 'ready' OR proposals IS NOT NULL)
);
CREATE INDEX campaign_cast_flesh_out_jobs_open_idx ON campaign_cast_flesh_out_jobs (created_at) WHERE status IN ('queued', 'running');

-- Down Migration
DROP TABLE campaign_cast_flesh_out_jobs;
