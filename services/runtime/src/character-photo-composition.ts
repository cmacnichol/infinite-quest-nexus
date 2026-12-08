import { CampaignCastError } from "../../../packages/application/src/campaign-cast/index.js";
import { castScopeSchema, type CastScope } from "../../../packages/contracts/src/campaign-cast.js";
import { clearCastPhotoSchema, clearWorldCharacterPhotoSchema, generateCastPhotoSchema, generateWorldCharacterPhotoSchema, setCastPhotoSchema, setWorldCharacterPhotoSchema, type CastPhotoHistory, type CastPhotoJob, type CastPhotoResult, type WorldCharacterPhotoResult } from "../../../packages/contracts/src/campaign-cast-photos.js";
import { checkPhotoUpload, chooseCharacterPhoto, readCharacterPhotoHistory, removeCharacterPhoto } from "../../../packages/database/src/character-photo-repository.js";
import { lockWorldPhotoDraft, readWorldCharacterPhotoHistory, setWorldCharacterPhoto, type WorldPhotoScope } from "../../../packages/database/src/world-character-photo-repository.js";
import { withTransaction, type DatabasePool } from "../../../packages/database/src/pool.js";
import { campaignImageProvider, enqueueCharacterPortrait, enqueueWorldPortrait, readPortraitGeneration, readWorldPortraitGeneration, resolvePortraitProvider, type ImageProviderResolver } from "./character-portrait-jobs.js";
import type { CharacterPhotoPublication } from "./character-photo-publication.js";
import { prepareUploadedPhoto } from "./character-photo-upload-image.js";

export interface CharacterPhotoApplication {
  history(scope: CastScope, characterId: string): Promise<CastPhotoHistory>;
  choose(scope: CastScope, characterId: string, request: unknown): Promise<CastPhotoResult>;
  remove(scope: CastScope, characterId: string, request: unknown): Promise<CastPhotoResult>;
  /** Checks the campaign and the character before the server reads the file. */
  admitUpload(scope: CastScope, characterId: string): Promise<void>;
  generate(scope: CastScope, characterId: string, request: unknown): Promise<{ job: CastPhotoJob }>;
  upload(scope: CastScope, characterId: string, bytes: Uint8Array, request: unknown): Promise<CastPhotoResult>;
}

/** The same actions for a character in a world draft. The draft's revision guards them, because the photo is part of the draft. */
export interface WorldCharacterPhotoApplication {
  history(scope: WorldPhotoScope, characterId: string): Promise<CastPhotoHistory>;
  choose(scope: WorldPhotoScope, characterId: string, request: unknown): Promise<WorldCharacterPhotoResult>;
  remove(scope: WorldPhotoScope, characterId: string, request: unknown): Promise<WorldCharacterPhotoResult>;
  admitUpload(scope: WorldPhotoScope, characterId: string): Promise<void>;
  generate(scope: WorldPhotoScope, characterId: string, request: unknown): Promise<{ job: CastPhotoJob }>;
  upload(scope: WorldPhotoScope, characterId: string, bytes: Uint8Array, request: unknown): Promise<WorldCharacterPhotoResult>;
}
type PhotoOptions = { editingEnabled: boolean; publication?: () => Promise<Pick<CharacterPhotoPublication, "publish">>; imageProvider?: ImageProviderResolver };

export function createCharacterPhotoApplication(pool: DatabasePool, options: PhotoOptions): CharacterPhotoApplication {
  const requireEditing = () => { if (!options.editingEnabled) throw new CampaignCastError("cast_editing_disabled"); };
  return {
    async history(scope, characterId) {
      const parsed = castScopeSchema.parse(scope), provider = await campaignImageProvider(pool, parsed, options.imageProvider);
      return withTransaction(pool, async client => ({ photos: await readCharacterPhotoHistory(client, parsed, characterId), generation: await readPortraitGeneration(client, parsed, characterId, provider !== null) }));
    },
    async generate(scope, characterId, request) {
      requireEditing();
      return { job: await enqueueCharacterPortrait(pool, castScopeSchema.parse(scope), characterId, generateCastPhotoSchema.parse(request), options.imageProvider) };
    },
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

export function createWorldCharacterPhotoApplication(pool: DatabasePool, options: PhotoOptions): WorldCharacterPhotoApplication {
  const requireEditing = () => { if (!options.editingEnabled) throw new CampaignCastError("cast_editing_disabled"); };
  const change = (scope: WorldPhotoScope, input: Parameters<typeof setWorldCharacterPhoto>[2]) => withTransaction(pool, client => setWorldCharacterPhoto(client, scope, input));
  return {
    async history(scope, characterId) {
      const provider = await resolvePortraitProvider(options.imageProvider, scope.ownerUserId);
      return withTransaction(pool, async client => {
        const draft = await lockWorldPhotoDraft(client, scope, characterId);
        return { photos: await readWorldCharacterPhotoHistory(client, scope, characterId, draft.photoAssetId), generation: await readWorldPortraitGeneration(client, scope, draft, provider !== null) };
      });
    },
    async choose(scope, characterId, request) { requireEditing(); return change(scope, { ...setWorldCharacterPhotoSchema.parse(request), characterId }); },
    async remove(scope, characterId, request) { requireEditing(); return change(scope, { ...clearWorldCharacterPhotoSchema.parse(request), characterId, assetId: null }); },
    async admitUpload(scope, characterId) { requireEditing(); await withTransaction(pool, client => lockWorldPhotoDraft(client, scope, characterId)); },
    async generate(scope, characterId, request) { requireEditing(); return { job: await enqueueWorldPortrait(pool, scope, characterId, generateWorldCharacterPhotoSchema.parse(request), options.imageProvider) }; },
    async upload(scope, characterId, bytes, request) {
      requireEditing();
      const { expectedRevision } = clearWorldCharacterPhotoSchema.parse(request), artifact = await prepareUploadedPhoto(bytes);
      const draft = await withTransaction(pool, client => lockWorldPhotoDraft(client, scope, characterId, expectedRevision));
      if (!options.publication) throw new CampaignCastError("cast_photo_storage_failed");
      const assetId = await (await options.publication()).publish(scope, draft.character.name, artifact);
      return change(scope, { characterId, assetId, expectedRevision });
    }
  };
}
