import { buildCastDiscoverySource } from "../../domain/src/campaign-cast-discovery.js";
import { findCastMentions } from "../../domain/src/campaign-cast-mentions.js";
import type { CastScope } from "../../contracts/src/campaign-cast.js";
import { resolveCharacterTracking, type CharacterTrackingInstallation, type CharacterTrackingSetting, type EffectiveCharacterTracking } from "../../contracts/src/campaign-character-settings.js";
import type { DatabaseClient } from "./pool.js";
import { readScenePins } from "./campaign-cast-scene-pin-repository.js";
import { applyCastBatchWithClient, rebuildCastWithClient } from "./campaign-cast-repository.js";

/**
 * What a campaign's stored Character tracking level grants when a turn is committed or corrected.
 * The caller's mention flag is only `castEditingEnabled`; the campaign level decides through the resolver.
 * Without installation flags nothing is granted, so a caller that forgets them fails closed.
 */
export function campaignCharacterTracking(installation: CharacterTrackingInstallation | undefined,
  setting: CharacterTrackingSetting | null): EffectiveCharacterTracking {
  return resolveCharacterTracking(installation
    ?? { castEditingEnabled: false, castDiscoveryEnabled: false, castAutoMatchEnabled: false, castContextEnabled: false }, setting);
}

/** Optional enrichment never prevents acceptance or correction of a turn. */
export async function recordAcceptedTurnCastMentions(client: DatabaseClient, scope: CastScope, turnId: string,
  onError: (error: unknown) => void): Promise<void> {
  await client.query("SAVEPOINT cast_lexical_mentions");
  try {
    const state = (await client.query("SELECT timeline_revision FROM campaign_cast_state WHERE campaign_id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId])).rows[0];
    const row = (await client.query(`SELECT effective.turn_number,effective.correction_revision,effective.effective_narration,turn_row.pov_character_id
       FROM effective_turn_narrations effective JOIN turns turn_row ON turn_row.id=effective.turn_id
      WHERE effective.turn_id=$1 AND effective.campaign_id=$2 AND effective.owner_user_id=$3`, [turnId, scope.campaignId, scope.ownerUserId])).rows[0];
    if (state && row) {
      const cast = await rebuildCastWithClient(client, scope);
      const source = buildCastDiscoverySource({ scope, turnId, turnNumber: row.turn_number, narrationRevision: row.correction_revision,
        timelineRevision: state.timeline_revision, narration: row.effective_narration });
      const mentions = findCastMentions(source, cast.characters, row.pov_character_id);
      for (let offset = 0; offset < mentions.length; offset += 100) {
        await applyCastBatchWithClient(client, scope, { boundary: cast.boundary,
          idempotencyKey: `lexical:${turnId}:${source.narrationRevision}:${source.timelineRevision}:${offset}`,
          commands: mentions.slice(offset, offset + 100).map((mention) => ({ kind: "mention" as const, characterId: mention.characterId,
            kindOfMention: "lexical" as const,
            evidence: { kind: "turn" as const, turnId, turnNumber: source.turnNumber, narrationRevision: source.narrationRevision,
              sourceHash: source.sourceHash, paragraphId: mention.paragraphId, quote: mention.quote },
            sourceRange: { turnId, narrationRevision: source.narrationRevision, sourceHash: source.sourceHash,
              paragraphId: mention.paragraphId, start: mention.start, end: mention.end } })) });
      }
      // A character added for a scene has arrived, so they compete for context like everyone else.
      const arrived = new Set([...mentions.map(mention => mention.characterId), row.pov_character_id]), pins = await readScenePins(client, scope);
      const released = cast.characters.filter(person => person.pinned && pins.has(person.id) && arrived.has(person.id));
      if (released.length) await applyCastBatchWithClient(client, scope, { boundary: cast.boundary, idempotencyKey: `scene-pin:${turnId}:${source.narrationRevision}:${source.timelineRevision}`,
        commands: released.map(person => ({ kind: "pin" as const, characterId: person.id, value: false })) });
    }
    await client.query("RELEASE SAVEPOINT cast_lexical_mentions");
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT cast_lexical_mentions");
    await client.query("RELEASE SAVEPOINT cast_lexical_mentions");
    onError(error);
  }
}
