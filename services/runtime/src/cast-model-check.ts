import { isDeepStrictEqual } from "node:util";
import type { CastTrackingProblem } from "../../../packages/contracts/src/campaign-cast-automatic.js";
import { castDiscoveryOutputLimit, castDiscoveryOutputSchemaFor, castFactPolicyOfAnswer, castFactPolicyOutputSchemaVersion, castFactPolicyOutputVersion, type CastFactPolicy } from "../../../packages/contracts/src/campaign-cast-discovery.js";
import { getProviderOutputSchemaV2, lmStudioSchemaFormOf, openAiOutputSchemaVersions, openAiSchemaIssues, originalProviderSchemaVersion,
  type ProviderOutputSchemaOperationV2, type ProviderOutputSchemaV2 } from "../../../packages/contracts/src/provider-output-schema.js";
import { CURRENT_TEXT_DIALECT_REVISION } from "../../../packages/contracts/src/text-provider-capabilities.js";
import type { SchemaVerificationV2 } from "../../../packages/contracts/src/text-response-format.js";
import { ProviderDestinationNotAllowedError } from "../../../packages/security/src/provider-network-policy.js";
import { ProviderHttpError, ProviderTransportError } from "../../../packages/story-engine/src/provider-http.js";
import { runawayAnswer } from "../../../packages/story-engine/src/runaway-answer.js";
import { PreparedResponseContractError, SCHEMA_NOT_ENFORCED_CODE } from "../../../packages/story-engine/src/provider-response-format.js";
import { matchesOpenAiModel } from "../../../packages/story-engine/src/providers/text/openai-model.js";
import { capabilityRouteConfigHash } from "./provider-capability-cache.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";

/** The only text a check sends. It is made up here, so a check never sends a story to a provider. */
const PARAGRAPH = { paragraphId: "p1", quote: "Mira is missing." };
const CLOTHES_PARAGRAPH = { paragraphId: "p1", quote: "Mira, last seen in a blue coat, is missing." };
/** The current policy first. An older form still lets a server track characters that cannot give the current one. */
const CHECKED_POLICIES: readonly CastFactPolicy[] = ["outfit_v3", "sentence_v2", "strict"];
export const CAST_CHECK_SYSTEM_PROMPT = "Return only the requested synthetic JSON. Preserve every nested tracker value exactly when present.";
const THIRTY_DAYS_MS = 30 * 86_400_000;
/** One request may run this long: a server that loads the model first needs minutes, a story turn's own limit may be longer. */
const CHECK_TIMEOUT_MS = 300_000;

/** The answer a check expects, in the response form of a fact policy: 1 and 2 are older, 3 is the current one. */
export function castCheckResponse(version: 1 | 2 | 3) {
  const paragraph = version === 3 ? CLOTHES_PARAGRAPH : PARAGRAPH;
  return { version, characters: [{ localKey: "mira", name: "Mira", aliases: [], existingCharacterId: null,
    identityEvidence: [paragraph],
    ...(version === 3 ? { clothing: { wears: [{ item: "blue coat", ...paragraph }], tookOff: [], change: "some" } } : {}),
    observations: version === 1 ? [] : [
      { ...paragraph, field: "state.status", value: "missing", mode: "fact", speakerCharacterId: null }
    ] }] };
}
const policyOfSchema = (schemaVersion: string | undefined): CastFactPolicy => CHECKED_POLICIES.find((policy) =>
  !!schemaVersion && castFactPolicyOutputSchemaVersion[policy] === originalProviderSchemaVersion(schemaVersion)) ?? "strict";

export function castCheckInput(schemaVersion?: string): string {
  const response = castCheckResponse(castFactPolicyOutputVersion[policyOfSchema(schemaVersion)]);
  return `Synthetic narration in paragraph p1 — ${response.characters[0]!.identityEvidence[0]!.quote} Reproduce the identity and every observation exactly, including punctuation. Return only this JSON: ${JSON.stringify(response)}`;
}

/** Tracking quotes the story word for word, so an answer that changes one character of the test text does not pass. */
export function isCastCheckAnswer(value: unknown): boolean {
  const answer = castDiscoveryOutputSchemaFor(castFactPolicyOfAnswer(value)).safeParse(value);
  return answer.success && isDeepStrictEqual(answer.data, castCheckResponse(answer.data.version));
}

/**
 * The forms of a response schema an OpenAI-compatible server is sent, preferred first: the registered schema, then its
 * LM Studio form when it has one, because such a server may run the engine LM Studio does and refuse a keyword of the
 * registered schema. Strict servers can require closed objects and anyOf.
 */
export function compatibleOutputSchemaVersions(operation: ProviderOutputSchemaOperationV2, version?: string): readonly ProviderOutputSchemaV2[] {
  const registered = getProviderOutputSchemaV2(operation, version);
  const fallback = lmStudioSchemaFormOf(registered);
  const strict = openAiOutputSchemaVersions(operation).find(schema => !version || originalProviderSchemaVersion(schema.version) === version);
  return [registered, ...(fallback ? [fallback] : []), ...(strict && strict !== registered ? [strict] : [])];
}

export type CastModelCheckResult = Readonly<{ records: readonly SchemaVerificationV2[]; problem: CastTrackingProblem | null }>;

/** The provider types a check can qualify. An OpenRouter model also needs a chosen upstream, which only a person can name. */
export function canCheckCastModel(providerType: string): providerType is "openai" | "openai_compatible" {
  return providerType === "openai" || providerType === "openai_compatible";
}

