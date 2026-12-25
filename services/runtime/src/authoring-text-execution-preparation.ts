import {
  authoringResponseContractIdentity,
  authoringTextOperationV2Schema,
  directAuthoringResponseContractIdentity,
  directAuthoringTextOperationV2Schema,
  deriveTextExecutionPlan,
  getProviderOutputSchemaV2,
  openAiFineTuneRejectsOperation,
  originalProviderSchemaVersion,
  providerOutputSchemaVersionsV2,
  selectProviderOutputSchemaV2,
  type AuthoringTextOperation,
  type AuthoringTextOperationV2,
  type DirectAuthoringTextOperationV2,
  type FrozenResponseContractsV2,
  type ModelParameterAdvertisement,
  type ProviderOutputSchemaOperationV2,
  type ProviderOutputSchemaV2,
  type ResponseContractOperationV2,
  type ResponseFormatEligibilityV2,
  type ResponseInvocationKeyV2,
  type TextExecutionPlan,
  type TextExecutionRouteBasis,
  type TextExecutionOverrides,
  type TextModelSelection,
  type PhysicalTextAccounting,
  physicalTextAccountingSchema
} from "@infinite-quest/contracts";
import { randomUUID } from "node:crypto";
import { resolveResponseContractAdmission } from "../../../packages/application/src/providers/response-format.js";
import {
  assertDirectResponseContractRouteBasisAuthority,
  bindFrozenResponseContractInvocationV2,
  type QueuedResponsePolicyV2
} from "../../../packages/contracts/src/generation-response-contract.js";
import { effectiveProviderConfigurationFingerprint } from "../../../packages/contracts/src/story-memory-policy.js";
import { isTextExecutionRole } from "../../../packages/contracts/src/provider-roles.js";
import {
  estimatedInputSafetyAllowanceTokens,
  serializeBoundFrozenPresetProviderRequest,
  serializeCheckedBoundFrozenPresetProviderRequest,
  serializeCheckedProviderRequest,
  serializeProviderRequest,
  validateCompleteRejectedDraft,
  type CanonicalProviderRequest,
  type PreparedProviderRequest
} from "../../../packages/story-engine/src/provider-request.js";
import type { ProviderRequest, ProviderResult, TextProviderProfile } from "../../../packages/story-engine/src/providers.js";
import type { LogicalReservation, PhysicalAttemptAccountingScope, PhysicalAttemptAccountingSummary, PhysicalAttemptFinalizationFailure, PhysicalAttemptResultEvidence } from "../../../packages/story-engine/src/preset-route-execution.js";
import { estimateStoryTokens } from "../../../packages/story-engine/src/token-estimate.js";
import { capabilityRouteConfigHash } from "./provider-capability-cache.js";
import { effectiveSchemaPolicy } from "../../../packages/contracts/src/provider-capability-identity.js";
import { authoringIssueMessage } from "../../../packages/contracts/src/authoring-error-projection.js";
import type { ProviderResponseFormatCapabilities } from "./provider-response-format-capabilities.js";
import { resolveGenerationResponseContractsV2 } from "./generation-response-contract.js";
import { resolveTextExecutionPlans, type TextExecutionPlanDiscoveryPorts } from "./provider-preset-resolution.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";
import { resolveEffectiveTextExecutionOverrides, withTextExecutionOverrides } from "./text-execution-overrides.js";
import { acceptsResponseContracts, acceptsResponseContractsV1, textProviderCapabilities } from "../../../packages/contracts/src/text-provider-capabilities.js";

export type PreparedTextExecutionOperation = ResponseContractOperationV2 | AuthoringTextOperation
  | "organizer" | "organizerRepair" | "illustrationPromptRefinement";

