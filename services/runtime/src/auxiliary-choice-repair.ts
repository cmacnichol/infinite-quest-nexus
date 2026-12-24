import { randomUUID } from "node:crypto";
import { normalizeNewTextResponsePolicy } from "../../../packages/application/src/providers/response-format.js";
import {
  auxiliaryTextExecutionSnapshotHash,
  auxiliaryTextExecutionSnapshotSchema,
  type AuxiliaryChoiceRepair,
  type AuxiliaryTextExecutionSnapshot
} from "../../../packages/contracts/src/auxiliary-text-execution.js";
import { playModeOfTurnControlStyle, type CampaignTurnControlStyle } from "../../../packages/contracts/src/campaign-generation-policy.js";
import type { DatabasePool } from "../../../packages/database/src/pool.js";
import { logger } from "../../../packages/logger/src/index.js";
import { logProviderTransportError, type ProviderRequest, type ProviderResult } from "../../../packages/story-engine/src/index.js";
import { prepareAuthoringTextExecution, prepareTextResponseContractAdmission, type PreparedAuthoringTextExecutor } from "./authoring-text-execution-preparation.js";
import { auxiliaryFallbackReason, fitsTextExecution, type AuxiliaryTextSource } from "./auxiliary-text.js";
import { prepareFrozenContinuityReviewRequest } from "./continuity-review-execution.js";
import { resolveGenerationResponseContractsV2 } from "./generation-response-contract.js";
import type { ApiGenerationProviderCollaborators } from "./provider-application-composition.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";

type FrozenRoute = NonNullable<AuxiliaryTextExecutionSnapshot["route"]>;

const CHOICE_REPAIR = { invocationKey: "choices:nonstream", operation: "story_choice_repair" } as const;
/** How long a provider may take to describe its model before the turn is queued without it. */
const PREPARATION_TIMEOUT_MS = 5_000;

const endpointOf = (execution: Pick<RuntimeTextExecution, "id" | "endpointIdentity">) => execution.endpointIdentity ?? execution.id;
class NotUsableError extends Error {
  constructor(readonly reason: "schema_not_verified" | "native_text_execution_unavailable") { super("The Auxiliary model cannot repair choices."); }
}

function withinTime<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("The Auxiliary provider did not answer in time.")), timeoutMs); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** The route of a profile that requires a verified answer format. */
async function prepareRoute(ownerUserId: string, execution: RuntimeTextExecution, plans: NonNullable<ApiGenerationProviderCollaborators["authoringTextPlans"]>, timeoutMs: number): Promise<FrozenRoute> {
  const selection = execution.textSelection ?? { kind: "model" as const, modelId: execution.model };
  // The route does not depend on a prompt. The worker derives the plan from the turn's own prompt.
  const { routeBasis, modelAdvertisements } = await withinTime(prepareAuthoringTextExecution({ ownerUserId, execution, operationPrompts: { choices: "choices" }, ports: plans.ports }), timeoutMs);
  const candidate = routeBasis.candidates[0]!;
  let responseContracts;
  try {
    const { queuedPolicy, eligible, capabilityEvidenceHash } = prepareTextResponseContractAdmission({ execution, selection, routeBasis, modelAdvertisements, invocationKeys: [CHOICE_REPAIR.invocationKey],
      ...(plans.responseFormatCapabilities ? { capabilities: plans.responseFormatCapabilities } : {}) });
    responseContracts = resolveGenerationResponseContractsV2({ queuedPolicy, routeProtocolVersion: routeBasis.protocolVersion, ...(eligible ? { eligible } : {}), capabilityEvidenceHash });
  } catch { throw new NotUsableError("schema_not_verified"); }
  return { providerType: execution.providerType as FrozenRoute["providerType"], routeBasis, effectiveContextWindowTokens: candidate.contextWindowTokens,
    effectiveOutputTokens: candidate.maxOutputTokens, responseContracts: responseContracts as FrozenRoute["responseContracts"] };
}

/**
 * Chooses the Auxiliary model of a Storyteller turn when it is queued. A Game turn has no work for it. It does provider I/O, so
 * it runs before the enqueue transaction. A problem never holds up the turn: it is logged, and the story model writes all of it.
 */
