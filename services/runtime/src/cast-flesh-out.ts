import { z } from "zod";
import { answerIssues, fleshOutPathSchema, CAST_FLESH_OUT_SYSTEM_PROMPT_V2, castAuthoredPathSchema, joinCastFeatures, type AuxiliaryModelChoice, type CastDraftPreviewRequest, type CastDraftPreviewResponse, type CastScope, type FleshOutPreviewRequest, type FleshOutPreviewResponse, type FleshOutProposal } from "../../../packages/contracts/src/index.js";
import { CampaignCastError, type CampaignCastWritePort, type CastFleshOutContext } from "../../../packages/application/src/campaign-cast/ports.js";
import type { CastFleshOutJobPort, CastFleshOutWorkerApplication } from "../../../packages/application/src/campaign-cast/flesh-out.js";
import { logger } from "../../../packages/logger/src/index.js";
import { projectCastFictionText } from "../../../packages/domain/src/character-fiction-authority.js";
import { checkFleshOutProposal, fleshOutEligiblePaths, fleshOutMissingPaths, fleshOutProfile, profileValue } from "../../../packages/domain/src/cast-flesh-out.js";
import { extractJsonObject } from "../../../packages/story-engine/src/output.js";
import { estimateStoryTokens } from "../../../packages/story-engine/src/token-estimate.js";
import { prepareDirectAuthoringTextExecution, UnverifiedAuthoringModelError } from "./authoring-text-execution-preparation.js";
import { AuthoringResponseError, runAuthoringResponse } from "./authoring-response-adapter.js";
import { assertFitsAuxiliary, auxiliaryFallbackReason, runWithAuxiliary, UnusableAnswerError, type AuxiliaryTextSource } from "./auxiliary-text.js";
import type { ApiGenerationProviderCollaborators } from "./provider-application-composition.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";

/**
 * The response format is cast-draft-v1, which names a path, a value and the evidence. An empty evidence list marks an invented value.
 * Models without a forced response format name a part of the input, such as "latestScene", as evidence. That quotes nothing, so
 * it is left out and the value counts as invented. An ID that looks real and is not still drops the value later.
 */
const proposed = {
  value: z.union([z.string(), z.number().transform(String), z.array(z.string()).max(50).transform(joinCastFeatures)]).pipe(z.string().trim().min(1).max(20000)),
  evidenceIds: z.array(z.unknown()).max(40).nullish().transform((ids) => (ids ?? []).filter((id): id is string => z.uuid().safeParse(id).success))
};
const proposalSchema = z.object({ path: z.string().min(1).max(200), ...proposed }), keyedValueSchema = z.object(proposed);
const listSchema = z.object({ proposals: z.array(z.unknown()).max(30) });
/** The same answer with the path as the key. Models without a forced response format write it. */
const keyedSchema = z.record(z.string().min(1).max(200), z.unknown()).refine((value) => { const count = Object.keys(value).length; return count > 0 && count <= 30; });
type FleshOutAnswer = { proposals: z.infer<typeof proposalSchema>[] };

/**
 * Reads either layout. Every value is read by itself: one that cannot be used does not cost the others. An answer without any
 * usable value is refused, and its issues refer to the layout that was asked for.
 */
export function parseCastFleshOutAnswer(content: string): FleshOutAnswer {
  const answer = extractJsonObject(content), list = listSchema.safeParse(answer);
  if (!list.success) {
    const keyed = keyedSchema.safeParse(answer);
    const proposals = keyed.success ? Object.entries(keyed.data).flatMap(([path, item]) => { const read = keyedValueSchema.safeParse(item); return read.success ? [{ path, ...read.data }] : []; }) : [];
    if (proposals.length) return { proposals };
    throw list.error;
  }
  const read = list.data.proposals.map((item) => proposalSchema.safeParse(item)), proposals = read.flatMap((item) => item.success ? [item.data] : []);
  if (!proposals.length && read.length) throw new z.ZodError(read.flatMap((item, index) => item.error?.issues.map((issue) => ({ ...issue, path: ["proposals", index, ...issue.path] })) ?? []));
  return { proposals };
}
const worldSchema = z.object({ world: z.object({ premise: z.string().optional(), tone: z.string().optional(), genre: z.string().optional() }).loose().optional() }).loose();
/** A complete character is about 22 values. A smaller limit cut the answer of a model that also thinks. */
const MAX_OUTPUT_TOKENS = 8192;
/** How much of one recorded field, and of the longer texts, goes to the provider. */
const AUTHORED_LIMIT = 600, NOTES_LIMIT = 12_000;

