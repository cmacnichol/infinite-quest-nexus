import { isContinuityReviewReservation } from "../../../packages/application/src/memory/continuity-review-checkpoint.js";
import { isDeepStrictEqual } from "node:util";
import { isTextExecutionRole } from "../../../packages/contracts/src/provider-roles.js";
import {
  assertDirectResponseContractRouteBasisAuthority,
  bindFrozenResponseContractInvocationV2,
  deriveTextExecutionPlan,
  readTextExecutionRouteBasis,
  readTextExecutionPlan,
  responseContractOperationV2Schema,
  type PreparedResponseContractV2,
  type TextExecutionRouteBasis
} from "@infinite-quest/contracts";
import type { PhysicalAttemptRepository } from "../../../packages/story-engine/src/preset-route-execution.js";
import { executePresetRoutes, PreparedRouteTerminalError } from "../../../packages/story-engine/src/preset-route-execution.js";
import {
  estimatedInputSafetyAllowanceTokens,
  effectiveRequestOutputTokens,
  prepareCheckedFrozenPresetCandidate,
  validateCompleteRejectedDraft,
  type BoundFrozenPresetProviderRequestBinding,
  type CanonicalProviderRequest
} from "../../../packages/story-engine/src/provider-request.js";
import { estimateStoryTokens } from "../../../packages/story-engine/src/token-estimate.js";
import type { ProviderRequest, ProviderResult, TextProviderProfile } from "../../../packages/story-engine/src/providers.js";
import type { PreparedAuthoringTextExecutor } from "./authoring-text-execution-preparation.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";
import type { TextProviderCapacity } from "./text-provider-capacity.js";

function canonicalRequest(request: ProviderRequest): CanonicalProviderRequest {
  const completeRejectedDraft = validateCompleteRejectedDraft(request.rejectedResponse);
  return {
    systemPrompt: request.systemPrompt,
    input: request.input,
    ...(request.budgetOutput ? { budgetOutput: request.budgetOutput } : {}),
    // The body names the limit, so without it a preset's body never matches the caller's.
    ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
    // The body is checked against the caller's, which was written in the revision frozen on its job.
    ...(request.dialectRevision === undefined ? {} : { dialectRevision: request.dialectRevision }),
    ...(request.cacheMarkerModel === undefined ? {} : { cacheMarkerModel: request.cacheMarkerModel }),
    ...(request.recoveryInput ? { recoveryInput: request.recoveryInput } : {}),
    ...(completeRejectedDraft ? { completeRejectedDraft } : {}),
    ...(request.onChunk ? { onChunk: request.onChunk } : {}),
    // A dialect that writes the campaign's prompt cache key into the body is checked with the same key.
    ...(request.promptCacheKey ? { promptCacheKey: request.promptCacheKey } : {})
  };
}

function binding(input: Parameters<PreparedAuthoringTextExecutor["execute"]>[0], routeBasis: TextExecutionRouteBasis | null, candidateOrdinal: number): BoundFrozenPresetProviderRequestBinding {
  if (!input.frozenResponseContracts || !input.invocationKey || !routeBasis || !input.trustedOperationPrompt) {
    throw Object.assign(new Error("The prepared route is missing its frozen response-contract binding."), {
      code: "prepared_route_contract_unavailable"
    });
  }
  if (routeBasis.credentialReference !== null && input.providerProfileId !== routeBasis.credentialReference) {
    throw Object.assign(new Error("The provider profile does not match the frozen route credential."), {
      code: "response_contract_identity_mismatch"
    });
  }
  return {
    frozen: input.frozenResponseContracts,
    routeBasis,
    plan: input.plan,
    invocationKey: input.invocationKey,
    operation: responseContractOperationV2Schema.parse(input.operation),
    trustedOperationPrompt: input.trustedOperationPrompt,
    candidateOrdinal
  };
}

function serializationProfile(candidate: TextExecutionRouteBasis["candidates"][number]): TextProviderProfile {
  return {
    providerType: "openrouter",
    baseUrl: "",
    model: candidate.modelId,
    contextWindowTokens: candidate.contextWindowTokens,
    maxOutputTokens: candidate.maxOutputTokens,
    temperature: 0
  };
}

