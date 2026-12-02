-- Up Migration
-- Cast format v6 readers: observations may now carry structured appearance fields and a character status.
ALTER TABLE campaign_cast_observations DROP CONSTRAINT campaign_cast_observations_field_check;
ALTER TABLE campaign_cast_observations ADD CONSTRAINT campaign_cast_observations_field_check CHECK (field = ANY (ARRAY[
  'identity.pronouns', 'story.role', 'story.background', 'story.personality', 'story.motivations', 'story.goals',
  'story.voiceAndMannerisms', 'appearance.description', 'state.location', 'state.condition', 'state.clothing',
  'state.status', 'appearance.ancestryOrSpecies', 'appearance.apparentAge', 'appearance.genderPresentation',
  'appearance.build', 'appearance.skinOrComplexion', 'appearance.face', 'appearance.eyes', 'appearance.hair',
  'appearance.distinguishingFeatures', 'appearance.otherVisualDetails'
]::text[]));
ALTER TABLE campaign_cast_observations ADD CONSTRAINT campaign_cast_observations_status_value_check
  CHECK (field <> 'state.status' OR value IN ('alive', 'dead', 'missing', 'departed'));

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM campaign_cast_observations WHERE field NOT IN (
    'identity.pronouns', 'story.role', 'story.background', 'story.personality', 'story.motivations', 'story.goals',
    'story.voiceAndMannerisms', 'appearance.description', 'state.location', 'state.condition', 'state.clothing')) THEN
    RAISE EXCEPTION 'cast tracked fields in use';
  END IF;
  -- The journal (payload items {command, characterId?, observationId?}; receipts {.., result?: {character, ..}}) is parsed
  -- by the strict pre-v6 castStoredCommandSchema and castCharacterSchema, so refuse any v6-only shape a cast import stored.
  IF EXISTS (SELECT 1 FROM campaign_cast_events e
    CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(e.receipt->'result'->'character') = 'object'
      THEN e.receipt->'result'->'character' ELSE '{}'::jsonb END AS person) r
    WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(e.payload) item WHERE item->'command'->>'kind' = 'set_automation'
        OR item->'command'->>'kind' IN ('observe', 'override', 'clear_override') AND item->'command'->>'field' NOT IN (
          'identity.pronouns', 'story.role', 'story.background', 'story.personality', 'story.motivations', 'story.goals',
          'story.voiceAndMannerisms', 'appearance.description', 'state.location', 'state.condition', 'state.clothing'))
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(e.payload) item
        JOIN campaign_cast_characters c ON c.id::text = item->'command'->>'characterId'
          AND c.campaign_id = e.campaign_id AND c.owner_user_id = e.owner_user_id
        WHERE item->'command'->>'kind' IN ('override', 'clear_override') AND c.origin->>'kind' = 'protagonist')
      OR r.person ?| ARRAY['automation', 'photo']
      OR jsonb_typeof(r.person->'originProfile') = 'object' AND r.person->'originProfile' ? 'photoAssetId'
      OR jsonb_typeof(r.person->'fieldSources') = 'object' AND r.person->'fieldSources' ? 'state.status'
      OR jsonb_typeof(r.person->'profile') = 'object' AND EXISTS (SELECT 1 FROM jsonb_object_keys(r.person->'profile') field WHERE field NOT IN (
          'identity.pronouns', 'story.role', 'story.background', 'story.personality', 'story.motivations', 'story.goals',
          'story.voiceAndMannerisms', 'appearance.description', 'state.location', 'state.condition', 'state.clothing'))) THEN
    RAISE EXCEPTION 'cast tracked fields in use';
  END IF;
END $$;
ALTER TABLE campaign_cast_observations DROP CONSTRAINT campaign_cast_observations_status_value_check;
ALTER TABLE campaign_cast_observations DROP CONSTRAINT campaign_cast_observations_field_check;
ALTER TABLE campaign_cast_observations ADD CONSTRAINT campaign_cast_observations_field_check CHECK (field = ANY (ARRAY[
  'identity.pronouns', 'story.role', 'story.background', 'story.personality', 'story.motivations', 'story.goals',
  'story.voiceAndMannerisms', 'appearance.description', 'state.location', 'state.condition', 'state.clothing'
]::text[]));
