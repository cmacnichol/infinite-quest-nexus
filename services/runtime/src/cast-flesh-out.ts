import { z } from "zod";
import { answerIssues, CAST_FLESH_OUT_SYSTEM_PROMPT_V1, castAuthoredPathSchema, type CastDraftPreviewRequest, type CastDraftPreviewResponse, type CastScope, type FleshOutPreviewRequest, type FleshOutPreviewResponse, type FleshOutProposal } from "../../../packages/contracts/src/index.js";
import { CampaignCastError, type CampaignCastWritePort, type CastFleshOutContext } from "../../../packages/application/src/campaign-cast/ports.js";
import type { CastFleshOutJobPort, CastFleshOutWorkerApplication } from "../../../packages/application/src/campaign-cast/flesh-out.js";
import { logger } from "../../../packages/logger/src/index.js";
import { projectCastFictionText } from "../../../packages/domain/src/character-fiction-authority.js";
import { checkFleshOutProposal, fleshOutEligiblePaths, fleshOutProfile, profileValue } from "../../../packages/domain/src/cast-flesh-out.js";
import { extractJsonObject } from "../../../packages/story-engine/src/output.js";
import { estimateStoryTokens } from "../../../packages/story-engine/src/token-estimate.js";
import { prepareDirectAuthoringTextExecution } from "./authoring-text-execution-preparation.js";
import { runAuthoringResponse } from "./authoring-response-adapter.js";
import type { ApiGenerationProviderCollaborators } from "./provider-application-composition.js";

/** The response format is cast-draft-v1, which names a path, a value and the evidence. An empty evidence list marks an invented value. */
const proposed = { value: z.string().min(1).max(20000), evidenceIds: z.array(z.uuid()).max(40) };
const outputSchema = z.object({ proposals: z.array(z.object({ path: z.string().min(1).max(200), ...proposed }).strict()).max(30) }).strict();
/** The same answer with the path as the key. Models without a forced response format write it, and leave out an empty evidence list. */
const keyedOutputSchema = z.record(z.string().min(1).max(200), z.object({ ...proposed, evidenceIds: proposed.evidenceIds.default([]) }).strict())
  .refine((value) => { const count = Object.keys(value).length; return count > 0 && count <= 30; });

/** Reads either layout. The issues of an answer in neither layout refer to the one that was asked for. */
export function parseCastFleshOutAnswer(content: string): z.infer<typeof outputSchema> {
  const answer = extractJsonObject(content), keyed = keyedOutputSchema.safeParse(answer);
  return keyed.success ? { proposals: Object.entries(keyed.data).map(([path, value]) => ({ path, ...value })) } : outputSchema.parse(answer);
}
const worldSchema = z.object({ world: z.object({ premise: z.string().optional(), tone: z.string().optional(), genre: z.string().optional() }).loose().optional() }).loose();
const MAX_OUTPUT_TOKENS = 4096;

class CastFleshOutOutputError extends Error {
  constructor(readonly issues: readonly string[]) { super("The answer could not be used."); }
}
class CastFleshOutClaimLostError extends Error {}
export type CastTextProviders = Pick<ApiGenerationProviderCollaborators, "execution" | "authoringTextPlans"> & { resolution: Pick<ApiGenerationProviderCollaborators["resolution"], "resolveDirect"> };
type SafeValue = string | string[];
const safeValue = (value: unknown, limit: number): SafeValue => Array.isArray(value)
  ? value.map((item) => projectCastFictionText(item, limit)).filter(Boolean).slice(0, 20) : projectCastFictionText(value, limit);

type SceneInput = { world: { premise: string }; storyStyle: string; latestScene: string };
/** The world, the style and the scene, as both suggestion prompts send them. */
export function fleshOutWorld(context: Pick<CastFleshOutContext, "worldContent" | "storyStyle" | "latestScene">) {
  const world = worldSchema.parse(context.worldContent ?? {}).world ?? {};
  return { world: { premise: projectCastFictionText(world.premise, 8000), genre: projectCastFictionText(world.genre, 500), tone: projectCastFictionText(world.tone, 2000) },
    storyStyle: projectCastFictionText(context.storyStyle, 4000), latestScene: projectCastFictionText(context.latestScene, 6000) };
}
/** Cuts the scene first, then the style, then the premise, until the input fits. */
export function shrinkFleshOutScene(input: SceneInput, tooLarge: () => boolean): void {
  const cut = (text: string) => text.length > 400 ? text.slice(0, Math.floor(text.length / 2)) : "";
  while (input.latestScene && tooLarge()) input.latestScene = cut(input.latestScene);
  while (input.storyStyle && tooLarge()) input.storyStyle = cut(input.storyStyle);
  while (input.world.premise && tooLarge()) input.world.premise = cut(input.world.premise);
}

