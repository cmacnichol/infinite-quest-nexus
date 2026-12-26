import { isTextExecutionRole, preferredCastVerification, TRACKING_PROVIDER_TYPES, CAST_DISCOVERY_PROTOCOL, CAST_DISCOVERY_TIMEOUT_MS, castDiscoveryOutputLimit, isCastDiscoveryTimeout, castDiscoveryFrozenIdentitySchema, castDiscoveryPolicyPrompt, castFactPolicyOutputSchemaVersion, castDiscoveryTrustedPrompt, bindFrozenResponseContractInvocationV2,
  assertDirectResponseContractRouteBasisAuthority, deriveTextExecutionPlan, originalProviderSchemaVersion, readTextExecutionPlan, selectProviderOutputSchemaV2, type CastFactPolicy, type CastIdentityPolicy } from "@infinite-quest/contracts";
import { logger } from "../../../packages/logger/src/index.js";
import { CastDiscoveryExtractionError, type CastDiscoveryExecution, type CastDiscoveryExtractorPort } from "../../../packages/application/src/campaign-cast/discovery.js";
import { buildCastDiscoveryInput } from "../../../packages/domain/src/campaign-cast-discovery.js";
import { ContextBudgetError } from "../../../packages/story-engine/src/context-budget.js";
import { PreparedRouteTerminalError } from "../../../packages/story-engine/src/preset-route-execution.js";
import { effectiveRequestOutputTokens, estimatedInputSafetyAllowanceTokens, serializeCheckedBoundFrozenPresetProviderRequest, serializeCheckedProviderRequest } from "../../../packages/story-engine/src/provider-request.js";
import { runawayAnswer } from "../../../packages/story-engine/src/runaway-answer.js";
import { estimateStoryTokens } from "../../../packages/story-engine/src/token-estimate.js";
import { prepareAuthoringTextExecution, prepareTextResponseContractAdmission, type DirectAuthoringTextPlanOptions, type PreparedAuthoringTextExecutor } from "./authoring-text-execution-preparation.js";
import { resolveGenerationResponseContractsV2 } from "./generation-response-contract.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";
import type { TextExecutionPlanDiscoveryPorts } from "./provider-preset-resolution.js";
import type { ResponseContractProviderType } from "../../../packages/contracts/src/text-provider-capabilities.js";

/** Closed, safe fields only: provider messages and response bodies can echo story text, so they are never logged. */
function providerFailureLogFields(error: unknown) {
  if (!(error instanceof PreparedRouteTerminalError)) return { errorName: error instanceof Error ? error.name : "unknown" };
  const failure = error.providerFailure;
  const formatCode = (error.cause as { responseFormatDiagnosticCode?: unknown } | undefined)?.responseFormatDiagnosticCode;
  return { errorName: error.name, routeCode: error.code, reason: error.reason, physicalAttemptId: error.attemptId,
    providerResponseId: error.providerResponseId, returnedProviderRoute: error.returnedProviderRoute, openRouterErrorType: error.openRouterErrorType,
    ...(typeof formatCode === "string" ? { responseFormatDiagnosticCode: formatCode } : {}),
    ...(failure ? { httpStatus: failure.httpStatus, upstreamStatus: failure.upstreamStatus, upstreamCode: failure.upstreamCode,
      providerName: failure.providerName, limitSource: failure.limitSource, metadataStatus: failure.metadataStatus } : {}) };
}

