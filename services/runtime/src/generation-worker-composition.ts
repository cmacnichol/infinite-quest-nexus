import {
  createGenerationWorkerApplication,
  type GenerationClaimRepository,
  type GenerationExecutor,
  type GenerationWorkerApplication,
  type IllustrationApplication,
  type MemoryApplication
} from "../../../packages/application/src/index.js";
import {
  createPostgresGenerationExecutionRepository,
  type GenerationExecutionRepository
} from "../../../packages/database/src/generation-execution-repository.js";
import type { DatabasePool } from "../../../packages/database/src/pool.js";
import { withTransaction } from "../../../packages/database/src/pool.js";
import { getProviderOutputSchema } from "../../../packages/story-engine/src/provider-output-schema.js";
import { sha256, stableStringify } from "../../../packages/domain/src/text.js";
import { modelParameterNames, type ModelParameterAdvertisement } from "../../../packages/contracts/src/text-response-format.js";
import { acceptsSchemasV1 } from "../../../packages/contracts/src/compatible-server.js";
import { capabilityRouteConfigHash } from "./provider-capability-cache.js";
import { resolveChatCompletions } from "../../../packages/contracts/src/chat-completions.js";
import {
  assertQueuedResponseContractProfile,
  assertResponseContractAdapter,
  generationProviderFingerprint,
  ResponseContractPreflightError,
  resolveGenerationResponseContracts,
  resolveGenerationResponseContractsV2
} from "./generation-response-contract.js";
import type { FrozenResponseContractsVersioned } from "../../../packages/contracts/src/generation-response-contract.js";
import type { WorkerGenerationProviderCollaborators } from "./provider-application-composition.js";
import {
  createGenerationExecutor,
  type GenerationExecutionCollaborators,
  type GenerationExecutorDependencies
} from "./generation-executor-adapter.js";
import { loadConfig, prepareIllustrationAuxiliaryText, prepareIllustrationTextExecution } from "./illustration-segment-job-adapter.js";
import type { ResponseContractProviderType } from "../../../packages/contracts/src/text-provider-capabilities.js";

type WorkerGenerationRepository = GenerationClaimRepository & GenerationExecutionRepository;

function boundedAdvertisement(value: unknown): ModelParameterAdvertisement | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Readonly<{ supportedParameters?: unknown; discoveredAt?: unknown }>;
  if (typeof record.discoveredAt !== "string" || record.discoveredAt.length > 64) return null;
  return { supportedParameters: modelParameterNames(record.supportedParameters)?.sort() ?? null, discoveredAt: record.discoveredAt };
}

export type WorkerGenerationCompositionFactories = Readonly<{
  createRepository(pool: DatabasePool): WorkerGenerationRepository;
  createCollaborators(
    pool: DatabasePool,
    illustration: IllustrationApplication,
    memory: MemoryApplication,
    providers: WorkerGenerationProviderCollaborators,
  ): GenerationExecutionCollaborators;
  createExecutor(dependencies: GenerationExecutorDependencies): GenerationExecutor;
  createApplication(dependencies: Readonly<{
    claims: GenerationClaimRepository;
    executor: GenerationExecutor;
  }>): GenerationWorkerApplication;
}>;

