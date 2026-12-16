-- Up Migration
-- Permit a named Manifest route only with its independently verified serving identity.
CREATE OR REPLACE FUNCTION public.valid_frozen_contract_authority_v2(value jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    AS $$
BEGIN
  IF value->>'kind'='preset_trusted' THEN
    RETURN jsonb_object_has_only_keys(value,ARRAY['kind','routeBasisHash'])
      AND jsonb_object_has_keys(value,ARRAY['kind','routeBasisHash']) AND valid_hash_text(value->'routeBasisHash');
  END IF;
  IF value->>'kind'<>'model_verified' THEN RETURN false; END IF;
  RETURN jsonb_object_has_only_keys(value,ARRAY['kind','providerProfileId','providerType','endpointIdentity','model','providerConfigurationHash','routeConfigHash','verificationRegistryHash','routeBasisHash'])
    AND jsonb_object_has_keys(value,ARRAY['kind','providerProfileId','providerType','endpointIdentity','model','providerConfigurationHash','routeConfigHash','verificationRegistryHash'])
    AND valid_uuid_text(value->'providerProfileId') AND value->>'providerType' IN ('openrouter','openai_compatible','lmstudio','anthropic','openai','manifest')
    AND (value->>'providerType'<>'manifest' OR (value->>'model' ~ '^[a-zA-Z0-9_.:-]+/[a-zA-Z0-9_./:-]+$'
      AND value->>'model' !~* '(^|[/:@])(auto|default|preset)($|[/:@])'))
    AND valid_bounded_text(value->'endpointIdentity',1,512) AND valid_bounded_text(value->'model',1,512)
    AND valid_hash_text(value->'providerConfigurationHash') AND valid_hash_text(value->'routeConfigHash')
    AND valid_hash_text(value->'verificationRegistryHash') AND (NOT value ? 'routeBasisHash' OR valid_hash_text(value->'routeBasisHash'));
END;
$$;

CREATE OR REPLACE FUNCTION public.valid_response_contract_admission_v2(value jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    AS $$
DECLARE verification jsonb;
BEGIN
  IF value->>'mode'<>'json_schema' OR value->>'basis' NOT IN ('model_verified','preset_trusted') THEN RETURN false; END IF;
  IF value->>'basis'='preset_trusted' THEN
    RETURN jsonb_object_has_only_keys(value,ARRAY['mode','basis']) AND jsonb_object_has_keys(value,ARRAY['mode','basis']);
  END IF;
  IF NOT jsonb_object_has_only_keys(value,ARRAY['mode','basis','verification'])
     OR NOT jsonb_object_has_keys(value,ARRAY['mode','basis','verification']) THEN RETURN false; END IF;
  verification := value->'verification';
  RETURN jsonb_object_has_only_keys(verification,ARRAY['manifestUpstreamHash','version','providerType','endpointIdentity','model','routeConfigHash','adapterProtocol','operation','schemaHash','streaming','verifiedAt','expiresAt','providerRoutingSlugs','nativeOpenTrackerObjects'])
    AND jsonb_object_has_keys(verification,ARRAY['version','providerType','endpointIdentity','model','routeConfigHash','adapterProtocol','operation','schemaHash','streaming','verifiedAt','expiresAt','providerRoutingSlugs','nativeOpenTrackerObjects'])
    AND verification->>'version'='2' AND verification->>'providerType' IN ('openrouter','openai_compatible','lmstudio','anthropic','openai','manifest')
    AND CASE WHEN verification->>'providerType'='manifest' THEN
          verification ? 'manifestUpstreamHash' AND valid_hash_text(verification->'manifestUpstreamHash')
          AND verification->'providerRoutingSlugs'='[]'::jsonb
          AND verification->>'model' ~ '^[a-zA-Z0-9_.:-]+/[a-zA-Z0-9_./:-]+$'
          AND verification->>'model' !~* '(^|[/:@])(auto|default|preset)($|[/:@])'
        ELSE NOT verification ? 'manifestUpstreamHash' END
    AND valid_bounded_text(verification->'endpointIdentity',1,512) AND valid_bounded_text(verification->'model',1,512)
    AND valid_hash_text(verification->'routeConfigHash') AND verification->>'adapterProtocol'='text-schema-adapter-v2'
    AND verification->>'operation' IN ('story','choices','continuity_review','rpg_assessment','event_trigger_before','event_trigger_after','scene_coverage','event_coverage','world_outline','world_seed_character','standalone_character','character_organizer','source_extraction','source_synthesis','source_character','illustration_prompt_refinement')
    AND valid_hash_text(verification->'schemaHash') AND jsonb_typeof(verification->'streaming')='boolean'
    AND valid_bounded_text(verification->'verifiedAt',1,100) AND valid_bounded_text(verification->'expiresAt',1,100)
    AND valid_bounded_string_array(verification->'providerRoutingSlugs',64,500)
    AND jsonb_typeof(verification->'nativeOpenTrackerObjects')='boolean';
END;
$$;

CREATE OR REPLACE FUNCTION public.valid_streaming_illustration_text_snapshot(snapshot jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    AS $$
DECLARE request_config jsonb;
BEGIN
  IF valid_historical_illustration_snapshot(snapshot) THEN RETURN true; END IF;
  IF jsonb_typeof(snapshot) IS DISTINCT FROM 'object' OR snapshot->>'version'<>'3'
     OR snapshot->>'state' NOT IN ('prepared','unavailable') THEN RETURN false; END IF;
  IF snapshot->>'state'='unavailable' THEN
    RETURN jsonb_object_has_only_keys(snapshot,ARRAY['version','state','errorCode'])
      AND jsonb_object_has_keys(snapshot,ARRAY['version','state','errorCode'])
      AND snapshot->>'errorCode'='illustration_text_route_unavailable';
  END IF;
  IF NOT jsonb_object_has_only_keys(snapshot,ARRAY['version','state','ownerUserId','operationPrompt','providerType','requestConfiguration','routeBasis','plan','frozenResponseContracts','trustedOperationPrompt'])
     OR NOT jsonb_object_has_keys(snapshot,ARRAY['version','state','ownerUserId','operationPrompt','providerType','requestConfiguration','routeBasis','plan','frozenResponseContracts','trustedOperationPrompt'])
     OR NOT valid_bounded_text(snapshot->'ownerUserId',1,200) OR NOT valid_bounded_text(snapshot->'operationPrompt',1,200000)
     OR snapshot->>'providerType' NOT IN ('openrouter','openai_compatible','lmstudio','anthropic','openai','manifest')
     OR NOT valid_bounded_text(snapshot->'trustedOperationPrompt',1,200000)
     OR snapshot->>'trustedOperationPrompt' IS DISTINCT FROM snapshot->>'operationPrompt'
     OR NOT valid_derived_text_execution_plan(snapshot->'routeBasis',snapshot->'plan',snapshot->>'operationPrompt')
     OR NOT valid_frozen_response_contracts_v2(snapshot->'frozenResponseContracts') THEN RETURN false; END IF;
  request_config := snapshot->'requestConfiguration';
  RETURN jsonb_object_has_only_keys(request_config,ARRAY['httpReferer'])
    AND (NOT request_config ? 'httpReferer' OR valid_bounded_text(request_config->'httpReferer',1,2000));
END;
$$;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM generation_jobs
     WHERE jsonb_path_exists(orchestration_private, '$.**.manifestUpstreamHash')
        OR jsonb_path_exists(streaming_segments_state, '$.**.manifestUpstreamHash')
        OR orchestration_private->'queuedResponsePolicy'->'authority'->>'providerType'='manifest'
  ) THEN
    RAISE EXCEPTION 'Manifest structured output evidence is in use';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.valid_frozen_contract_authority_v2(value jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    AS $$
BEGIN
  IF value->>'kind'='preset_trusted' THEN
    RETURN jsonb_object_has_only_keys(value,ARRAY['kind','routeBasisHash'])
      AND jsonb_object_has_keys(value,ARRAY['kind','routeBasisHash']) AND valid_hash_text(value->'routeBasisHash');
  END IF;
  IF value->>'kind'<>'model_verified' THEN RETURN false; END IF;
  RETURN jsonb_object_has_only_keys(value,ARRAY['kind','providerProfileId','providerType','endpointIdentity','model','providerConfigurationHash','routeConfigHash','verificationRegistryHash','routeBasisHash'])
    AND jsonb_object_has_keys(value,ARRAY['kind','providerProfileId','providerType','endpointIdentity','model','providerConfigurationHash','routeConfigHash','verificationRegistryHash'])
    AND valid_uuid_text(value->'providerProfileId') AND value->>'providerType' IN ('openrouter','openai_compatible','lmstudio','anthropic','openai')
    AND valid_bounded_text(value->'endpointIdentity',1,512) AND valid_bounded_text(value->'model',1,512)
    AND valid_hash_text(value->'providerConfigurationHash') AND valid_hash_text(value->'routeConfigHash')
    AND valid_hash_text(value->'verificationRegistryHash') AND (NOT value ? 'routeBasisHash' OR valid_hash_text(value->'routeBasisHash'));
END;
$$;

CREATE OR REPLACE FUNCTION public.valid_response_contract_admission_v2(value jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    AS $$
DECLARE verification jsonb;
BEGIN
  IF value->>'mode'<>'json_schema' OR value->>'basis' NOT IN ('model_verified','preset_trusted') THEN RETURN false; END IF;
  IF value->>'basis'='preset_trusted' THEN
    RETURN jsonb_object_has_only_keys(value,ARRAY['mode','basis']) AND jsonb_object_has_keys(value,ARRAY['mode','basis']);
  END IF;
  IF NOT jsonb_object_has_only_keys(value,ARRAY['mode','basis','verification'])
     OR NOT jsonb_object_has_keys(value,ARRAY['mode','basis','verification']) THEN RETURN false; END IF;
  verification := value->'verification';
  RETURN jsonb_object_has_only_keys(verification,ARRAY['version','providerType','endpointIdentity','model','routeConfigHash','adapterProtocol','operation','schemaHash','streaming','verifiedAt','expiresAt','providerRoutingSlugs','nativeOpenTrackerObjects'])
    AND jsonb_object_has_keys(verification,ARRAY['version','providerType','endpointIdentity','model','routeConfigHash','adapterProtocol','operation','schemaHash','streaming','verifiedAt','expiresAt','providerRoutingSlugs','nativeOpenTrackerObjects'])
    AND verification->>'version'='2' AND verification->>'providerType' IN ('openrouter','openai_compatible','lmstudio','anthropic','openai')
    AND valid_bounded_text(verification->'endpointIdentity',1,512) AND valid_bounded_text(verification->'model',1,512)
    AND valid_hash_text(verification->'routeConfigHash') AND verification->>'adapterProtocol'='text-schema-adapter-v2'
    AND verification->>'operation' IN ('story','choices','continuity_review','rpg_assessment','event_trigger_before','event_trigger_after','scene_coverage','event_coverage','world_outline','world_seed_character','standalone_character','character_organizer','source_extraction','source_synthesis','source_character','illustration_prompt_refinement')
    AND valid_hash_text(verification->'schemaHash') AND jsonb_typeof(verification->'streaming')='boolean'
    AND valid_bounded_text(verification->'verifiedAt',1,100) AND valid_bounded_text(verification->'expiresAt',1,100)
    AND valid_bounded_string_array(verification->'providerRoutingSlugs',64,500)
    AND jsonb_typeof(verification->'nativeOpenTrackerObjects')='boolean';
END;
$$;

CREATE OR REPLACE FUNCTION public.valid_streaming_illustration_text_snapshot(snapshot jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    AS $$
DECLARE request_config jsonb;
BEGIN
  IF valid_historical_illustration_snapshot(snapshot) THEN RETURN true; END IF;
  IF jsonb_typeof(snapshot) IS DISTINCT FROM 'object' OR snapshot->>'version'<>'3'
     OR snapshot->>'state' NOT IN ('prepared','unavailable') THEN RETURN false; END IF;
  IF snapshot->>'state'='unavailable' THEN
    RETURN jsonb_object_has_only_keys(snapshot,ARRAY['version','state','errorCode'])
      AND jsonb_object_has_keys(snapshot,ARRAY['version','state','errorCode'])
      AND snapshot->>'errorCode'='illustration_text_route_unavailable';
  END IF;
  IF NOT jsonb_object_has_only_keys(snapshot,ARRAY['version','state','ownerUserId','operationPrompt','providerType','requestConfiguration','routeBasis','plan','frozenResponseContracts','trustedOperationPrompt'])
     OR NOT jsonb_object_has_keys(snapshot,ARRAY['version','state','ownerUserId','operationPrompt','providerType','requestConfiguration','routeBasis','plan','frozenResponseContracts','trustedOperationPrompt'])
     OR NOT valid_bounded_text(snapshot->'ownerUserId',1,200) OR NOT valid_bounded_text(snapshot->'operationPrompt',1,200000)
     OR snapshot->>'providerType' NOT IN ('openrouter','openai_compatible','lmstudio','anthropic','openai')
     OR NOT valid_bounded_text(snapshot->'trustedOperationPrompt',1,200000)
     OR snapshot->>'trustedOperationPrompt' IS DISTINCT FROM snapshot->>'operationPrompt'
     OR NOT valid_derived_text_execution_plan(snapshot->'routeBasis',snapshot->'plan',snapshot->>'operationPrompt')
     OR NOT valid_frozen_response_contracts_v2(snapshot->'frozenResponseContracts') THEN RETURN false; END IF;
  request_config := snapshot->'requestConfiguration';
  RETURN jsonb_object_has_only_keys(request_config,ARRAY['httpReferer'])
    AND (NOT request_config ? 'httpReferer' OR valid_bounded_text(request_config->'httpReferer',1,2000));
END;
$$;
