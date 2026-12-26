import { castStoryMemoryProtocolVersion } from "../../../packages/contracts/src/story-prompt.js";
import {
  createGenerationApplication,
  GenerationApplicationError,
  type GenerationApplication,
  type GenerationCommandRepository
} from "../../../packages/application/src/index.js";
import { createPostgresGenerationCommandRepository, resolveTextProviderId } from "../../../packages/database/src/generation-repository.js";
import type { PostgresGenerationCommandRepositoryDependencies, PreparedQueuedTextExecution } from "../../../packages/database/src/generation-repository.js";
import { resolveStoryMemoryPromptSnapshot, resolveStoryPromptSnapshot } from "../../../packages/database/src/prompt-repository.js";
import type { DatabasePool } from "../../../packages/database/src/pool.js";
import { resolveStoryMemoryPolicySnapshot, type StoryMemoryOperatorConfig } from "../../../packages/database/src/story-memory-policy-repository.js";
import { resolveCharacterTracking, type CharacterTrackingSetting } from "../../../packages/contracts/src/campaign-character-settings.js";
import { effectiveProviderConfigurationFingerprint } from "../../../packages/contracts/src/story-memory-policy.js";
import { resolveEffectiveContextWindowTokens } from "../../../packages/story-engine/src/index.js";
import type { ApiGenerationProviderCollaborators } from "./provider-application-composition.js";
import { generationProviderFingerprint, queuedResponseContractPolicy, responseContractInvocationClosure } from "./generation-response-contract.js";
import { resolveTextExecutionRouteBasis } from "./provider-preset-resolution.js";
import { STORY_PRESET_ROUTE_PROTOCOL_V2 } from "../../../packages/contracts/src/text-execution-plan.js";
import { normalizeTextSelection } from "../../../packages/contracts/src/provider-selection.js";
import { normalizeNewTextResponsePolicy, resolveResponseContractAdmission } from "../../../packages/application/src/providers/response-format.js";
import { getProviderOutputSchema } from "../../../packages/story-engine/src/provider-output-schema.js";
import { getProviderOutputSchemaV2, openAiFineTuneRejectsOperation, selectProviderOutputSchemaV2, type ProviderOutputSchemaV2 } from "../../../packages/contracts/src/provider-output-schema.js";
import { acceptsSchemasV1 } from "../../../packages/contracts/src/compatible-server.js";
import { capabilityRouteConfigHash, providerStreamingEnabled } from "../../../packages/contracts/src/provider-capability-identity.js";
import { responseContractInvocationClosureV2 } from "./generation-response-contract.js";
import { resolveEffectiveTextExecutionOverrides } from "./text-execution-overrides.js";
import { createAuxiliaryTurnPreparation } from "./auxiliary-choice-repair.js";
import { disabledContinuityReviewExecution, resolveContinuityReviewExecution } from "./continuity-review-execution.js";
import { resolveGenerationResponseContractsV2 } from "./generation-response-contract.js";
import { queuedResponsePolicyV2Schema } from "../../../packages/contracts/src/generation-response-contract.js";
import { continuityReviewExecutionPolicySchema } from "../../../packages/contracts/src/continuity-review-execution.js";
import { acceptsResponseContracts, acceptsResponseContractsV1, type ResponseContractProviderType } from "../../../packages/contracts/src/text-provider-capabilities.js";
import type { ResponseFormatEligibility, ResponseFormatEligibilityV2, ResponseSchemaOperation } from "../../../packages/contracts/src/text-response-format.js";

function verifiedSchema(providerType: string, operation: ProviderOutputSchemaV2["operation"], eligibility: ResponseFormatEligibility | ResponseFormatEligibilityV2): boolean {
  // OpenRouter requires model inventory evidence before any schema version can qualify.
  if (providerType === "openrouter") {
    if (eligibility.reason === "not_advertised") {
      throw new GenerationApplicationError("conflict", { reason: "required_response_schema_unsupported", operation });
    }
    if (eligibility.reason === "missing_metadata" || eligibility.reason === "unresolved_model" || eligibility.reason === "discovery_unavailable") {
      throw new GenerationApplicationError("conflict", { reason: "required_response_schema_inventory_unavailable", operation });
    }
  }
  return eligibility.status === "verified" && Boolean(eligibility.verification);
}

function unavailableSchema(providerType: string, model: string, operation: ProviderOutputSchemaV2["operation"]): GenerationApplicationError {
  if (providerType === "openai" && openAiFineTuneRejectsOperation(operation, model)) {
    return new GenerationApplicationError("conflict", { reason: "required_response_schema_incompatible", operation });
  }
  return new GenerationApplicationError("conflict", { reason: "required_response_schema_unverified", operation });
}

export type ApiGenerationCompositionFactories = Readonly<{
  createCommandRepository(pool: DatabasePool): GenerationCommandRepository;
  createApplication(repository: GenerationCommandRepository): GenerationApplication;
}>;

