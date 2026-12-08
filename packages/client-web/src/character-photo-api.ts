import { castPhotoHistorySchema, castPhotoJobResultSchema, castPhotoResultSchema, worldCharacterPhotoResultSchema, type CastPhotoHistory, type CastPhotoJob, type WorldCharacterPhotoResult } from "@infinite-quest/contracts";
import type { z } from "zod";
import { createNexusHttpClient, type NexusHttpClient } from "./http-client.js";

/** One character's photo, in a campaign or in a world draft. `shown` is the photo the player sees; each change answers the photo it left. */
export type CharacterPhotoPort = {
  read(): Promise<CastPhotoHistory>;
  upload(file: Blob, shown: string | null): Promise<string | null>;
  choose(assetId: string, shown: string | null): Promise<string | null>;
  remove(shown: string | null): Promise<string | null>;
  generate(shown: string | null, idempotencyKey: string): Promise<CastPhotoJob>;
  /** A campaign gets its finished portrait on the server. A world draft changes only when the editor chooses the picture. */
  linksFinished: boolean;
};

function port<Result>(http: NexusHttpClient, base: string, fence: (shown: string | null) => Record<string, unknown>, schema: z.ZodType<Result>,
  settle: (result: Result) => string | null, linksFinished: boolean): CharacterPhotoPort {
  const change = async (method: "PUT" | "DELETE", value: Record<string, unknown>) => settle(await http.request({ method, path: `${base}/photo`, body: { kind: "json", value }, responseSchema: schema }));
  return {
    linksFinished,
    read: () => http.request({ method: "GET", path: `${base}/photos`, responseSchema: castPhotoHistorySchema }),
    async upload(file, shown) {
      const value = new FormData(), [field, held] = Object.entries(fence(shown))[0]!;
      // The server checks the field before it stores the file.
      value.append(field, held === null ? "" : String(held)); value.append("file", file, "photo");
      return settle(await http.request({ method: "POST", path: `${base}/photo/upload`, body: { kind: "form-data", value }, responseSchema: schema }));
    },
    choose: (assetId, shown) => change("PUT", { assetId, ...fence(shown) }),
    remove: (shown) => change("DELETE", fence(shown)),
    generate: async (shown, idempotencyKey) => (await http.request({ method: "POST", path: `${base}/photo/generate`, body: { kind: "json", value: { ...fence(shown), idempotencyKey } }, responseSchema: castPhotoJobResultSchema })).job
  };
}

export const campaignCharacterPhotos = (http: NexusHttpClient, campaignId: string, characterId: string): CharacterPhotoPort =>
  port(http, `/campaigns/${encodeURIComponent(campaignId)}/cast/${encodeURIComponent(characterId)}`, (shown) => ({ expectedAssetId: shown }), castPhotoResultSchema, (result) => result.photo?.assetId ?? null, true);

/** Each change is a new revision of the draft. `changed` gives it to the editor, which goes on with it. */
export function createWorldCharacterPhotos(options: { worldId: string; characterId: string; revision(): number; changed(result: WorldCharacterPhotoResult): void },
  http = createNexusHttpClient({ basePath: "/api/v1", session: { authorization: async () => ({}), onUnauthorized: async () => false } })): CharacterPhotoPort {
  return port(http, `/worlds/${encodeURIComponent(options.worldId)}/characters/${encodeURIComponent(options.characterId)}`, () => ({ expectedRevision: options.revision() }), worldCharacterPhotoResultSchema,
    (result) => { options.changed(result); return result.photoAssetId; }, false);
}
