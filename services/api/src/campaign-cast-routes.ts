import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { CampaignCastError, type CampaignCastApplication } from "../../../packages/application/src/campaign-cast/index.js";
import { castPhotoErrorMessages } from "../../../packages/contracts/src/campaign-cast-photos.js";
import { registerCampaignCastScanRoutes } from "./campaign-cast-scan-routes.js";

/** Every cast route answers a refused request in the same way. An unknown error goes on to the server's own handler. */
export function sendCastError(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  if (error instanceof z.ZodError) return reply.code(422).send({ code: "cast_invalid_request",
    error: "CastValidationError", message: "Check the character fields and request limits.", correlationId: request.id, details: { fields: error.issues.map(issue => ({ path: issue.path.join("."), code: issue.code })) } });
  if (!(error instanceof CampaignCastError)) throw error;
  const status = ["cast_not_found", "cast_world_character_unavailable", "cast_photo_not_found", "cast_photo_character_unsaved"].includes(error.code) ? 404 : ["cast_lifecycle_disabled", "cast_presets_disabled", "cast_editing_disabled", "cast_discovery_disabled", "cast_discovery_admission_required", "cast_discovery_unavailable", "cast_model_unverified", "cast_photo_storage_failed"].includes(error.code) ? 503
    : ["cast_merge_invalid", "cast_invalid_request", "cast_starting_character_fixed", "cast_not_starting_character", "cast_invalid_field_class", "cast_not_seeded", "cast_fixed_field_override", "cast_non_character_known_name", "cast_photo_file_required", "cast_photo_type", "cast_photo_unreadable", "cast_photo_dimensions", "cast_photo_prompt_refused"].includes(error.code) ? 422
    : error.code === "cast_photo_too_large" ? 413 : 409;
  return reply.code(status).send({ code: error.code, error: "CampaignCastError", message: error.code in castPhotoErrorMessages ? castPhotoErrorMessages[error.code as keyof typeof castPhotoErrorMessages] : error.explanation ?? error.message,
    correlationId: request.id, details: { code: error.code, ...(error.fields.length ? { fields: error.fields } : {}) } });
}