export type PreparedAuthoringTextExecutor = Readonly<{
  summarize?(scope: PhysicalAttemptAccountingScope): Promise<PhysicalAttemptAccountingSummary>;
  execute(input: Readonly<{
    plan: TextExecutionPlan;
    operation: PreparedTextExecutionOperation;
    ownerUserId: string;
    providerProfileId: string;
    request: ProviderRequest;
    /** Exact canonical body already measured and durably reserved by the caller. */
    preparedRequest?: PreparedProviderRequest;
    currentClaim?: () => Promise<boolean>;
    invocationKey?: ResponseInvocationKeyV2;
    frozenResponseContracts?: FrozenResponseContractsV2;
    routeBasis?: TextExecutionRouteBasis;
    trustedOperationPrompt?: string;
    /** Required by the production prepared executor; Task 5C binds non-Story callers. */
    logicalReservation?: LogicalReservation;
    observeResult?(evidence: PhysicalAttemptResultEvidence): void;
    observeFinalizationFailure?(evidence: PhysicalAttemptFinalizationFailure, error: unknown): void;
    /** Header-only: sends X-OpenRouter-Cache: false; never alters the hashed body. */
    bypassResponseCache?: boolean;
    /** Wait in this pool, with its own limit, in place of the shared text provider capacity. */
    capacityPool?: Readonly<{ key: string; limit: number }>;
  }>): Promise<ProviderResult>;
}>;

/** Runtime-owned capabilities for optional native direct-consumer execution. */
export type DirectAuthoringTextPlanOptions = Readonly<{
  nativePresetPlansEnabled?: boolean;
  preparedExecutor?: PreparedAuthoringTextExecutor;
  /** Reloads only current owner/profile authority before each paid dispatch. */
  loadAuthority?(input: Readonly<{ ownerUserId: string; providerProfileId: string }>): Promise<Pick<RuntimeTextExecution, "id" | "providerRole" | "providerType" | "authorityRevision" | "endpointIdentity">>;
  ports: TextExecutionPlanDiscoveryPorts;
  responseFormatCapabilities?: Pick<ProviderResponseFormatCapabilities, "registryDigest" | "now" | "eligibilityV2">;
}>;

export type PreparedDirectAuthoringTextExecution = Readonly<{
  execute(input: Readonly<{ operation: DirectAuthoringTextOperationV2; request: ProviderRequest }>): Promise<ProviderResult>;
  readAccounting?(): Promise<PhysicalTextAccounting | null>;
}>;

export type PreparedAuthoringTextPlans = Readonly<{
  routeBasis: TextExecutionRouteBasis;
  plans: Readonly<Record<string, TextExecutionPlan>>;
  modelAdvertisements: Readonly<Record<string, ModelParameterAdvertisement | null>>;
}>;

/** Private one-read preparation seam shared by durable and direct authoring. */
export async function prepareAuthoringTextExecution(input: Readonly<{
  ownerUserId: string;
  execution: RuntimeTextExecution;
  operationPrompts: Readonly<Record<string, string>>;
  ports: TextExecutionPlanDiscoveryPorts;
  selectionOverride?: TextModelSelection;
  textExecutionOverrides?: TextExecutionOverrides | null;
  protocolVersion?: string;
}>): Promise<PreparedAuthoringTextPlans> {
  if (!input.execution.authorityRevision || !input.execution.executionRevision) {
    throw new Error("Authoring v2 preparation requires current execution and authority revisions.");
  }
  const selection = input.selectionOverride ?? input.execution.textSelection ?? { kind: "model" as const, modelId: input.execution.model };
  const overrides = resolveEffectiveTextExecutionOverrides({
    execution: input.execution,
    selection,
    ...(input.textExecutionOverrides === undefined ? {} : { requestOverrides: input.textExecutionOverrides })
  });
  const resolved = await resolveTextExecutionPlans({
    profile: { ownerUserId: input.ownerUserId, providerProfileId: input.execution.id, ...(input.execution.providerRole === "auxiliary" ? { providerRole: "auxiliary" as const } : {}), profileRevision: input.execution.executionRevision, configuration: input.execution.configuration, authorityRevision: input.execution.authorityRevision, providerType: input.execution.providerType, selection, contextWindowTokens: input.execution.contextWindowTokens, maxOutputTokens: input.execution.maxOutputTokens, requestTimeoutMs: input.execution.requestTimeoutMs, parameters: { temperature: input.execution.temperature }, endpointReference: input.execution.endpointIdentity ?? input.execution.id, credentialReference: input.execution.id, protocolVersion: input.protocolVersion ?? "authoring-text-plan-v2" },
    operationPrompts: input.operationPrompts,
    ...(overrides === undefined ? {} : { overrides }),
    ports: input.ports
  });
  return resolved;
}