export function createAuxiliaryTurnPreparation(pool: DatabasePool, providers: Pick<ApiGenerationProviderCollaborators, "resolveAuxiliaryText" | "authoringTextPlans">,
  options: Readonly<{ nativePlans: boolean; timeoutMs?: number }>) {
  return async ({ ownerUserId, campaignId }: Readonly<{ ownerUserId: string; campaignId: string }>): Promise<AuxiliaryTextExecutionSnapshot | undefined> => {
    let ids: Readonly<{ source?: AuxiliaryTextSource; providerProfileId?: string }> = {};
    try {
      const campaign = (await pool.query<{ story: string | null; style: CampaignTurnControlStyle }>("SELECT text_provider_profile_id AS story,turn_control_style AS style FROM campaigns WHERE id=$1 AND owner_user_id=$2", [campaignId, ownerUserId])).rows[0];
      if (!campaign || playModeOfTurnControlStyle(campaign.style) !== "storyteller") return undefined;
      const { auxiliary } = await providers.resolveAuxiliaryText({ ownerUserId, campaignId, storyProviderProfileId: campaign.story });
      if (!auxiliary) return undefined;
      const { source, execution } = auxiliary, { configuration, providerType } = execution;
      ids = { source, providerProfileId: execution.id };
      const selection = execution.textSelection ?? { kind: "model" as const, modelId: execution.model };
      const configured = configuration.textResponseFormatPolicy as Parameters<typeof normalizeNewTextResponsePolicy>[1];
      // The same choice as for the story model: a profile that requires a verified format gets a native route.
      const native = options.nativePlans && !(providerType === "manifest" && configured === undefined) && normalizeNewTextResponsePolicy(selection, configured) === "required";
      if (native ? !providers.authoringTextPlans : selection.kind === "openrouter_preset") throw new NotUsableError("native_text_execution_unavailable");
      const route = native ? await prepareRoute(ownerUserId, execution, providers.authoringTextPlans!, options.timeoutMs ?? PREPARATION_TIMEOUT_MS) : null;
      const snapshot = { version: 1 as const, source, providerProfileId: execution.id, model: execution.model, authorityRevision: execution.authorityRevision!, endpointIdentity: endpointOf(execution), route };
      return auxiliaryTextExecutionSnapshotSchema.parse({ ...snapshot, snapshotHash: auxiliaryTextExecutionSnapshotHash(snapshot) });
    } catch (error) {
      logger.warn({ event: "auxiliary_model_unavailable", task: "choice_repair", ...ids, campaignId, reason: error instanceof NotUsableError ? error.reason : "not_prepared" });
      return undefined;
    }
  };
}

export type AuxiliaryChoiceRepairPorts = Readonly<{
  /** For the log. `turn_follow_ups` are the choices of a new turn, with its picture prompt. */
  task: "choice_repair" | "turn_follow_ups";
  ownerUserId: string; campaignId: string; generationJobId: string;
  loadExecution?: ((ownerUserId: string, providerProfileId: string, model: string) => Promise<RuntimeTextExecution>) | undefined;
  preparedTextExecutor?: PreparedAuthoringTextExecutor | undefined;
  recordCost(execution: RuntimeTextExecution, result: ProviderResult): Promise<unknown>;
  onDispatch?: (() => void) | undefined;
  /** Extends the lease. False: the turn was cancelled, or another worker has it. */
  renewLease(): Promise<boolean>;
  logContext: Readonly<Record<string, unknown>>;
}>;

/**
 * Asks the Auxiliary model that was saved with the turn for its choices, once. `value` is null when the story model has to
 * write them, and `outcome` says why. `read` throws for an answer that is of no use. The caller holds the lease, and checks it
 * again before it asks the story model.
 */