const productionFactories: ApiGenerationCompositionFactories = {
  createCommandRepository: () => {
    throw new Error("Provider collaborators are required.");
  },
  createApplication: createGenerationApplication
};

/**
 * Queue metadata is derived from the same transaction-local profile read that
 * selected the campaign provider.  It intentionally keeps the profile's base
 * cap separate from the caller's selected-model cap used in the fingerprint.
 */
export function createQueuedResponsePolicyResolver(
  providers: ApiGenerationProviderCollaborators,
  nativeTextExecutionPlanAdmission = false
): NonNullable<PostgresGenerationCommandRepositoryDependencies["resolveQueuedResponsePolicy"]> {
  return async (client, scope) => {
    const profile = await providers.loadQueuedTextProfile(client, scope.ownerUserId, scope.providerProfileId, scope.requestedModel);
    const preparedTextExecution = scope.preparedTextExecution;
    const selection = preparedTextExecution?.selection ?? (scope.requestedModel.trim() ? normalizeTextSelection({
      providerType: profile.providerType,
      providerRole: "text",
      defaultModel: scope.requestedModel
    }) : profile.textSelection) ?? normalizeTextSelection({
      providerType: profile.providerType,
      providerRole: "text",
      defaultModel: scope.requestedModel.trim() || profile.model
    });
    if (!nativeTextExecutionPlanAdmission && selection.kind === "openrouter_preset") {
      throw new GenerationApplicationError("conflict", { reason: "native_text_execution_unavailable" });
    }
    const configuredPolicy = profile.configuration.textResponseFormatPolicy as "legacy" | "auto" | "required" | undefined;
    // Manifest profiles saved before named verification had only Legacy JSON.
    if (profile.providerType === "manifest" && configuredPolicy === undefined) return undefined;
    // Required Model/Preset normalization belongs to the native admission
    // path. Until that gate is enabled, preserve the profile's historical
    // v1/legacy response-format choice rather than making a preset silently
    // enter a partial required-contract workflow.
    const policy = nativeTextExecutionPlanAdmission
      ? normalizeNewTextResponsePolicy(selection, configuredPolicy)
      : configuredPolicy;
    if (nativeTextExecutionPlanAdmission && policy === "required") {
      if (!preparedTextExecution || preparedTextExecution.providerProfileId !== profile.id
        || preparedTextExecution.authorityRevision !== profile.authorityRevision
        || preparedTextExecution.endpointIdentity !== (profile.endpointIdentity ?? profile.id)) {
        throw new GenerationApplicationError("conflict", { reason: "provider_profile_changed_refresh_required" });
      }
      // A dedicated reviewer already froze its own contracts. Only the default review path calls the writer.
      const reviewer = preparedTextExecution.continuityReviewExecution;
      const invocationKeys = responseContractInvocationClosureV2({
        streamingPrimary: providerStreamingEnabled(profile.configuration),
        storyOnly: scope.generationPolicy.playMode === "story_only",
        continuityReview: reviewer?.enabled && reviewer.primary?.responseContracts.contracts["continuity_review:nonstream"]
          ? "off" : scope.storyMemoryPolicy?.policy.continuityReview ?? "off"
      });
      if (selection.kind === "openrouter_preset") {
        const routeBasis = preparedTextExecution.routeBasis;
        if (!routeBasis || !routeBasis.authorityRevision || !routeBasis.profileRevision || !profile.executionRevision || !profile.authorityRevision) {
          throw new GenerationApplicationError("conflict", { reason: "provider_profile_changed_refresh_required" });
        }
        return {
          version: 2 as const,
          policy: "required" as const,
          providerProfileId: profile.id,
          admission: { mode: "json_schema" as const, basis: "preset_trusted" as const },
          authority: {
            kind: "preset_trusted" as const,
            routeBasisHash: routeBasis.routeBasisHash,
            selection: { kind: "openrouter_preset" as const, slug: selection.slug },
            endpointReference: routeBasis.endpointReference,
            credentialReference: routeBasis.credentialReference,
            authorityRevision: routeBasis.authorityRevision,
            profileRevision: routeBasis.profileRevision
          },
          operationClosureVersion: 2 as const,
          invocationKeys: [...invocationKeys]
        };
      }
      const routeBasis = preparedTextExecution.routeBasis;
      if (routeBasis && (routeBasis.selection.kind !== "model" || routeBasis.selection.modelId !== selection.modelId)) {
        throw new GenerationApplicationError("conflict", { reason: "provider_profile_changed_refresh_required" });
      }
      const routeConfigHash = capabilityRouteConfigHash(profile.configuration);
      const eligibility = (operation: Parameters<typeof getProviderOutputSchemaV2>[0], streaming: boolean, schema: ProviderOutputSchemaV2) => providers.responseFormatCapabilities.eligibilityV2({
        advertisement: preparedTextExecution.advertisement,
        providerType: profile.providerType as ResponseContractProviderType,
        endpointIdentity: profile.endpointIdentity ?? "",
        apiRootIdentity: profile.apiRootIdentity,
        model: selection.modelId,
        routeConfigHash,
        adapterProtocol: "text-schema-adapter-v2",
        operation,
        schemaHash: schema.schemaHash,
        streaming,
        now: providers.responseFormatCapabilities.now()
      });
      const keysByOperation = new Map<Parameters<typeof getProviderOutputSchemaV2>[0], boolean[]>();
      for (const key of invocationKeys) {
        const [operation, delivery] = key.split(":") as [Parameters<typeof getProviderOutputSchemaV2>[0], "stream" | "nonstream"];
        keysByOperation.set(operation, [...(keysByOperation.get(operation) ?? []), delivery === "stream"]);
      }
      // Do not save a partial direct-model closure. Every current operation is
      // checked against its advertised capability and exact file verification
      // before the insert transaction captures its authority. One version is
      // chosen per operation, the same way the resolver chooses one later.
      const chosenSchemas = new Map<Parameters<typeof getProviderOutputSchemaV2>[0], ProviderOutputSchemaV2>();
      for (const [operation, streamings] of keysByOperation) {
        const selected = selectProviderOutputSchemaV2(operation, (schema) => streamings.every((streaming) =>
          verifiedSchema(profile.providerType, operation, eligibility(operation, streaming, schema))));
        if (!selected) throw unavailableSchema(profile.providerType, selection.modelId, operation);
        chosenSchemas.set(operation, selected);
      }
      const admission = resolveResponseContractAdmission({
        selection,
        directEligibility: () => eligibility("story", false, chosenSchemas.get("story")!)
      });
      return {
        version: 2 as const,
        policy: "required" as const,
        providerProfileId: profile.id,
        admission,
        authority: {
          kind: "model_verified" as const,
          providerProfileId: profile.id,
          providerType: profile.providerType as ResponseContractProviderType,
          endpointIdentity: profile.endpointIdentity ?? "",
          model: selection.modelId,
          providerConfigurationHash: effectiveProviderConfigurationFingerprint({
            providerId: profile.id, providerType: profile.providerType, endpointIdentity: profile.endpointIdentity ?? "",
            model: selection.modelId, contextWindowTokens: profile.contextWindowTokens, maxOutputTokens: profile.maxOutputTokens,
            temperature: profile.temperature, requestTimeoutMs: profile.requestTimeoutMs, configuration: profile.configuration,
            effectiveContextWindowTokens: resolveEffectiveContextWindowTokens(profile.contextWindowTokens, scope.modelContextWindowTokens),
            inputSafetyPolicy: "estimated_20_percent_plus_1024"
          }),
          routeConfigHash,
          verificationRegistryHash: providers.responseFormatCapabilities.registryDigest,
          authorityRevision: preparedTextExecution.authorityRevision,
          ...(routeBasis ? { routeBasisHash: routeBasis.routeBasisHash } : {})
        },
        operationClosureVersion: 2 as const,
        invocationKeys: [...invocationKeys]
      };
    }
    if (policy === "legacy") return undefined;
    // Only V1 contracts can be queued here. Native OpenAI and Anthropic require
    // an explicitly selected Legacy policy or the verified V2 path above. So does a server that gets no V1 schema when
    // a schema is required. With Auto its V1 contracts ask for plain JSON.
    if (acceptsResponseContracts(profile.providerType) && (!acceptsResponseContractsV1(profile.providerType)
      || (policy === "required" && !acceptsSchemasV1(profile.configuration)))) {
      throw new GenerationApplicationError("conflict", { reason: "response_schema_v2_required" });
    }
    const invocationKeys = responseContractInvocationClosure({
      streamingPrimary: providerStreamingEnabled(profile.configuration),
      storyOnly: scope.generationPolicy.playMode === "story_only",
      continuityReview: scope.storyMemoryPolicy?.policy.continuityReview ?? "off"
    });
    // The worker would stop this turn before it sends anything, and another try could not help.
    if (policy === "required") {
      const listed = scope.modelAdvertisement;
      const advertisement = listed?.providerProfileId === profile.id && listed.model === profile.model ? listed.advertisement : null;
      for (const key of invocationKeys) {
        const [operation, delivery] = key.split(":") as [ResponseSchemaOperation, "stream" | "nonstream"];
        const schema = getProviderOutputSchema(operation);
        if (!verifiedSchema(profile.providerType, operation, providers.responseFormatCapabilities.eligibility({
          advertisement,
          providerType: profile.providerType as ResponseContractProviderType,
          endpointIdentity: profile.endpointIdentity ?? "",
          apiRootIdentity: profile.apiRootIdentity,
          model: profile.model,
          routeConfigHash: capabilityRouteConfigHash(profile.configuration),
          adapterProtocol: "text-schema-adapter-v1",
          operation,
          schemaHash: schema.schemaHash,
          streaming: delivery === "stream",
          now: providers.responseFormatCapabilities.now(),
          nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects
        }))) throw unavailableSchema(profile.providerType, profile.model, operation);
      }
    }
    const configurationHash = generationProviderFingerprint(profile, preparedTextExecution?.routeBasis, scope.modelContextWindowTokens);
    return queuedResponseContractPolicy({
      policy,
      profile: { id: profile.id, providerType: profile.providerType, model: profile.model,
        endpointIdentity: profile.endpointIdentity ?? "", configurationHash },
      verificationRegistryHash: providers.responseFormatCapabilities.registryDigest,
      invocationKeys
    });
  };
}

