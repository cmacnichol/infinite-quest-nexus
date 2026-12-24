import { z } from "zod";
import { isTextProviderRole } from "./provider-roles.js";

export const openAiReasoningEffortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
export type OpenAiReasoningEffort = z.infer<typeof openAiReasoningEffortSchema>;

/** Partial updates can omit profile identity. Validate the resolved profile again before saving. */
export function allowsOpenAiReasoning(providerType: string | undefined, providerRole: string | undefined): boolean {
  return (providerType === undefined || providerType === "openai")
    && (providerRole === undefined || isTextProviderRole(providerRole));
}

const standard = ["low", "medium", "high"] as const;
const highCapacity = [...standard, "xhigh"] as const;
const extended = [...highCapacity, "max"] as const;

/** Native Responses model IDs and dated snapshots only. Unknown IDs use provider defaults. */
export function openAiReasoningOptions(model: string): readonly OpenAiReasoningEffort[] {
  const id = model.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  if (/^(o1|o3|o3-mini|o4-mini)$/.test(id)) return standard;
  if (/^gpt-5(?:-mini|-nano)?$/.test(id)) return ["minimal", ...standard];
  if (id === "gpt-5-pro") return ["high"];
  if (id === "gpt-5.1") return ["none", ...standard];
  if (/^gpt-5\.(2|4|5)-pro$/.test(id)) return ["medium", "high", "xhigh"];
  if (id === "gpt-5.3-codex") return highCapacity;
  if (/^gpt-5\.(2|4(?:-mini|-nano)?|5)$/.test(id)) return ["none", ...highCapacity];
  if (/^gpt-(5\.6(?:-sol|-luna)?|6-sol|6-luna|6\.1-terra)$/.test(id)) return ["none", ...extended];
  if (/^gpt-6(?:-astra|\.1-sol|\.2-(?:astra|sol)|\.3-astra)$/.test(id)) return extended;
  return [];
}

export function openAiReasoningEffort(model: string, configuration?: Readonly<Record<string, unknown>>): OpenAiReasoningEffort | undefined {
  const setting = openAiReasoningEffortSchema.safeParse(configuration?.reasoningEffort).data;
  return setting && openAiReasoningOptions(model).includes(setting) ? setting : undefined;
}

export const frozenOpenAiResponsesSchema = z.object({
  dialectRevision: z.literal(6),
  reasoningEffort: openAiReasoningEffortSchema.optional()
}).strict();

export function freezeOpenAiResponses(model: string, configuration?: Readonly<Record<string, unknown>>) {
  const reasoningEffort = openAiReasoningEffort(model, configuration);
  return { dialectRevision: 6 as const, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

/** A starting estimate for new profiles, never an advertised model limit. */
export const OPENAI_DEFAULT_CONTEXT_TOKENS = 40_960;

/** The shipped Story prompt, strict schema and safety allowance need nearly 8K
 * before adding world and campaign context. Leave 12K for input where possible.
 * Tiny contexts can still fail the per-request budget check. */
export function openAiOutputDefault(contextWindowTokens: number): number {
  const inputReserve = Math.max(8_192, Math.min(12_288, Math.ceil(contextWindowTokens * 0.75)));
  return Math.max(128, Math.min(25_000, contextWindowTokens - inputReserve));
}