function frozenProfile(
  execution: Pick<RuntimeTextExecution, "providerType" | "configuration">,
  routeBasis: TextExecutionRouteBasis
): TextProviderProfile {
  const candidate = routeBasis.candidates[0];
  if (!candidate) throw new Error("Native authoring route has no frozen candidate.");
  return {
    providerType: execution.providerType,
    baseUrl: "",
    model: candidate.modelId,
    contextWindowTokens: candidate.contextWindowTokens,
    maxOutputTokens: candidate.maxOutputTokens,
    temperature: routeBasis.parameters.temperature ?? 0,
    requestTimeoutMs: routeBasis.requestTimeoutMs,
    ...(routeBasis.openAiResponses ? { dialectRevision: routeBasis.openAiResponses.dialectRevision } : {}),
    configuration: execution.providerType === "openai" ? routeBasis.openAiResponses ?? {}
      : execution.providerType === "openai_compatible" ? { chatCompletions: routeBasis.chatCompletions } : execution.configuration
  };
}

function canonicalAuthoringRequest(request: ProviderRequest): CanonicalProviderRequest {
  const completeRejectedDraft = validateCompleteRejectedDraft(request.rejectedResponse);
  return {
    systemPrompt: request.systemPrompt,
    input: request.input,
    ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
    ...(request.recoveryInput ? { recoveryInput: request.recoveryInput } : {}),
    ...(completeRejectedDraft ? { completeRejectedDraft } : {}),
    ...(request.onChunk ? { onChunk: request.onChunk } : {})
  };
}

/** The model has no verified schema for the work, and its profile requires one. Nothing was sent. The message is for the player. */
export class UnverifiedAuthoringModelError extends Error {
  readonly code = "response_contract_unverified";
  // Not 409: the character pages read that as a change of the character in the meantime.
  readonly statusCode = 422;
  readonly details = { code: "response_contract_unverified" };
  constructor(cause: unknown) {
    super(authoringIssueMessage("", "model_unverified"), { cause });
    this.name = "UnverifiedAuthoringModelError";
  }
}

/** What the profile's **Structured output** asks of direct work. It is the rule that a turn follows. */
function structuredOutputPolicy(execution: RuntimeTextExecution, selection: TextModelSelection): "legacy" | "auto" | "required" {
  if (selection.kind === "openrouter_preset") return "required";
  // Manifest profiles from before named verification have no saved choice, and had only Legacy JSON.
  if (execution.providerType === "manifest" && execution.configuration.textResponseFormatPolicy === undefined) return "legacy";
  const policy = effectiveSchemaPolicy(execution.configuration);
  // The other types do not offer "Use schema when verified".
  return policy === "auto" && !acceptsResponseContractsV1(execution.providerType) ? "required" : policy;
}

/** False only when no preparation can succeed, so that the provider is not asked for its models in vain. */
function mayBeVerified(
  execution: RuntimeTextExecution, model: string, operations: readonly AuthoringTextOperationV2[],
  capabilities: DirectAuthoringTextPlanOptions["responseFormatCapabilities"]
): boolean {
  if (!capabilities) return false;
  // For such a type the model list is part of the evidence, and only the preparation reads it.
  if (textProviderCapabilities(execution.providerType)?.responseContracts?.modelEvidence === "advertised_parameters") return true;
  const { eligible } = authoringEligibility(execution, model, null, capabilities);
  return operations.every(operation => {
    const { schemaOperation } = authoringResponseContractIdentity(operation);
    return providerOutputSchemaVersionsV2(schemaOperation).some(schema => eligible(schemaOperation, false, schema).status === "verified");
  });
}

/**
 * Applies **Structured output** to direct work before anything is sent. Null: send plain JSON through the profile itself.
 * `prepare` needs a verified schema for each of the operations. Work whose operations are only partly verified is not split.
 */
export async function prepareUnlessPlainJson<T>(input: Readonly<{
  execution: RuntimeTextExecution;
  selection?: TextModelSelection;
  operations: readonly AuthoringTextOperationV2[];
  capabilities?: DirectAuthoringTextPlanOptions["responseFormatCapabilities"];
}>, prepare: () => Promise<T>): Promise<T | null> {
  const { execution } = input;
  const selection = input.selection ?? execution.textSelection ?? { kind: "model" as const, modelId: execution.model };
  const policy = structuredOutputPolicy(execution, selection);
  if (policy === "legacy") return null;
  if (policy === "auto" && selection.kind === "model" && !mayBeVerified(execution, selection.modelId, input.operations, input.capabilities)) return null;
  try { return await prepare(); }
  catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code !== "response_contract_unverified" && code !== "response_contract_unavailable") throw error;
    if (policy === "auto") return null;
    throw new UnverifiedAuthoringModelError(error);
  }
}