/**
 * What the model list says about the model of a new job, read before the enqueue transaction:
 * - Whether an OpenRouter model has a cache-write price. Such a model caches only when the request carries a marker; the
 *   job freezes the answer so every request to it carries the same bytes.
 * - What a model advertises whose profile requires a verified schema, so that a turn that cannot get one is refused
 *   before it is queued.
 * A preset, or a list that cannot be read, says nothing, and the request is written as before.
 */
export function createQueuedModelListingReader(
  pool: DatabasePool,
  providers: Pick<ApiGenerationProviderCollaborators, "execution" | "responseFormatInventory">
): NonNullable<PostgresGenerationCommandRepositoryDependencies["readQueuedModelListing"]> {
  const nothing = { cacheMarkerModel: null, modelAdvertisement: null };
  return async (scope) => {
    try {
      const campaign = await pool.query<{ textProviderProfileId: string | null }>(
        `SELECT text_provider_profile_id AS "textProviderProfileId" FROM campaigns WHERE id=$1 AND owner_user_id=$2`,
        [scope.campaignId, scope.ownerUserId]
      );
      if (!campaign.rows[0]) return nothing;
      const providerProfileId = await resolveTextProviderId(pool, scope.ownerUserId,
        scope.requestedProviderProfileId ?? campaign.rows[0].textProviderProfileId);
      if (!providerProfileId) return nothing;
      const profile = await providers.execution.text({ ownerUserId: scope.ownerUserId }, providerProfileId, "text", undefined);
      const openRouter = profile.providerType === "openrouter";
      const requiresSchema = profile.configuration.textResponseFormatPolicy === "required" && acceptsResponseContractsV1(profile.providerType);
      if (!openRouter && !requiresSchema) return nothing;
      const selection = scope.requestedTextSelection ?? (scope.requestedModel.trim()
        ? normalizeTextSelection({ providerType: profile.providerType, providerRole: "text", defaultModel: scope.requestedModel })
        : profile.textSelection ?? normalizeTextSelection({ providerType: profile.providerType, providerRole: "text", defaultModel: profile.model }));
      if (selection.kind !== "model") return nothing;
      const inventory = await providers.responseFormatInventory.listModels({ ownerUserId: scope.ownerUserId, providerProfileId, providerRole: "text",
        ...(requiresSchema ? { directModel: selection.modelId } : {}) });
      const listed = inventory.models.filter((model) => model.id === selection.modelId);
      return {
        cacheMarkerModel: openRouter && listed.some((model) => model.promptCacheWritePriced === true) ? selection.modelId : null,
        modelAdvertisement: requiresSchema
          ? { providerProfileId, model: selection.modelId, advertisement: listed[0]?.responseFormatAdvertisement ?? null } : null
      };
    } catch {
      return nothing;
    }
  };
}

