import type { CastScope } from "../../contracts/src/campaign-cast.js";
import type { DatabaseClient } from "./pool.js";

/**
 * Characters added for a scene. Each is pinned until a turn mentions them. The row stays after that, because a rewind that
 * removes the mention also removes the unpin: the pin is then temporary again. The player's own Pin or Unpin ends it.
 */
export async function addScenePin(client: DatabaseClient, scope: CastScope, characterId: string): Promise<void> {
  await client.query("INSERT INTO campaign_cast_scene_pins(campaign_id,character_id,owner_user_id) VALUES($1,$2,$3)", [scope.campaignId, characterId, scope.ownerUserId]);
}
export async function endScenePin(client: DatabaseClient, scope: CastScope, characterId: string): Promise<void> {
  await client.query("DELETE FROM campaign_cast_scene_pins WHERE campaign_id=$1 AND owner_user_id=$2 AND character_id=$3", [scope.campaignId, scope.ownerUserId, characterId]);
}
export async function readScenePins(client: DatabaseClient, scope: CastScope): Promise<Set<string>> {
  return new Set((await client.query<{ character_id: string }>("SELECT character_id FROM campaign_cast_scene_pins WHERE campaign_id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId])).rows.map(row => row.character_id));
}
/** A branch or transfer keeps the pin temporary. */
export async function copyScenePins(client: DatabaseClient, source: CastScope, destination: CastScope, characterIds: ReadonlyMap<string, string>): Promise<void> {
  for (const id of await readScenePins(client, source)) { const copy = characterIds.get(id); if (copy) await addScenePin(client, destination, copy); }
}