function authoringEligibility(
  execution: RuntimeTextExecution, model: string, advertisement: ModelParameterAdvertisement | null,
  capabilities: NonNullable<DirectAuthoringTextPlanOptions["responseFormatCapabilities"]>
) {
  const providerType = execution.providerType;
  if (!acceptsResponseContracts(providerType)) {
    throw new Error("Direct-model authoring requires a response-contract capable provider.");
  }
  const routeConfigHash = capabilityRouteConfigHash(execution.configuration);
  const eligible = (operation: ProviderOutputSchemaOperationV2, streaming: boolean, schema = getProviderOutputSchemaV2(operation)) => capabilities.eligibilityV2({
    advertisement, providerType, endpointIdentity: execution.endpointIdentity ?? "",
    apiRootIdentity: execution.apiRootIdentity, model, routeConfigHash,
    adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash,
    streaming, now: capabilities.now(), expectedRegistryDigest: capabilities.registryDigest
  });
  return { providerType, routeConfigHash, eligible };
}

export function prepareTextResponseContractAdmission(input: Readonly<{
  execution: RuntimeTextExecution;
  selection: TextModelSelection;
  routeBasis: TextExecutionRouteBasis;
  invocationKeys: readonly ResponseInvocationKeyV2[];
  modelAdvertisements: Readonly<Record<string, ModelParameterAdvertisement | null>>;
  capabilities?: DirectAuthoringTextPlanOptions["responseFormatCapabilities"];
}>): Readonly<{
  queuedPolicy: QueuedResponsePolicyV2;
  eligible?: (operation: ProviderOutputSchemaOperationV2, streaming: boolean, schema: ProviderOutputSchemaV2) => ResponseFormatEligibilityV2;
  capabilityEvidenceHash: string;
}> {
  const { execution, selection, routeBasis } = input;
  if (!execution.authorityRevision || !execution.executionRevision) {
    throw new Error("Authoring v2 preparation requires current execution and authority revisions.");
  }
  if (selection.kind === "openrouter_preset") {
    return {
      queuedPolicy: {
        version: 2, policy: "required", providerProfileId: execution.id,
        admission: { mode: "json_schema", basis: "preset_trusted" },
        authority: {
          kind: "preset_trusted", routeBasisHash: routeBasis.routeBasisHash,
          selection, endpointReference: routeBasis.endpointReference,
          credentialReference: routeBasis.credentialReference,
          authorityRevision: execution.authorityRevision, profileRevision: execution.executionRevision
        },
        operationClosureVersion: 2, invocationKeys: [...input.invocationKeys]
      },
      capabilityEvidenceHash: routeBasis.routeBasisHash
    };
  }
  const capabilities = input.capabilities;
  if (!capabilities) throw new Error("Direct-model authoring requires response-contract capability verification.");
  const { providerType, routeConfigHash, eligible } = authoringEligibility(
    execution, selection.modelId, input.modelAdvertisements[selection.modelId] ?? null, capabilities
  );
  const firstKey = input.invocationKeys[0];
  if (!firstKey) throw new Error("Direct authoring requires a response-contract invocation.");
  if (providerType === "openai") {
    for (const key of input.invocationKeys) {
      const [operation] = key.split(":") as [ProviderOutputSchemaOperationV2];
      if (openAiFineTuneRejectsOperation(operation, selection.modelId)) {
        throw Object.assign(new Error(`The strict ${operation} schema uses constraints that fine-tuned OpenAI models do not support.`),
          { code: "required_response_schema_incompatible", statusCode: 409 });
      }
    }
  }
  const [firstOperation] = firstKey.split(":") as [ProviderOutputSchemaOperationV2];
  const admission = resolveResponseContractAdmission({ selection, directEligibility: () => {
    for (const schema of providerOutputSchemaVersionsV2(firstOperation)) {
      const result = eligible(firstOperation, false, schema);
      if (result.status === "verified") return result;
    }
    return eligible(firstOperation, false);
  } });
  const candidate = routeBasis.candidates[0];
  if (!candidate || candidate.modelId !== selection.modelId) throw new Error("Direct authoring route does not match its selected Model.");
  return {
    queuedPolicy: {
      version: 2, policy: "required", providerProfileId: execution.id, admission,
      authority: {
        kind: "model_verified", providerProfileId: execution.id, providerType,
        endpointIdentity: execution.endpointIdentity ?? "", model: selection.modelId,
        providerConfigurationHash: effectiveProviderConfigurationFingerprint({
          providerId: execution.id, providerType: execution.providerType,
          endpointIdentity: execution.endpointIdentity ?? "", model: selection.modelId,
          contextWindowTokens: candidate.contextWindowTokens, maxOutputTokens: candidate.maxOutputTokens,
          temperature: routeBasis.parameters.temperature ?? 0, requestTimeoutMs: routeBasis.requestTimeoutMs,
          configuration: execution.configuration, effectiveContextWindowTokens: candidate.contextWindowTokens,
          inputSafetyPolicy: "estimated_20_percent_plus_1024"
        }),
        routeConfigHash, verificationRegistryHash: capabilities.registryDigest,
        authorityRevision: execution.authorityRevision, routeBasisHash: routeBasis.routeBasisHash
      },
      operationClosureVersion: 2, invocationKeys: [...input.invocationKeys]
    },
    eligible,
    capabilityEvidenceHash: capabilities.registryDigest
  };
}

