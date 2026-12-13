-- Up Migration
-- A provider profile may be of type OpenAI: the Responses API with storage turned off (ADR 0053).
ALTER TABLE provider_profiles DROP CONSTRAINT provider_profiles_provider_type_check;
ALTER TABLE provider_profiles ADD CONSTRAINT provider_profiles_provider_type_check
  CHECK (provider_type IN ('lmstudio', 'openrouter', 'manifest', 'openai_compatible', 'sogni', 'sogni_sdk', 'anthropic', 'openai'));

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM provider_profiles WHERE provider_type = 'openai') THEN
    RAISE EXCEPTION 'OpenAI provider profiles in use';
  END IF;
END $$;
ALTER TABLE provider_profiles DROP CONSTRAINT provider_profiles_provider_type_check;
ALTER TABLE provider_profiles ADD CONSTRAINT provider_profiles_provider_type_check
  CHECK (provider_type IN ('lmstudio', 'openrouter', 'manifest', 'openai_compatible', 'sogni', 'sogni_sdk', 'anthropic'));
