import { randomUUID } from "node:crypto";
import { normalizeNewTextResponsePolicy } from "../../../packages/application/src/providers/response-format.js";
import {
  AUXILIARY_TURN_INVOCATION_KEYS,
  AUXILIARY_TURN_OPERATIONS,
  auxiliaryTextExecutionSnapshotHash,
  auxiliaryTextExecutionSnapshotSchema,
  type AuxiliaryCheckResult,
  type AuxiliaryTextExecutionSnapshot,
  type AuxiliaryTurnCheck,
  type AuxiliaryTurnOperation
} from "../../../packages/contracts/src/auxiliary-text-execution.js";
import type { DatabasePool } from "../../../packages/database/src/pool.js";
import { logger } from "../../../packages/logger/src/index.js";
import { logProviderTransportError, providerTransportErrorDetails, type ProviderRequest, type ProviderResult } from "../../../packages/story-engine/src/index.js";
import { prepareAuthoringTextExecution, prepareTextResponseContractAdmission, type PreparedAuthoringTextExecutor } from "./authoring-text-execution-preparation.js";
import { auxiliaryFallbackReason, fitsTextExecution, type AuxiliaryTextSource } from "./auxiliary-text.js";
import { prepareFrozenContinuityReviewRequest } from "./continuity-review-execution.js";
import { resolveGenerationResponseContractsV2 } from "./generation-response-contract.js";
import type { ApiGenerationProviderCollaborators } from "./provider-application-composition.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";

type FrozenRoute = NonNullable<AuxiliaryTextExecutionSnapshot["route"]>;

/** How long a provider may take to describe its model before the turn is queued without it. */
const PREPARATION_TIMEOUT_MS = 5_000;

const endpointOf = (execution: Pick<RuntimeTextExecution, "id" | "endpointIdentity">) => execution.endpointIdentity ?? execution.id;

function withinTime<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("The Auxiliary provider did not answer in time.")), timeoutMs); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** The route of a profile that requires a verified answer format, for the checks that its model has verified. */
async function prepareRoute(ownerUserId: string, execution: RuntimeTextExecution, operations: readonly AuxiliaryTurnOperation[],
  plans: NonNullable<ApiGenerationProviderCollaborators["authoringTextPlans"]>, timeoutMs: number): Promise<Readonly<{ route: FrozenRoute; unverified: AuxiliaryTurnOperation[] }>> {
  const selection = execution.textSelection ?? { kind: "model" as const, modelId: execution.model };
  // The route does not depend on a prompt. The worker derives a plan for each check from the turn's own prompts.
  const { routeBasis, modelAdvertisements } = await withinTime(prepareAuthoringTextExecution({ ownerUserId, execution, operationPrompts: { check: "check" }, ports: plans.ports }), timeoutMs);
  const contractsFor = (checks: readonly AuxiliaryTurnOperation[]) => {
    const admission = prepareTextResponseContractAdmission({ execution, selection, routeBasis, modelAdvertisements, invocationKeys: checks.map((check) => AUXILIARY_TURN_INVOCATION_KEYS[check]),
      ...(plans.responseFormatCapabilities ? { capabilities: plans.responseFormatCapabilities } : {}) });
    return resolveGenerationResponseContractsV2({ queuedPolicy: admission.queuedPolicy, routeProtocolVersion: routeBasis.protocolVersion,
      ...(admission.eligible ? { eligible: admission.eligible } : {}), capabilityEvidenceHash: admission.capabilityEvidenceHash });
  };
  const verified = operations.filter((operation) => {
    try { contractsFor([operation]); return true; } catch { return false; }
  });
  if (!verified.length) throw Object.assign(new Error("The Auxiliary model has no verified answer format for a check."), { reason: "schema_not_verified" });
  const candidate = routeBasis.candidates[0]!;
  return {
    route: { providerType: execution.providerType as FrozenRoute["providerType"], routeBasis, effectiveContextWindowTokens: candidate.contextWindowTokens,
      effectiveOutputTokens: candidate.maxOutputTokens, responseContracts: contractsFor(verified) as FrozenRoute["responseContracts"] },
    unverified: operations.filter((operation) => !verified.includes(operation))
  };
}

