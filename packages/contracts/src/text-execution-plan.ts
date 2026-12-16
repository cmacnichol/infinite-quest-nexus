import { frozenOpenAiResponsesSchema } from "./openai-reasoning.js";
import { chatCompletionsSchema } from "./chat-completions.js";
import { z } from "zod";
import { textModelSelectionSchema } from "./provider-selection.js";
import { sha256Hex } from "./hash.js";

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const positiveIntegerSchema = z.number().int().positive();
const finiteNumberSchema = z.number().finite();

export const textGenerationParametersSchema = z.object({
  temperature: finiteNumberSchema.min(0).max(2).optional(), top_p: finiteNumberSchema.min(0).max(1).optional(), top_k: z.number().int().min(0).optional(), frequency_penalty: finiteNumberSchema.min(-2).max(2).optional(), presence_penalty: finiteNumberSchema.min(-2).max(2).optional(), repetition_penalty: finiteNumberSchema.positive().optional(), min_p: finiteNumberSchema.min(0).max(1).optional(), top_a: finiteNumberSchema.min(0).max(1).optional(), seed: z.number().int().min(0).optional(), max_tokens: positiveIntegerSchema.optional(), max_completion_tokens: positiveIntegerSchema.optional()
}).strict();

/** Public saved/request-scoped intent layered over a selected Model or Preset. */
export const textExecutionOverridesSchema = z.object({
  parameters: textGenerationParametersSchema.optional(),
  conservativeContextWindowTokens: positiveIntegerSchema.max(4_000_000).optional()
}).strict();

const providerSortSchema = z.enum(["price", "throughput", "latency", "exacto"]);
const providerPerformancePreferenceSchema = z.union([
  finiteNumberSchema.min(0),
  z.object({
    p50: finiteNumberSchema.min(0).optional(), p75: finiteNumberSchema.min(0).optional(),
    p90: finiteNumberSchema.min(0).optional(), p99: finiteNumberSchema.min(0).optional()
  }).strict()
]);
// Preserve decimal strings rather than rounding price limits through Number.
const providerPriceSchema = z.union([
  finiteNumberSchema.min(0),
  z.string().max(128).regex(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u)
    .refine((value) => Number.isFinite(Number(value)))
]);

/** Normalized routing values; preset discovery removes documented nullable defaults. */
export const providerRoutingPolicySchema = z.object({
  order: z.array(z.string().trim().min(1)).max(64).optional(),
  only: z.array(z.string().trim().min(1)).max(64).optional(),
  ignore: z.array(z.string().trim().min(1)).max(64).optional(),
  allow_fallbacks: z.boolean().optional(), require_parameters: z.boolean().optional(),
  data_collection: z.enum(["allow", "deny"]).optional(),
  sort: z.union([providerSortSchema, z.object({
    by: providerSortSchema.optional(), partition: z.enum(["model", "none"]).optional()
  }).strict()]).optional(),
  quantizations: z.array(z.string().trim().min(1)).max(64).optional(),
  enforce_distillable_text: z.boolean().optional(),
  preferred_min_throughput: providerPerformancePreferenceSchema.optional(),
  preferred_max_latency: providerPerformancePreferenceSchema.optional(),
  max_price: z.object({
    prompt: providerPriceSchema.optional(), completion: providerPriceSchema.optional(),
    image: providerPriceSchema.optional(), request: providerPriceSchema.optional(), audio: providerPriceSchema.optional()
  }).strict().optional(),
  zdr: z.boolean().optional()
}).strict();

export const textRouteCandidateSchema = z.object({ modelId: z.string().trim().min(1).max(500), providerPolicy: providerRoutingPolicySchema, contextWindowTokens: positiveIntegerSchema, maxOutputTokens: positiveIntegerSchema }).strict();

/**
 * Prompt-independent immutable route evidence captured before generation is
 * queued. Story operation prompts are not all known at enqueue time; callers
 * derive a complete TextExecutionPlan from this basis only when they have the
 * frozen template and bounded dynamic repair input for an invocation.
 */
