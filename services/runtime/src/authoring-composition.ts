import {
  createAuthoringApplication,
  createAuthoringWorkerApplication,
  type AuthoringApplication,
  type AuthoringExecutionRepository,
  type AuthoringStageOutput,
  type AuthoringWorkerApplication
} from "../../../packages/application/src/index.js";
import { createPostgresAuthoringRepository, createPostgresAuthoringTargetPort } from "../../../packages/database/src/authoring-job-repository.js";
import { createPostgresAuthoringWorldApplyAdapter } from "../../../packages/database/src/authoring-world-apply-adapter.js";
import type { DatabasePool } from "../../../packages/database/src/pool.js";
import type { AuthoringWorkerProviderCollaborators } from "./provider-application-composition.js";
import {
  AUTHORING_EXECUTION_PROTOCOLS,
  createAuthoringExecutionSnapshot,
  createRuntimeAuthoringStageDispatcher,
  executeAuthoringStage,
  PLAIN_TEXT_OVERRIDES,
  type LoadedAuthoringStage
} from "./authoring-stage-adapter.js";
import { buildSourceExtractionPrompt, buildSourceWorldPrompt, characterAuthoringPrompt, effectiveAuthoringPrompt, SOURCE_EXTRACTION_PROMPT_PROTOCOL_VERSION, SOURCE_WORLD_PROMPT_PROTOCOL_VERSION } from "../../../packages/domain/src/authoring-prompts.js";
import { authoringTextOperationV2Schema, type AuthoringFailure, type AuthoringIssue, type AuthoringSubmit } from "@infinite-quest/contracts";
import { logger } from "../../../packages/logger/src/index.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";
import { SourceExtractionSplitNeededError } from "./source-authoring-adapter.js";
import { resolveSourceAuthoringTextExecution } from "./source-authoring-budget.js";
import { withTextExecutionOverrides } from "./text-execution-overrides.js";
import { prepareAuthoringResponseContractExecution, prepareUnlessPlainJson, UnverifiedAuthoringModelError } from "./authoring-text-execution-preparation.js";

type RuntimeRepository = AuthoringExecutionRepository;

/** Provider-free API composition. Execution credentials stay in the worker graph. */
export function createRuntimeAuthoringApplication(
  pool: DatabasePool,
  sha256: (value: string) => string,
  options: Readonly<{ nativePresetPlansEnabled?: boolean }> = {}
): AuthoringApplication {
  return createAuthoringApplication({
    repository: createPostgresAuthoringRepository(pool,
      options.nativePresetPlansEnabled === true ? { textPlanProtocol: 2 } : {}),
    targets: createPostgresAuthoringTargetPort(pool),
    worlds: createPostgresAuthoringWorldApplyAdapter(),
    sha256
  });
}

function heartbeatDelayMilliseconds(leaseSeconds: number, requested?: number): number {
  const safeMaximum = Math.max(1, Math.floor(leaseSeconds * 1000 / 2));
  const defaultDelay = Math.max(1, Math.floor(leaseSeconds * 1000 / 3));
  return Math.min(safeMaximum, Math.max(1, requested ?? defaultDelay));
}

function snapshotPrompts(snapshot: Record<string, unknown>, content: (snapshot: Record<string, unknown>, key: string) => string) {
  return {
    world_generation: content(snapshot, "world_generation"),
    world_generation_recovery: content(snapshot, "world_generation_recovery"),
    world_character_generation: content(snapshot, "world_character_generation"),
    world_character_generation_recovery: content(snapshot, "world_character_generation_recovery"),
    character_generation: content(snapshot, "character_generation"),
    source_extraction: content(snapshot, "source_extraction"),
    source_extraction_recovery: content(snapshot, "source_extraction_recovery"),
    source_world: content(snapshot, "source_world"),
    source_world_recovery: content(snapshot, "source_world_recovery")
  };
}

function authoringOperationPrompts(prompts: ReturnType<typeof snapshotPrompts>, input: AuthoringSubmit) {
  const mode = input.kind === "story_source" ? input.mode : "faithful";
  const extraction = (repair: boolean) => buildSourceExtractionPrompt({ instructions: "", sourceText: "", mode, chunk: { sourceRange: { start: 0, end: 0 }, paragraphSpans: [] }, repair }).systemPrompt;
  const sourceWorld = (repair: boolean) => buildSourceWorldPrompt({ instructions: "", reviewGeneration: 0, selection: { source: { id: "snapshot", name: "snapshot", sha256: "0".repeat(64) }, boundaryParagraphId: "snapshot", acceptedFacts: [], selectedCharacterFactIds: [], characterIdentityGroups: [], mode }, repair }).systemPrompt;
  const standalone = characterAuthoringPrompt(prompts.character_generation, input.kind === "character" && input.completeImport);
  if (input.kind === "character") return { standaloneCharacter: standalone, standaloneCharacterRepair: standalone };
  return {
    worldOutline: effectiveAuthoringPrompt("world", prompts.world_generation).content,
    worldOutlineRepair: effectiveAuthoringPrompt("world", prompts.world_generation_recovery).content,
    seedCharacter: effectiveAuthoringPrompt("world_character", prompts.world_character_generation).content,
    seedCharacterRepair: effectiveAuthoringPrompt("world_character", prompts.world_character_generation_recovery).content,
    standaloneCharacter: standalone,
    standaloneCharacterRepair: standalone,
    sourceExtraction: extraction(false),
    sourceExtractionRepair: extraction(true),
    sourceSynthesis: sourceWorld(false),
    sourceSynthesisRepair: sourceWorld(true),
    sourceCharacter: sourceWorld(false),
    sourceCharacterRepair: sourceWorld(true)
  };
}

