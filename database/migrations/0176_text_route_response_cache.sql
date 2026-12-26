-- Up Migration
-- A route keeps the response cache setting of its OpenRouter preset. The check of 0164 did not know that field and refused the whole route,
-- so a turn that was written with such a preset got no picture prompts and no pictures.
CREATE OR REPLACE FUNCTION public.valid_text_execution_route_shape(document jsonb, plan boolean) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    AS $_$
DECLARE candidate jsonb; selection jsonb; preset jsonb; cache jsonb; required text[]; allowed text[];
  chat jsonb; chat_keys text[] := ARRAY['preset','tokenLimitField','instructionRole','sampling','streamUsageOption','jsonObject'];
BEGIN
  required := ARRAY['version','selection','preset','candidates','presetSystemPrompt','parameters','endpointReference','credentialReference','profileRevision','protocolVersion'];
  allowed := required || ARRAY['authorityRevision','requestTimeoutMs','chatCompletions','openAiResponses','responseCache'];
  IF plan THEN
    required := required || ARRAY['prompt','promptHash','planHash'];
    allowed := allowed || ARRAY['prompt','promptHash','routeBasisHash','planHash'];
  ELSE
    required := required || ARRAY['requestTimeoutMs','routeBasisHash'];
    allowed := allowed || ARRAY['routeBasisHash'];
  END IF;
  IF NOT jsonb_object_has_only_keys(document,allowed) OR NOT jsonb_object_has_keys(document,required)
     OR document->>'version'<>'2' THEN RETURN false; END IF;
  selection := document->'selection';
  IF document ? 'openAiResponses' THEN
    IF selection->>'kind' IS DISTINCT FROM 'model' OR document ? 'chatCompletions'
       OR jsonb_typeof(document->'openAiResponses') IS DISTINCT FROM 'object'
       OR NOT jsonb_object_has_only_keys(document->'openAiResponses', ARRAY['dialectRevision','reasoningEffort'])
       OR document->'openAiResponses'->'dialectRevision' IS DISTINCT FROM '6'::jsonb
       OR (document->'openAiResponses' ? 'reasoningEffort'
           AND COALESCE(document->'openAiResponses'->>'reasoningEffort', '') NOT IN ('none','minimal','low','medium','high','xhigh','max'))
    THEN RETURN false; END IF;
  END IF;
  IF document ? 'chatCompletions' THEN
    chat := document->'chatCompletions';
    IF selection->>'kind' IS DISTINCT FROM 'model' OR jsonb_typeof(chat) IS DISTINCT FROM 'object'
       OR NOT jsonb_object_has_only_keys(chat,chat_keys) OR NOT jsonb_object_has_keys(chat,chat_keys)
       OR COALESCE(chat->>'preset','') NOT IN ('modern','legacy')
       OR COALESCE(chat->>'tokenLimitField','') NOT IN ('max_tokens','max_completion_tokens')
       OR COALESCE(chat->>'instructionRole','') NOT IN ('system','developer')
       OR jsonb_typeof(chat->'sampling') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(chat->'streamUsageOption') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(chat->'jsonObject') IS DISTINCT FROM 'boolean'
    THEN RETURN false; END IF;
  END IF;
  IF jsonb_typeof(selection) IS DISTINCT FROM 'object' OR selection->>'kind' NOT IN ('model','openrouter_preset') THEN RETURN false; END IF;
  IF selection->>'kind'='model' THEN
    IF NOT jsonb_object_has_only_keys(selection,ARRAY['kind','modelId']) OR NOT jsonb_object_has_keys(selection,ARRAY['kind','modelId'])
       OR jsonb_typeof(selection->'modelId')<>'string' OR char_length(selection->>'modelId')>500 THEN RETURN false; END IF;
  ELSE
    IF NOT jsonb_object_has_only_keys(selection,ARRAY['kind','slug']) OR NOT jsonb_object_has_keys(selection,ARRAY['kind','slug'])
       OR NOT valid_bounded_text(selection->'slug',1,200) OR selection->>'slug' !~ '^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$' THEN RETURN false; END IF;
  END IF;
  IF document ? 'responseCache' THEN
    cache := document->'responseCache';
    IF jsonb_typeof(cache) IS DISTINCT FROM 'object' OR NOT jsonb_object_has_only_keys(cache,ARRAY['enabled','ttlSeconds'])
       OR (cache ? 'enabled' AND jsonb_typeof(cache->'enabled') IS DISTINCT FROM 'boolean')
       OR (cache ? 'ttlSeconds' AND NOT valid_json_number(cache->'ttlSeconds',1,86400,true)) THEN RETURN false; END IF;
  END IF;
  preset := document->'preset';
  IF preset <> 'null'::jsonb AND (NOT jsonb_object_has_only_keys(preset,ARRAY['slug','versionId','configHash'])
     OR NOT jsonb_object_has_keys(preset,ARRAY['slug','versionId','configHash'])
     OR NOT valid_bounded_text(preset->'slug',1,200) OR NOT valid_bounded_text(preset->'versionId',1,500)
     OR NOT valid_hash_text(preset->'configHash')) THEN RETURN false; END IF;
  IF jsonb_typeof(document->'candidates') IS DISTINCT FROM 'array' OR jsonb_array_length(document->'candidates') NOT BETWEEN 1 AND 32 THEN RETURN false; END IF;
  FOR candidate IN SELECT item FROM jsonb_array_elements(document->'candidates') item LOOP
    IF NOT jsonb_object_has_only_keys(candidate,ARRAY['modelId','providerPolicy','contextWindowTokens','maxOutputTokens'])
       OR NOT jsonb_object_has_keys(candidate,ARRAY['modelId','providerPolicy','contextWindowTokens','maxOutputTokens'])
       OR NOT valid_bounded_text(candidate->'modelId',1,500) OR NOT valid_provider_routing_policy(candidate->'providerPolicy')
       OR NOT valid_positive_integer(candidate->'contextWindowTokens') OR NOT valid_positive_integer(candidate->'maxOutputTokens') THEN RETURN false; END IF;
  END LOOP;
  IF jsonb_typeof(document->'presetSystemPrompt')<>'string' OR char_length(document->>'presetSystemPrompt')>200000
     OR NOT valid_text_generation_parameters(document->'parameters') OR NOT valid_bounded_text(document->'endpointReference',1,500)
     OR (document->'credentialReference'<>'null'::jsonb AND NOT valid_bounded_text(document->'credentialReference',1,500))
     OR NOT valid_bounded_text(document->'profileRevision',1,500) OR NOT valid_bounded_text(document->'protocolVersion',1,500)
     OR (document ? 'authorityRevision' AND NOT valid_bounded_text(document->'authorityRevision',1,500))
     OR (document ? 'requestTimeoutMs' AND NOT valid_positive_integer(document->'requestTimeoutMs')) THEN RETURN false; END IF;
  IF plan THEN
    RETURN valid_bounded_text(document->'prompt',1,400000) AND valid_hash_text(document->'promptHash')
      AND document->>'promptHash'=encode(digest(convert_to(document->>'prompt','UTF8'),'sha256'),'hex')
      AND valid_hash_text(document->'planHash')
      AND document->>'planHash'=canonical_jsonb_sha256(document-'planHash')
      AND (NOT document ? 'routeBasisHash' OR valid_hash_text(document->'routeBasisHash'));
  END IF;
  RETURN valid_hash_text(document->'routeBasisHash')
    AND document->>'routeBasisHash'=canonical_jsonb_sha256(document-'routeBasisHash');
