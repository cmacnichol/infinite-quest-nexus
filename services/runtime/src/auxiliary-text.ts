import { z } from "zod";
import type { ProviderResolutionPort } from "../../../packages/application/src/providers/index.js";
import type { AuxiliaryModelChoice } from "../../../packages/contracts/src/index.js";
import { logger } from "../../../packages/logger/src/index.js";
import { ContextBudgetError } from "../../../packages/story-engine/src/context-budget.js";
import { estimatedInputSafetyAllowanceTokens } from "../../../packages/story-engine/src/provider-request.js";
import { PreparedRouteTerminalError } from "../../../packages/story-engine/src/preset-route-execution.js";
import { estimateStoryTokens } from "../../../packages/story-engine/src/token-estimate.js";
import { AuthoringResponseError, preparedRouteFailure } from "./authoring-response-adapter.js";
import { UnverifiedAuthoringModelError } from "./authoring-text-execution-preparation.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";
import { RuntimeSourceAuthoringBudgetError } from "./source-authoring-budget.js";

export type AuxiliaryTextSource = "campaign_auxiliary" | "default_auxiliary" | "story";
type AuxiliaryModelSource = Exclude<AuxiliaryTextSource, "story">;
export type AuxiliaryFallbackReason = "too_large" | "schema_not_verified" | "provider_failed" | "invalid_output";

export type ResolvedAuxiliaryText = Readonly<{
  /** Null: no Auxiliary model is set, it cannot be used now, or the campaign chose its story model. The story model does the work. */
  auxiliary: Readonly<{ source: AuxiliaryModelSource; execution: RuntimeTextExecution }> | null;
  /** The campaign's text profile, else the owner's default one. Looked up only when it is needed. Null: there is none. */
  story(): Promise<RuntimeTextExecution | null>;
}>;
export type ResolveAuxiliaryText = (input: Readonly<{
  ownerUserId: string;
  /** Absent for work on a world, which has no campaign to choose for it. */
  campaignId?: string;
  /** For a queued job: the campaign's choice when it was queued. Without one the campaign's present choice counts. */
  queuedChoice?: AuxiliaryModelChoice | null;
  /** The campaign's own text profile, when it has one. */
  storyProviderProfileId?: string | null;
}>) => Promise<ResolvedAuxiliaryText>;

export type AuxiliaryTextPorts = Readonly<{
  /** Null: there is no such campaign. */
  readCampaignChoice(ownerUserId: string, campaignId: string): Promise<AuxiliaryModelChoice | null>;
  resolveDirect: ProviderResolutionPort["resolveDirect"];
  loadTextExecution(ownerUserId: string, providerProfileId: string, providerRole: "text" | "auxiliary", model?: string): Promise<RuntimeTextExecution>;
}>;

/**
 * Chooses who does a task that the Auxiliary model can do (ADR 0060): the campaign's choice, the default Auxiliary model, then the
 * story model. A problem with the Auxiliary model never reaches the player. It is logged, and the story model does the work.
 * The default one never stands in for a profile that a campaign named, nor for a choice that cannot be read: the campaign may
 * keep its text away from it.
 * Does provider metadata I/O, so never call it inside a database transaction.
 */
export function createAuxiliaryTextResolver(ports: AuxiliaryTextPorts): ResolveAuxiliaryText {
  return async ({ ownerUserId, campaignId, queuedChoice, storyProviderProfileId }) => {
    async function loadAuxiliary() {
      let source: AuxiliaryModelSource = "campaign_auxiliary", reason = "choice_not_read", providerProfileId: string | undefined;
      try {
        const choice = !campaignId ? "default" : queuedChoice ?? await ports.readCampaignChoice(ownerUserId, campaignId);
        if (choice === "story") return null;
        if (!choice) throw new Error("Campaign not found.");
        if (choice === "default") source = "default_auxiliary"; else providerProfileId = choice;
        reason = "profile_not_usable";
        const resolution = await ports.resolveDirect({ ownerUserId, providerRole: "auxiliary", ...(providerProfileId ? { selectedProviderProfileId: providerProfileId } : {}) });
        if (resolution.status !== "resolved") return null;
        providerProfileId = resolution.providerProfileId; reason = "profile_not_loaded";
        return { source, execution: await ports.loadTextExecution(ownerUserId, providerProfileId, "auxiliary", resolution.model) };
      } catch {
        logger.warn({ event: "auxiliary_model_unavailable", source, reason, ...(campaignId ? { campaignId } : {}), ...(providerProfileId ? { providerProfileId } : {}) });
        return null;
      }
    }
    return {
      auxiliary: await loadAuxiliary(),
      async story() {
        const resolution = await ports.resolveDirect({ ownerUserId, providerRole: "text", ...(storyProviderProfileId ? { selectedProviderProfileId: storyProviderProfileId } : {}) });
        return resolution.status === "resolved" ? ports.loadTextExecution(ownerUserId, resolution.providerProfileId, "text", resolution.model) : null;
      }
    };
  };
}