export function createPreparedTextExecutor(input: Readonly<{
  attempts: PhysicalAttemptRepository;
  capacity?: TextProviderCapacity;
  loadAuthority(ownerUserId: string, providerProfileId: string, model: string): Promise<RuntimeTextExecution>;
}>): PreparedAuthoringTextExecutor {
  const executor: PreparedAuthoringTextExecutor = {
    summarize: (scope) => input.attempts.summarize(scope),
    async execute(execution) {
      if (!execution.logicalReservation) {
        throw Object.assign(new Error("Prepared text execution requires an explicit logical reservation."), {
          code: "prepared_route_reservation_required"
        });
      }
      const plan = readTextExecutionPlan(execution.plan);
      const routeBasis = execution.routeBasis ? readTextExecutionRouteBasis(execution.routeBasis) : null;
      if (plan.selection.kind === "openrouter_preset" && !routeBasis) {
        throw Object.assign(new Error("The frozen preset route basis is required."), { code: "prepared_route_contract_unavailable" });
      }
      const canonical = canonicalRequest(execution.request);
      const requestTimeoutMs = plan.requestTimeoutMs ?? 300_000;
      // A physical attempt owns the binding used to read its answer. Never infer one from a body or response.
      const contracts = new Map<number, PreparedResponseContractV2>();
      function rememberContract(ordinal: number, contract: PreparedResponseContractV2) {
        if (contract.streaming !== Boolean(execution.request.onChunk)
          || (execution.request.responseContract && !isDeepStrictEqual(contract, execution.request.responseContract))) {
          throw Object.assign(new Error("The request does not match its frozen response contract."), {
            code: "response_contract_identity_mismatch"
          });
        }
        contracts.set(ordinal, contract);
      }
      const authorized = new Map<number, RuntimeTextExecution>();
      let result: Awaited<ReturnType<typeof executePresetRoutes<ProviderResult>>>;
      try {
        result = await executePresetRoutes<ProviderResult>({
        candidates: plan.candidates,
        planProvenance: { planHash: plan.planHash, preset: plan.preset },
        logicalReservation: execution.logicalReservation,
        attempts: input.attempts,
        ...(execution.observeResult ? { observeResult: execution.observeResult } : {}),
        ...(execution.observeFinalizationFailure ? { observeFinalizationFailure: execution.observeFinalizationFailure } : {}),
        totalDeadlineMs: requestTimeoutMs,
        // A streamed request is ended by its own idle limit, not by the route deadline.
        streamed: Boolean(execution.request.onChunk),
        ...(execution.request.abortSignal ? { signal: execution.request.abortSignal } : {}),
        prepareCandidate(candidate, candidateOrdinal) {
          if (plan.selection.kind === "model") {
            if (candidateOrdinal !== 0 || !execution.preparedRequest) {
              throw Object.assign(new Error("The checked direct-model request is unavailable."), { code: "prepared_route_request_unavailable" });
            }
            if (execution.frozenResponseContracts || execution.invocationKey) {
              const invocation = binding(execution, routeBasis, candidateOrdinal);
              const basis = assertDirectResponseContractRouteBasisAuthority(invocation.frozen.queuedPolicy, invocation.routeBasis);
              if (deriveTextExecutionPlan(basis, invocation.trustedOperationPrompt).planHash !== plan.planHash
                || execution.request.systemPrompt !== plan.prompt) {
                throw Object.assign(new Error("The direct response-contract route or prompt changed."), {
                  code: "response_contract_identity_mismatch"
                });
              }
              rememberContract(candidateOrdinal, bindFrozenResponseContractInvocationV2(invocation));
            }
            return execution.bypassResponseCache && execution.preparedRequest.responseCache
              ? Object.freeze({ ...execution.preparedRequest, responseCache: { ...execution.preparedRequest.responseCache, enabled: false } })
              : execution.preparedRequest;
          }
          const { preparedRequest: prepared, responseContract } = prepareCheckedFrozenPresetCandidate(
            serializationProfile(candidate), canonical, binding(execution, routeBasis, candidateOrdinal), {
              inputLimit: candidate.contextWindowTokens - effectiveRequestOutputTokens(candidate.maxOutputTokens, canonical),
              count: estimateStoryTokens,
              countMode: "estimated",
              safetyAllowanceTokens: estimatedInputSafetyAllowanceTokens,
              contextWindowTokens: candidate.contextWindowTokens,
              output: execution.request.budgetOutput ?? { kind: "story_append" }
            }
          );
          if (candidateOrdinal === 0 && execution.preparedRequest
            && (execution.preparedRequest.body !== prepared.body || execution.preparedRequest.payloadHash !== prepared.payloadHash)) {
            throw Object.assign(new Error("The caller reservation does not match the executor's checked candidate body."), {
              code: "prepared_route_request_mismatch"
            });
          }
          rememberContract(candidateOrdinal, responseContract);
          return execution.bypassResponseCache && prepared.responseCache
            ? Object.freeze({ ...prepared, responseCache: { ...prepared.responseCache, enabled: false } })
            : prepared;
        },
        async beforeDispatch(candidate, candidateOrdinal) {
          let current: RuntimeTextExecution;
          try {
            current = await input.loadAuthority(execution.ownerUserId, execution.providerProfileId, candidate.modelId);
          } catch (error) {
            throw Object.assign(new Error("The provider endpoint or credential authority is unavailable.", { cause: error }), {
              routeFailureReason: "authentication",
              code: "prepared_route_authority_revoked"
            });
          }
          const authority = contracts.get(candidateOrdinal)?.authority;
          if ((authority?.kind === "model_verified" && (current.providerType !== authority.providerType || current.model !== authority.model))
            || (authority?.kind === "preset_trusted" && current.providerType !== "openrouter")
            || current.id !== execution.providerProfileId || !isTextExecutionRole(current.providerRole)
            || current.authorityRevision !== plan.authorityRevision
            || (current.endpointIdentity ?? current.id) !== plan.endpointReference) {
            throw Object.assign(new Error("The provider endpoint or credential authority was revoked."), {
              routeFailureReason: "authentication",
              code: "prepared_route_authority_revoked"
            });
          }
          authorized.set(candidateOrdinal, current);
          return { providerType: current.providerType, endpointIdentity: plan.endpointReference };
        },
        async invoke(attempt) {
          if (execution.currentClaim && !await execution.currentClaim()) {
            throw Object.assign(new Error("The prepared text claim is no longer current."), { routeFailureReason: "cancelled" });
          }
          const current = authorized.get(attempt.candidateOrdinal);
          if (!current) throw Object.assign(new Error("The prepared route lost its authority preflight."), { routeFailureReason: "authentication" });
          const responseContract = contracts.get(attempt.candidateOrdinal);
          const onChunk = execution.request.onChunk;
          const value = await current.execute({
            ...execution.request,
            ...(responseContract ? { responseContract } : {}),
            // Prepared bodies are frozen authority evidence. A provider must
            // reject the contract rather than retrying a downgraded body.
            responseFormatFallback: "forbid",
            canonicalBudgeting: true,
            preparedRequest: { ...attempt.preparedRequest, operation: "story generation", budgetAudit: null },
            abortSignal: attempt.signal,
            onResponseHeaders: async (headers) => {
              // A rejected request may carry an ID; only successful headers record response start.
              if (headers.statusCode >= 200 && headers.statusCode < 300) {
                await attempt.onResponseStart({ providerResponseId: headers.providerResponseId ?? null });
              }
              await execution.request.onResponseHeaders?.(headers);
            },
            ...(onChunk ? { onChunk: async (delta: string, accumulated: string) => {
              await attempt.onOutput(delta);
              await onChunk(delta, accumulated);
            } } : {})
          }, {
            maxOutputTokens: attempt.candidate.maxOutputTokens,
            ...(plan.parameters.temperature === undefined ? {} : { temperature: execution.request.recoveryInput ? 0.2 : plan.parameters.temperature }),
            requestTimeoutMs: Math.max(1_000, requestTimeoutMs)
          });
          // Whole reviewer responses have no chunk callback. Capture output before checkpoint attestation.
          if (current.providerType === "anthropic" && !onChunk && execution.operation === "story_continuity_review"
            && execution.logicalReservation?.kind === "story" && isContinuityReviewReservation(execution.logicalReservation.invocationId)
            && value.content) await attempt.onOutput(value.content);
          return value;
        }
        });
      } catch (error) {
        if (error instanceof PreparedRouteTerminalError) {
          try {
            error.physicalAccounting = await input.attempts.summarize({ kind: "logical", reservation: execution.logicalReservation });
          } catch {
            // The terminal route error remains authoritative if accounting reads fail.
          }
        }
        throw error;
      }
      let physicalAccounting: Awaited<ReturnType<PhysicalAttemptRepository["summarize"]>> | null = null;
      try {
        physicalAccounting = await input.attempts.summarize({ kind: "logical", reservation: execution.logicalReservation });
      } catch {
        // The provider response and physical attempt already completed. Keep
        // successful content; the durable ledger can be read again later.
      }
      return { ...result.value, physicalAttemptId: result.attemptId,
        ...(physicalAccounting ? { physicalAccounting } : {}) };
    }
  };
  const capacity = input.capacity;
  return capacity ? {
    ...executor,
    execute: (execution) => capacity.withPermit({
      timeoutMs: readTextExecutionPlan(execution.plan).requestTimeoutMs ?? 300_000,
      streamed: Boolean(execution.request.onChunk),
      ...(execution.request.abortSignal ? { signal: execution.request.abortSignal } : {}),
      ...(execution.capacityPool ? { pool: execution.capacityPool } : {})
    }, (signal) => executor.execute({ ...execution, request: { ...execution.request, abortSignal: signal } }))
  } : executor;
}