class CastFleshOutClaimLostError extends Error {}
export type CastTextProviders = Pick<ApiGenerationProviderCollaborators, "resolveAuxiliaryText" | "authoringTextPlans">;
type SafeValue = string | string[];
const safeValue = (value: unknown, limit: number): SafeValue => Array.isArray(value)
  ? value.map((item) => projectCastFictionText(item, limit)).filter(Boolean).slice(0, 20) : projectCastFictionText(value, limit);

/**
 * What the longer texts about a character say beyond `authored`, which holds only the start of each field. An import often
 * keeps everything in the background, the notes or the older text.
 */
function fleshOutNotes(context: CastFleshOutContext, authored: Record<string, SafeValue>): string {
  const person = context.character, profile = fleshOutProfile(person, context.starting?.profile ?? null);
  const texts = [(person.profile as Record<string, string | undefined>)["story.background"] ?? profile?.story.background, profile?.unclassifiedNotes,
    context.starting?.legacyCharacterText ?? person.originProfile?.legacyCharacterText];
  const sent = Object.values(authored).flat(), notes: string[] = [];
  for (const paragraph of texts.flatMap((text) => (text ?? "").split(/\n+/u))) {
    const safe = projectCastFictionText(paragraph, NOTES_LIMIT);
    if (safe && ![...sent, ...notes].some((text) => text.includes(safe))) notes.push(safe);
  }
  return notes.join("\n").slice(0, NOTES_LIMIT);
}

type SceneInput = { world: { premise: string }; storyStyle: string; latestScene: string };
/** The world, the style and the scene, as both suggestion prompts send them. */
export function fleshOutWorld(context: Pick<CastFleshOutContext, "worldContent" | "storyStyle" | "latestScene">) {
  const world = worldSchema.parse(context.worldContent ?? {}).world ?? {};
  return { world: { premise: projectCastFictionText(world.premise, 8000), genre: projectCastFictionText(world.genre, 500), tone: projectCastFictionText(world.tone, 2000) },
    storyStyle: projectCastFictionText(context.storyStyle, 4000), latestScene: projectCastFictionText(context.latestScene, 6000) };
}
const cut = (text: string) => text.length > 400 ? text.slice(0, Math.floor(text.length / 2)) : "";
/** Cuts the scene first, then the style, then the premise, until the input fits. */
export function shrinkFleshOutScene(input: SceneInput, tooLarge: () => boolean): void {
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
    const value = safeValue((person.profile as Record<string, string>)[path] ?? profileValue(profile!, path), AUTHORED_LIMIT);
    const length = Array.isArray(value) ? value.join("").length : value.length;
    if (length && size + length <= 12_000) { authored[path] = value; size += length; }
  }
  const you = Object.fromEntries(Object.entries(context.you).map(([part, name]) => [part, projectCastFictionText(name, 200)]).filter(([, name]) => name));
  const input = { name: projectCastFictionText(person.name, 200), you, aliases: person.aliases.map((value) => projectCastFictionText(value, 200)).filter(Boolean), notes: fleshOutNotes(context, authored),
    current: Object.fromEntries(Object.entries(person.profile).map(([path, value]) => [path, projectCastFictionText(value, 2000)]).filter(([, value]) => value)), authored, eligiblePaths,
    evidence: context.evidence.map(({ evidenceId, quote }) => ({ evidenceId, quote })), direction: projectCastFictionText(direction, 2000), ...fleshOutWorld(context) };
  const tooLarge = () => estimateStoryTokens(CAST_FLESH_OUT_SYSTEM_PROMPT_V2 + JSON.stringify(input)) > available;
  shrinkFleshOutScene(input, tooLarge);
  while (input.notes && tooLarge()) input.notes = cut(input.notes);
  return input;
}