export async function registerCampaignCastRoutes(app: FastifyInstance, options: {
  application: CampaignCastApplication; enabled: boolean; lifecycleEnabled?: boolean; presetsEnabled?: boolean; resolveOwner(): Promise<{ ownerUserId: string }>;
}) {
  await registerCampaignCastScanRoutes(app, { ...(options.application.scans ? { application: options.application.scans } : {}), resolveOwner: options.resolveOwner });
  const base = "/api/v1/campaigns/:campaignId/cast";
  const params = z.object({ campaignId: z.uuid(), characterId: z.uuid().optional(), candidateId: z.uuid().optional(), jobId: z.uuid().optional(), eventId: z.uuid().optional(), observationId: z.uuid().optional() });
  for (const [method, path] of [["GET", base], ["PUT", `${base}/:characterId/automation`], ["POST", `${base}/scene-suggestions`], ["POST", `${base}/scene-characters`], ["POST", `${base}/flesh-out/:jobId/resolve`], ["GET", `${base}/:characterId/merge-preview`], ["GET", `${base}/:characterId/unmerge-preview`],
    ["GET", `${base}/:characterId/promotion-preview`], ["POST", `${base}/:characterId/merge`], ["POST", `${base}/:characterId/unmerge`],
    ["POST", `${base}/:characterId/remove`], ["POST", `${base}/:characterId/restore`], ["POST", `${base}/:characterId/promote`], ["GET", `${base}/from-world`], ["GET", `${base}/from-world-preview`], ["POST", `${base}/from-world`], ["POST", `${base}/:characterId/authored-profile`], ["POST", `${base}/:characterId/draft-preview`], ["POST", `${base}/:characterId/flesh-out-preview`], ["POST", base], ["GET", `${base}/tracking-default`], ["POST", `${base}/tracking-default/check`], ["GET", `${base}/workspace-status`], ["GET", `${base}/point-of-view`], ["GET", `${base}/discovery`], ["POST", `${base}/discovery/dismiss-failed`], ["GET", `${base}/candidates`], ["GET", `${base}/review-decisions`], ["POST", `${base}/candidates/:candidateId/review-decisions`],
    ["POST", `${base}/characters/:characterId/observations/:observationId/decision-preview`], ["POST", `${base}/characters/:characterId/observations/:observationId/decision`], ["POST", `${base}/:characterId/observations/:observationId/decision-preview`], ["POST", `${base}/:characterId/observations/:observationId/decision`], ["POST", `${base}/:characterId/attachments/:eventId/detach`], ["POST", `${base}/:characterId/forget-alias`], ["PUT", `${base}/:characterId/starting-profile`], ["GET", `${base}/matches`], ["GET", `${base}/non-character-rules`], ["POST", `${base}/non-character-rules`], ["POST", `${base}/non-character-rules/remove`], ["POST", `${base}/discovery/:jobId/retry`], ["POST", `${base}/candidates/:candidateId/details/resolve`], ["POST", `${base}/candidates/:candidateId/resolve`], ["GET", `${base}/:characterId`], ["PATCH", `${base}/:characterId`]] as const) {
    app.route({ method, url: path, bodyLimit: path.endsWith("/authored-profile") ? 16 * 1024 * 1024
      : method === "PATCH" || method === "PUT" ? 4 * 1024 * 1024 : method === "POST" && path === base ? 320 * 1024 : 64 * 1024, handler: async (request, reply) => {
      try {
        const ids = params.parse(request.params);
        const scope = { ...await options.resolveOwner(), campaignId: ids.campaignId };
        const capabilities = { castEditing: options.enabled, castReviewDecisions: options.enabled, castObservationDecisions: options.enabled, castReviewDecisionReadVersion: 1, ...(options.lifecycleEnabled !== undefined ? { castLifecycle: options.enabled && options.lifecycleEnabled } : {}), ...(options.enabled && options.presetsEnabled ? { castPresets: true } : {}) };
        const operation = path.slice(path.lastIndexOf("/") + 1);
        if (ids.characterId && ["merge-preview", "unmerge-preview", "promotion-preview", "merge", "unmerge", "remove", "restore", "promote"].includes(operation)) {
          if (!options.enabled || !options.lifecycleEnabled) throw new CampaignCastError("cast_lifecycle_disabled");
          if (operation === "merge-preview") return await options.application.mergePreview(scope, ids.characterId, z.object({ sourceCharacterId: z.uuid() }).strict().parse(request.query).sourceCharacterId);
          if (operation === "unmerge-preview") return await options.application.unmergePreview(scope, ids.characterId, z.object({ mergeEventId: z.uuid() }).strict().parse(request.query).mergeEventId);
          if (operation === "promotion-preview") return await options.application.promotionPreview(scope, ids.characterId, z.object({ worldId: z.uuid() }).strict().parse(request.query).worldId);
          if (operation === "remove" || operation === "restore") return await options.application.changeRemoval(scope, ids.characterId, operation, request.body);
          if (operation === "merge") return await options.application.merge(scope, ids.characterId, request.body as never);
          if (operation === "unmerge") return await options.application.unmerge(scope, ids.characterId, request.body as never);
          return await options.application.promote(scope, ids.characterId, request.body as never);
        }
        if (method === "GET" && path === `${base}/from-world`) return await options.application.worldChoices(scope);
        if (path === `${base}/point-of-view`) return await options.application.pointOfViewSelection(scope);
        if (path === `${base}/workspace-status`) {
          const status = await options.application.workspaceStatus(scope);
          return { ...status, capabilities: { ...status.capabilities, reviewDecisions: options.enabled, observationDecisions: options.enabled, reviewDecisionReadVersion: 1 } };
        }
        if (path === `${base}/review-decisions`) {
          const query = z.object({ view: z.literal("dismissed"), cursor: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(50).optional() }).strict().parse(request.query);
          return await options.application.dismissedReview(scope, { ...(query.cursor ? { cursor: query.cursor } : {}), ...(query.limit !== undefined ? { limit: query.limit } : {}) });
        }
        if (path === `${base}/matches`) return await options.application.matches(scope, request.query as never);
        if (path === `${base}/non-character-rules` && method === "GET") return await options.application.nonCharacterRules(scope);
        if (path === `${base}/discovery`) return await options.application.discoveryStatus(scope);
        if (path === `${base}/tracking-default`) return await options.application.trackingDefault(scope);
        if (path === `${base}/candidates`) return await options.application.candidates(scope, request.query as never);
        if (path === `${base}/from-world-preview`) return await options.application.fromWorldPreview(scope, request.query as never);
        if (method === "GET" && ids.characterId) {
          const detail = await options.application.detail(scope, ids.characterId), fleshOut = options.enabled ? await options.application.fleshOutReview(scope, ids.characterId) : null;
          return { ...detail, ...(fleshOut ? { fleshOut } : {}), capabilities };
        }
        if (method === "GET") return { ...await options.application.list(scope, request.query as never), capabilities };
        // The Starting Character's profile can be saved with cast editing off; the repository refuses the rest of that request.
        if (path.endsWith("/starting-profile")) return await options.application.editStartingProfile(scope, ids.characterId!, request.body as never);
        if (!options.enabled) throw new CampaignCastError("cast_editing_disabled");
        if (path === `${base}/tracking-default/check`) {
          z.object({}).strict().parse(request.body ?? {});
          return await options.application.trackingDefault(scope, "recheck");
        }
        if (path === `${base}/discovery/dismiss-failed`) return await options.application.dismissFailedDiscovery(scope);
        if (path === `${base}/non-character-rules`) return await options.application.addNonCharacterRule(scope, request.body as never);
        if (path === `${base}/non-character-rules/remove`) return await options.application.removeNonCharacterRule(scope, request.body as never);
        if (ids.observationId) return path.endsWith("/decision-preview")
          ? await options.application.previewObservationDecision(scope, ids.characterId!, ids.observationId, request.body as never)
          : await options.application.applyObservationDecision(scope, ids.characterId!, ids.observationId, request.body as never);
        if (path === `${base}/from-world`) {
          const result = await options.application.fromWorld(scope, request.body as never);
          return reply.code((request.body as { targetCastCharacterId?: string }).targetCastCharacterId ? 200 : 201).send(result);
        }
        if (path.endsWith("/authored-profile")) return await options.application.editAuthoredProfile(scope, ids.characterId!, request.body as never);
        if (path.endsWith("/automation")) return await options.application.setAutomation(scope, ids.characterId!, request.body);
        if (path === `${base}/flesh-out/:jobId/resolve`) return await options.application.resolveFleshOut(scope, ids.jobId!, request.body);
        if (path === `${base}/scene-suggestions`) return await options.application.sceneSuggestions(scope, request.body);
        if (path === `${base}/scene-characters`) return reply.code(201).send(await options.application.createSceneCharacter(scope, request.body));
        if (path.endsWith("/flesh-out-preview")) return await options.application.fleshOutPreview(scope, ids.characterId!, request.body);
        if (path.endsWith("/draft-preview")) return await options.application.draftPreview(scope, ids.characterId!, request.body as never);
        if (path.endsWith("/forget-alias")) return await options.application.forgetAlias(scope, ids.characterId!, request.body as never);
        if (ids.eventId) return await options.application.detachAttachment(scope, ids.characterId!, ids.eventId, request.body as never);
        if (ids.jobId) return await options.application.retryDiscovery(scope, ids.jobId, request.body as never);
        if (path === `${base}/candidates/:candidateId/details/resolve`) return await options.application.resolveDetail(scope, ids.candidateId!, request.body as never);
        if (path === `${base}/candidates/:candidateId/review-decisions`) return await options.application.reviewDecision(scope, ids.candidateId!, request.body as never);
        if (ids.candidateId) return await options.application.resolveCandidate(scope, ids.candidateId, request.body as never);
        if (method === "POST") return reply.code(201).send(await options.application.create(scope, request.body as never));
        return await options.application.edit(scope, ids.characterId!, request.body as never);
      } catch (error) {
        return sendCastError(error, request, reply);
      }
    } });
  }
}