export async function askAuxiliaryForChoices<T extends object>(ports: AuxiliaryChoiceRepairPorts, saved: unknown, request: ProviderRequest,
  read: (content: string) => T): Promise<Readonly<{ value: T | null; outcome: AuxiliaryChoiceRepair }> | null> {
  const parsed = auxiliaryTextExecutionSnapshotSchema.safeParse(saved);
  const context = { task: ports.task, ...ports.logContext, ...(parsed.success ? { providerProfileId: parsed.data.providerProfileId, source: parsed.data.source } : {}) };
  const unavailable = (reason: string) => logger.warn({ event: "auxiliary_model_unavailable", ...context, reason });
  // Written by a newer version.
  if (!parsed.success) { unavailable("snapshot_not_readable"); return null; }
  const snapshot = parsed.data, { route, model } = snapshot;
  const fallback = (result: Exclude<AuxiliaryChoiceRepair["result"], "accepted" | "unavailable">) => {
    logger.warn({ event: "auxiliary_model_fallback", ...context, reason: result });
    return { value: null, outcome: { model, result } };
  };

  const execution = await ports.loadExecution?.(ports.ownerUserId, snapshot.providerProfileId, model).catch(() => null);
  // A new endpoint or key means that this is no longer the model that was chosen for the turn.
  if (!execution || execution.id !== snapshot.providerProfileId || execution.providerRole !== "auxiliary" || execution.authorityRevision !== snapshot.authorityRevision || endpointOf(execution) !== snapshot.endpointIdentity) {
    unavailable(execution ? "profile_changed" : "profile_not_loaded");
    return { value: null, outcome: { model, result: "unavailable" } };
  }
  const limits = route ? { contextWindowTokens: route.effectiveContextWindowTokens, maxOutputTokens: route.effectiveOutputTokens } : execution;
  if (!fitsTextExecution(limits, { systemPrompt: request.systemPrompt, input: request.input, maxOutputTokens: limits.maxOutputTokens })) return fallback("too_large");

  async function dispatch(execution: RuntimeTextExecution): Promise<ProviderResult> {
    if (!route) {
      ports.onDispatch?.();
      return execution.execute({ ...request, canonicalBudgeting: true, effectiveContextWindowTokens: execution.contextWindowTokens });
    }
    if (!ports.preparedTextExecutor) throw new Error("This worker cannot use the saved Auxiliary route.");
    const prepared = prepareFrozenContinuityReviewRequest(route, request, undefined, CHOICE_REPAIR);
    ports.onDispatch?.();
    // Its own reservation, and not one of the turn's: the turn's ledger is only for the story route.
    return ports.preparedTextExecutor.execute({
      plan: prepared.plan, ...CHOICE_REPAIR, frozenResponseContracts: route.responseContracts, routeBasis: route.routeBasis, trustedOperationPrompt: prepared.trustedOperationPrompt,
      ownerUserId: ports.ownerUserId, providerProfileId: execution.id, request: prepared.request, preparedRequest: prepared.preparedRequest, currentClaim: ports.renewLease,
      logicalReservation: { kind: "direct", ownerUserId: ports.ownerUserId, requestScopeId: randomUUID(), invocationId: randomUUID(), operation: "initial",
        campaign: { campaignId: ports.campaignId, providerProfileId: execution.id, operation: CHOICE_REPAIR.operation, generationJobId: ports.generationJobId } }
    });
  }

  let result: ProviderResult;
  const startedAt = Date.now();
  try {
    result = await dispatch(execution);
    await ports.recordCost(execution, result);
  } catch (error) {
    logProviderTransportError(error, { generationJobId: ports.generationJobId, campaignId: ports.campaignId, providerProfileId: execution.id, storyOperation: CHOICE_REPAIR.operation });
    const reason = auxiliaryFallbackReason(error);
    // A saved route is verified, so its request can only fail at the provider.
    return fallback(reason === "schema_not_verified" ? "provider_failed" : reason);
  }
  logger.info({ event: "turn_generation_provider_completed", ...context, storyOperation: CHOICE_REPAIR.operation, providerType: execution.providerType, requestedModel: model, outputLimited: result.outputLimited,
    inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, totalTokens: result.usage.totalTokens, durationMs: Date.now() - startedAt });
  if (result.outputLimited) return fallback("invalid_output");
  try { return { value: read(result.content), outcome: { model, result: "accepted" } }; } catch { return fallback("invalid_output"); }
}