/**
 * Reads the answers to one manual request (ADR 0059). A first answer that leaves fields empty is refused once, so the provider
 * is asked for those fields. After that the answers count together, even if a field is still empty.
 */
export function completeFleshOutReader(context: CastFleshOutContext) {
  const eligiblePaths = fleshOutEligiblePaths(context.character, context.starting?.profile ?? null, context.observedPaths);
  let first: { answer: FleshOutAnswer; kept: FleshOutAnswer["proposals"]; missing: string[] } | undefined;
  return {
    /** A first answer in which only empty fields were wrong. */
    usable: () => first?.answer,
    /** What the second request asks for, or null when the first answer could not be read. */
    recovery: () => first ? { missingPaths: first.missing, accepted: Object.fromEntries(first.kept.map(({ path, value }) => [path, value])) } : null,
    read(answer: FleshOutAnswer): FleshOutAnswer {
      if (first) {
        // A value that was kept stays, and a dropped one gives way to the new value for its field.
        const { missing, kept } = first, added = answer.proposals.filter(({ path }) => missing.includes(path)), paths = [...kept, ...added].map(({ path }) => path);
        return { proposals: [...kept, ...added, ...first.answer.proposals.filter(({ path }) => !paths.includes(path))] };
      }
      const valid = readCastFleshOutOutput(context, answer).proposals.map(({ path }) => path), missing = fleshOutMissingPaths(eligiblePaths, valid);
      if (!missing.length) return answer;
      first = { answer, missing, kept: answer.proposals.filter(({ path }, index) => (valid as string[]).includes(path) && answer.proposals.findIndex((item) => item.path === path) === index) };
      throw new z.ZodError(missing.map((path) => ({ code: "custom", path: ["proposals", path], message: "The answer left this field empty." })));
    }
  };
}

