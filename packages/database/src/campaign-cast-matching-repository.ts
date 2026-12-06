import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import type { CastScope } from "../../contracts/src/campaign-cast.js";
import { characterMatchingSettingSchema, nonCharacterRulesSchema, type CharacterMatchingSetting } from "../../contracts/src/campaign-character-settings.js";
import type { DatabaseClient, DatabasePool } from "./pool.js";

/** The stored values. A null `characterMatching` lets the installation decide; the caller resolves it. */
export async function readCampaignMatchingSettings(client: DatabaseClient | DatabasePool, scope: CastScope): Promise<{
  characterMatching: CharacterMatchingSetting | null; nonCharacterRules: string[];
}> {
  const row = (await client.query("SELECT character_matching,non_character_rules FROM campaigns WHERE id=$1 AND owner_user_id=$2",
    [scope.campaignId, scope.ownerUserId])).rows[0];
  if (!row) throw new CampaignCastError("cast_not_found");
  return { characterMatching: characterMatchingSettingSchema.nullable().parse(row.character_matching),
    nonCharacterRules: nonCharacterRulesSchema.parse(row.non_character_rules) };
}