/**
 * Chooses the Auxiliary model of a turn when it is queued. It does provider I/O, so it runs before the enqueue transaction.
 * A problem never holds up the turn: it is logged, and the story model does the checks.
 */
export function createAuxiliaryTurnPreparation(pool: DatabasePool, providers: Pick<ApiGenerationProviderCollaborators, "resolveAuxiliaryText" | "authoringTextPlans">,
  options: Readonly<{ nativePlans: boolean; operations?: readonly AuxiliaryTurnOperation[]; timeoutMs?: number }>) {
  const operations = options.operations ?? AUXILIARY_TURN_OPERATIONS;
  return async ({ ownerUserId, campaignId }: Readonly<{ ownerUserId: string; campaignId: string }>): Promise<AuxiliaryTextExecutionSnapshot | undefined> => {
    if (!operations.length) return undefined;
    let ids: Readonly<{ source?: AuxiliaryTextSource; providerProfileId?: string }> = {};
    const unavailable = (reason: string, checks?: readonly AuxiliaryTurnOperation[]) => logger.warn({ event: "auxiliary_model_unavailable", task: "turn_checks", ...ids, campaignId, reason, ...(checks ? { checks } : {}) });
    try {
      const campaign = (await pool.query<{ story: string | null }>("SELECT text_provider_profile_id AS story FROM campaigns WHERE id=$1 AND owner_user_id=$2", [campaignId, ownerUserId])).rows[0];
      const auxiliary = campaign ? (await providers.resolveAuxiliaryText({ ownerUserId, campaignId, storyProviderProfileId: campaign.story })).auxiliary : null;
      if (!auxiliary) return undefined;
      const { source, execution } = auxiliary, { configuration, providerType } = execution;
      ids = { source, providerProfileId: execution.id };
      const selection = execution.textSelection ?? { kind: "model" as const, modelId: execution.model };
      const configured = configuration.textResponseFormatPolicy as Parameters<typeof normalizeNewTextResponsePolicy>[1];
      // The same choice as for the story model: a profile that requires a verified format gets a native route.
      const native = options.nativePlans && !(providerType === "manifest" && configured === undefined) && normalizeNewTextResponsePolicy(selection, configured) === "required";
      if (!native && selection.kind === "openrouter_preset") { unavailable("native_text_execution_unavailable"); return undefined; }
      let route: FrozenRoute | null = null;
      if (native) {
        if (!providers.authoringTextPlans) { unavailable("native_text_execution_unavailable"); return undefined; }
        const prepared = await prepareRoute(ownerUserId, execution, operations, providers.authoringTextPlans, options.timeoutMs ?? PREPARATION_TIMEOUT_MS);
        if (prepared.unverified.length) unavailable("schema_not_verified", prepared.unverified);
        route = prepared.route;
      }
      const snapshot = { version: 1 as const, source, providerProfileId: execution.id, model: execution.model, authorityRevision: execution.authorityRevision!, endpointIdentity: endpointOf(execution), route };
      return auxiliaryTextExecutionSnapshotSchema.parse({ ...snapshot, snapshotHash: auxiliaryTextExecutionSnapshotHash(snapshot) });
    } catch (error) {
      unavailable((error as { reason?: unknown } | null)?.reason === "schema_not_verified" ? "schema_not_verified" : "not_prepared");
      return undefined;
    }
  };
}

export type AuxiliaryTurnChecks = Readonly<{
  /**
   * Asks the Auxiliary model to do a check. Null: the story model has to do it, because there is no Auxiliary model for it,
   * the request does not fit, the provider failed, or `read` does not take the answer. `read` throws for an answer that is of
   * no use, and returns null for one that the story model has to confirm. It throws only when the turn is no longer ours.
   */
  ask<T extends object>(operation: AuxiliaryTurnOperation, request: ProviderRequest, read: (content: string) => T | null): Promise<T | null>;
}>;