/** An answer that arrived and is of no use. A task throws it, or a subclass, when its own checks refuse an answer. */
export class UnusableAnswerError extends Error {
  constructor(readonly issues: readonly string[]) { super("The answer could not be used."); }
}

export function auxiliaryFallbackReason(error: unknown): AuxiliaryFallbackReason {
  if (error instanceof ContextBudgetError || error instanceof RuntimeSourceAuthoringBudgetError) return "too_large";
  if (error instanceof UnverifiedAuthoringModelError) return "schema_not_verified";
  if (error instanceof UnusableAnswerError || error instanceof z.ZodError) return "invalid_output";
  const code = error instanceof AuthoringResponseError ? error.authoringFailure.code
    : error instanceof PreparedRouteTerminalError ? preparedRouteFailure(error)?.code : undefined;
  return code === "authoring_context_exceeded" ? "too_large" : code === "invalid_authoring_output" || code === "authoring_output_limit" ? "invalid_output" : "provider_failed";
}

/**
 * Whether a complete request fits a model, measured before anything is cut. A native plan reserves the whole output limit of
 * its profile, whatever the request asks for, so `nativePlans` has to say if one is used.
 */
export function fitsTextExecution(execution: Pick<RuntimeTextExecution, "contextWindowTokens" | "maxOutputTokens">,
  request: Readonly<{ systemPrompt: string; input: string; maxOutputTokens: number }>, nativePlans = false): boolean {
  if (!Number.isFinite(execution.contextWindowTokens)) return true;
  // The input is a string inside a JSON body, so its quotes and line breaks are escaped once more.
  const tokens = estimateStoryTokens(JSON.stringify([request.systemPrompt, request.input]));
  const reserve = nativePlans ? execution.maxOutputTokens : Math.min(execution.maxOutputTokens, request.maxOutputTokens);
  return tokens + estimatedInputSafetyAllowanceTokens(tokens) <= execution.contextWindowTokens - reserve;
}

/** For the start of `run`, when the route is known: a request that is too large for the Auxiliary model is not sent. */
export function assertFitsAuxiliary(...[execution, request, nativePlans]: Parameters<typeof fitsTextExecution>): void {
  if (!fitsTextExecution(execution, request, nativePlans)) throw new ContextBudgetError("context_budget_exceeded", 0, execution.contextWindowTokens);
}

/**
 * Runs a task on the Auxiliary model, and once more on the story model when the request is too large for it, the provider
 * fails, or the answer is of no use. Without an Auxiliary model the story model is the first and only one, as it always was.
 */
export async function runWithAuxiliary<T>(input: Readonly<{
  resolved: ResolvedAuxiliaryText;
  /** The whole process of the task on one model, with its own repair and checks. */
  run(execution: RuntimeTextExecution, source: AuxiliaryTextSource): Promise<T>;
  /** True for an error that another model cannot help with, such as a lost claim or a request that may have been sent. */
  fatal?(error: unknown): boolean;
  /** The task's own error for an owner without a text provider. */
  unconfigured(): Error;
  /** Ids only. It goes to the log. */
  context: Readonly<{ task: string; campaignId?: string; jobId?: string }>;
}>): Promise<T> {
  const { resolved, run } = input, { auxiliary } = resolved;
  if (!auxiliary) {
    const story = await resolved.story();
    if (!story) throw input.unconfigured();
    return run(story, "story");
  }
  let failure: unknown;
  try { return await run(auxiliary.execution, auxiliary.source); }
  catch (error) {
    if (input.fatal?.(error) || error instanceof AuthoringResponseError && error.authoringFailure.code === "authoring_cancelled") throw error;
    failure = error;
  }
  let story: RuntimeTextExecution | null = null;
  try { story = await resolved.story(); }
  finally {
    logger.warn({ event: "auxiliary_model_fallback", ...input.context, source: auxiliary.source, reason: auxiliaryFallbackReason(failure),
      providerProfileId: auxiliary.execution.id, storyProviderProfileId: story?.id ?? null });
  }
  if (!story) throw failure;
  return run(story, "story");
}

/**
 * For queued work. A job saves who is asked next before the story model is asked, so it cannot use `runWithAuxiliary`: a
 * worker that stops between the two must not ask the Auxiliary model again.
 */
export type { AuxiliaryModelSource };
export function logAuxiliaryFallback(input: Readonly<{
  task: string; campaignId?: string; jobId?: string; source: AuxiliaryModelSource; reason: AuxiliaryFallbackReason;
  providerProfileId: string | null; storyProviderProfileId: string | null;
}>): void {
  logger.warn({ event: "auxiliary_model_fallback", ...input });
}
