// Concrete provider and artifact adapters belong to the runtime
// composition layer. Their dependencies are supplied as typed ports so API
// routes and application use cases remain platform-free.
import type {
  IllustrationArtifactDownloadPort,
  IllustrationImageArtifact,
  IllustrationImageExecutionResult,
  IllustrationImageProviderPort,
  IllustrationPromptRefinementPort
} from "../../../packages/application/src/index.js";
import type { DatabasePool } from "../../../packages/database/src/pool.js";
import { finishedIllustrationPart, repeatsPeople, type IllustrationSceneAnswer } from "../../../packages/domain/src/index.js";
import { providerStreamingEnabled } from "../../../packages/contracts/src/provider-capability-identity.js";
import type { ImageProviderArtifact, ProviderRequest, ProviderResult } from "../../../packages/story-engine/src/index.js";
import type {
  RuntimeImageExecution,
  RuntimeTextExecution
} from "./provider-credential-transport-adapter.js";
import {
  serializePreparedAuthoringRequest,
  type PreparedAuthoringResponseContractExecution,
  type PreparedAuthoringTextExecutor
} from "./authoring-text-execution-preparation.js";
import { fitsTextExecution, UnusableAnswerError } from "./auxiliary-text.js";
import { logger } from "../../../packages/logger/src/index.js";
import { ContextBudgetError } from "../../../packages/story-engine/src/context-budget.js";
import { runawayAnswer } from "../../../packages/story-engine/src/runaway-answer.js";

export type ImageProviderAdapterDependencies = Readonly<{
  loadImageExecution(
    ownerUserId: string,
    providerProfileId: string,
    model: string,
  ): Promise<RuntimeImageExecution>;
  recordProviderHealth(
    pool: DatabasePool,
    ownerUserId: string,
    providerProfileId: string,
    healthy: boolean,
    errorMessage?: string,
  ): Promise<void>;
}>;

export type PromptRefinementAdapterDependencies = Readonly<{
  loadTextExecution(
    ownerUserId: string,
    providerProfileId: string,
    model: string,
  ): Promise<RuntimeTextExecution>;
  recordProviderHealth: ImageProviderAdapterDependencies["recordProviderHealth"];
  buildRefinementInput(fictionText: string, storyContext: string, castList?: string): string;
  parseRefinedIllustration(content: string): IllustrationSceneAnswer;
  /** Frozen v2 routes dispatch through the shared plan-aware executor. */
  preparedTextExecutor?: PreparedAuthoringTextExecutor;
}>;

export type ArtifactDownloadAdapterDependencies = Readonly<{
  downloadArtifact(
    artifact: ImageProviderArtifact,
    timeoutMs: number,
    allowPrivateHosts: boolean,
  ): Promise<Readonly<{ bytes: Uint8Array; mimeType: string }>>;
}>;

function sanitizedProviderMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  const sanitize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sanitize);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !/(?:url|uri|authorization|token|secret)/i.test(key))
      .map(([key, nested]) => [key, sanitize(nested)]));
  };
  return sanitize(metadata ?? {}) as Readonly<Record<string, unknown>>;
}

/** An answer that is no picture prompt. The message is saved with the job. */
export class UnusableIllustrationPromptError extends UnusableAnswerError {
  constructor(message: string) { super([message]); this.message = message; }
}

/**
 * The most that a model may write for one picture prompt. A finished one takes a few hundred tokens, and the rest is for models
 * that think first. Without it a model that does not stop writes until the limit of its profile, and all other pictures wait.
 * A server of one's own is slower and runs smaller models, which lose their thread more often, so it gets half, as in tracking.
 */
const MAX_OUTPUT_TOKENS = 8192;
const MAX_OUTPUT_TOKENS_COMPATIBLE = 4096;

/** Asks for a picture prompt, and hangs up as soon as the answer only repeats its list of people. What came until then is the answer. */
async function executeUntilRepeats(provider: RuntimeTextExecution, request: ProviderRequest): Promise<ProviderResult> {
  if (provider.providerType !== "openai_compatible" || !providerStreamingEnabled(provider.configuration)) return provider.execute(request);
  let repeating: string | null = null;
  try {
    return await provider.execute({ ...request, onChunk: (delta, accumulated) => {
      if (!delta.includes("}") || !repeatsPeople(accumulated)) return;
      repeating = accumulated;
      throw new Error("The answer repeats its list of people.");
    } });
  } catch (error) {
    if (repeating === null) throw error;
    return { content: repeating, responseId: "", finishReason: "repeating", outputLimited: true, modelInstanceId: "",
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, usageReported: false, reportedCost: null, rawMetadata: {} };
  }
}

