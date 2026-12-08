import { CampaignCastError } from "../../../packages/application/src/campaign-cast/index.js";
import { castScopeSchema, type CastScope } from "../../../packages/contracts/src/campaign-cast.js";
import { clearCastPhotoSchema, setCastPhotoSchema, type CastPhotoHistory, type CastPhotoResult } from "../../../packages/contracts/src/campaign-cast-photos.js";
import { chooseCharacterPhoto, readCharacterPhotoHistory, removeCharacterPhoto } from "../../../packages/database/src/character-photo-repository.js";
import { withTransaction, type DatabasePool } from "../../../packages/database/src/pool.js";

export interface CharacterPhotoApplication {
  history(scope: CastScope, characterId: string): Promise<CastPhotoHistory>;
  choose(scope: CastScope, characterId: string, request: unknown): Promise<CastPhotoResult>;
  remove(scope: CastScope, characterId: string, request: unknown): Promise<CastPhotoResult>;
}

export function createCharacterPhotoApplication(pool: DatabasePool, options: { editingEnabled: boolean }): CharacterPhotoApplication {
  const requireEditing = () => { if (!options.editingEnabled) throw new CampaignCastError("cast_editing_disabled"); };
  return {
    history: (scope, characterId) => withTransaction(pool, client => readCharacterPhotoHistory(client, castScopeSchema.parse(scope), characterId)),
    async choose(scope, characterId, request) {
      requireEditing();
      const input = setCastPhotoSchema.parse(request);
      return { photo: await withTransaction(pool, client => chooseCharacterPhoto(client, castScopeSchema.parse(scope), { ...input, characterId })) };
    },
    async remove(scope, characterId, request) {
      requireEditing();
      const input = clearCastPhotoSchema.parse(request);
      await withTransaction(pool, client => removeCharacterPhoto(client, castScopeSchema.parse(scope), { ...input, characterId }));
      return { photo: null };
    }
  };
}
