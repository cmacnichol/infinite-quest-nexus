-- Up Migration
ALTER TABLE prepared_text_physical_attempts ADD COLUMN manifest_routing jsonb
  CONSTRAINT prepared_text_manifest_routing_check CHECK (
    manifest_routing IS NULL OR (
      status = 'completed' AND jsonb_typeof(manifest_routing) = 'object' AND manifest_routing <> '{}'::jsonb
      AND jsonb_object_has_only_keys(manifest_routing, ARRAY['model','provider','tier','fallbackFrom','fallbackIndex','fallbackExhausted'])
      AND (NOT manifest_routing ? 'model' OR (jsonb_typeof(manifest_routing->'model') = 'string'
        AND manifest_routing->>'model' ~* '^(?!mnfst_|sk-|Bearer)[a-z0-9][a-z0-9_.:@/+-]{0,255}$'))
      AND (NOT manifest_routing ? 'provider' OR (jsonb_typeof(manifest_routing->'provider') = 'string'
        AND manifest_routing->>'provider' ~* '^(?!mnfst_|sk-|Bearer)[a-z0-9][a-z0-9_.:@/+-]{0,255}$'))
      AND (NOT manifest_routing ? 'fallbackFrom' OR (jsonb_typeof(manifest_routing->'fallbackFrom') = 'string'
        AND manifest_routing->>'fallbackFrom' ~* '^(?!mnfst_|sk-|Bearer)[a-z0-9][a-z0-9_.:@/+-]{0,255}$'))
      AND (NOT manifest_routing ? 'tier' OR (jsonb_typeof(manifest_routing->'tier') = 'string'
        AND manifest_routing->>'tier' ~* '^[a-z][a-z0-9_-]{0,63}$'))
      AND (NOT manifest_routing ? 'fallbackIndex' OR (jsonb_typeof(manifest_routing->'fallbackIndex') = 'number'
        AND manifest_routing->>'fallbackIndex' ~ '^[0-9]{1,4}$'))
      AND (NOT manifest_routing ? 'fallbackExhausted' OR jsonb_typeof(manifest_routing->'fallbackExhausted') = 'boolean')
    )
  );

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM prepared_text_physical_attempts WHERE manifest_routing IS NOT NULL) THEN
    RAISE EXCEPTION 'Manifest attempt routing evidence is in use';
  END IF;
END $$;
ALTER TABLE prepared_text_physical_attempts DROP COLUMN manifest_routing;
