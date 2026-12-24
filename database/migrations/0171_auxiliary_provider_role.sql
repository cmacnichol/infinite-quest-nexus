-- Up Migration
-- A provider profile may hold the Auxiliary model: the default text model for supporting work (ADR 0060).
ALTER TABLE provider_profiles DROP CONSTRAINT provider_profiles_provider_role_check;
ALTER TABLE provider_profiles ADD CONSTRAINT provider_profiles_provider_role_check
  CHECK (provider_role IN ('text', 'image', 'embedding', 'intent', 'auxiliary'));

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM provider_profiles WHERE provider_role = 'auxiliary') THEN
    RAISE EXCEPTION 'Auxiliary provider profiles in use';
  END IF;
END $$;
ALTER TABLE provider_profiles DROP CONSTRAINT provider_profiles_provider_role_check;
ALTER TABLE provider_profiles ADD CONSTRAINT provider_profiles_provider_role_check
  CHECK (provider_role IN ('text', 'image', 'embedding', 'intent'));
