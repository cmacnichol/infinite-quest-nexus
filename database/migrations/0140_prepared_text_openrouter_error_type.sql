-- Up Migration
ALTER TABLE prepared_text_physical_attempts ADD COLUMN openrouter_error_type text NULL
  CONSTRAINT prepared_text_physical_attempts_openrouter_error_type_check CHECK (
    openrouter_error_type IS NULL OR (outcome IS NOT DISTINCT FROM 'failed' AND openrouter_error_type IN (
      'context_length_exceeded', 'max_tokens_exceeded', 'token_limit_exceeded', 'string_too_long',
      'authentication', 'permission_denied', 'payment_required',
      'rate_limit_exceeded', 'provider_overloaded', 'provider_unavailable',
      'invalid_request', 'invalid_prompt', 'not_found', 'precondition_failed', 'payload_too_large', 'unprocessable',
      'content_policy_violation', 'refusal',
      'server', 'timeout', 'unmapped'
    ))
  );
COMMENT ON COLUMN prepared_text_physical_attempts.openrouter_error_type
  IS 'Operator evidence from structured OpenRouter Chat Completions SSE errors.';

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM prepared_text_physical_attempts WHERE openrouter_error_type IS NOT NULL) THEN
    RAISE EXCEPTION 'OpenRouter attempt error evidence is in use';
  END IF;
END $$;
ALTER TABLE prepared_text_physical_attempts DROP COLUMN openrouter_error_type;