export type PreparedAuthoringResponseContractExecution = PreparedAuthoringTextPlans & Readonly<{
  frozenResponseContracts: FrozenResponseContractsV2;
  trustedOperationPrompts: Readonly<Partial<Record<AuthoringTextOperationV2, string>>>;
}>;

/** Resolves one immutable authoring route and freezes its complete operation closure. */
export async function prepareAuthoringResponseContractExecution(input: Readonly<{
  ownerUserId: string;
  execution: RuntimeTextExecution;
  operationPrompts: Readonly<Partial<Record<AuthoringTextOperationV2, string>>>;
  ports: TextExecutionPlanDiscoveryPorts;
  selectionOverride?: TextModelSelection;
  textExecutionOverrides?: TextExecutionOverrides | null;
  responseFormatCapabilities?: DirectAuthoringTextPlanOptions["responseFormatCapabilities"];
  /** Newer answer formats per operation, the best first. A direct model gets the first that it has verified, or keeps the one it has. */
  preferredSchemaVersions?: Readonly<Partial<Record<ProviderOutputSchemaOperationV2, readonly string[]>>>;
}>): Promise<PreparedAuthoringResponseContractExecution> {
  const selection = input.selectionOverride ?? input.execution.textSelection
    ?? { kind: "model" as const, modelId: input.execution.model };
  const promptEntries = Object.entries(input.operationPrompts).map(([operationValue, prompt]) => {
    const operation = authoringTextOperationV2Schema.parse(operationValue);
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error(`Native authoring prompt is missing operation '${operation}'.`);
    return [operation, prompt.trim()] as const;
  });
  if (!promptEntries.length) throw new Error("Native authoring preparation requires at least one operation.");
  const prepared = await prepareAuthoringTextExecution({
    ownerUserId: input.ownerUserId,
    execution: input.execution,
    operationPrompts: Object.fromEntries(promptEntries),
    ports: input.ports,
    selectionOverride: selection,
    ...(input.textExecutionOverrides === undefined ? {} : { textExecutionOverrides: input.textExecutionOverrides })
  });
  const invocationKeys = [...new Set(promptEntries.map(([operation]) => authoringResponseContractIdentity(operation).invocationKey))];
  const contractPreparation = prepareTextResponseContractAdmission({
    execution: input.execution,
    selection,
    routeBasis: prepared.routeBasis,
    invocationKeys,
    modelAdvertisements: prepared.modelAdvertisements,
    ...(input.responseFormatCapabilities === undefined ? {} : { capabilities: input.responseFormatCapabilities })
  });
  const eligible = contractPreparation.eligible;
  const schemaVersions = Object.fromEntries((Object.entries(input.preferredSchemaVersions ?? {}) as [ProviderOutputSchemaOperationV2, readonly string[]][])
    .flatMap(([operation, versions]) => {
      const usable = versions.find((version) => !eligible || selectProviderOutputSchemaV2(operation, (schema) =>
        originalProviderSchemaVersion(schema.version) === version && eligible(operation, false, schema).status === "verified") !== null);
      return usable ? [[operation, usable]] : [];
    }));
  const frozenResponseContracts = resolveGenerationResponseContractsV2({
    queuedPolicy: contractPreparation.queuedPolicy,
    schemaVersions,
    ...(contractPreparation.eligible === undefined ? {} : { eligible: contractPreparation.eligible }),
    capabilityEvidenceHash: contractPreparation.capabilityEvidenceHash
  });
  return Object.freeze({
    ...prepared,
    frozenResponseContracts,
    trustedOperationPrompts: Object.freeze(Object.fromEntries(promptEntries))
  });
}