/**
 * Resolves remote preset/model metadata before the command repository acquires
 * campaign locks. The matching verifier below only performs a local profile
 * read, so an unavailable remote endpoint can never extend a DB transaction.
 */
function createQueuedTextExecutionPreparation(
  pool: DatabasePool,
  providers: ApiGenerationProviderCollaborators,
): Pick<PostgresGenerationCommandRepositoryDependencies, "prepareQueuedTextExecution" | "verifyQueuedTextExecution"> {
  return {
    prepareQueuedTextExecution: async (scope): Promise<PreparedQueuedTextExecution | undefined> => {
      const campaign = await pool.query<{ textProviderProfileId: string | null; continuityReviewMode: "off" | "observe" | "enforce" | null }>(
        `SELECT campaign.text_provider_profile_id AS "textProviderProfileId", enrollment.review_mode AS "continuityReviewMode"
           FROM campaigns campaign
           LEFT JOIN campaign_story_memory_enrollments enrollment
             ON enrollment.campaign_id=campaign.id AND enrollment.owner_user_id=campaign.owner_user_id
          WHERE campaign.id=$1 AND campaign.owner_user_id=$2`,
        [scope.campaignId, scope.ownerUserId]
      );
      if (!campaign.rows[0]) throw new GenerationApplicationError("not_found", { campaignId: scope.campaignId });
      const providerProfileId = await resolveTextProviderId(
        pool,
        scope.ownerUserId,
        scope.requestedProviderProfileId ?? campaign.rows[0]?.textProviderProfileId,
      );
      if (!providerProfileId) return undefined;
      const defaultProfile = await providers.execution.text({ ownerUserId: scope.ownerUserId }, providerProfileId, "text", undefined);
      // Typed request selections win. The legacy model field is normalized
      // only through its exact compatibility alias, so @preset/slug remains a
      // preset and is never mistaken for a model ID.
      const selection = scope.requestedTextSelection ?? (scope.requestedModel.trim()
        ? normalizeTextSelection({ providerType: defaultProfile.providerType, providerRole: "text", defaultModel: scope.requestedModel })
        : defaultProfile.textSelection ?? normalizeTextSelection({ providerType: defaultProfile.providerType, providerRole: "text", defaultModel: defaultProfile.model }));
      // Loading the selected direct model is part of the capture.  In
      // particular, a request-level selection must not inherit the profile's
      // default-model settings while the queue persists a different model.
      const profile = selection.kind === "model"
        ? await providers.execution.text({ ownerUserId: scope.ownerUserId }, providerProfileId, "text", selection.modelId)
        : defaultProfile;
      if (!profile.executionRevision || !profile.authorityRevision) {
        throw new GenerationApplicationError("conflict", { reason: "provider_profile_changed_refresh_required" });
      }
      const overrides = resolveEffectiveTextExecutionOverrides({
        execution: defaultProfile,
        selection,
        ...(scope.requestedTextExecutionOverrides === undefined
          ? {}
          : { requestOverrides: scope.requestedTextExecutionOverrides })
      });
      // The reviewer and writer can share a single list on the same profile.
      // A restricted list is deliberately never cached across queue requests.
      let directInventory: ReturnType<typeof providers.responseFormatInventory.listModels> | undefined;
      const listForPreparation = (ownerUserId: string, id: string) => {
        const request = { ownerUserId, providerProfileId: id, providerRole: "text" as const };
        if (selection.kind !== "model" || ownerUserId !== scope.ownerUserId || id !== providerProfileId) {
          return providers.responseFormatInventory.listModels(request);
        }
        return directInventory ??= providers.responseFormatInventory.listModels({ ...request, directModel: selection.modelId });
      };
      const reviewerAdvertisements = new Map<string, NonNullable<Awaited<ReturnType<typeof providers.responseFormatInventory.listModels>>["models"][number]["responseFormatAdvertisement"]>>();
      const reviewMode = campaign.rows[0].continuityReviewMode ?? "off";
      const rawReviewerPolicy = reviewMode === "off" ? undefined : defaultProfile.configuration.continuityReviewExecutionPolicy;
      const reviewerPolicy = rawReviewerPolicy == null ? undefined : continuityReviewExecutionPolicySchema.parse(rawReviewerPolicy);
      if (reviewerPolicy && (!defaultProfile.executionRevision || !defaultProfile.authorityRevision)) {
        throw new GenerationApplicationError("conflict", { reason: "provider_profile_changed_refresh_required" });
      }
      const continuityReviewExecution = reviewMode === "off"
        ? disabledContinuityReviewExecution()
        : reviewerPolicy
        ? await resolveContinuityReviewExecution({
          profile: {
            ownerUserId: scope.ownerUserId, providerProfileId, profileRevision: defaultProfile.executionRevision!, configuration: defaultProfile.configuration,
            authorityRevision: defaultProfile.authorityRevision!, providerType: defaultProfile.providerType,
            selection: defaultProfile.textSelection ?? normalizeTextSelection({ providerType: defaultProfile.providerType, providerRole: "text", defaultModel: defaultProfile.model }),
            contextWindowTokens: defaultProfile.contextWindowTokens, maxOutputTokens: defaultProfile.maxOutputTokens,
            endpointReference: defaultProfile.endpointIdentity ?? defaultProfile.id, credentialReference: defaultProfile.id,
            requestTimeoutMs: defaultProfile.requestTimeoutMs, parameters: { temperature: defaultProfile.temperature },
            protocolVersion: "continuity-review-route-basis-v1"
          },
          policy: reviewerPolicy,
          ports: {
            resolvePreset: async ({ ownerUserId, providerProfileId: id, slug }) =>
              (await providers.responseFormatInventory.getPreset({ ownerUserId, providerProfileId: id, slug })).preset,
            discoverModels: async ({ ownerUserId, providerProfileId: id, modelIds }) => {
              const inventory = await listForPreparation(ownerUserId, id);
              for (const model of inventory.models) if (model.responseFormatAdvertisement) reviewerAdvertisements.set(model.id, model.responseFormatAdvertisement);
              return inventory.models.filter((model) => modelIds.includes(model.id)).map((model) => ({ id: model.id,
                ...(model.contextWindowTokens === undefined ? {} : { contextWindowTokens: model.contextWindowTokens }) }));
            }
          },
          prepareResponseContracts: async (routeBasis, reviewerSelection) => {
            if (!profile.executionRevision || !profile.authorityRevision) {
              throw new GenerationApplicationError("conflict", { reason: "provider_profile_changed_refresh_required" });
            }
            const selectedCandidate = routeBasis.candidates[0]!;
            const invocationKeys = ["continuity_review:nonstream"] as const;
            const admission = reviewerSelection.kind === "openrouter_preset"
              ? { mode: "json_schema" as const, basis: "preset_trusted" as const }
              : (() => {
                const routeConfigHash = capabilityRouteConfigHash(defaultProfile.configuration);
                const advertisement = reviewerAdvertisements.get(reviewerSelection.modelId) ?? null;
                const eligible = (schema: ProviderOutputSchemaV2) => providers.responseFormatCapabilities.eligibilityV2({
                  advertisement,
                  providerType: defaultProfile.providerType as ResponseContractProviderType,
                  endpointIdentity: defaultProfile.endpointIdentity ?? "",
                  apiRootIdentity: defaultProfile.apiRootIdentity,
                  model: reviewerSelection.modelId,
                  routeConfigHash,
                  adapterProtocol: "text-schema-adapter-v2",
                  operation: "continuity_review", schemaHash: schema.schemaHash, streaming: false,
                  now: providers.responseFormatCapabilities.now()
                });
                const schema = selectProviderOutputSchemaV2("continuity_review", (candidate) =>
                  verifiedSchema(defaultProfile.providerType, "continuity_review", eligible(candidate)));
                if (!schema) throw unavailableSchema(defaultProfile.providerType, reviewerSelection.modelId, "continuity_review");
                return resolveResponseContractAdmission({ selection: reviewerSelection, directEligibility: () => eligible(schema) });
              })();
            const routeConfigHash = capabilityRouteConfigHash(defaultProfile.configuration);
            const queuedPolicy = queuedResponsePolicyV2Schema.parse({
              version: 2, policy: "required", providerProfileId: defaultProfile.id, admission,
              authority: reviewerSelection.kind === "openrouter_preset" ? {
                kind: "preset_trusted", routeBasisHash: routeBasis.routeBasisHash, selection: reviewerSelection,
                endpointReference: routeBasis.endpointReference, credentialReference: routeBasis.credentialReference,
                authorityRevision: routeBasis.authorityRevision, profileRevision: routeBasis.profileRevision
              } : {
                kind: "model_verified", providerProfileId: defaultProfile.id, providerType: defaultProfile.providerType,
                endpointIdentity: defaultProfile.endpointIdentity ?? "", model: reviewerSelection.modelId,
                providerConfigurationHash: effectiveProviderConfigurationFingerprint({
                  providerId: defaultProfile.id, providerType: defaultProfile.providerType,
                  endpointIdentity: defaultProfile.endpointIdentity ?? "", model: reviewerSelection.modelId,
                  contextWindowTokens: defaultProfile.contextWindowTokens, maxOutputTokens: selectedCandidate.maxOutputTokens,
                  temperature: routeBasis.parameters.temperature ?? defaultProfile.temperature,
                  requestTimeoutMs: routeBasis.requestTimeoutMs, configuration: defaultProfile.configuration,
                  effectiveContextWindowTokens: selectedCandidate.contextWindowTokens,
                  inputSafetyPolicy: "estimated_20_percent_plus_1024"
                }),
                routeConfigHash, verificationRegistryHash: providers.responseFormatCapabilities.registryDigest,
                authorityRevision: routeBasis.authorityRevision!, routeBasisHash: routeBasis.routeBasisHash
              },
              operationClosureVersion: 2, invocationKeys
            });
            return resolveGenerationResponseContractsV2({
              queuedPolicy, routeProtocolVersion: routeBasis.protocolVersion,
              eligible: (_operation, _streaming, schema) => {
                const advertisement = reviewerAdvertisements.get(reviewerSelection.kind === "model" ? reviewerSelection.modelId : "") ?? null;
                return providers.responseFormatCapabilities.eligibilityV2({ advertisement,
                  providerType: defaultProfile.providerType as ResponseContractProviderType,
                  endpointIdentity: defaultProfile.endpointIdentity ?? "",
                  apiRootIdentity: defaultProfile.apiRootIdentity,
                  model: reviewerSelection.kind === "model" ? reviewerSelection.modelId : `@preset/${reviewerSelection.slug}`,
                  routeConfigHash, adapterProtocol: "text-schema-adapter-v2", operation: "continuity_review",
                  schemaHash: schema.schemaHash, streaming: false, now: providers.responseFormatCapabilities.now() });
              },
              capabilityEvidenceHash: providers.responseFormatCapabilities.registryDigest
            });
          }
        })
        : undefined;
      if (selection.kind === "model") {
        const inventory = await listForPreparation(scope.ownerUserId, providerProfileId);
        const selected = inventory.models.find((candidate) => candidate.id === selection.modelId);
        // A direct Model has no preset provenance, but it still needs the
        // same immutable execution snapshot as a preset.  This canonical
        // single-candidate basis freezes the selected model, budgets and
        // ordinary parameters; it is not a preset route basis and does not
        // participate in capability admission.
        const routeBasis = await resolveTextExecutionRouteBasis({
          profile: {
            ownerUserId: scope.ownerUserId, providerProfileId, profileRevision: profile.executionRevision, configuration: profile.configuration,
            authorityRevision: profile.authorityRevision, providerType: profile.providerType, selection,
            contextWindowTokens: profile.contextWindowTokens, maxOutputTokens: profile.maxOutputTokens,
            endpointReference: profile.endpointIdentity ?? profile.id, credentialReference: profile.id,
            requestTimeoutMs: profile.requestTimeoutMs, parameters: { temperature: profile.temperature },
            protocolVersion: "text-execution-route-basis-v2"
          },
          ports: {
            resolvePreset: async () => { throw new Error("A direct Model must not resolve a preset."); },
            discoverModels: async ({ modelIds }) => {
              return inventory.models.filter((candidate) => modelIds.includes(candidate.id)).map((candidate) => ({ id: candidate.id,
                ...(candidate.contextWindowTokens === undefined ? {} : { contextWindowTokens: candidate.contextWindowTokens }) }));
            }
          },
          ...(overrides === undefined ? {} : { overrides })
        }).catch((error: unknown) => {
          throw (error as { code?: unknown } | null)?.code === "context_window_too_small"
            ? new GenerationApplicationError("conflict", { reason: "context_window_too_small" }) : error;
        });
        return {
          providerProfileId,
          selection,
          executionRevision: profile.executionRevision,
          authorityRevision: profile.authorityRevision,
          endpointIdentity: profile.endpointIdentity ?? profile.id,
          advertisement: selected?.responseFormatAdvertisement ?? null,
          ...(profile.providerType === "openrouter" && selected?.promptCacheWritePriced === true ? { cacheMarkerModel: selection.modelId } : {}),
          routeBasis
          , ...(continuityReviewExecution ? { continuityReviewExecution } : {})
        };
      }
      const routeBasis = await resolveTextExecutionRouteBasis({
        profile: {
          ownerUserId: scope.ownerUserId, providerProfileId, profileRevision: profile.executionRevision, configuration: profile.configuration,
          authorityRevision: profile.authorityRevision,
          providerType: profile.providerType, selection, contextWindowTokens: profile.contextWindowTokens,
          maxOutputTokens: profile.maxOutputTokens, endpointReference: profile.endpointIdentity ?? profile.id,
          credentialReference: profile.id, requestTimeoutMs: profile.requestTimeoutMs,
          parameters: { temperature: profile.temperature }, presetRouting: "openrouter",
          protocolVersion: STORY_PRESET_ROUTE_PROTOCOL_V2
        },
        ports: {
          resolvePreset: async ({ ownerUserId, providerProfileId: id, slug }) =>
            (await providers.responseFormatInventory.getPreset({ ownerUserId, providerProfileId: id, slug })).preset,
          discoverModels: async ({ ownerUserId, providerProfileId: id, modelIds }) => {
            const inventory = await providers.responseFormatInventory.listModels({ ownerUserId, providerProfileId: id, providerRole: "text" });
            return inventory.models.filter((model) => modelIds.includes(model.id)).map((model) => ({ id: model.id,
              ...(model.contextWindowTokens === undefined ? {} : { contextWindowTokens: model.contextWindowTokens }) }));
          }
        },
        ...(overrides === undefined ? {} : { overrides })
      });
      return {
        providerProfileId,
        selection,
        executionRevision: profile.executionRevision,
        authorityRevision: profile.authorityRevision,
        endpointIdentity: profile.endpointIdentity ?? profile.id,
        advertisement: null,
        routeBasis
        , ...(continuityReviewExecution ? { continuityReviewExecution } : {})
      };
    },
    verifyQueuedTextExecution: async (client, scope) => {
      const prepared = scope.preparedTextExecution;
      const profile = await providers.loadQueuedTextProfile(client, scope.ownerUserId, scope.providerProfileId,
        prepared.selection.kind === "model" ? prepared.selection.modelId : undefined);
      if (profile.id !== scope.providerProfileId || profile.id !== prepared.providerProfileId
        || profile.authorityRevision !== prepared.authorityRevision
        || (profile.endpointIdentity ?? profile.id) !== prepared.endpointIdentity) return false;
      if (!prepared.routeBasis) return false;
      return prepared.routeBasis.profileRevision === prepared.executionRevision
        && prepared.routeBasis.authorityRevision === prepared.authorityRevision
        && prepared.routeBasis.endpointReference === prepared.endpointIdentity
        && prepared.routeBasis.credentialReference === profile.id
        && prepared.routeBasis.selection.kind === prepared.selection.kind
        && (prepared.selection.kind !== "model" || (prepared.routeBasis.selection.kind === "model"
          && prepared.routeBasis.selection.modelId === prepared.selection.modelId));
    }
  };
}