/** Turns provider output into checked proposals. The server sets every tag. */
export function readCastFleshOutOutput(context: CastFleshOutContext, output: FleshOutAnswer): Pick<FleshOutPreviewResponse, "proposals" | "omitted"> {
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
 * One Flesh out request, and one more when the answer cannot be read or leaves fields empty. `single` is an automatic run: its scope id allows one dispatched request for ever, and neither a repair
 * nor a transport retry follows. The Auxiliary model does it when there is one. The story model takes over what does not fit or fails there, but an automatic run only while nothing was sent.
 */
export async function requestCastFleshOut(input: FleshOutRequest) {
  const { scope, context, providers, single } = input;
  const resolved = await providers.resolveAuxiliaryText({ ownerUserId: scope.ownerUserId, campaignId: scope.campaignId, storyProviderProfileId: context.textProviderProfileId,
    ...(single?.auxiliaryModelChoice ? { queuedChoice: single.auxiliaryModelChoice } : {}) });
  let sending = false;
  return runWithAuxiliary({ resolved, context: { task: "cast_flesh_out", campaignId: scope.campaignId, ...(single ? { jobId: single.scopeId } : {}) },
    run: (execution, source) => runCastFleshOut({ ...input, ...(single ? { single: { ...single, beforeDispatch: (provider) => { sending = true; return single.beforeDispatch(provider); } } } : {}) }, execution, source),
    fatal: () => sending, unconfigured: () => new CampaignCastError("cast_discovery_unavailable") });
}

type FleshOutRequest = { scope: CastScope; context: CastFleshOutContext; direction?: string | undefined; providers: CastTextProviders;
  /** The older route shows story values only, so asking again for the other fields would be of no use. */ storyOnly?: boolean;
  single?: { scopeId: string; auxiliaryModelChoice?: AuxiliaryModelChoice | null; beforeDispatch(provider: { providerProfileId: string; model: string }): Promise<void> } };

async function runCastFleshOut(input: FleshOutRequest, provider: RuntimeTextExecution, source: AuxiliaryTextSource): Promise<FleshOutAnswer> {
  const { scope, context, providers, single } = input;
  const prepared = await prepareDirectAuthoringTextExecution({ ownerUserId: scope.ownerUserId, execution: provider, ...(providers.authoringTextPlans ? { options: providers.authoringTextPlans } : {}),
    operationPrompts: { castDraft: CAST_FLESH_OUT_SYSTEM_PROMPT_V2, castDraftRepair: CAST_FLESH_OUT_SYSTEM_PROMPT_V2 },
    campaign: { campaignId: scope.campaignId, operation: "cast_flesh_out" }, ...(single ? { singleDispatchScopeId: single.scopeId } : {}) });
  if (source !== "story") assertFitsAuxiliary(provider, { systemPrompt: CAST_FLESH_OUT_SYSTEM_PROMPT_V2, input: JSON.stringify(buildCastFleshOutInput(context, input.direction)), maxOutputTokens: MAX_OUTPUT_TOKENS }, prepared !== null);
  const available = Number.isFinite(provider.contextWindowTokens) ? Math.max(0, Math.floor(provider.contextWindowTokens * 0.9) - Math.min(provider.maxOutputTokens, MAX_OUTPUT_TOKENS)) : Number.POSITIVE_INFINITY;
  const wire = { systemPrompt: CAST_FLESH_OUT_SYSTEM_PROMPT_V2, input: JSON.stringify(buildCastFleshOutInput(context, input.direction, available)), responseFormatFallback: "forbid" as const, maxOutputTokens: MAX_OUTPUT_TOKENS };
  if (single) {
    await single.beforeDispatch({ providerProfileId: provider.id, model: provider.model });
    const { content } = prepared ? await prepared.execute({ operation: "castDraft", request: wire }) : await provider.execute(wire);
    try { return parseCastFleshOutAnswer(content); } catch (error) { throw new UnusableAnswerError(error instanceof z.ZodError ? answerIssues(error) : ["not_json"]); }
  }
  const reader = input.storyOnly ? { usable: () => undefined, recovery: () => null, read: (answer: FleshOutAnswer) => answer } : completeFleshOutReader(context);
  const answer = await runAuthoringResponse({ stage: "character", request: (attempt) => {
    const request = { ...wire, ...(attempt.repair ? { recoveryInput: JSON.stringify(reader.recovery() ?? { issues: attempt.issues }) } : {}) };
    return prepared ? prepared.execute({ operation: attempt.repair ? "castDraftRepair" : "castDraft", request }) : provider.execute(request);
  }, parse: (content) => reader.read(parseCastFleshOutAnswer(content)), usable: reader.usable, delay: async () => {}, transportRetryOwner: prepared ? "prepared_executor" : "outer" });
  // The story model's answer is the last one, so the page shows what it left out. An Auxiliary answer that offers nothing can still be replaced.
  if (source !== "story" && !input.storyOnly && !readCastFleshOutOutput(context, answer).proposals.length) throw new UnusableAnswerError(["no_usable_value"]);
  return answer;
}

/** The profile of the story model requires a verified schema, and the model has none for this task. The player can change that. */
class CastModelUnverifiedError extends CampaignCastError {
  override readonly explanation: string;
  constructor({ message }: UnverifiedAuthoringModelError) { super("cast_model_unverified"); this.explanation = message; }
}

/** What the page gets when both models failed. The log has the reason and the rules an answer broke, never its text. */
export function castSuggestionFailure(error: unknown, event: string, campaignId: string): CampaignCastError {
  if (error instanceof CampaignCastError) return error;
  logger.warn({ event, campaignId, ...(error instanceof AuthoringResponseError
    ? { diagnostic: error.authoringFailure.code, issues: error.authoringFailure.issues.map(({ path, code }) => `${code} ${path}`) } : { diagnostic: auxiliaryFallbackReason(error) }) });
  return error instanceof UnverifiedAuthoringModelError ? new CastModelUnverifiedError(error) : new CampaignCastError("cast_discovery_unavailable");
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
      const output = await requestCastFleshOut({ scope, context, direction, providers, storyOnly });
      // Nothing holds the campaign during the call, so a preview of an older character is refused here.
      const latest = await repository.draftPreviewContext(scope, id, expected).catch((error: unknown) => {
        throw error instanceof CampaignCastError && error.code === "cast_revision_conflict" ? new CampaignCastError("cast_draft_evidence_changed") : error;
      });
      if (JSON.stringify([latest.evidence, latest.observedPaths, latest.starting]) !== JSON.stringify([context.evidence, context.observedPaths, context.starting])) throw new CampaignCastError("cast_draft_evidence_changed");
      return { context, ...readCastFleshOutOutput(context, output) };
    } catch (error) {
      throw castSuggestionFailure(error, "cast_flesh_out_preview_failed", scope.campaignId);
    }
  }
  return {
    async preview(scope: CastScope, id: string, { direction, ...expected }: FleshOutPreviewRequest): Promise<FleshOutPreviewResponse> {
      const { context, proposals, omitted } = await propose(scope, id, expected, direction, false);
      // The page names the fields that stay empty, so a value that came back and was refused is not simply gone.
      const missing = fleshOutMissingPaths(fleshOutEligiblePaths(context.character, context.starting?.profile ?? null, context.observedPaths), proposals.map(({ path }) => path));
      const refused = omitted.filter(({ path }) => !proposals.some((item) => item.path === path)), named = new Set(refused.map(({ path }) => path));
      const left = [...refused, ...missing.filter((path) => !named.has(path)).map((path) => ({ path, reason: "not_proposed" }))].slice(0, 30);
      if (left.length) logger.info({ event: "cast_flesh_out_incomplete", campaignId: scope.campaignId, offered: proposals.length, omitted: left.map(({ path, reason }) => `${fleshOutPathSchema.safeParse(path).success ? path : "other"} ${reason}`) });
      return { boundary: context.boundary, castRevision: context.castRevision, characterRevision: context.character.revision, profileRevision: context.starting?.revision ?? null, proposals, omitted: left };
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
    let dispatched = false, output: FleshOutAnswer;
    try {
      output = await requestCastFleshOut({ scope: claim.scope, context: claim.context, providers, single: { scopeId: claim.id, auxiliaryModelChoice: claim.auxiliaryModelChoice, async beforeDispatch(execution) {
        if (!await jobs.markDispatched(claim, execution)) throw new CastFleshOutClaimLostError();
        dispatched = true;
      } } });
    } catch (error) {
      if (error instanceof CastFleshOutClaimLostError) return true;
      const diagnostic = !dispatched ? "provider_unavailable" : error instanceof UnusableAnswerError ? "invalid_output" : "provider_failed";
      logger.warn({ event: "cast_flesh_out_failed", workerId, jobId: claim.id, campaignId: claim.scope.campaignId, diagnostic,
        ...(error instanceof UnusableAnswerError ? { issues: error.issues } : error instanceof UnverifiedAuthoringModelError ? { reason: "schema_not_verified" } : {}) });
      await jobs.fail(claim, diagnostic);
      return true;
    } finally { clearInterval(heartbeat); }
    await jobs.complete(claim, readCastFleshOutOutput(claim.context, output).proposals);
    return true;
  } };
}
