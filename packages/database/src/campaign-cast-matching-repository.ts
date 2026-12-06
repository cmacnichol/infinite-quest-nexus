import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import { castEffectiveAliases, type CastCharacter, type CastScope } from "../../contracts/src/campaign-cast.js";
import type { CastDiscoveryCandidate } from "../../contracts/src/campaign-cast-discovery.js";
import { characterMatchingSettingSchema, nonCharacterRulesSchema, type CharacterMatchingSetting } from "../../contracts/src/campaign-character-settings.js";
import { validateCastFiction } from "../../domain/src/campaign-cast.js";
import { castWorldNames } from "../../domain/src/campaign-cast-discovery.js";
import { holdsForm, isTeachableForm } from "../../domain/src/campaign-cast-name-matching.js";
import { captureCastDiscoveryIdentities } from "./campaign-cast-discovery-publication.js";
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

/**
 * The `learn_alias` value for a match the user confirms: the matched form when it can be taught, else the character's
 * current name, which only marks the match as confirmed. Null when that name cannot be written to the journal.
 */
export async function confirmedMatchAlias(client: DatabaseClient, scope: CastScope, characters: readonly CastCharacter[], target: CastCharacter,
  candidate: Pick<CastDiscoveryCandidate, "name" | "identityEvidence">): Promise<string | null> {
  if (candidate.identityEvidence.some(citation => holdsForm(citation.quote, candidate.name))) {
    const cast = characters.filter(person => !person.mergedIntoCharacterId).map(person => ({ characterId: person.id, names: [person.name, ...castEffectiveAliases(person)] }));
    const { worldCharacters, representedWorldCharacters = [] } = await captureCastDiscoveryIdentities(client, scope);
    if (isTeachableForm(candidate.name, target.id, cast, castWorldNames([...worldCharacters, ...representedWorldCharacters], representedWorldCharacters))) return candidate.name;
  }
  // Only the Starting Character's name can fail: its profile accepts text that the cast journal refuses.
  try { return validateCastFiction(target.name); } catch { return null; }
}
