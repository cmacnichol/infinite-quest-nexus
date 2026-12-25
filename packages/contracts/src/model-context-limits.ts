import { z } from "zod";

const tokens = z.number().int().safe().positive();

/** Which list stated the limits. `lmstudio_model_list` is LM Studio's own list, read beside the compatible one. */
export const contextLimitSourceSchema = z.enum(["model_list", "lmstudio_model_list"]);
export type ContextLimitSource = z.infer<typeof contextLimitSourceSchema>;

/**
 * What a provider said about the context of one listed model. A size that was not stated is absent and never guessed.
 * What a profile allows is a setting of its own and is not in here.
 */
export const modelContextLimitsSchema = z.object({
  /** The most the model supports. */
  maximumTokens: tokens.optional(),
  /** What the running instance of exactly this model was loaded with. It can change when the model is loaded again. */
  loadedTokens: tokens.optional(),
  source: contextLimitSourceSchema
}).refine((limits) => limits.maximumTokens !== undefined || limits.loadedTokens !== undefined, {
  message: "A model context limit needs at least one size."
});
export type ModelContextLimits = Readonly<z.infer<typeof modelContextLimitsSchema>>;

/** The size a request must fit: a loaded instance can hold less than its model supports. */
export function lowestContextTokens(limits: ModelContextLimits | undefined): number | undefined {
  const sizes = [limits?.loadedTokens, limits?.maximumTokens].filter((size): size is number => size !== undefined);
  return sizes.length ? Math.min(...sizes) : undefined;
}

/** Tokens that must stay free for the prompt after the output is reserved, and the smallest values a text profile can save. */
const INPUT_RESERVE_TOKENS = 512;
const MINIMUM_CONTEXT_TOKENS = 1_024;
const MINIMUM_OUTPUT_TOKENS = 128;

export type ConfiguredContextBudget = Readonly<{ contextWindowTokens: number; maxOutputTokens: number }>;
export type ContextBudgetMismatch = Readonly<{
  limitTokens: number;
  /** Which of the two sizes is the limit. */
  limitedBy: "loaded" | "maximum";
  contextExceedsLimit: boolean;
  outputLeavesNoInput: boolean;
  /** Values that fit, for a person to accept. Null when the model holds less than a profile can be set to. */
  correction: ConfiguredContextBudget | null;
}>;

/** Compares what a profile allows with what its model was reported to hold. Null when it fits or nothing is known. */
export function contextBudgetMismatch(budget: ConfiguredContextBudget, limits: ModelContextLimits | undefined): ContextBudgetMismatch | null {
  const limitTokens = lowestContextTokens(limits);
  const { contextWindowTokens, maxOutputTokens } = budget;
  if (limitTokens === undefined || ![contextWindowTokens, maxOutputTokens].every((value) => Number.isSafeInteger(value) && value > 0)) return null;
  const usable = Math.min(contextWindowTokens, limitTokens);
  const contextExceedsLimit = contextWindowTokens > limitTokens;
  const outputLeavesNoInput = maxOutputTokens + INPUT_RESERVE_TOKENS >= usable;
  if (!contextExceedsLimit && !outputLeavesNoInput) return null;
  return {
    limitTokens,
    limitedBy: limits?.loadedTokens === limitTokens ? "loaded" : "maximum",
    contextExceedsLimit,
    outputLeavesNoInput,
    correction: usable < MINIMUM_CONTEXT_TOKENS ? null : {
      contextWindowTokens: usable,
      // An output limit that fits is the person's choice. One that does not fit leaves half of the window for the prompt.
      maxOutputTokens: outputLeavesNoInput
        ? Math.max(MINIMUM_OUTPUT_TOKENS, Math.min(Math.floor(usable / 2), usable - INPUT_RESERVE_TOKENS - 1))
        : maxOutputTokens
    }
  };
}
