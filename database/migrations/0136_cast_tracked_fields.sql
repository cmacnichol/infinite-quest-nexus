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
END $$;
ALTER TABLE campaign_cast_observations DROP CONSTRAINT campaign_cast_observations_status_value_check;
ALTER TABLE campaign_cast_observations DROP CONSTRAINT campaign_cast_observations_field_check;
ALTER TABLE campaign_cast_observations ADD CONSTRAINT campaign_cast_observations_field_check CHECK (field = ANY (ARRAY[
  'identity.pronouns', 'story.role', 'story.background', 'story.personality', 'story.motivations', 'story.goals',
  'story.voiceAndMannerisms', 'appearance.description', 'state.location', 'state.condition', 'state.clothing'
]::text[]));