type PreparedAuthoringSerializationInput = Readonly<{
  execution: Pick<RuntimeTextExecution, "providerType" | "configuration">;
  prepared: PreparedAuthoringResponseContractExecution;
  operation: AuthoringTextOperationV2;
  request: ProviderRequest;
}>;

function authoringSerializationContext(input: PreparedAuthoringSerializationInput) {
  const identity = authoringResponseContractIdentity(input.operation);
  const plan = input.prepared.plans[input.operation];
  const trustedOperationPrompt = input.prepared.trustedOperationPrompts[input.operation];
  if (!plan || !trustedOperationPrompt) throw new Error(`Native authoring plan is missing operation '${input.operation}'.`);
  const request = { ...input.request, systemPrompt: plan.prompt };
  const canonicalRequest = canonicalAuthoringRequest(request);
  const profile = frozenProfile(input.execution, input.prepared.routeBasis);
  const binding = {
    frozen: input.prepared.frozenResponseContracts,
    routeBasis: input.prepared.routeBasis,
    plan,
    invocationKey: identity.invocationKey,
    operation: identity.operation,
    trustedOperationPrompt
  };
  return { canonicalRequest, profile, binding };
}

/**
 * Capacity-unchecked canonical rendering for source chunk search.  It binds
 * the exact schema, route, plan and trusted prompt used at dispatch; only the
 * selected chunk proceeds to checked admission.
 */
export function renderPreparedAuthoringRequest(input: PreparedAuthoringSerializationInput): PreparedProviderRequest {
  const { canonicalRequest, profile, binding } = authoringSerializationContext(input);
  return input.prepared.routeBasis.selection.kind === "openrouter_preset"
    ? serializeBoundFrozenPresetProviderRequest(profile, canonicalRequest, binding)
    : serializeProviderRequest(profile, canonicalRequest, {
      responseContract: bindFrozenResponseContractInvocationV2(binding)
    });
}

/** Canonical checked serialization shared by selected source chunks, durable dispatch and illustration refinement. */
export function serializePreparedAuthoringRequest(input: PreparedAuthoringSerializationInput): PreparedProviderRequest {
  const { canonicalRequest, profile, binding } = authoringSerializationContext(input);
  const candidate = input.prepared.routeBasis.candidates[0]!;
  const checkedOptions = {
    inputLimit: candidate.contextWindowTokens - candidate.maxOutputTokens,
    count: estimateStoryTokens,
    countMode: "estimated" as const,
    safetyAllowanceTokens: estimatedInputSafetyAllowanceTokens,
    contextWindowTokens: candidate.contextWindowTokens,
    output: input.request.budgetOutput ?? { kind: "story_append" as const }
  };
  return input.prepared.routeBasis.selection.kind === "openrouter_preset"
    ? serializeCheckedBoundFrozenPresetProviderRequest(profile, canonicalRequest, binding, checkedOptions)
    : serializeCheckedProviderRequest(profile, canonicalRequest, {
      ...checkedOptions,
      responseContract: bindFrozenResponseContractInvocationV2(binding)
    });
}

type DirectAuthoringPreparation = Readonly<{
  ownerUserId: string;
  execution: RuntimeTextExecution;
  operationPrompts: Readonly<Partial<Record<DirectAuthoringTextOperationV2, string>>>;
  options?: DirectAuthoringTextPlanOptions;
  selectionOverride?: TextModelSelection;
  textExecutionOverrides?: TextExecutionOverrides | null;
  campaign?: Readonly<{ campaignId: string; operation: string }>;
  /** A durable id that allows one dispatched request for ever, also across processes. */
  singleDispatchScopeId?: string;
}>;