/** Everything the provider sees. Only named fiction fields go in, so stats, triggers and trackers cannot. The scene is cut first. */
export function buildCastFleshOutInput(context: CastFleshOutContext, direction = "", available = Number.POSITIVE_INFINITY) {
  const person = context.character, profile = fleshOutProfile(person, context.starting?.profile ?? null);
  const eligiblePaths = fleshOutEligiblePaths(person, context.starting?.profile ?? null, context.observedPaths);
  const authored: Record<string, SafeValue> = {};
  let size = 0;
  for (const path of profile ? castAuthoredPathSchema.options : []) {
    const value = safeValue((person.profile as Record<string, string>)[path] ?? profileValue(profile!, path), 600);
    const length = Array.isArray(value) ? value.join("").length : value.length;
    if (length && size + length <= 12_000) { authored[path] = value; size += length; }
  }
  const input = { name: projectCastFictionText(person.name, 200), aliases: person.aliases.map((value) => projectCastFictionText(value, 200)).filter(Boolean),
    current: Object.fromEntries(Object.entries(person.profile).map(([path, value]) => [path, projectCastFictionText(value, 2000)]).filter(([, value]) => value)), authored, eligiblePaths,
    evidence: context.evidence.map(({ evidenceId, quote }) => ({ evidenceId, quote })), direction: projectCastFictionText(direction, 2000), ...fleshOutWorld(context) };
  shrinkFleshOutScene(input, () => estimateStoryTokens(CAST_FLESH_OUT_SYSTEM_PROMPT_V1 + JSON.stringify(input)) > available);
  return input;
}

/** Turns provider output into checked proposals. The server sets every tag. */
export function readCastFleshOutOutput(context: CastFleshOutContext, output: z.infer<typeof outputSchema>): Pick<FleshOutPreviewResponse, "proposals" | "omitted"> {
  const person = context.character, starting = context.starting?.profile ?? null, profile = fleshOutProfile(person, starting);
  const eligiblePaths = fleshOutEligiblePaths(person, starting, context.observedPaths);
  const pronouns = person.profile["identity.pronouns"]?.trim() || (profile ? profileValue(profile, "identity.pronouns") as string | undefined : undefined);
  const proposals: FleshOutProposal[] = [], omitted: FleshOutPreviewResponse["omitted"] = [], seen = new Set<string>();
  for (const item of output.proposals) {
    const evidence = [...new Set(item.evidenceIds)].map((id) => context.evidence.find((entry) => entry.evidenceId === id));
    const checked = seen.has(item.path) ? { ok: false as const, reason: "unavailable" } : checkFleshOutProposal({ path: item.path, value: item.value, eligiblePaths, hasProfile: profile !== null,
      names: [person.name, ...person.aliases], pronouns, evidence });
    seen.add(item.path);
    if (!checked.ok) omitted.push({ path: item.path, reason: checked.reason });
    else proposals.push({ path: item.path as FleshOutProposal["path"], value: checked.value, tag: checked.tag, evidence: evidence.filter((entry) => entry !== undefined) });
  }
  return { proposals, omitted };
}

/**
 * One Flesh out call. `single` is an automatic run: its scope id allows one dispatched request for ever, and neither a repair
 * nor a transport retry follows.
 */
export async function requestCastFleshOut(input: { scope: CastScope; context: CastFleshOutContext; direction?: string | undefined; providers: CastTextProviders;
  single?: { scopeId: string; beforeDispatch(provider: { providerProfileId: string; model: string }): Promise<void> } }) {
  const { scope, context, providers, single } = input;
  const resolution = await providers.resolution.resolveDirect({ ownerUserId: scope.ownerUserId, providerRole: "text", ...(context.textProviderProfileId ? { selectedProviderProfileId: context.textProviderProfileId } : {}) });
  if (resolution.status !== "resolved") throw new CampaignCastError("cast_discovery_unavailable");
  const provider = await providers.execution.text({ ownerUserId: scope.ownerUserId }, resolution.providerProfileId, "text", resolution.model);
  const prepared = await prepareDirectAuthoringTextExecution({ ownerUserId: scope.ownerUserId, execution: provider, ...(providers.authoringTextPlans ? { options: providers.authoringTextPlans } : {}),
    operationPrompts: { castDraft: CAST_FLESH_OUT_SYSTEM_PROMPT_V1, castDraftRepair: CAST_FLESH_OUT_SYSTEM_PROMPT_V1 },
    campaign: { campaignId: scope.campaignId, operation: "cast_flesh_out" }, ...(single ? { singleDispatchScopeId: single.scopeId } : {}) });
  const available = Number.isFinite(provider.contextWindowTokens) ? Math.max(0, Math.floor(provider.contextWindowTokens * 0.9) - Math.min(provider.maxOutputTokens, MAX_OUTPUT_TOKENS)) : Number.POSITIVE_INFINITY;
  const wire = { systemPrompt: CAST_FLESH_OUT_SYSTEM_PROMPT_V1, input: JSON.stringify(buildCastFleshOutInput(context, input.direction, available)), responseFormatFallback: "forbid" as const, maxOutputTokens: MAX_OUTPUT_TOKENS };
  if (single) {
    await single.beforeDispatch({ providerProfileId: resolution.providerProfileId, model: resolution.model });
    const { content } = prepared ? await prepared.execute({ operation: "castDraft", request: wire }) : await provider.execute(wire);
    try { return parseCastFleshOutAnswer(content); } catch (error) { throw new CastFleshOutOutputError(error instanceof z.ZodError ? answerIssues(error) : ["not_json"]); }
  }
  return runAuthoringResponse({ stage: "character", request: (attempt) => {
    const request = { ...wire, ...(attempt.repair ? { recoveryInput: JSON.stringify({ issues: attempt.issues }) } : {}) };
    return prepared ? prepared.execute({ operation: attempt.repair ? "castDraftRepair" : "castDraft", request }) : provider.execute(request);
  }, parse: parseCastFleshOutAnswer, delay: async () => {}, transportRetryOwner: prepared ? "prepared_executor" : "outer" });
}

