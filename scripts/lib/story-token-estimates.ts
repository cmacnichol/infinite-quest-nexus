import { z } from "zod";
import { sha256 } from "../../packages/domain/src/text.js";
import { estimateStoryTokens } from "../../packages/story-engine/src/token-estimate.js";
import { estimatedInputSafetyAllowanceTokens } from "../../packages/story-engine/src/provider-request.js";

const count = z.number().int().nonnegative();
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const route = z.object({
  provider: z.string().min(1), model: z.string().min(1), operation: z.enum(["writer", "reviewer"]), routeHash: hash
});
const identity = route.extend({ physicalAttemptId: z.string().min(1), payloadHash: hash });
const request = identity.extend({
  split: z.enum(["training", "held-out"]),
  scenario: z.enum(["short", "long", "escaped", "multilingual", "dense", "structured"]),
  contextTokens: count.nullable()
});
const observation = request.extend({
  format: z.enum(["json_object", "json_schema", "text"]),
  estimatedInput: count.positive(), inputTokens: count.nullable(), cachedInputTokens: count.nullable()
}).strict().refine((row) => row.inputTokens === null || row.cachedInputTokens === null || row.cachedInputTokens <= row.inputTokens,
  "Invalid cached occupancy.");
export type StoryTokenObservation = z.infer<typeof observation>;

/** Pair canonical wire bytes and normalized provider usage before discarding
 * the private body. inputTokens already includes cache reads and writes. */
export function pairStoryTokenUsage(
  sent: z.infer<typeof request> & { body: string },
  result: z.infer<typeof identity> & { usage: Readonly<{ inputTokens?: number; cachedInputTokens?: number }> | null }
): StoryTokenObservation {
  const metadata = request.parse(sent);
  const observed = identity.parse(result);
  if (Object.entries(observed).some(([key, value]) => value !== metadata[key as keyof typeof observed])
    || sha256(sent.body) !== metadata.payloadHash) throw new Error("Usage must match the dispatched physical request.");
  const payload = JSON.parse(sent.body);
  if (payload.model !== sent.model) throw new Error("The dispatched model differs from the observed route.");
  const inputTokens = result.usage?.inputTokens ?? null;
  const cachedInputTokens = result.usage?.cachedInputTokens ?? null;
  return observation.parse({ ...metadata, format: payload.response_format?.type ?? "text",
    estimatedInput: estimateStoryTokens(sent.body), inputTokens, cachedInputTokens });
}

type Measured = StoryTokenObservation & { inputTokens: number };

function estimationError(samples: readonly Measured[], multiplier = 1) {
  const estimates = samples.map((sample) => Math.ceil(sample.estimatedInput * multiplier));
  const shortfalls = samples.map((sample, i) => sample.inputTokens - estimates[i]!);
  return {
    underestimated: shortfalls.filter((tokens) => tokens > 0).length,
    exceededAllowance: shortfalls.filter((tokens, i) => tokens > estimatedInputSafetyAllowanceTokens(estimates[i]!)).length,
    largestShortfall: Math.max(0, ...shortfalls),
    meanAbsoluteError: !samples.length ? null : Math.round(shortfalls.reduce((sum, tokens) => sum + Math.abs(tokens), 0) / samples.length)
  };
}

/** Offline challenge only. Never feed a fitted multiplier into job preparation.
 * Retries count toward physical traffic, but an identical payload contributes
 * only its largest observed occupancy to fit or validation. */
export function summarizeStoryTokenEstimates(input: unknown) {
  const seen = new Set<string>();
  const groups = new Map<string, StoryTokenObservation[]>();
  for (const row of observation.array().parse(input)) {
    if (seen.has(row.physicalAttemptId)) throw new Error("Duplicate physical attempt.");
    seen.add(row.physicalAttemptId);
    const key = JSON.stringify([row.provider, row.model, row.routeHash, row.operation, row.format]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].map((rows) => {
    const unique = new Map<string, StoryTokenObservation>();
    for (const row of rows) {
      const prior = unique.get(row.payloadHash);
      if (prior && (row.split !== prior.split || row.estimatedInput !== prior.estimatedInput || row.contextTokens !== prior.contextTokens
        || row.scenario !== prior.scenario)) throw new Error("Repeated payload changed split or measurement basis.");
      if (!prior || (row.inputTokens ?? -1) > (prior.inputTokens ?? -1)) unique.set(row.payloadHash, row);
    }
    const measured = [...unique.values()].filter((item): item is Measured => item.inputTokens !== null);
    const training = measured.filter((item) => item.split === "training");
    const validation = measured.filter((item) => item.split === "held-out");
    const missingUsage = rows.filter((row) => row.inputTokens === null).length;
    // Fit only on training data and round upward to the next percentage point.
    const candidateMultiplier = training.length
      ? Math.ceil(100 * Math.max(...training.map((item) => item.inputTokens / item.estimatedInput))) / 100 : null;
    const candidateHeldOut = candidateMultiplier === null ? null : estimationError(validation, candidateMultiplier);
    const coverage = ["short", "long", "escaped", "multilingual", "dense"].every((scenario) =>
      training.some((item) => item.scenario === scenario) && validation.some((item) => item.scenario === scenario));
    return {
      ...route.parse(rows[0]), format: rows[0]!.format, attempts: rows.length, missingUsage,
      uniqueTrainingRequests: training.length, uniqueHeldOutRequests: validation.length,
      training: estimationError(training), heldOut: estimationError(validation), candidateMultiplier, candidateHeldOut,
      eligibleForReplay: coverage && !missingUsage && candidateMultiplier !== null && candidateMultiplier > 0
        && candidateMultiplier < 1 && candidateHeldOut?.underestimated === 0
    };
  });
}