/**
 * Prepares one direct workflow and carries exact route, schema, plan, and body
 * identity to the route executor. Local semantic validators and repair remain
 * owned by the caller. Null: the caller sends plain JSON with `execution` itself,
 * because native plans are off or the profile's Structured output says so.
 */
export async function prepareDirectAuthoringTextExecution(input: DirectAuthoringPreparation): Promise<PreparedDirectAuthoringTextExecution | null> {
  const options = input.options;
  const selection = input.selectionOverride ?? input.execution.textSelection
    ?? { kind: "model" as const, modelId: input.execution.model };
  if (options?.nativePresetPlansEnabled !== true) {
    if (selection.kind === "openrouter_preset") {
      throw Object.assign(new Error("Native text execution is unavailable for this OpenRouter preset."), {
        code: "native_text_execution_unavailable", statusCode: 409
      });
    }
    return null;
  }
  return prepareUnlessPlainJson({
    execution: input.execution, selection,
    operations: Object.keys(input.operationPrompts).map(operation => directAuthoringTextOperationV2Schema.parse(operation)),
    ...(options.responseFormatCapabilities === undefined ? {} : { capabilities: options.responseFormatCapabilities })
  }, () => prepareNativeDirectExecution(input, options, selection));
}

/**
 * For a caller that sends the work: its prepared route, or null and the `provider` for plain JSON. That provider has the
 * request overrides, so use it in place of `execution` for limits and requests.
 */
export async function prepareDirectAuthoringWork(input: DirectAuthoringPreparation): Promise<Readonly<{
  prepared: PreparedDirectAuthoringTextExecution | null;
  provider: RuntimeTextExecution;
}>> {
  const prepared = await prepareDirectAuthoringTextExecution(input);
  if (prepared || input.options?.nativePresetPlansEnabled !== true) return { prepared, provider: input.execution };
  return { prepared, provider: withTextExecutionOverrides(input.execution, {
    ...(input.selectionOverride === undefined ? {} : { selection: input.selectionOverride }),
    ...(input.textExecutionOverrides === undefined ? {} : { requestOverrides: input.textExecutionOverrides })
  }) };
}