const textExecutionRouteShape = {
  chatCompletions: chatCompletionsSchema.required().optional(),
  openAiResponses: frozenOpenAiResponsesSchema.optional(),
  version: z.literal(2), selection: textModelSelectionSchema,
  preset: z.object({ slug: z.string().trim().min(1).max(200), versionId: z.string().trim().min(1).max(500), configHash: hashSchema }).strict().nullable(),
  candidates: z.array(textRouteCandidateSchema).min(1).max(32), presetSystemPrompt: z.string().max(200_000),
  parameters: textGenerationParametersSchema, endpointReference: z.string().trim().min(1).max(500),
  responseCache: z.object({ enabled: z.boolean().optional(), ttlSeconds: positiveIntegerSchema.max(86400).optional() }).strict().optional(),
  credentialReference: z.string().trim().min(1).max(500).nullable(), profileRevision: z.string().trim().min(1).max(500),
  authorityRevision: z.string().trim().min(1).max(500).optional(), requestTimeoutMs: positiveIntegerSchema.optional(),
  protocolVersion: z.string().trim().min(1).max(500)
};

function wireSettingsMatchSelection(route: { selection: z.infer<typeof textModelSelectionSchema>; chatCompletions?: unknown; openAiResponses?: unknown }) {
  if (route.chatCompletions === undefined && route.openAiResponses === undefined) return true;
  return route.selection.kind === "model" && (route.chatCompletions === undefined || route.openAiResponses === undefined);
}

export const textExecutionRouteBasisSchema = z.object({
  ...textExecutionRouteShape, requestTimeoutMs: positiveIntegerSchema, routeBasisHash: hashSchema
}).strict().refine(wireSettingsMatchSelection, "Only one direct model dialect can be selected.");

export const textExecutionPlanSchema = z.object({
  ...textExecutionRouteShape, prompt: z.string().min(1).max(400_000), promptHash: hashSchema,
  /** Present only for plans derived from a frozen route basis. */
  routeBasisHash: hashSchema.optional(), planHash: hashSchema
}).strict().refine(wireSettingsMatchSelection, "Only one direct model dialect can be selected.");

export const textExecutionPlanPublicSummarySchema = z.object({ version: z.literal(2), selection: textModelSelectionSchema, preset: z.object({ slug: z.string().trim().min(1), versionId: z.string().trim().min(1), configHash: hashSchema }).strict().nullable(), candidates: z.array(textRouteCandidateSchema).min(1), parameters: textGenerationParametersSchema, planHash: hashSchema }).strict();

export type TextGenerationParameters = Readonly<z.infer<typeof textGenerationParametersSchema>>;
export type TextExecutionOverrides = Readonly<z.infer<typeof textExecutionOverridesSchema>>;
export type ProviderRoutingPolicy = Readonly<z.infer<typeof providerRoutingPolicySchema>>;
export type TextRouteCandidate = Readonly<z.infer<typeof textRouteCandidateSchema>>;
export type TextExecutionRouteBasis = Readonly<z.infer<typeof textExecutionRouteBasisSchema>>;
export type TextExecutionPlan = Readonly<z.infer<typeof textExecutionPlanSchema>>;
export type TextExecutionPlanPublicSummary = Readonly<z.infer<typeof textExecutionPlanPublicSummarySchema>>;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

export function textExecutionRouteBasisHash(value: unknown): string {
  const parsed = textExecutionRouteBasisSchema.parse(value);
  const { routeBasisHash: _hash, ...unhashed } = parsed;
  return sha256Hex(canonicalJson(unhashed));
}
export function readTextExecutionRouteBasis(value: unknown): TextExecutionRouteBasis {
  const parsed = textExecutionRouteBasisSchema.parse(value);
  if (parsed.routeBasisHash !== textExecutionRouteBasisHash(parsed)) throw new Error("Text execution route basis hash is invalid.");
  return parsed;
}
export function textExecutionPlanHash(value: unknown): string {
  const parsed = textExecutionPlanSchema.parse(value);
  const { planHash: _hash, ...unhashed } = parsed;
  return sha256Hex(canonicalJson(unhashed));
}
export function readTextExecutionPlan(value: unknown): TextExecutionPlan {
  const parsed = textExecutionPlanSchema.parse(value);
  if (parsed.planHash !== textExecutionPlanHash(parsed)) throw new Error("Text execution plan hash is invalid.");
  return parsed;
}