/** The manual action. It writes nothing: the player saves the proposals they choose through the ordinary edit routes. */
export function createCastFleshOut(repository: CampaignCastWritePort, providers?: CastTextProviders) {
  async function propose(scope: CastScope, id: string, expected: Parameters<NonNullable<CampaignCastWritePort["draftPreviewContext"]>>[2], direction: string | undefined, storyOnly: boolean) {
    if (!repository.draftPreviewContext) throw new CampaignCastError("cast_discovery_unavailable");
    const context = await repository.draftPreviewContext(scope, id, expected);
    if (storyOnly && context.starting) throw new CampaignCastError("cast_starting_character_fixed");
    const none = { context, proposals: [], omitted: [] };
    if (storyOnly && !context.evidence.length || !fleshOutEligiblePaths(context.character, context.starting?.profile ?? null, context.observedPaths).length) return none;
    if (!providers) throw new CampaignCastError("cast_discovery_unavailable");
    try {
      const output = await requestCastFleshOut({ scope, context, direction, providers });
      // Nothing holds the campaign during the call, so a preview of an older character is refused here.
      const latest = await repository.draftPreviewContext(scope, id, expected).catch((error: unknown) => {
        throw error instanceof CampaignCastError && error.code === "cast_revision_conflict" ? new CampaignCastError("cast_draft_evidence_changed") : error;
      });
      if (JSON.stringify([latest.evidence, latest.observedPaths, latest.starting]) !== JSON.stringify([context.evidence, context.observedPaths, context.starting])) throw new CampaignCastError("cast_draft_evidence_changed");
      return { context, ...readCastFleshOutOutput(context, output) };
    } catch (error) {
      if (error instanceof CampaignCastError) throw error;
      throw new CampaignCastError("cast_discovery_unavailable");
    }
  }
  return {
    async preview(scope: CastScope, id: string, { direction, ...expected }: FleshOutPreviewRequest): Promise<FleshOutPreviewResponse> {
      const { context, proposals, omitted } = await propose(scope, id, expected, direction, false);
      return { boundary: context.boundary, castRevision: context.castRevision, characterRevision: context.character.revision, profileRevision: context.starting?.revision ?? null, proposals, omitted };
    },
    /** The route of Draft from story, kept for one release. An older client gets the story values in the shape it knows. */
    async draftPreview(scope: CastScope, id: string, { direction, ...expected }: CastDraftPreviewRequest): Promise<CastDraftPreviewResponse> {
      const { context, proposals, omitted } = await propose(scope, id, expected, direction, true);
      return { boundary: context.boundary, characterRevision: context.character.revision, evidence: context.evidence, omitted,
        proposals: proposals.flatMap(({ path, value, tag, evidence }) => tag === "story" && typeof value === "string"
          ? [{ path, value, evidenceIds: evidence.map((item) => item.evidenceId), draftEvidenceFence: { path, value, evidence } }] : []) };
    }
  };
}

/** The automatic action. It makes one request for each job and stores what to review. It never edits the character. */
export function createCastFleshOutWorker(jobs: CastFleshOutJobPort, providers: CastTextProviders): CastFleshOutWorkerApplication {
  return { async runNext(workerId) {
    const claim = await jobs.claim(workerId);
    if (!claim) return false;
    if ("cancelled" in claim) return true;
    const heartbeat = setInterval(() => { jobs.renew(claim).catch(() => { /* The lease runs out, and the next claim settles the job. */ }); }, 60_000);
    let dispatched = false, output: z.infer<typeof outputSchema>;
    try {
      output = await requestCastFleshOut({ scope: claim.scope, context: claim.context, providers, single: { scopeId: claim.id, async beforeDispatch(execution) {
        if (!await jobs.markDispatched(claim, execution)) throw new CastFleshOutClaimLostError();
        dispatched = true;
      } } });
    } catch (error) {
      if (error instanceof CastFleshOutClaimLostError) return true;
      const diagnostic = !dispatched ? "provider_unavailable" : error instanceof CastFleshOutOutputError ? "invalid_output" : "provider_failed";
      logger.warn({ event: "cast_flesh_out_failed", workerId, jobId: claim.id, campaignId: claim.scope.campaignId, diagnostic,
        ...(error instanceof CastFleshOutOutputError ? { issues: error.issues } : {}) });
      await jobs.fail(claim, diagnostic);
      return true;
    } finally { clearInterval(heartbeat); }
    await jobs.complete(claim, readCastFleshOutOutput(claim.context, output).proposals);
    return true;
  } };
}
