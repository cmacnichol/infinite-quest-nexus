import { CampaignCastError } from "../../../packages/application/src/campaign-cast/index.js";
import { castScopeSchema, type CastScope } from "../../../packages/contracts/src/campaign-cast.js";
import { clearCastPhotoSchema, setCastPhotoSchema, type CastPhotoHistory, type CastPhotoResult } from "../../../packages/contracts/src/campaign-cast-photos.js";
import { checkPhotoUpload, chooseCharacterPhoto, readCharacterPhotoHistory, removeCharacterPhoto } from "../../../packages/database/src/character-photo-repository.js";
import { withTransaction, type DatabasePool } from "../../../packages/database/src/pool.js";

import { prepareUploadedPhoto } from "./character-photo-upload-image.js";
import type { PrivateNormalizedImageArtifact } from "./private-image-normalization.js";

export type CharacterPhotoTarget = Readonly<{ ownerUserId: string; campaignId: string; worldId?: undefined } | { ownerUserId: string; worldId: string; campaignId?: undefined }>;
export type CharacterPhotoPublication = Readonly<{
  /** Stores one checked picture. It returns only when the file is final, so a link never points at a missing file. */
  publish(target: CharacterPhotoTarget, name: string, artifact: PrivateNormalizedImageArtifact): Promise<string>;
  close(): Promise<void>;
}>;

export interface CharacterPhotoApplication {
  history(scope: CastScope, characterId: string): Promise<CastPhotoHistory>;
  choose(scope: CastScope, characterId: string, request: unknown): Promise<CastPhotoResult>;
  remove(scope: CastScope, characterId: string, request: unknown): Promise<CastPhotoResult>;
  /** Checks the campaign and the character before the server reads the file. */
  admitUpload(scope: CastScope, characterId: string): Promise<void>;
  upload(scope: CastScope, characterId: string, bytes: Uint8Array, request: unknown): Promise<CastPhotoResult>;
}

export function createCharacterPhotoApplication(pool: DatabasePool, options: { editingEnabled: boolean; publication?: () => Promise<Pick<CharacterPhotoPublication, "publish">> }): CharacterPhotoApplication {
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
    },
    async admitUpload(scope, characterId) {
      requireEditing();
      await withTransaction(pool, client => checkPhotoUpload(client, castScopeSchema.parse(scope), { characterId }));
    },
    async upload(rawScope, characterId, bytes, request) {
      requireEditing();
      const scope = castScopeSchema.parse(rawScope), { expectedAssetId } = clearCastPhotoSchema.parse(request);
      const artifact = await prepareUploadedPhoto(bytes);
      const person = await withTransaction(pool, client => checkPhotoUpload(client, scope, { characterId, expectedAssetId }));
      if (!options.publication) throw new CampaignCastError("cast_photo_storage_failed");
      // Published first and linked second. If the link fails, the picture stays in the campaign's library, where the player can choose it.
      const assetId = await (await options.publication()).publish(scope, person.name, artifact);
      return { photo: await withTransaction(pool, client => chooseCharacterPhoto(client, scope, { characterId, assetId, expectedAssetId, source: "uploaded" })) };
    }
  };
}