function requestProblem(error: unknown): "form_refused" | "form_not_enforced" | CastTrackingProblem {
  const causes: unknown[] = [];
  for (let cause: unknown = error; cause instanceof Error && causes.length < 5; cause = cause.cause) causes.push(cause);
  if (causes.some(cause => (cause as { code?: unknown }).code === SCHEMA_NOT_ENFORCED_CODE)) return "form_not_enforced";
  const http = causes.find((cause): cause is ProviderHttpError => cause instanceof ProviderHttpError);
  if (http) {
    if (http.schemaRejected === true) return "form_refused";
    return http.statusCode >= 400 && http.statusCode < 500 && http.statusCode !== 408 && http.statusCode !== 429 ? "provider_refused" : "provider_unreachable";
  }
  if (causes.some(cause => cause instanceof ProviderTransportError)) return "provider_unreachable";
  const refused = causes.find((cause): cause is ProviderDestinationNotAllowedError => cause instanceof ProviderDestinationNotAllowedError);
  if (refused) return refused.stage === "dns" ? "provider_unreachable" : "provider_not_allowed";
  // The server answered, but with nothing, a refusal, or content that breaks the response form.
  return causes.some(cause => cause instanceof PreparedResponseContractError) ? "invalid_answer" : "unexpected";
}

/**
 * Sends one short made-up request in the form character tracking uses, and gives evidence when the model answers it
 * exactly. Asks for the current response form first and for the older ones when the server or the model cannot give it.
 * A wrong answer is asked for once more. Never call it inside a database transaction: a server may take minutes.
 */
export async function checkCastModel(execution: RuntimeTextExecution, now: () => Date = () => new Date()): Promise<CastModelCheckResult> {
  const providerType = execution.providerType;
  if (!canCheckCastModel(providerType)) return { records: [], problem: providerType === "openrouter" ? "manual_check_required" : "provider_unsupported" };
  const model = execution.textSelection?.kind === "model" ? execution.textSelection.modelId : execution.model;
  const endpointIdentity = execution.endpointIdentity ?? "";
  const routeConfigHash = capabilityRouteConfigHash(execution.configuration);
  let problem: CastTrackingProblem = "schema_rejected";
  for (const version of CHECKED_POLICIES.map((policy) => castFactPolicyOutputSchemaVersion[policy])) {
    const forms = providerType === "openai"
      ? openAiOutputSchemaVersions("cast_discovery").filter(schema => originalProviderSchemaVersion(schema.version) === version && !openAiSchemaIssues(schema.schema, { model }).length)
      : compatibleOutputSchemaVersions("cast_discovery", version);
    forms: for (const schema of forms) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const verifiedAt = now().toISOString();
        const evidence: SchemaVerificationV2 = {
          version: 2, providerType, endpointIdentity, model, routeConfigHash, adapterProtocol: "text-schema-adapter-v2",
          operation: "cast_discovery", schemaHash: schema.schemaHash, streaming: false, verifiedAt,
          expiresAt: new Date(Date.parse(verifiedAt) + THIRTY_DAYS_MS).toISOString(),
          providerRoutingSlugs: [], nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects
        };
        try {
          const result = await execution.execute({
            systemPrompt: CAST_CHECK_SYSTEM_PROMPT, input: castCheckInput(schema.version), dialectRevision: CURRENT_TEXT_DIALECT_REVISION, ...castDiscoveryOutputLimit(providerType),
            responseContract: {
              version: 2, mode: "json_schema", operation: "cast_discovery", streaming: false, forbidFormatFallback: true,
              schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
              admission: { mode: "json_schema", basis: "model_verified", verification: { ...evidence, providerRoutingSlugs: [] } },
              authority: { kind: "model_verified", providerProfileId: execution.id, providerType, endpointIdentity, model,
                providerConfigurationHash: routeConfigHash, routeConfigHash, verificationRegistryHash: "0".repeat(64) }
            }
          }, { temperature: 0, requestTimeoutMs: Math.max(CHECK_TIMEOUT_MS, execution.requestTimeoutMs) });
          // The server may still enforce another form, so this answer proves nothing and the next form is tried.
          if (result.schemaNotEnforced) { problem = "schema_not_enforced"; continue forms; }
          // A model that ran away once often answers the next time.
          if (runawayAnswer(result)) { problem = "runaway_output"; continue; }
          if (result.outputLimited) { problem = "output_limit"; break forms; }
          // A tracking request refuses such an answer, so no other form or second try can help.
          if (!matchesOpenAiModel(endpointIdentity, model, result.returnedModel)) return { records: [], problem: "model_mismatch" };
          let answer: unknown = null;
          try { answer = JSON.parse(result.content); } catch { /* Not JSON: a wrong answer. */ }
          // Chat Completions calls a finished answer "stop", Responses calls it "completed".
          if (["stop", "completed"].includes(result.finishReason) && isCastCheckAnswer(answer)) return { records: [{ ...evidence, visibleAnswer: true, castEvidence: true }], problem: null };
          problem = "invalid_answer";
        } catch (error) {
          const reason = requestProblem(error);
          if (reason === "form_refused") { problem = "schema_rejected"; continue forms; }
          if (reason === "form_not_enforced") { problem = "schema_not_enforced"; continue forms; }
          if (reason === "invalid_answer") { problem = reason; continue; }
          // Another form cannot help a server that is away or refuses the key.
          return { records: [], problem: reason };
        }
      }
      // The server accepts this form, so another form of the same answer gives nothing new.
      break;
    }
  }
  return { records: [], problem };
}
