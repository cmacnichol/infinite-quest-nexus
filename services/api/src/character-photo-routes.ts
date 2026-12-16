import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { CampaignCastError } from "../../../packages/application/src/campaign-cast/index.js";
import { CAST_PHOTO_MAXIMUM_BYTES } from "../../../packages/contracts/src/campaign-cast-photos.js";
import { MAX_WORLD_CHARACTER_ID_LENGTH } from "../../../packages/contracts/src/world-library.js";
import { sendCastError } from "./campaign-cast-routes.js";

/** A roster id is any short text, not always a UUID. */
const worldParams = z.object({ worldId: z.uuid(), characterId: z.string().min(1).max(MAX_WORLD_CHARACTER_ID_LENGTH) });
const campaignParams = z.object({ campaignId: z.uuid(), characterId: z.uuid() });

/** Reads one file and one field. The size limit applies while the file arrives, so a large file never fills the memory. */
export async function receivePhotoUpload(request: FastifyRequest, field: "expectedAssetId" | "expectedRevision"): Promise<{ bytes: Uint8Array; value: string }> {
  if (!request.isMultipart()) throw new CampaignCastError("cast_photo_file_required");
  let bytes: Buffer | undefined, value = "";
  try {
    for await (const part of request.parts({ limits: { fileSize: CAST_PHOTO_MAXIMUM_BYTES, files: 1, fields: 1, fieldSize: 100 } })) {
      if (part.type === "field") {
        if (part.fieldname !== field || part.valueTruncated || typeof part.value !== "string") throw new CampaignCastError("cast_invalid_request");
        value = part.value;
        continue;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of part.file) chunks.push(chunk as Buffer);
      if (part.file.truncated) throw new CampaignCastError("cast_photo_too_large");
      bytes = Buffer.concat(chunks);
    }
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "FST_REQ_FILE_TOO_LARGE") throw new CampaignCastError("cast_photo_too_large");
    if (code === "FST_FILES_LIMIT") throw new CampaignCastError("cast_photo_file_required");
    if (code === "FST_FIELDS_LIMIT") throw new CampaignCastError("cast_invalid_request");
    throw error;
  }
  if (!bytes?.byteLength) throw new CampaignCastError("cast_photo_file_required");
  return { bytes, value };
}

type PhotoRoutes<Scope> = Readonly<{
  history(scope: Scope, id: string): Promise<unknown>; choose(scope: Scope, id: string, body: unknown): Promise<unknown>; remove(scope: Scope, id: string, body: unknown): Promise<unknown>;
  admitUpload(scope: Scope, id: string): Promise<void>; generate(scope: Scope, id: string, body: unknown): Promise<unknown>; upload(scope: Scope, id: string, bytes: Uint8Array, fence: unknown): Promise<unknown>;
}>;
function registerPhotoRoutes<Scope>(app: FastifyInstance, base: string, application: PhotoRoutes<Scope>, resolve: (request: FastifyRequest) => Promise<{ scope: Scope; id: string }>,
  field: "expectedAssetId" | "expectedRevision", fence: (value: string) => unknown) {
  const handle = (work: (scope: Scope, characterId: string, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { scope, id } = await resolve(request);
      return await work(scope, id, request, reply);
    } catch (error) { return sendCastError(error, request, reply); }
  };
  app.get(`${base}/photos`, handle((scope, id) => application.history(scope, id)));
  app.put(`${base}/photo`, { bodyLimit: 16 * 1024 }, handle((scope, id, request) => application.choose(scope, id, request.body)));
  app.post(`${base}/photo/upload`, { bodyLimit: CAST_PHOTO_MAXIMUM_BYTES + 64 * 1024 }, handle(async (scope, id, request, reply) => {
    await application.admitUpload(scope, id);
    const { bytes, value } = await receivePhotoUpload(request, field);
    return reply.code(201).send(await application.upload(scope, id, bytes, fence(value)));
  }));
  app.post(`${base}/photo/generate`, { bodyLimit: 16 * 1024 }, handle(async (scope, id, request, reply) => reply.code(202).send(await application.generate(scope, id, request.body))));
  app.delete(`${base}/photo`, { bodyLimit: 16 * 1024 }, handle((scope, id, request) => application.remove(scope, id, request.body)));
}

/** Reference photos of campaign characters, and of characters in a world draft. A campaign's link is not part of the cast journal, so its routes need no cast revision. */
export async function registerCharacterPhotoRoutes(app: FastifyInstance, options: {
  application: PhotoRoutes<{ ownerUserId: string; campaignId: string }>; worldApplication?: PhotoRoutes<{ ownerUserId: string; worldId: string }>; resolveOwner(): Promise<{ ownerUserId: string }>;
}) {
  registerPhotoRoutes(app, "/api/v1/campaigns/:campaignId/cast/:characterId", options.application, async (request) => {
    const { campaignId, characterId: id } = campaignParams.parse(request.params);
    return { scope: { ...await options.resolveOwner(), campaignId }, id };
  }, "expectedAssetId", (value) => ({ expectedAssetId: value || null }));
  if (options.worldApplication) registerPhotoRoutes(app, "/api/v1/worlds/:worldId/characters/:characterId", options.worldApplication, async (request) => {
    const { worldId, characterId: id } = worldParams.parse(request.params);
    return { scope: { ...await options.resolveOwner(), worldId }, id };
  }, "expectedRevision", (value) => ({ expectedRevision: Number(value) }));
}
