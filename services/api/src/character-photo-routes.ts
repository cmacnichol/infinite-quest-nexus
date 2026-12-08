import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { CampaignCastError } from "../../../packages/application/src/campaign-cast/index.js";
import { CAST_PHOTO_MAXIMUM_BYTES } from "../../../packages/contracts/src/campaign-cast-photos.js";
import type { CharacterPhotoApplication } from "../../runtime/src/character-photo-composition.js";
import { sendCastError } from "./campaign-cast-routes.js";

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

/** Reference photos of campaign characters. A link is not part of the cast journal, so these routes need no cast revision. */
export async function registerCharacterPhotoRoutes(app: FastifyInstance, options: {
  application: CharacterPhotoApplication; resolveOwner(): Promise<{ ownerUserId: string }>;
}) {
  const base = "/api/v1/campaigns/:campaignId/cast/:characterId";
  const handle = (work: (scope: { ownerUserId: string; campaignId: string }, characterId: string, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const { campaignId, characterId } = campaignParams.parse(request.params);
        return await work({ ...await options.resolveOwner(), campaignId }, characterId, request, reply);
      } catch (error) { return sendCastError(error, request, reply); }
    };
  app.get(`${base}/photos`, handle((scope, id) => options.application.history(scope, id)));
  app.put(`${base}/photo`, { bodyLimit: 16 * 1024 }, handle((scope, id, request) => options.application.choose(scope, id, request.body)));
  app.post(`${base}/photo/upload`, { bodyLimit: CAST_PHOTO_MAXIMUM_BYTES + 64 * 1024 }, handle(async (scope, id, request, reply) => {
    await options.application.admitUpload(scope, id);
    const { bytes, value } = await receivePhotoUpload(request, "expectedAssetId");
    return reply.code(201).send(await options.application.upload(scope, id, bytes, { expectedAssetId: value || null }));
  }));
  app.post(`${base}/photo/generate`, { bodyLimit: 16 * 1024 }, handle(async (scope, id, request, reply) => reply.code(202).send(await options.application.generate(scope, id, request.body))));
  app.delete(`${base}/photo`, { bodyLimit: 16 * 1024 }, handle((scope, id, request) => options.application.remove(scope, id, request.body)));
}