export type ApiGenerationOperatorConfig = StoryMemoryOperatorConfig & Readonly<{
  /** Cast editing is installed. Independent of cast context and Story Memory (D33, R1c Ruling 5). */
  pointOfViewContextEnabled?: boolean;
  /** Installation auto-match; with the other cast flags it resolves the campaign's Character tracking level. */
  castAutoMatchEnabled?: boolean;
}>;

export function createApiGenerationApplication(
  pool: DatabasePool,
  providers: ApiGenerationProviderCollaborators,
  factories: ApiGenerationCompositionFactories = productionFactories,
  operatorConfig?: ApiGenerationOperatorConfig,
  /** Task 4/5 owns the production admission gate. Tests may opt in to exercise persistence. */
  nativeTextExecutionPlanAdmission = false
): GenerationApplication {
  // Callers may pass already-resolved operator settings. The safe legacy
  // default keeps isolated factory composition from reading process env.
  const resolvedOperatorConfig: ApiGenerationOperatorConfig = operatorConfig ?? { installedCapability: null, enforceEnabled: false };
  const repository = factories === productionFactories
    ? createPostgresGenerationCommandRepository(pool, {
      resolvePromptSnapshot: async (client, ownerUserId, campaignId, storyMemoryPolicy) => storyMemoryPolicy
        ? resolveStoryMemoryPromptSnapshot(client, { ownerUserId, scope: "campaign", campaignId }, storyMemoryPolicy.policy.continuityReview, storyMemoryPolicy.castContext === true, castStoryMemoryProtocolVersion(storyMemoryPolicy.promptProtocol))
        : resolveStoryPromptSnapshot(client, { ownerUserId, scope: "campaign", campaignId }),
      promptProtocolVersion: providers.promptTools.protocolVersion,
      resolveStoryMemoryPolicySnapshot: (client, scope) => resolveStoryMemoryPolicySnapshot(client, scope, {
         installedCapability: resolvedOperatorConfig.installedCapability,
         enforceEnabled: resolvedOperatorConfig.enforceEnabled,
         castContextEnabled: resolvedOperatorConfig.castContextEnabled === true,
         castEditingEnabled: resolvedOperatorConfig.castEditingEnabled === true,
         castDiscoveryEnabled: resolvedOperatorConfig.castDiscoveryEnabled === true,
         historyCoverageEnabled: resolvedOperatorConfig.historyCoverageEnabled !== false
      }),
      // The campaign's Character tracking level grants the Point-of-View block and it has its Starting Character cast row.
      usesPointOfViewContext: async (client, scope) => {
        const campaign = (await client.query<{ character_tracking: CharacterTrackingSetting | null; has_starting_character: boolean }>(
          `SELECT campaign.character_tracking, EXISTS (SELECT 1 FROM campaign_cast_characters cast_character
              WHERE cast_character.owner_user_id = campaign.owner_user_id AND cast_character.campaign_id = campaign.id
                AND cast_character.origin->>'kind' = 'protagonist') AS has_starting_character
             FROM campaigns campaign WHERE campaign.owner_user_id = $1 AND campaign.id = $2`,
          [scope.ownerUserId, scope.campaignId]
        )).rows[0];
        return campaign !== undefined && campaign.has_starting_character && resolveCharacterTracking({
          castEditingEnabled: resolvedOperatorConfig.pointOfViewContextEnabled === true,
          castDiscoveryEnabled: resolvedOperatorConfig.castDiscoveryEnabled === true,
          castAutoMatchEnabled: resolvedOperatorConfig.castAutoMatchEnabled === true,
          castContextEnabled: resolvedOperatorConfig.castContextEnabled === true
        }, campaign.character_tracking).pointOfView;
      },
      resolveQueuedResponsePolicy: createQueuedResponsePolicyResolver(providers, nativeTextExecutionPlanAdmission),
      readQueuedModelListing: createQueuedModelListingReader(pool, providers),
      ...(nativeTextExecutionPlanAdmission ? createQueuedTextExecutionPreparation(pool, providers) : {}),
      prepareAuxiliaryTextExecution: createAuxiliaryTurnPreparation(pool, providers, { nativePlans: nativeTextExecutionPlanAdmission }),
      readTurnReportedCosts: (ownerUserId, campaignId, turnIds) => providers.reads.getTurnCosts({
        ownerUserId,
        campaignId,
        turnIds
      })
    })
    : factories.createCommandRepository(pool);
  return factories.createApplication(repository);
}