/**
 * The Auxiliary side of one leased turn. It does not save an answer: the turn saves what it accepts where it saves the story
 * model's, and an answer that was not used is asked for again after a restart.
 */
export function createAuxiliaryTurnChecks(input: Readonly<{
  ownerUserId: string; campaignId: string; generationJobId: string;
  /** What was saved when the turn was queued. Absent, or not readable by this version: the story model does every check. */
  snapshot: unknown;
  storyModel: string;
  operations?: readonly AuxiliaryTurnOperation[] | undefined;
  loadExecution?: ((ownerUserId: string, providerProfileId: string, model: string) => Promise<RuntimeTextExecution>) | undefined;
  preparedTextExecutor?: PreparedAuthoringTextExecutor | undefined;
  recordCost(execution: RuntimeTextExecution, operation: AuxiliaryTurnOperation, result: ProviderResult): Promise<unknown>;
  onDispatch?: ((operation: AuxiliaryTurnOperation) => void) | undefined;
  /** Extends the lease. False: the turn was cancelled, or another worker has it. */
  renewLease(): Promise<boolean>;
  /** Throws the error of a turn that is no longer ours. */
  assertActive(active: boolean): void;
  /** Saves which model did a check. It throws too when the turn is no longer ours. */
  record(check: AuxiliaryTurnCheck): Promise<void>;
  logContext: Readonly<Record<string, unknown>>;
}>): AuxiliaryTurnChecks {
  const parsed = input.snapshot === undefined ? null : auxiliaryTextExecutionSnapshotSchema.safeParse(input.snapshot);
  const snapshot = parsed?.success ? parsed.data : null, operations = input.operations ?? AUXILIARY_TURN_OPERATIONS;
  const context = { ...input.logContext, ...(snapshot ? { providerProfileId: snapshot.providerProfileId, source: snapshot.source } : {}) };
  const unavailable = (reason: string) => logger.warn({ event: "auxiliary_model_unavailable", task: "turn_checks", ...context, reason });
  if (parsed && !parsed.success) unavailable("snapshot_not_readable");
  let loaded: Promise<RuntimeTextExecution | null> | undefined, unreachable = false;

  async function load(frozen: AuxiliaryTextExecutionSnapshot): Promise<RuntimeTextExecution | null> {
    let execution: RuntimeTextExecution;
    try {
      if (!input.loadExecution) throw new Error("This worker cannot load an Auxiliary model.");
      execution = await input.loadExecution(input.ownerUserId, frozen.providerProfileId, frozen.model);
    } catch { unavailable("profile_not_loaded"); return null; }
    // A new endpoint or key means that this is no longer the model that was chosen for the turn.
    if (execution.id !== frozen.providerProfileId || execution.providerRole !== "auxiliary" || execution.authorityRevision !== frozen.authorityRevision || endpointOf(execution) !== frozen.endpointIdentity) {
      unavailable("profile_changed");
      return null;
    }
    return execution;
  }

  async function dispatch(route: FrozenRoute | null, execution: RuntimeTextExecution, operation: AuxiliaryTurnOperation, request: ProviderRequest): Promise<ProviderResult> {
    if (!route) {
      input.onDispatch?.(operation);
      return execution.execute({ ...request, canonicalBudgeting: true, effectiveContextWindowTokens: execution.contextWindowTokens });
    }
    if (!input.preparedTextExecutor) throw new Error("This worker cannot use the saved Auxiliary route.");
    const identity = { invocationKey: AUXILIARY_TURN_INVOCATION_KEYS[operation], operation };
    const prepared = prepareFrozenContinuityReviewRequest(route, { ...request, budgetOutput: request.budgetOutput ?? { kind: "story_append" } }, undefined, identity);
    input.onDispatch?.(operation);
    // Its own reservation, and not one of the turn's: the turn's ledger is only for the story route.
    return input.preparedTextExecutor.execute({
      plan: prepared.plan, ...identity, frozenResponseContracts: route.responseContracts, routeBasis: route.routeBasis, trustedOperationPrompt: prepared.trustedOperationPrompt,
      ownerUserId: input.ownerUserId, providerProfileId: execution.id, request: prepared.request, preparedRequest: prepared.preparedRequest, currentClaim: input.renewLease,
      logicalReservation: { kind: "direct", ownerUserId: input.ownerUserId, requestScopeId: randomUUID(), invocationId: randomUUID(), operation: "initial",
        campaign: { campaignId: input.campaignId, providerProfileId: execution.id, operation, generationJobId: input.generationJobId } }
    });
  }

  async function run(route: FrozenRoute | null, execution: RuntimeTextExecution, operation: AuxiliaryTurnOperation, request: ProviderRequest): Promise<ProviderResult> {
    const startedAt = Date.now();
    const fields = { ...context, storyOperation: operation, providerType: execution.providerType, requestedModel: execution.model, streaming: false, recovery: false };
    logger.info({ event: "turn_generation_provider_started", ...fields });
    try {
      const result = await dispatch(route, execution, operation, request);
      await input.recordCost(execution, operation, result);
      logger.info({ event: "turn_generation_provider_completed", ...fields, providerResponseId: result.responseId || null, finishReason: result.finishReason || null,
        outputLimited: result.outputLimited, modelInstanceId: result.modelInstanceId || null, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens,
        totalTokens: result.usage.totalTokens, durationMs: Date.now() - startedAt });
      return result;
    } catch (error) {
      const transport = providerTransportErrorDetails(error);
      logProviderTransportError(error, { generationJobId: input.generationJobId, campaignId: input.campaignId, providerProfileId: execution.id, storyOperation: operation });
      logger.warn({ event: "turn_generation_provider_failed", ...fields, errorName: error instanceof Error ? error.name : "Error",
        ...(transport ? { providerCategory: transport.causeCategory } : {}), transportTimedOut: Boolean(transport?.timedOut), durationMs: Date.now() - startedAt });
      throw error;
    }
  }

  return {
    async ask(operation, request, read) {
      if (!snapshot || !operations.includes(operation)) return null;
      const { route } = snapshot;
      // Recording checks the lease, so a turn that somebody cancelled in the meantime does not pay the story model.
      const settle = async (result: AuxiliaryCheckResult) => {
        if (result !== "accepted" && result !== "unavailable") {
          logger.warn({ event: "auxiliary_model_fallback", task: "turn_checks", ...context, storyOperation: operation, reason: result });
        }
        await input.record({ operation, model: snapshot.model, storyModel: input.storyModel, result });
        return null;
      };
      if (route && !route.responseContracts.contracts[AUXILIARY_TURN_INVOCATION_KEYS[operation]]) return settle("unavailable");
      const execution = await (loaded ??= load(snapshot));
      if (!execution) return settle("unavailable");
      // A server that cannot be reached would cost every check of the turn the whole request timeout.
      if (unreachable) return settle("provider_failed");
      const limits = route ? { contextWindowTokens: route.effectiveContextWindowTokens, maxOutputTokens: route.effectiveOutputTokens } : execution;
      if (!fitsTextExecution(limits, { systemPrompt: request.systemPrompt, input: request.input, maxOutputTokens: limits.maxOutputTokens })) return settle("too_large");
      input.assertActive(await input.renewLease());
      let result: ProviderResult, value: ReturnType<typeof read>;
      try { result = await run(route, execution, operation, request); }
      catch (error) {
        unreachable = providerTransportErrorDetails(error) !== null;
        return settle(auxiliaryFallbackReason(error));
      }
      if (result.outputLimited) return settle("invalid_output");
      try { value = read(result.content); } catch { return settle("invalid_output"); }
      if (value === null) return settle("not_covered");
      await settle("accepted");
      return value;
    }
  };
}
