-- Up Migration
-- Every campaign owns its cast state and its Starting Character (protagonist-origin) cast row, and every turn names its Point-of-View character.
-- Idempotent: rows that already exist (created by the cast repository on first use) are left alone.

INSERT INTO campaign_cast_state (owner_user_id, campaign_id)
SELECT c.owner_user_id, c.id FROM campaigns c
ON CONFLICT (campaign_id) DO NOTHING;

INSERT INTO campaign_cast_characters (owner_user_id, campaign_id, origin, first_observed_turn)
SELECT c.owner_user_id, c.id, jsonb_build_object('kind', 'protagonist', 'selectedCharacterId', c.selected_character_id), 0
FROM campaigns c
ON CONFLICT (campaign_id) WHERE origin ->> 'kind' = 'protagonist' DO NOTHING;

UPDATE turns t
   SET pov_character_id = s.id
  FROM campaign_cast_characters s
 WHERE t.pov_character_id IS NULL
   AND s.campaign_id = t.campaign_id
   AND s.owner_user_id = t.owner_user_id
   AND s.origin ->> 'kind' = 'protagonist';

-- Down Migration
-- Intentionally a no-op. The backfilled cast rows and turn Point-of-View ids stay in place: the R0 readers accept both
-- shapes (a null or a populated turns.pov_character_id, and campaigns with or without a protagonist cast row).
SELECT 1;
