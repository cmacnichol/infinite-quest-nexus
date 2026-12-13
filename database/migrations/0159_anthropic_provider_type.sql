-- Up Migration
-- A provider profile may be of type Anthropic: the Messages API (ADR 0053).
ALTER TABLE provider_profiles DROP CONSTRAINT provider_profiles_provider_type_check;
ALTER TABLE provider_profiles ADD CONSTRAINT provider_profiles_provider_type_check
  CHECK (provider_type IN ('lmstudio', 'openrouter', 'manifest', 'openai_compatible', 'sogni', 'sogni_sdk', 'anthropic'));

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM provider_profiles WHERE provider_type = 'anthropic') THEN
    RAISE EXCEPTION 'Anthropic provider profiles in use';
  END IF;
END $$;
ALTER TABLE provider_profiles DROP CONSTRAINT provider_profiles_provider_type_check;
ALTER TABLE provider_profiles ADD CONSTRAINT provider_profiles_provider_type_check
  CHECK (provider_type IN ('lmstudio', 'openrouter', 'manifest', 'openai_compatible', 'sogni', 'sogni_sdk'));