/**
 * Stops the stage where the player can see and retry it. The reason is an issue and not a failure code of its own:
 * failed stages stay stored after a retry, and an older API or page refuses its whole list of jobs for one unknown code.
 */
function retryableBeforeDispatch(input: AuthoringSubmit, cause?: unknown, issues: AuthoringIssue[] = []): Error {
  const stage = input.kind === "world_concept" ? "world" : input.kind === "story_source" ? "source" : "character";
  const authoringFailure: AuthoringFailure = { code: "authoring_provider_unavailable", stage, retryable: true, issues };
  return Object.assign(new Error("The text model of this job is not ready.", { cause }), { authoringFailure });
}

/** What the log may say about an error of a provider or a profile. Its message can hold private text. */
function errorCodes(error: unknown): Readonly<{ code: string | null; statusCode: number | null }> {
  const { code, diagnosticCode = code, statusCode } = (error ?? {}) as { code?: unknown; diagnosticCode?: unknown; statusCode?: unknown };
  return { code: typeof diagnosticCode === "string" ? diagnosticCode : null, statusCode: typeof statusCode === "number" ? statusCode : null };
}

/** Runtime-only authoring graph. It owns default resolution, credentials and heartbeat state. */
export function createRuntimeAuthoringWorkerApplication(options: Readonly<{
  pool?: DatabasePool;
  repository?: RuntimeRepository;
  providers: AuthoringWorkerProviderCollaborators;
  sha256: (value: string) => string;
  signal?: AbortSignal;
  heartbeatMilliseconds?: number;
  /** Task 5 admission stays off until its route transport is available. */
  nativePresetPlansEnabled?: boolean;
  dispatch?: (stage: LoadedAuthoringStage) => Promise<AuthoringStageOutput>;
}>): AuthoringWorkerApplication {
  const repository = options.repository ?? createPostgresAuthoringRepository(
    options.pool!, options.nativePresetPlansEnabled === true ? { textPlanProtocol: 2 } : {}
  );
  const dispatch = options.dispatch ?? createRuntimeAuthoringStageDispatcher({
    execution: options.providers.execution,
    sha256: options.sha256,
    ...(options.providers.authoringTextPlans?.preparedExecutor === undefined
      ? {}
      : { preparedExecutor: options.providers.authoringTextPlans.preparedExecutor })
  });
  const application = createAuthoringWorkerApplication({
    repository,
    execute: async (claim, worker) => {
      let stale = options.signal?.aborted === true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let ticking = false;
      const heartbeatDelay = heartbeatDelayMilliseconds(worker.leaseSeconds, options.heartbeatMilliseconds);
      const stop = () => { stale = true; if (timer) clearTimeout(timer); };
      const heartbeat = async (): Promise<void> => {
        if (stale || ticking) return;
        ticking = true;
        try {
          if (!await repository.heartbeat(claim, worker.leaseSeconds)) stop();
        } catch { stop(); }
        finally { ticking = false; if (!stale) timer = setTimeout(() => void heartbeat(), heartbeatDelay); }
      };
      const onAbort = () => stop();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => void heartbeat(), heartbeatDelay);
      const currentClaim = async () => {
        if (stale || Boolean(options.signal?.aborted)) return false;
        const loaded = await repository.loadClaim(claim);
        return !stale && !Boolean(options.signal?.aborted) && loaded !== null;
      };
      try {
        let output: AuthoringStageOutput | null;
        try {
          output = await executeAuthoringStage({
          claim, repository,
          currentClaim,
          resolveSnapshot: async (input) => {
            const resolution = await options.providers.resolution.resolveDirect({ ownerUserId: claim.ownerUserId, providerRole: "text" });
            if (resolution.status !== "resolved") throw retryableBeforeDispatch(input);
            const { providerProfileId } = resolution;
            // Nothing was sent yet. A step without a stored reason would stay at "running", and start again each time its lease ends.
            const notReady = (error: unknown): never => {
              if (stale || Boolean(options.signal?.aborted)) throw error;
              if (error instanceof UnverifiedAuthoringModelError) {
                throw retryableBeforeDispatch(input, error, [{ path: "", code: "model_unverified", message: error.message }]);
              }
              logger.warn({ event: "authoring_preparation_failed", authoringJobId: claim.jobId, stageId: claim.stageId, providerProfileId, ...errorCodes(error) });
              throw retryableBeforeDispatch(input, error);
            };
            const provider = await (input.kind === "story_source"
              ? resolveSourceAuthoringTextExecution({
                execution: options.providers.execution,
                inventory: options.providers.inventory,
                scope: { ownerUserId: claim.ownerUserId },
                providerProfileId,
                model: resolution.model
              }).then(({ execution }) => execution)
              : options.providers.execution.text({ ownerUserId: claim.ownerUserId }, providerProfileId, "text", resolution.model)).catch(notReady);
            const prompt = await options.providers.prompts.loadWorldGenerationPromptSnapshot({ ownerUserId: claim.ownerUserId, worldId: claim.jobId });
            const prompts = snapshotPrompts(prompt.snapshot as Record<string, unknown>, options.providers.promptTools.content as never);
            const story = await freeze(claim.ownerUserId, input, provider, prompts).catch(notReady);
            // A character is the only work here that the Auxiliary model can do. Worlds and sources stay with the story model.
            const { auxiliary } = input.kind === "character" ? await options.providers.resolveAuxiliaryText({ ownerUserId: claim.ownerUserId }) : { auxiliary: null };
            if (!auxiliary) return story;
            try {
              return { ...story, auxiliary: { source: auxiliary.source, snapshot: await freeze(claim.ownerUserId, input, auxiliary.execution, prompts) } };
            } catch (error) {
              logger.warn({ event: "auxiliary_model_unavailable", source: auxiliary.source, reason: error instanceof UnverifiedAuthoringModelError ? "schema_not_verified" : "route_not_prepared", jobId: claim.jobId, providerProfileId: auxiliary.execution.id });
              return story;
            }
          },
            dispatch: async (stage) => dispatch(stage)
          });
        } catch (error) {
          if (error instanceof SourceExtractionSplitNeededError && repository.splitSourceChunk) {
            if (await repository.splitSourceChunk(claim, error.chunkId)) return null;
            throw Object.assign(new Error("Source extraction split limit reached."), {
              authoringFailure: { code: "source_requires_larger_context", stage: "source", retryable: false, issues: [] }
            });
          }
          throw error;
        }
        return stale || Boolean(options.signal?.aborted) ? null : output;
      } catch (error) {
        // A local heartbeat/abort can precede database expiry. It is neither a
        // user cancellation nor a provider failure, so leave the live claim
        // resumable instead of terminally failing it.
        if (stale || Boolean(options.signal?.aborted)) return null;
        throw error;
      } finally {
        stop();
        options.signal?.removeEventListener("abort", onAbort);
      }
    }
  });
  /** What a job stores of one model: its limits, the prompts, and the prepared plans of a native route. */
  async function freeze(ownerUserId: string, input: AuthoringSubmit, provider: RuntimeTextExecution, prompts: ReturnType<typeof snapshotPrompts>) {
    // Historical direct-model authoring remains v1. Native preset
    // adoption is explicit, so ordinary callers do not gain remote
    // inventory work or a changed retry contract.
    const planOptions = options.providers.authoringTextPlans;
    const protocols = input.kind === "story_source"
      ? { ...AUTHORING_EXECUTION_PROTOCOLS, source: SOURCE_EXTRACTION_PROMPT_PROTOCOL_VERSION, sourceWorld: SOURCE_WORLD_PROMPT_PROTOCOL_VERSION }
      : AUTHORING_EXECUTION_PROTOCOLS;
    if (options.nativePresetPlansEnabled !== true || planOptions?.nativePresetPlansEnabled !== true) {
      return createAuthoringExecutionSnapshot(provider, prompts, protocols, options.sha256);
    }
    const operationPrompts = authoringOperationPrompts(prompts, input), capabilities = planOptions.responseFormatCapabilities;
    const prepared = await prepareUnlessPlainJson({
      execution: provider,
      operations: Object.keys(operationPrompts).map((operation) => authoringTextOperationV2Schema.parse(operation)),
      ...(capabilities === undefined ? {} : { capabilities })
    }, () => prepareAuthoringResponseContractExecution({
      ownerUserId,
      execution: provider,
      operationPrompts,
      ports: planOptions.ports,
      ...(capabilities === undefined ? {} : { responseFormatCapabilities: capabilities })
    }));
    // Worlds and sources use the key too. Its name is from the time when only a character could be plain JSON, and stored jobs have it.
    return prepared ? createAuthoringExecutionSnapshot(provider, prompts, protocols, options.sha256, prepared)
      : createAuthoringExecutionSnapshot(withTextExecutionOverrides(provider), prompts,
        { ...protocols, characterResponse: "compatible-json-v1", textOverrides: PLAIN_TEXT_OVERRIDES }, options.sha256);
  }
  return {
    runNext: (input) => options.signal?.aborted === true ? Promise.resolve(false) : application.runNext(input),
    cleanup: () => typeof repository.cleanupAuthoring === "function" ? application.cleanup() : Promise.resolve(0)
  };
}