/** Called before acceptance, never inside its database transaction. Performs discovery but no generation. */
export async function prepareCastDiscoveryExecution(input: {
  ownerUserId: string; execution: RuntimeTextExecution; ports: TextExecutionPlanDiscoveryPorts;
  responseFormatCapabilities?: DirectAuthoringTextPlanOptions["responseFormatCapabilities"]; identityPolicy?: CastIdentityPolicy;
  /** Absent: `outfit_v3`, or an older one for a direct model whose route has verified only an older response schema. */
  factPolicy?: CastFactPolicy; castPresetsEnabled?: boolean;
}): Promise<CastDiscoveryExecution> {
  if (!isTextExecutionRole(input.execution.providerRole) || !TRACKING_PROVIDER_TYPES.includes(input.execution.providerType)) {
    throw new Error("Cast discovery requires a schema-capable text provider.");
  }
  // The profile's own deadline, so a slow provider can be given the time it needs. Never less than the older fixed five minutes.
  const execution = { ...input.execution, requestTimeoutMs: Math.max(CAST_DISCOVERY_TIMEOUT_MS, input.execution.requestTimeoutMs) };
  const identityPolicy = input.identityPolicy ?? "strict";
  const promptIdentifier = castDiscoveryPolicyPrompt[identityPolicy];
  const promptFor = (factPolicy: CastFactPolicy) => castDiscoveryTrustedPrompt(promptIdentifier, factPolicy);
  let factPolicy = input.factPolicy ?? "outfit_v3";
  const prepared = await prepareAuthoringTextExecution({ ownerUserId: input.ownerUserId, execution, ports: input.ports,
    protocolVersion: CAST_DISCOVERY_PROTOCOL, operationPrompts: { cast_discovery: promptFor(factPolicy) } });
  const admission = prepareTextResponseContractAdmission({ execution, selection: prepared.routeBasis.selection,
    routeBasis: prepared.routeBasis, invocationKeys: ["cast_discovery:nonstream"], modelAdvertisements: prepared.modelAdvertisements,
    ...(input.responseFormatCapabilities === undefined ? {} : { capabilities: input.responseFormatCapabilities }) });
  const contractsFor = (policy: CastFactPolicy) => resolveGenerationResponseContractsV2({ queuedPolicy: admission.queuedPolicy,
    schemaVersions: { cast_discovery: castFactPolicyOutputSchemaVersion[policy] },
    capabilityEvidenceHash: admission.capabilityEvidenceHash, ...(admission.eligible === undefined ? {} : { eligible: admission.eligible }) });
  const isVerified = (policy: CastFactPolicy) => selectProviderOutputSchemaV2("cast_discovery", schema =>
    originalProviderSchemaVersion(schema.version) === castFactPolicyOutputSchemaVersion[policy] && admission.eligible?.("cast_discovery", false, schema).status === "verified") !== null;
  let plan = prepared.plans.cast_discovery!;
  // An upgrade must not stop discovery on a direct model that was verified before the newer schema existed.
  const preferred = input.factPolicy === undefined && admission.eligible
    ? preferredCastVerification(policy => isVerified(policy) ? policy : undefined) : undefined;
  if (preferred && preferred !== factPolicy) {
    factPolicy = preferred;
    plan = deriveTextExecutionPlan(prepared.routeBasis, promptFor(factPolicy));
  }
  const frozenResponseContracts = contractsFor(factPolicy);
  // A strict admission has no key, so an older build can still read it.
  const identity = castDiscoveryFrozenIdentitySchema.parse({ identityPolicy, promptIdentifier, ...(factPolicy === "strict" ? {} : { factPolicy }) });
  return { providerProfileId: execution.id, plan, admission: {
    routeBasis: prepared.routeBasis, frozenResponseContracts, providerType: execution.providerType as ResponseContractProviderType,
    configuration: structuredClone(execution.configuration), ...identity, castPresetsEnabled: input.castPresetsEnabled === true } };
}