END;
$_$;

-- Down Migration
CREATE OR REPLACE FUNCTION public.valid_text_execution_route_shape(document jsonb, plan boolean) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    AS $_$
DECLARE candidate jsonb; selection jsonb; preset jsonb; required text[]; allowed text[];
  chat jsonb; chat_keys text[] := ARRAY['preset','tokenLimitField','instructionRole','sampling','streamUsageOption','jsonObject'];
BEGIN
  required := ARRAY['version','selection','preset','candidates','presetSystemPrompt','parameters','endpointReference','credentialReference','profileRevision','protocolVersion'];
  allowed := required || ARRAY['authorityRevision','requestTimeoutMs','chatCompletions','openAiResponses'];
  IF plan THEN
    required := required || ARRAY['prompt','promptHash','planHash'];
    allowed := allowed || ARRAY['prompt','promptHash','routeBasisHash','planHash'];
  ELSE
    required := required || ARRAY['requestTimeoutMs','routeBasisHash'];
    allowed := allowed || ARRAY['routeBasisHash'];
  END IF;
  IF NOT jsonb_object_has_only_keys(document,allowed) OR NOT jsonb_object_has_keys(document,required)
     OR document->>'version'<>'2' THEN RETURN false; END IF;
  selection := document->'selection';
  IF document ? 'openAiResponses' THEN
    IF selection->>'kind' IS DISTINCT FROM 'model' OR document ? 'chatCompletions'
       OR jsonb_typeof(document->'openAiResponses') IS DISTINCT FROM 'object'
       OR NOT jsonb_object_has_only_keys(document->'openAiResponses', ARRAY['dialectRevision','reasoningEffort'])
       OR document->'openAiResponses'->'dialectRevision' IS DISTINCT FROM '6'::jsonb
       OR (document->'openAiResponses' ? 'reasoningEffort'
           AND COALESCE(document->'openAiResponses'->>'reasoningEffort', '') NOT IN ('none','minimal','low','medium','high','xhigh','max'))
    THEN RETURN false; END IF;
  END IF;
  IF document ? 'chatCompletions' THEN
    chat := document->'chatCompletions';
    IF selection->>'kind' IS DISTINCT FROM 'model' OR jsonb_typeof(chat) IS DISTINCT FROM 'object'
       OR NOT jsonb_object_has_only_keys(chat,chat_keys) OR NOT jsonb_object_has_keys(chat,chat_keys)
       OR COALESCE(chat->>'preset','') NOT IN ('modern','legacy')
       OR COALESCE(chat->>'tokenLimitField','') NOT IN ('max_tokens','max_completion_tokens')
       OR COALESCE(chat->>'instructionRole','') NOT IN ('system','developer')
       OR jsonb_typeof(chat->'sampling') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(chat->'streamUsageOption') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(chat->'jsonObject') IS DISTINCT FROM 'boolean'
    THEN RETURN false; END IF;
  END IF;
  IF jsonb_typeof(selection) IS DISTINCT FROM 'object' OR selection->>'kind' NOT IN ('model','openrouter_preset') THEN RETURN false; END IF;
  IF selection->>'kind'='model' THEN
    IF NOT jsonb_object_has_only_keys(selection,ARRAY['kind','modelId']) OR NOT jsonb_object_has_keys(selection,ARRAY['kind','modelId'])
       OR jsonb_typeof(selection->'modelId')<>'string' OR char_length(selection->>'modelId')>500 THEN RETURN false; END IF;
  ELSE
    IF NOT jsonb_object_has_only_keys(selection,ARRAY['kind','slug']) OR NOT jsonb_object_has_keys(selection,ARRAY['kind','slug'])
       OR NOT valid_bounded_text(selection->'slug',1,200) OR selection->>'slug' !~ '^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$' THEN RETURN false; END IF;
  END IF;
  preset := document->'preset';
  IF preset <> 'null'::jsonb AND (NOT jsonb_object_has_only_keys(preset,ARRAY['slug','versionId','configHash'])
     OR NOT jsonb_object_has_keys(preset,ARRAY['slug','versionId','configHash'])
     OR NOT valid_bounded_text(preset->'slug',1,200) OR NOT valid_bounded_text(preset->'versionId',1,500)
     OR NOT valid_hash_text(preset->'configHash')) THEN RETURN false; END IF;
  IF jsonb_typeof(document->'candidates') IS DISTINCT FROM 'array' OR jsonb_array_length(document->'candidates') NOT BETWEEN 1 AND 32 THEN RETURN false; END IF;
  FOR candidate IN SELECT item FROM jsonb_array_elements(document->'candidates') item LOOP
    IF NOT jsonb_object_has_only_keys(candidate,ARRAY['modelId','providerPolicy','contextWindowTokens','maxOutputTokens'])
       OR NOT jsonb_object_has_keys(candidate,ARRAY['modelId','providerPolicy','contextWindowTokens','maxOutputTokens'])
       OR NOT valid_bounded_text(candidate->'modelId',1,500) OR NOT valid_provider_routing_policy(candidate->'providerPolicy')
       OR NOT valid_positive_integer(candidate->'contextWindowTokens') OR NOT valid_positive_integer(candidate->'maxOutputTokens') THEN RETURN false; END IF;
  END LOOP;
  IF jsonb_typeof(document->'presetSystemPrompt')<>'string' OR char_length(document->>'presetSystemPrompt')>200000
     OR NOT valid_text_generation_parameters(document->'parameters') OR NOT valid_bounded_text(document->'endpointReference',1,500)
     OR (document->'credentialReference'<>'null'::jsonb AND NOT valid_bounded_text(document->'credentialReference',1,500))
     OR NOT valid_bounded_text(document->'profileRevision',1,500) OR NOT valid_bounded_text(document->'protocolVersion',1,500)
     OR (document ? 'authorityRevision' AND NOT valid_bounded_text(document->'authorityRevision',1,500))
     OR (document ? 'requestTimeoutMs' AND NOT valid_positive_integer(document->'requestTimeoutMs')) THEN RETURN false; END IF;
  IF plan THEN
    RETURN valid_bounded_text(document->'prompt',1,400000) AND valid_hash_text(document->'promptHash')
      AND document->>'promptHash'=encode(digest(convert_to(document->>'prompt','UTF8'),'sha256'),'hex')
      AND valid_hash_text(document->'planHash')
      AND document->>'planHash'=canonical_jsonb_sha256(document-'planHash')
      AND (NOT document ? 'routeBasisHash' OR valid_hash_text(document->'routeBasisHash'));
  END IF;
  RETURN valid_hash_text(document->'routeBasisHash')
    AND document->>'routeBasisHash'=canonical_jsonb_sha256(document-'routeBasisHash');
END;
$_$;
