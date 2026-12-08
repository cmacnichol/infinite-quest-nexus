import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { CharacterPhotoApplication } from "../../runtime/src/character-photo-composition.js";
import { sendCastError } from "./campaign-cast-routes.js";

const campaignParams = z.object({ campaignId: z.uuid(), characterId: z.uuid() });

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
  app.delete(`${base}/photo`, { bodyLimit: 16 * 1024 }, handle((scope, id, request) => options.application.remove(scope, id, request.body)));
}