/** Shared pure composition for frozen route-basis consumers; no provider or runtime dependency. */
export function composeTextExecutionPrompt(input: Readonly<{ presetPrompt: string; operationPrompt: string }>): string {
  const presetPrompt = input.presetPrompt.trim();
  const operationPrompt = input.operationPrompt.trim();
  if (!operationPrompt) throw new Error("An operation prompt is required.");
  return presetPrompt ? `${presetPrompt}\n\n${operationPrompt}` : operationPrompt;
}

/** New Story preset jobs: OpenRouter applies the preset system prompt itself. */
export const STORY_PRESET_ROUTE_PROTOCOL_V2 = "story-openrouter-preset-v2";

/**
 * True only for a new-protocol route basis whose sole dispatch target is the
 * selected OpenRouter preset itself, so OpenRouter (not this app) injects the
 * preset system prompt server-side. Every other route -- a v1 route basis, or
 * any basis resolved to concrete model candidates (authoring, cast discovery,
 * illustration) -- keeps composing the preset prompt locally.
 */
export function presetPromptInjectedRemotely(basis: TextExecutionRouteBasis): boolean {
  return basis.protocolVersion === STORY_PRESET_ROUTE_PROTOCOL_V2
    && basis.candidates.length === 1 && basis.candidates[0]!.modelId.startsWith("@preset/");
}

/** Derives every inherited plan field from a verified saved route basis and trusted operation prompt. */
export function deriveTextExecutionPlan(routeBasisValue: unknown, operationPrompt: string): TextExecutionPlan {
  const basis = readTextExecutionRouteBasis(routeBasisValue);
  const prompt = presetPromptInjectedRemotely(basis)
    ? composeTextExecutionPrompt({ presetPrompt: "", operationPrompt })
    : composeTextExecutionPrompt({ presetPrompt: basis.presetSystemPrompt, operationPrompt });
  const planWithoutHash = {
    version: basis.version,
    selection: basis.selection,
    preset: basis.preset,
    candidates: basis.candidates,
    presetSystemPrompt: basis.presetSystemPrompt,
    parameters: basis.parameters,
    ...(basis.openAiResponses === undefined ? {} : { openAiResponses: basis.openAiResponses }),
    ...(basis.chatCompletions === undefined ? {} : { chatCompletions: basis.chatCompletions }),
    ...(basis.responseCache === undefined ? {} : { responseCache: basis.responseCache }),
    prompt,
    promptHash: sha256Hex(prompt),
    endpointReference: basis.endpointReference,
    credentialReference: basis.credentialReference,
    profileRevision: basis.profileRevision,
    ...(basis.authorityRevision === undefined ? {} : { authorityRevision: basis.authorityRevision }),
    requestTimeoutMs: basis.requestTimeoutMs,
    protocolVersion: basis.protocolVersion,
    routeBasisHash: basis.routeBasisHash,
    planHash: "0".repeat(64)
  };
  const parsedWithoutHash = textExecutionPlanSchema.parse(planWithoutHash);
  const planHash = textExecutionPlanHash(parsedWithoutHash);
  return deepFreeze(textExecutionPlanSchema.parse({ ...parsedWithoutHash, planHash }));
}

export function publicTextExecutionPlanSummary(plan: TextExecutionPlan): TextExecutionPlanPublicSummary {
  return textExecutionPlanPublicSummarySchema.parse({ version: plan.version, selection: plan.selection, preset: plan.preset, candidates: plan.candidates, parameters: plan.parameters, planHash: plan.planHash });
}