/** JSON shows by itself whether it is complete. Plain text that the limit cut off does not. */
function assertPromptNotCut(result: Readonly<{ content: string; outputLimited?: boolean }>): void {
  if (result.outputLimited && !/^\s*(?:```(?:json)?\s*)?\{/iu.test(result.content)) {
    throw new UnusableIllustrationPromptError("The answer of the text model was too long for a picture prompt.");
  }
}

function assertIllustrationPromptEnvelope(content: string): void {
  let value: unknown;
  try { value = JSON.parse(content); } catch { throw new UnusableIllustrationPromptError("Prompt refinement did not return the required JSON envelope."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UnusableIllustrationPromptError("Prompt refinement did not return the required JSON envelope.");
  const record = value as Record<string, unknown>;
  if (typeof record.image_prompt !== "string" || Object.keys(record).some((key) => !["image_prompt", "characters"].includes(key))) {
    throw new UnusableIllustrationPromptError("Prompt refinement did not return the required image_prompt envelope.");
  }
}

function imageArtifact(artifact: ImageProviderArtifact): IllustrationImageArtifact {
  return artifact.source === "base64"
    ? { source: "base64", base64: artifact.base64, mimeType: artifact.mimeType }
    : { source: "url", url: artifact.url, ...(artifact.mimeType ? { mimeType: artifact.mimeType } : {}) };
}

function boundedProviderSetting(
  provider: RuntimeImageExecution,
  key: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const candidate = Number(provider.configuration?.[key]);
  return Number.isFinite(candidate)
    ? Math.min(maximum, Math.max(minimum, candidate))
    : fallback;
}

function imageExecutionPolicy(provider: RuntimeImageExecution) {
  return {
    artifactDownloadTimeoutMs: boundedProviderSetting(provider, "artifactDownloadTimeoutMs", 30_000, 5_000, 120_000),
    allowPrivateArtifactHosts: provider.configuration?.allowPrivateArtifactHosts === true,
    generationTimeoutMs: boundedProviderSetting(
      provider,
      "generationTimeoutMs",
      provider.providerType === "sogni_sdk" ? 600_000 : 180_000,
      30_000,
      provider.providerType === "sogni_sdk" ? 3_600_000 : 600_000,
    )
  } as const;
}

function completedImageResult(
  providerProfileId: string,
  model: string,
  result: Readonly<{
    artifacts: readonly ImageProviderArtifact[];
    usage: Readonly<Record<string, unknown>>;
    reportedCost: Readonly<{ amount: string; currency: string }> | null;
    providerMetadata: Readonly<Record<string, unknown>>;
  }>,
  policy: ReturnType<typeof imageExecutionPolicy>,
): IllustrationImageExecutionResult {
  return {
    providerRole: "image",
    providerProfileId,
    model,
    status: "completed",
    artifacts: result.artifacts.map(imageArtifact),
    usage: result.usage,
    reportedCost: result.reportedCost,
    metadata: sanitizedProviderMetadata(result.providerMetadata),
    ...policy
  };
}

/** What a model takes changes rarely, and asking for it before every picture would read the whole models list each time. */
const REFERENCE_LIMIT_LIFETIME_MS = 3_600_000;

export function createIllustrationImageProviderAdapter(
  pool: DatabasePool,
  dependencies: ImageProviderAdapterDependencies,
): IllustrationImageProviderPort {
  const limits = new Map<string, Readonly<{ limit: number | null; until: number }>>();
  return {
    async referencePhotoLimit(request) {
      const provider = await dependencies.loadImageExecution(request.ownerUserId, request.providerProfileId, request.model);
      // The revision changes with the address and the key, which can lead to another model of the same name.
      const key = JSON.stringify([provider.id, provider.executionRevision, provider.model]), known = limits.get(key);
      if (known && known.until > Date.now()) return known.limit;
      const limit = await provider.referenceLimit();
      limits.set(key, { limit, until: Date.now() + REFERENCE_LIMIT_LIFETIME_MS });
      return limit;
    },
    async executeImage(request) {
      try {
        const provider = await dependencies.loadImageExecution(
          request.ownerUserId,
          request.providerProfileId,
          request.model,
        );
        if (request.remoteJobId) {
          const result = await provider.poll(request.remoteJobId);
          if (result.status === "failed") {
            throw Object.assign(new Error(result.error.message), {
              code: result.error.code || "provider_generation_failed",
              permanent: !result.error.retryable,
              remoteTerminal: true
            });
          }
          await dependencies.recordProviderHealth(
            pool,
            request.ownerUserId,
            request.providerProfileId,
            true,
          );
          const policy = imageExecutionPolicy(provider);
          if (result.status === "pending") {
            return {
              providerRole: "image",
              providerProfileId: request.providerProfileId,
              model: request.model,
              status: "pending",
              remoteJobId: request.remoteJobId,
              pollAfterMs: result.pollAfterMs ?? 0,
              progress: result.progress ?? null,
              queuePosition: result.queuePosition ?? null,
              etaSeconds: result.etaSeconds ?? null,
              metadata: sanitizedProviderMetadata(result.providerMetadata),
              ...policy
            };
          }
          return completedImageResult(request.providerProfileId, request.model, result, policy);
        }

        const result = await provider.submit({
          prompt: request.prompt,
          size: request.size,
          aspectRatio: request.aspectRatio,
          quality: request.quality,
          outputFormat: request.outputFormat,
          idempotencyKey: request.idempotencyKey,
          imageCount: request.imageCount,
          ...(request.negativePrompt.trim() ? { negativePrompt: request.negativePrompt.trim() } : {}),
          ...(request.referencePhotos?.length ? { referencePhotos: request.referencePhotos } : {})
        });
        await dependencies.recordProviderHealth(
          pool,
          request.ownerUserId,
          request.providerProfileId,
          true,
        );
        const policy = imageExecutionPolicy(provider);
        if (result.mode === "pending") {
          return {
            providerRole: "image",
            providerProfileId: request.providerProfileId,
            model: request.model,
            status: "pending",
            remoteJobId: result.remoteJobId,
            pollAfterMs: result.pollAfterMs ?? 0,
            progress: result.progress ?? null,
            queuePosition: result.queuePosition ?? null,
            etaSeconds: result.etaSeconds ?? null,
            metadata: sanitizedProviderMetadata(result.providerMetadata),
            ...policy
          };
        }
        return completedImageResult(request.providerProfileId, request.model, result, policy);
      } catch (error) {
        await dependencies.recordProviderHealth(
          pool,
          request.ownerUserId,
          request.providerProfileId,
          false,
          error instanceof Error ? error.message : String(error),
        ).catch(() => undefined);
        throw error;
      }
    }
  };
}

export function createIllustrationPromptRefinementAdapter(
  pool: DatabasePool,
  dependencies: PromptRefinementAdapterDependencies,
): IllustrationPromptRefinementPort {
  return {
    async refinePrompt(request) {
      try {
        const logicalReservation = request.promptJobId && request.claimAttempt !== undefined && request.leaseOwner
          ? {
            kind: "illustration" as const,
            ownerUserId: request.ownerUserId,
            promptJobId: request.promptJobId,
            claimAttempt: request.claimAttempt,
            leaseOwner: request.leaseOwner,
            operation: "initial" as const,
            // The job names the story model, so a request of the other one says whose cost it is.
            ...(request.auxiliary ? { providerProfileId: request.providerProfileId } : {})
          }
          : request.requestScopeId
            ? {
              kind: "direct" as const,
              ownerUserId: request.ownerUserId,
              requestScopeId: request.requestScopeId,
              invocationId: request.requestScopeId,
              operation: "initial" as const,
              campaign: { campaignId: request.campaignId, providerProfileId: request.providerProfileId, operation: "illustration_prompt_refinement" }
            }
            : undefined;
        const providerRequest = {
          systemPrompt: request.textExecutionPlan?.prompt ?? request.systemPrompt,
          input: dependencies.buildRefinementInput(request.fictionText, request.storyContext, request.castList),
          maxOutputTokens: MAX_OUTPUT_TOKENS
        };
        const result = request.textExecutionPlan
          ? await (() => {
            if (!dependencies.preparedTextExecutor) {
              throw Object.assign(new Error("The frozen illustration route has no prepared text executor."), {
                code: "prepared_text_execution_unavailable"
              });
            }
            if (!logicalReservation) {
              throw Object.assign(new Error("The frozen illustration route has no durable prompt-job claim."), {
                code: "prepared_route_reservation_required"
              });
            }
            if (!request.textExecutionContract) {
              return dependencies.preparedTextExecutor.execute({
                plan: request.textExecutionPlan,
                operation: "illustration_prompt_refinement",
                ownerUserId: request.ownerUserId,
                providerProfileId: request.providerProfileId,
                request: providerRequest,
                logicalReservation,
                ...(request.currentClaim === undefined ? {} : { currentClaim: request.currentClaim })
              });
            }
            const prepared: PreparedAuthoringResponseContractExecution = {
              routeBasis: request.textExecutionContract.routeBasis,
              plans: { illustrationPromptRefinement: request.textExecutionPlan },
              modelAdvertisements: {},
              frozenResponseContracts: request.textExecutionContract.frozenResponseContracts,
              trustedOperationPrompts: { illustrationPromptRefinement: request.textExecutionContract.trustedOperationPrompt }
            };
            const preparedRequest = serializePreparedAuthoringRequest({
              execution: {
                providerType: request.textExecutionContract.providerType,
                configuration: request.textExecutionContract.requestConfiguration
              },
              prepared,
              operation: "illustrationPromptRefinement",
              request: providerRequest
            });
            return dependencies.preparedTextExecutor.execute({
              plan: request.textExecutionPlan,
              operation: "illustration_prompt_refinement",
              invocationKey: "illustration_prompt_refinement:nonstream",
              frozenResponseContracts: request.textExecutionContract.frozenResponseContracts,
              routeBasis: request.textExecutionContract.routeBasis,
              trustedOperationPrompt: request.textExecutionContract.trustedOperationPrompt,
              ownerUserId: request.ownerUserId,
              providerProfileId: request.providerProfileId,
              request: { ...providerRequest, systemPrompt: request.textExecutionPlan.prompt },
              preparedRequest,
              logicalReservation,
              ...(request.currentClaim === undefined ? {} : { currentClaim: request.currentClaim })
            });
          })()
          : await dependencies.loadTextExecution(
            request.ownerUserId,
            request.providerProfileId,
            request.model,
          ).then((provider) => {
            // Another model can write it, so a request that is too large for the Auxiliary model is not sent.
            const limited = provider.providerType === "openai_compatible" ? { ...providerRequest, maxOutputTokens: MAX_OUTPUT_TOKENS_COMPATIBLE } : providerRequest;
            if (request.auxiliary && !fitsTextExecution(provider, limited)) {
              throw new ContextBudgetError("context_budget_exceeded", 0, provider.contextWindowTokens);
            }
            return executeUntilRepeats(provider, limited);
          });
        await dependencies.recordProviderHealth(
          pool,
          request.ownerUserId,
          request.providerProfileId,
          true,
        );
        const readPrompt = (content: string) => {
          if (request.textExecutionContract) assertIllustrationPromptEnvelope(content);
          assertPromptNotCut({ ...result, content });
          return dependencies.parseRefinedIllustration(content);
        };
        /** Models write the prompt first and lose their thread in the list of people behind it, so the start is as good as any answer. */
        const readStart = () => {
          const start = result.outputLimited ? finishedIllustrationPart(result.content) : null;
          if (start === null) return null;
          try {
            const read = readPrompt(start);
            logger.info({ event: "illustration_prompt_start_used", providerProfileId: request.providerProfileId, model: request.model,
              finishReason: result.finishReason, outputTokens: result.usage.outputTokens, characters: result.content.length });
            return read;
          } catch { return null; }
        };
        let refined: ReturnType<typeof readPrompt>;
        try { refined = readPrompt(result.content); } catch (error) {
          const start = readStart();
          if (!start) {
            // A finished prompt with anything behind it is used. Only an unusable answer says something about the model.
            const runaway = runawayAnswer(result);
            if (!runaway) throw error;
            logger.warn({ event: "illustration_prompt_runaway_answer", runaway, providerProfileId: request.providerProfileId, model: request.model,
              outputTokens: result.usage.outputTokens, characters: result.content.length });
            throw new UnusableIllustrationPromptError(`${request.model} kept writing until its output limit and gave no usable picture prompt. Choose another model.`);
          }
          refined = start;
        }
        return {
          providerRole: "text",
          providerProfileId: request.providerProfileId,
          model: request.model,
          ...refined,
          metadata: sanitizedProviderMetadata({
            responseId: result.responseId,
            finishReason: result.finishReason,
            usage: result.usage,
            reportedCost: result.reportedCost,
            ...(result.physicalAttemptId ? { physicalAttemptId: result.physicalAttemptId } : {})
          })
        };
      } catch (error) {
        await dependencies.recordProviderHealth(
          pool,
          request.ownerUserId,
          request.providerProfileId,
          false,
          error instanceof Error ? error.message : String(error),
        ).catch(() => undefined);
        throw error;
      }
    }
  };
}

export function createIllustrationArtifactDownloadAdapter(
  dependencies: ArtifactDownloadAdapterDependencies,
): IllustrationArtifactDownloadPort {
  return {
    async downloadArtifact(request) {
      const result = await dependencies.downloadArtifact(
        request.artifact as ImageProviderArtifact,
        request.timeoutMs,
        request.allowPrivateHosts,
      );
      if (result.bytes.length > request.maximumBytes) {
        throw Object.assign(new Error("Generated image exceeded the requested artifact byte limit."), {
          code: "image_too_large",
          permanent: true
        });
      }
      return { bytes: new Uint8Array(result.bytes), mimeType: result.mimeType };
    }
  };
}
