-- Up Migration
-- A lease belongs to the shared pool (NULL) or to one provider profile's character tracking pool.
ALTER TABLE text_provider_capacity_leases ADD COLUMN pool_key text
  CONSTRAINT text_provider_capacity_leases_pool_key_check CHECK (pool_key IS NULL OR length(pool_key) BETWEEN 1 AND 200);
CREATE INDEX text_provider_capacity_leases_pool_idx ON text_provider_capacity_leases (pool_key);

-- Down Migration
-- Leases are operational and expire on their own; a pooled one has no meaning without the column.
DELETE FROM text_provider_capacity_leases WHERE pool_key IS NOT NULL;
DROP INDEX text_provider_capacity_leases_pool_idx;
ALTER TABLE text_provider_capacity_leases DROP COLUMN pool_key;