export function createCastDiscoveryExtractor(input: {
  executor: PreparedAuthoringTextExecutor;
  /**
   * The profile's `trackingConcurrency` as it is saved now, or null without one. The limit is an operational
   * setting, so a change applies to jobs and scans that were frozen before it. Absent: the frozen value is used.
   */
  readTrackingConcurrency?(ownerUserId: string, providerProfileId: string): Promise<unknown>;
  /** Counts an answer in which the model kept writing until its limit, so that the player can be told to choose another one. */
  countRunaway?(ownerUserId: string, providerProfileId: string, model: string): Promise<unknown>;
}): CastDiscoveryExtractorPort {
  return { async extract(claim) {
    const { admission } = claim.execution;
    const plan = readTextExecutionPlan(claim.execution.plan);
    if (!admission || plan.protocolVersion !== CAST_DISCOVERY_PROTOCOL || !isCastDiscoveryTimeout(plan.requestTimeoutMs)) {
      throw new CastDiscoveryExtractionError("provider_failed");
    }
    const identity = castDiscoveryFrozenIdentitySchema.safeParse({
      ...(admission.factPolicy === undefined ? {} : { factPolicy: admission.factPolicy }),
      ...(admission.identityPolicy === undefined ? {} : { identityPolicy: admission.identityPolicy }),
      ...(admission.promptIdentifier === undefined ? {} : { promptIdentifier: admission.promptIdentifier }) });
    if (!identity.success) throw new CastDiscoveryExtractionError("provider_failed");
    const prompt = castDiscoveryTrustedPrompt(identity.data.promptIdentifier, identity.data.factPolicy);
    if (plan.selection.kind === "model") {
      const basis = assertDirectResponseContractRouteBasisAuthority(admission.frozenResponseContracts.queuedPolicy, admission.routeBasis);
      if (deriveTextExecutionPlan(basis, prompt).planHash !== plan.planHash) {
        throw new CastDiscoveryExtractionError("provider_failed");
      }
    }
    const request = { systemPrompt: plan.prompt, input: buildCastDiscoveryInput({ source: claim.source,
      knownCharacters: claim.identities.characters, worldCharacters: claim.identities.worldCharacters, identityHints: claim.identities.identityHints, seedActivations: claim.identities.seedActivations, worldVersionId: claim.identities.worldVersionId,
      identityPolicy: identity.data.identityPolicy, ...(identity.data.factPolicy === "outfit_v3" ? { factPolicy: identity.data.factPolicy,
        pointOfViewCharacterId: claim.identities.pointOfViewCharacterId, outfits: claim.identities.outfits } : {}) }), ...castDiscoveryOutputLimit(admission.providerType) };
    const candidate = plan.candidates[0]!, maxOutputTokens = effectiveRequestOutputTokens(candidate.maxOutputTokens, request);
    const profile = { providerType: admission.providerType, baseUrl: "", model: candidate.modelId,
      contextWindowTokens: candidate.contextWindowTokens, maxOutputTokens: candidate.maxOutputTokens,
      temperature: plan.parameters.temperature ?? 0, requestTimeoutMs: plan.requestTimeoutMs,
      ...(plan.openAiResponses ? { dialectRevision: plan.openAiResponses.dialectRevision, configuration: plan.openAiResponses }
        : { configuration: admission.configuration }) };
    const binding = { frozen: admission.frozenResponseContracts, routeBasis: admission.routeBasis, plan,
      invocationKey: "cast_discovery:nonstream" as const, operation: "cast_discovery" as const, trustedOperationPrompt: prompt };
    const checkedOptions = { inputLimit: candidate.contextWindowTokens - maxOutputTokens,
      count: estimateStoryTokens, countMode: "estimated" as const, safetyAllowanceTokens: estimatedInputSafetyAllowanceTokens,
      contextWindowTokens: candidate.contextWindowTokens, output: { kind: "story_append" as const } };
    // A profile with its own limit waits only for its own tracking requests, never for the story's.
    const frozenLimit = (admission.configuration as { trackingConcurrency?: unknown }).trackingConcurrency;
    // A failed read keeps the limit the job was frozen with: the request is still sent.
    const trackingLimit = input.readTrackingConcurrency
      ? await input.readTrackingConcurrency(claim.scope.ownerUserId, claim.execution.providerProfileId).catch(() => frozenLimit)
      : frozenLimit;
    const capacityPool = typeof trackingLimit === "number" && Number.isSafeInteger(trackingLimit) && trackingLimit >= 1 && trackingLimit <= 1000
      ? { key: `tracking:${claim.execution.providerProfileId}`, limit: trackingLimit } : null;
    try {
      const preparedRequest = plan.selection.kind === "openrouter_preset"
        ? serializeCheckedBoundFrozenPresetProviderRequest(profile, request, binding, checkedOptions)
        : serializeCheckedProviderRequest(profile, request, { ...checkedOptions, responseContract: bindFrozenResponseContractInvocationV2(binding) });
      const result = await input.executor.execute({ plan, routeBasis: admission.routeBasis, frozenResponseContracts: admission.frozenResponseContracts,
        ownerUserId: claim.scope.ownerUserId, providerProfileId: claim.execution.providerProfileId, operation: "cast_discovery",
        invocationKey: "cast_discovery:nonstream", trustedOperationPrompt: prompt, request, preparedRequest,
        ...(capacityPool ? { capacityPool } : {}),
        logicalReservation: { kind: "cast_discovery", ownerUserId: claim.scope.ownerUserId, jobId: claim.id,
          chunkOrdinal: claim.chunkOrdinal, claimAttempt: claim.attempt, ...(claim.retryGeneration ? { retryGeneration: claim.retryGeneration } : {}), leaseToken: claim.leaseToken } });
      if (result.outputLimited) {
        const runaway = runawayAnswer(result);
        logger.warn({ event: runaway ? "cast_discovery_runaway_answer" : "cast_discovery_output_limited", ...(runaway ? { runaway } : {}), jobId: claim.id, campaignId: claim.scope.campaignId,
          turnNumber: claim.source.turnNumber, claimAttempt: claim.attempt, model: candidate.modelId, maxOutputTokens, outputTokens: result.usage.outputTokens, characters: result.content.length });
        // The count is only for a warning, so the turn does not wait for it to succeed.
        if (runaway) await input.countRunaway?.(claim.scope.ownerUserId, claim.execution.providerProfileId, candidate.modelId).catch(() => undefined);
        throw new CastDiscoveryExtractionError(runaway ? "runaway_output" : "output_limit");
      }
      try { return JSON.parse(result.content) as unknown; } catch { return null; }
    } catch (error) {
      if (error instanceof CastDiscoveryExtractionError) throw error;
      if (error instanceof PreparedRouteTerminalError && error.code === "prepared_route_lease_lost") throw new CastDiscoveryExtractionError("dispatch_deferred");
      logger.warn({ event: "cast_discovery_provider_failed", jobId: claim.id, campaignId: claim.scope.campaignId, turnNumber: claim.source.turnNumber,
        claimAttempt: claim.attempt, model: candidate.modelId, ...(plan.selection.kind === "openrouter_preset" ? { preset: plan.selection.slug } : {}),
        ...providerFailureLogFields(error) });
      if (error instanceof ContextBudgetError) throw new CastDiscoveryExtractionError("source_requires_manual_scan");
      if (error instanceof PreparedRouteTerminalError && error.reason === "deadline") throw new CastDiscoveryExtractionError("provider_timeout");
      throw new CastDiscoveryExtractionError("provider_failed");
    }
  } };
}