async function prepareNativeDirectExecution(
  input: DirectAuthoringPreparation, options: DirectAuthoringTextPlanOptions, selection: TextModelSelection
): Promise<PreparedDirectAuthoringTextExecution> {
  if (!options.preparedExecutor || !options.loadAuthority) {
    if (selection.kind === "openrouter_preset") {
      throw Object.assign(new Error("Native text execution is unavailable for this OpenRouter preset."), {
        code: "native_text_execution_unavailable", statusCode: 409
      });
    }
    throw new Error("Native authoring execution is unavailable.");
  }
  const promptEntries = Object.entries(input.operationPrompts).map(([operation, prompt]) => {
    const typedOperation = directAuthoringTextOperationV2Schema.parse(operation);
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error(`Native authoring prompt is missing operation '${operation}'.`);
    return [typedOperation, prompt.trim()] as const;
  });
  if (!promptEntries.length) throw new Error("Native authoring preparation requires at least one operation.");
  const prepared = await prepareAuthoringTextExecution({
    ownerUserId: input.ownerUserId, execution: input.execution,
    operationPrompts: Object.fromEntries(promptEntries), ports: options.ports,
    selectionOverride: selection,
    ...(input.textExecutionOverrides === undefined ? {} : { textExecutionOverrides: input.textExecutionOverrides })
  });
  const invocationKeys = [...new Set(promptEntries.map(([operation]) => directAuthoringResponseContractIdentity(operation).invocationKey))];
  const contractPreparation = prepareTextResponseContractAdmission({
    execution: input.execution, selection, routeBasis: prepared.routeBasis,
    invocationKeys, modelAdvertisements: prepared.modelAdvertisements,
    ...(options.responseFormatCapabilities === undefined ? {} : { capabilities: options.responseFormatCapabilities })
  });
  const frozenResponseContracts = resolveGenerationResponseContractsV2({
    queuedPolicy: contractPreparation.queuedPolicy,
    ...(contractPreparation.eligible === undefined ? {} : { eligible: contractPreparation.eligible }),
    capabilityEvidenceHash: contractPreparation.capabilityEvidenceHash
  });
  const trustedPrompts = Object.freeze(Object.fromEntries(promptEntries));
  const repairOperations = new Set<DirectAuthoringTextOperationV2>([
    "castSuggestionRepair", "castDraftRepair", "supportingCharacterRepair", "worldOutlineRepair", "seedCharacterRepair", "standaloneCharacterRepair", "organizerRepair"
  ]);
  const requestScopeId = input.singleDispatchScopeId ?? randomUUID();
  const activeInvocations = new Map<string, string>();
  return Object.freeze({
    readAccounting: async () => {
      if (!options.preparedExecutor?.summarize) return null;
      try {
        const summary = await options.preparedExecutor.summarize({
          kind: "job", ownerUserId: input.ownerUserId, logicalKind: "direct", scopeId: requestScopeId
        });
        return summary.attemptCount ? physicalTextAccountingSchema.parse(summary) : null;
      } catch {
        return null;
      }
    },
    execute: async ({ operation, request }) => {
      const identity = directAuthoringResponseContractIdentity(operation);
      const plan = prepared.plans[operation];
      const trustedOperationPrompt = trustedPrompts[operation];
      if (!plan || !trustedOperationPrompt) throw new Error(`Native authoring plan is missing operation '${operation}'.`);
      const repair = repairOperations.has(operation);
      const operationFamily = operation.replace(/Repair$/u, "");
      if (!repair || !activeInvocations.has(operationFamily)) {
        activeInvocations.set(operationFamily, randomUUID());
      }
      const invocationId = activeInvocations.get(operationFamily)!;
      const authority = await options.loadAuthority!({ ownerUserId: input.ownerUserId, providerProfileId: input.execution.id });
      if (authority.id !== input.execution.id || !isTextExecutionRole(authority.providerRole)
        || authority.authorityRevision !== plan.authorityRevision
        || authority.endpointIdentity !== input.execution.endpointIdentity) {
        throw new Error("Native authoring provider authority is unavailable.");
      }
      const executorRequest = { ...request, systemPrompt: plan.prompt };
      const canonicalRequest = canonicalAuthoringRequest(executorRequest);
      const profile = frozenProfile(input.execution, prepared.routeBasis);
      const candidate = prepared.routeBasis.candidates[0]!;
      const checkedOptions = {
        inputLimit: candidate.contextWindowTokens - candidate.maxOutputTokens,
        count: estimateStoryTokens,
        countMode: "estimated" as const,
        safetyAllowanceTokens: estimatedInputSafetyAllowanceTokens,
        contextWindowTokens: candidate.contextWindowTokens,
        output: request.budgetOutput ?? { kind: "story_append" as const }
      };
      if (selection.kind === "model") {
        assertDirectResponseContractRouteBasisAuthority(frozenResponseContracts.queuedPolicy, prepared.routeBasis);
        if (deriveTextExecutionPlan(prepared.routeBasis, trustedOperationPrompt).planHash !== plan.planHash) {
          throw new Error("Direct response-contract basis or plan identity changed.");
        }
      }
      const preparedRequest = selection.kind === "openrouter_preset"
        ? serializeCheckedBoundFrozenPresetProviderRequest(profile, canonicalRequest, {
          frozen: frozenResponseContracts, routeBasis: prepared.routeBasis, plan,
          invocationKey: identity.invocationKey, operation: identity.operation,
          trustedOperationPrompt
        }, checkedOptions)
        : serializeCheckedProviderRequest(profile, canonicalRequest, {
          ...checkedOptions,
          responseContract: bindFrozenResponseContractInvocationV2({
            frozen: frozenResponseContracts, routeBasis: prepared.routeBasis, plan,
            invocationKey: identity.invocationKey, operation: identity.operation,
            trustedOperationPrompt
          })
        });
      return options.preparedExecutor!.execute({
        plan, operation: identity.operation, invocationKey: identity.invocationKey,
        frozenResponseContracts, routeBasis: prepared.routeBasis, trustedOperationPrompt,
        ownerUserId: input.ownerUserId, providerProfileId: input.execution.id,
        request: executorRequest, preparedRequest,
        logicalReservation: {
          kind: "direct",
          ownerUserId: input.ownerUserId,
          requestScopeId,
          invocationId,
          operation: repair ? "repair" : "initial",
          ...(input.campaign ? { campaign: { ...input.campaign, providerProfileId: input.execution.id } } : {}),
          ...(input.singleDispatchScopeId ? { singleDispatch: true as const } : {})
        }
      });
    }
  });
}
