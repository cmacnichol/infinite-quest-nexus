import {
  normalizeTextSelection,
  selectionCompatibilityId,
  textExecutionOverridesSchema,
  textModelSelectionSchema,
  type TextExecutionOverrides,
  type TextModelSelection
} from "@infinite-quest/contracts";
import { ContextBudgetError } from "../../../packages/story-engine/src/context-budget.js";
import { estimatedInputSafetyAllowanceTokens } from "../../../packages/story-engine/src/provider-request.js";
import type { ProviderRequest } from "../../../packages/story-engine/src/providers.js";
import { estimateStoryTokens } from "../../../packages/story-engine/src/token-estimate.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";
import { assertRoomForInput, type TextExecutionPlanOverrides } from "./provider-preset-resolution.js";

function normalizedOverrides(value: TextExecutionOverrides): TextExecutionPlanOverrides {
  return {
    ...(value.parameters === undefined ? {} : { parameters: value.parameters }),
    ...(value.conservativeContextWindowTokens === undefined
      ? {}
      : { conservativeContextWindowTokens: value.conservativeContextWindowTokens })
  };
}

/**
 * Resolves the one effective override object before route preparation. Saved
 * intent follows only the profile's semantic selection; an explicit request
 * object replaces it, while null restores preset/profile inheritance.
 */
export function resolveEffectiveTextExecutionOverrides(input: Readonly<{
  execution: Pick<RuntimeTextExecution, "providerType" | "providerRole" | "model" | "textSelection" | "configuration">;
  selection: TextModelSelection;
  requestOverrides?: TextExecutionOverrides | null;
}>): TextExecutionPlanOverrides | undefined {
  if (input.requestOverrides !== undefined) {
    return input.requestOverrides === null
      ? undefined
      : normalizedOverrides(textExecutionOverridesSchema.parse(input.requestOverrides));
  }
  const profileSelection = input.execution.textSelection === undefined
    ? normalizeTextSelection({
      providerType: input.execution.providerType,
      providerRole: input.execution.providerRole,
      defaultModel: input.execution.model
    })
    : textModelSelectionSchema.parse(input.execution.textSelection);
  if (selectionCompatibilityId(input.selection) !== selectionCompatibilityId(profileSelection)) return undefined;
  const saved = input.execution.configuration.textExecutionOverrides;
  return saved === undefined ? undefined : normalizedOverrides(textExecutionOverridesSchema.parse(saved));
}

/**
 * The execution to send plain JSON with. A route has the overrides in its plan, and plain JSON has none, so they go into the
 * request. It keeps what a turn with Legacy JSON keeps: the context window, the output limit and the temperature. An override
 * never raises a limit of the profile. Without overrides it is the same execution.
 */
export function withTextExecutionOverrides(execution: RuntimeTextExecution, input: Readonly<{
  selection?: TextModelSelection;
  requestOverrides?: TextExecutionOverrides | null;
}> = {}): RuntimeTextExecution {
  const overrides = resolveEffectiveTextExecutionOverrides({
    execution,
    selection: input.selection ?? execution.textSelection ?? { kind: "model", modelId: execution.model },
    ...(input.requestOverrides === undefined ? {} : { requestOverrides: input.requestOverrides })
  });
  if (!overrides) return execution;
  const { temperature = execution.temperature, max_tokens: maxTokens = Infinity, max_completion_tokens: maxCompletionTokens = Infinity } = overrides.parameters ?? {};
  const contextWindowTokens = Math.min(execution.contextWindowTokens, overrides.conservativeContextWindowTokens ?? Infinity);
  const maxOutputTokens = Math.min(execution.maxOutputTokens, maxTokens, maxCompletionTokens);
  assertRoomForInput(contextWindowTokens, maxOutputTokens);
  const fits = (request: ProviderRequest) => {
    const tokens = estimateStoryTokens(JSON.stringify([request.systemPrompt, request.input, request.recoveryInput, request.rejectedResponse]));
    return tokens + estimatedInputSafetyAllowanceTokens(tokens) <= contextWindowTokens - maxOutputTokens;
  };
  return {
    ...execution, contextWindowTokens, maxOutputTokens, temperature,
    execute: async (request, policy) => {
      let sent = request;
      // Most tasks do not measure what they send. A window that was asked for holds for all of them, as it does on a route,
      // which leaves out the rejected answer before it gives up.
      if (overrides.conservativeContextWindowTokens !== undefined && !fits(request)) {
        const { rejectedResponse: _rejected, ...withoutRejected } = request;
        if (!fits(withoutRejected)) throw new ContextBudgetError("context_budget_exceeded", 0, contextWindowTokens);
        sent = withoutRejected;
      }
      return execution.execute(sent, { maxOutputTokens, temperature, ...policy });
    }
  };
}