export function createGenerationExecutionCollaborators(
  pool: DatabasePool,
  illustration: IllustrationApplication,
  memory: MemoryApplication,
  providers: WorkerGenerationProviderCollaborators,
): GenerationExecutionCollaborators {
  return {
    ...(providers.prepareCastDiscoveryExecution ? { prepareCastDiscoveryExecution: providers.prepareCastDiscoveryExecution } : {}),
    ...(providers.resolveCastTrackingExecution ? { resolveCastTrackingExecution: providers.resolveCastTrackingExecution } : {}),
    ...(providers.resolveCastTrackingAuxiliary ? { resolveCastTrackingAuxiliary: providers.resolveCastTrackingAuxiliary } : {}),
    ...(providers.castLexicalMentionsEnabled === true ? { castLexicalMentionsEnabled: true } : {}),
    ...(providers.characterTracking ? { characterTracking: providers.characterTracking } : {}),
    memory: memory.generation,
    illustration: illustration.generation,
    prepareIllustrationTextExecution: async ({ ownerUserId, campaignId, operationPrompt }) => {
      let config;
      try {
        config = await loadConfig(pool, ownerUserId, campaignId);
      } catch {
        // Illustrations are optional; disabled/missing configuration has no
        // refinement job to prepare and cannot block the accepted Story turn.
        return undefined;
      }
      return prepareIllustrationTextExecution(ownerUserId, campaignId, config, operationPrompt, providers);
    },
    prepareIllustrationAuxiliaryText: async ({ ownerUserId, campaignId, operationPrompt }) => {
      const config = await loadConfig(pool, ownerUserId, campaignId).catch(() => null);
      return config ? prepareIllustrationAuxiliaryText(ownerUserId, campaignId, config, operationPrompt, providers) : undefined;
    },
    loadTextExecution: (ownerUserId, providerProfileId, model) => providers.execution.text(
      { ownerUserId },
      providerProfileId,
      "text",
      model
    ),
    loadAuxiliaryTextExecution: (ownerUserId, providerProfileId, model) => providers.execution.text({ ownerUserId }, providerProfileId, "auxiliary", model),
    preparedTextExecutor: providers.preparedTextExecutor,
    verifyTextExecutionRouteAuthority: async (ownerUserId, routeBasis) => {
      // Route choices and prompt policy are frozen with the queued job.  A
      // resumed native job may read only the current credential authority;
      // ordinary execution settings must not replace the frozen basis.
      if (!routeBasis.authorityRevision || !routeBasis.credentialReference) return false;
      const current = await providers.execution.text(
        { ownerUserId },
        routeBasis.credentialReference,
        "text",
        routeBasis.candidates[0]?.modelId
      );
      if (current.id !== routeBasis.credentialReference
        || current.providerRole !== "text"
        || current.authorityRevision !== routeBasis.authorityRevision
        || (current.endpointIdentity ?? current.id) !== routeBasis.endpointReference) return false;
      return current.apiRootIdentity ? { apiRootIdentity: current.apiRootIdentity } : true;
    },
    resolveResponseContracts: async (ownerUserId, profile, queuedPolicy, runtimeProfile, routeProtocolVersion): Promise<FrozenResponseContractsVersioned> => {
      const readAdvertisement = async () => {
        try {
          const inventory = await providers.responseFormatInventory.listModels({
            ownerUserId, providerProfileId: profile.id, providerRole: "text", directModel: profile.model
          });
          const selected = inventory.models.find(model => model?.id === profile.model);
          return boundedAdvertisement(selected?.responseFormatAdvertisement);
        } catch {
          // The inventory adapter already handles genuine listing restrictions.
          // Invalid credentials, blocked destinations and bad replies stop dispatch.
          if (profile.providerType === "openai" || profile.providerType === "openai_compatible" || profile.providerType === "manifest") {
            throw new ResponseContractPreflightError("response_contract_unavailable", "The provider model list could not be validated.");
          }
          return null;
        }
      };
      if (queuedPolicy.version === 2) {
        if (queuedPolicy.authority.kind === "preset_trusted") {
          return resolveGenerationResponseContractsV2({
            queuedPolicy,
            ...(routeProtocolVersion !== undefined ? { routeProtocolVersion } : {}),
            capabilityEvidenceHash: sha256(stableStringify({ routeBasisHash: queuedPolicy.authority.routeBasisHash }))
          });
        }
        if (queuedPolicy.authority.providerProfileId !== profile.id
          || queuedPolicy.authority.providerType !== profile.providerType
          || queuedPolicy.authority.model !== profile.model
          || queuedPolicy.authority.endpointIdentity !== (profile.endpointIdentity ?? "")
          || queuedPolicy.authority.verificationRegistryHash !== providers.responseFormatCapabilities.registryDigest) {
          throw new ResponseContractPreflightError("response_contract_identity_mismatch", "The queued direct-model authority changed before response-contract discovery.");
        }
        const authority = queuedPolicy.authority;
        const advertised = await readAdvertisement();
        const verificationEvidence: unknown[] = [];
        return resolveGenerationResponseContractsV2({
          queuedPolicy,
          capabilityEvidenceHash: () => sha256(stableStringify({ advertisement: advertised, verificationEvidence })),
          eligible: (operation, streaming, schema) => {
            const result = providers.responseFormatCapabilities.eligibilityV2({
              advertisement: advertised,
              providerType: profile.providerType as ResponseContractProviderType,
              endpointIdentity: profile.endpointIdentity ?? "",
              apiRootIdentity: profile.apiRootIdentity,
              model: profile.model,
              routeConfigHash: authority.routeConfigHash,
              adapterProtocol: "text-schema-adapter-v2",
              operation,
              schemaHash: schema.schemaHash,
              streaming,
              now: providers.responseFormatCapabilities.now()
            });
            verificationEvidence.push({ operation, streaming, status: result.status, reason: result.reason, verification: result.verification ?? null });
            return result;
          }
        });
      }
      // Identity and adapter validation must fail before discovery.  Discovery
      // can be unavailable or malformed, but must never make an old queue
      // policy silently bind a new provider configuration.
      assertQueuedResponseContractProfile(queuedPolicy, runtimeProfile, providers.responseFormatCapabilities.registryDigest);
      assertResponseContractAdapter(runtimeProfile);
      const advertised = await readAdvertisement();
      // Discovery is asynchronous.  Re-read the profile at the selection
      // boundary and fail closed if the captured execution snapshot became
      // stale; never adopt the newer profile for this leased job.
      const current = await providers.execution.text({ ownerUserId }, profile.id, "text", profile.model);
      // Normalize omitted Legacy defaults only for this live comparison. The
      // queued fingerprint above must retain its original representation.
      const discoveryFingerprint = (execution: typeof profile) => generationProviderFingerprint(
        execution.providerType === "openai_compatible"
          ? { ...execution, configuration: { ...execution.configuration, chatCompletions: resolveChatCompletions(execution.configuration) } }
          : execution
      );
      if (current.authorityRevision !== profile.authorityRevision || discoveryFingerprint(current) !== discoveryFingerprint(profile)) {
        throw new ResponseContractPreflightError("response_contract_identity_mismatch", "The provider profile changed during response-contract discovery.");
      }
      const verificationEvidence: unknown[] = [];
      const responseProfile = { ...profile, providerType: profile.providerType as "openrouter" | "openai_compatible" | "lmstudio" };
      const eligibility = (operation: Parameters<typeof getProviderOutputSchema>[0], streaming: boolean) => {
        const schema = getProviderOutputSchema(operation);
        const result = !acceptsSchemasV1(profile.configuration)
          ? { status: "unsupported" as const, reason: "schema_incompatible" as const, verification: null }
          : providers.responseFormatCapabilities.eligibility({
          advertisement: advertised,
          providerType: responseProfile.providerType,
          endpointIdentity: profile.endpointIdentity ?? "",
          apiRootIdentity: profile.apiRootIdentity,
          model: profile.model,
          routeConfigHash: capabilityRouteConfigHash(profile.configuration),
          adapterProtocol: "text-schema-adapter-v1",
          operation,
          schemaHash: schema.schemaHash,
          streaming,
          now: new Date().toISOString(),
          nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects
        });
        verificationEvidence.push({ operation, streaming, status: result.status, reason: result.reason, verification: result.verification ?? null });
        return result;
      };
      return resolveGenerationResponseContracts({
        queuedPolicy,
        profile: runtimeProfile,
        registryDigest: providers.responseFormatCapabilities.registryDigest,
        eligible: eligibility,
        capabilityEvidenceHash: () => sha256(stableStringify({ advertisement: advertised, verificationEvidence }))
      });
    },
    promptFromSnapshot: providers.promptTools.content,
    recordProfileCost: (_database, profile, attribution, result) => withTransaction(pool, (client) =>
      providers.costs.recordGenerationCost(providers.costContext(client), {
        ...attribution,
        providerProfileId: profile.id,
        providerType: profile.providerType,
        requestedModel: profile.model,
        resolvedModel: result.modelInstanceId || profile.model,
        providerResponseId: result.responseId,
        usage: result.usage,
        reportedCost: result.reportedCost
      })
    ),
    attributeGenerationCostsToTurn: (client, ownerUserId, campaignId, generationJobId, turnId) =>
      providers.attributeCosts.attributeGenerationCostsToTurn(providers.costContext(client), {
        ownerUserId,
        campaignId,
        generationJobId,
        turnId
      })
  };
}

const productionFactories: WorkerGenerationCompositionFactories = {
  createRepository: createPostgresGenerationExecutionRepository,
  createCollaborators: createGenerationExecutionCollaborators,
  createExecutor: createGenerationExecutor,
  createApplication: createGenerationWorkerApplication
};

export function createWorkerGenerationApplication(
  pool: DatabasePool,
  illustration: IllustrationApplication,
  memory: MemoryApplication,
  providers: WorkerGenerationProviderCollaborators,
  factories: WorkerGenerationCompositionFactories = productionFactories,
): GenerationWorkerApplication {
  const repository = factories.createRepository(pool);
  const collaborators = factories.createCollaborators(pool, illustration, memory, providers);
  const executor = factories.createExecutor({
    pool,
    repository,
    collaborators
  });
  return factories.createApplication({ claims: repository, executor });
}
