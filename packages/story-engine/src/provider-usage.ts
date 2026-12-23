import type { ProviderResult, ReportedProviderCost } from "./providers.js";

/** Reads provider-reported usage and cost without inventing values the provider did not send. */

export function limitReason(values: unknown[]): boolean {
  return values.some((value) => /(?:length|max(?:imum)?[_ -]?(?:output[_ -]?)?tokens?|token[_ -]?limit|context[_ -]?(?:length|limit)|incomplete|truncated)/i.test(String(value ?? "")));
}

export function providerCostAmount(rawCost: number | string): string | null {
  const source = String(rawCost).trim().toLowerCase().replace(/^\+/, "");
  if (source.length > 64 || !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/.test(source)) return null;
  const numericCost = Number(source);
  if (!Number.isFinite(numericCost) || numericCost < 0) return null;

  const [coefficient, exponentSource] = source.split("e");
  const exponent = exponentSource === undefined ? 0 : Number(exponentSource);
  const decimalOffset = coefficient!.indexOf(".");
  const digits = coefficient!.replace(".", "");
  const decimalIndex = (decimalOffset === -1 ? digits.length : decimalOffset) + exponent;
  // Bound decimal expansion before allocating padding. The ledger accepts at most 64 characters.
  if (decimalIndex < -64 || decimalIndex > 64) return null;
  const expanded = decimalIndex <= 0
    ? `0.${"0".repeat(-decimalIndex)}${digits}`
    : decimalIndex >= digits.length
      ? `${digits}${"0".repeat(decimalIndex - digits.length)}`
      : `${digits.slice(0, decimalIndex)}.${digits.slice(decimalIndex)}`;
  const [integerPart, fractionalPart] = expanded.split(".");
  const normalizedInteger = integerPart!.replace(/^0+(?=\d)/, "") || "0";
  return fractionalPart === undefined || fractionalPart === ""
    ? normalizedInteger
    : `${normalizedInteger}.${fractionalPart}`;
}

export function reportedProviderCost(usage: unknown): ReportedProviderCost | null {
  if (!usage || typeof usage !== "object" || !("cost" in usage)) return null;
  const rawCost = (usage as { cost?: unknown }).cost;
  if ((typeof rawCost !== "number" && typeof rawCost !== "string") || String(rawCost).trim() === "") return null;
  const amount = providerCostAmount(rawCost);
  if (amount === null || amount.length > 64) return null;
  const rawCurrency = (usage as { currency?: unknown }).currency ?? "USD";
  if (typeof rawCurrency !== "string") return null;
  const currency = (rawCurrency || "USD").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return null;
  return { amount, currency };
}

function added(left: unknown, right: unknown): unknown {
  if (typeof left === "number" && typeof right === "number") return left + right;
  if (!left || !right || typeof left !== "object" || typeof right !== "object" || Array.isArray(left) || Array.isArray(right)) return left ?? right;
  const sum: Record<string, unknown> = { ...left };
  for (const [key, value] of Object.entries(right)) sum[key] = added(sum[key], value);
  return sum;
}

/** The usage and the cost of several requests that did one piece of work. The cost is only known when each of them reported one. */
export function combinedUsage(parts: readonly unknown[]): { usage: Record<string, unknown>; reportedCost: ReportedProviderCost | null } {
  const usage = parts.reduce(added, {}) as Record<string, unknown>;
  const costs = parts.map(reportedProviderCost);
  const first = costs[0] ?? null;
  if (costs.length === 1 || first === null) return { usage, reportedCost: first };
  if (costs.some((cost) => cost?.currency !== first.currency)) return { usage, reportedCost: null };
  const amount = providerCostAmount(Number(costs.reduce((sum, cost) => sum + Number(cost!.amount), 0).toFixed(12)));
  return { usage, reportedCost: amount === null ? null : { amount, currency: first.currency } };
}

/**
 * The cache counts every adapter records, in the same shape for every provider type. `inputTokens` beside them is
 * always the whole prompt: tokens read from the cache, tokens written to it, and the rest. `cachedInputTokens` is
 * the part read from the cache and `cacheWriteInputTokens` the part written to it. A count the provider did not
 * report is absent; zero is a reported zero. Stored usage written before cache writes were recorded has no
 * `cacheWriteInputTokens` and still reads correctly.
 */
export type CacheTokenCounts = { cachedInputTokens?: number; cacheWriteInputTokens?: number };

/** A non-negative whole token count, or `null` when the value is not one. */
export function reportedTokenCount(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null;
}

export function cacheTokenCounts(read: number | null, written: number | null): CacheTokenCounts {
  return { ...(read === null ? {} : { cachedInputTokens: read }), ...(written === null ? {} : { cacheWriteInputTokens: written }) };
}

/**
 * The input total in the shared shape. A provider whose capability declaration says its input count leaves out
 * cached tokens reports only the tokens after the cache, so the reads and writes are added to it.
 */
export function totalInputTokens(reportedInput: number, cache: CacheTokenCounts, counting: Readonly<{ inputIncludesCachedTokens: boolean }>): number {
  return counting.inputIncludesCachedTokens ? reportedInput
    : reportedInput + (cache.cachedInputTokens ?? 0) + (cache.cacheWriteInputTokens ?? 0);
}

/**
 * Cache counts in a Chat Completions usage object: `prompt_tokens_details.cached_tokens` (reads) and
 * `prompt_tokens_details.cache_write_tokens` (writes, which OpenRouter and OpenAI report). Both are part of
 * `prompt_tokens` already.
 */
export function reportedCacheTokens(usage: unknown): CacheTokenCounts {
  const details = (usage as { prompt_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown } | null } | null | undefined)?.prompt_tokens_details;
  return cacheTokenCounts(reportedTokenCount(details?.cached_tokens), reportedTokenCount(details?.cache_write_tokens));
}

export function observedProviderUsage(value: unknown): import("./preset-route-execution.js").PhysicalAttemptUsage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const fields = { ...Object.fromEntries(([ ["prompt_tokens", "inputTokens"], ["completion_tokens", "outputTokens"], ["total_tokens", "totalTokens"] ] as const).flatMap(([remote, local]) => {
    const tokens = reportedTokenCount(source[remote]);
    return tokens === null ? [] : [[local, tokens]];
  })), ...reportedCacheTokens(source) };
  return Object.keys(fields).length ? fields : null;
}

/** Responses and Messages can supply only part of the usage, especially on a failed stream. */
export function observedNativeUsage(source: Record<string, unknown>, cacheFields: { read: unknown; written: unknown },
  counting: Readonly<{ inputIncludesCachedTokens: boolean }>) {
  const read = reportedTokenCount(cacheFields.read), written = reportedTokenCount(cacheFields.written);
  const cache = cacheTokenCounts(read, written);
  const input = reportedTokenCount(source.input_tokens), output = reportedTokenCount(source.output_tokens);
  const inputTokens = input === null ? null : reportedTokenCount(totalInputTokens(input, cache, counting));
  const reportedTotal = reportedTokenCount(source.total_tokens);
  const sum = inputTokens !== null && output !== null ? inputTokens + output : null;
  const total = reportedTotal ?? reportedTokenCount(sum);
  const counts = {
    ...(inputTokens === null ? {} : { inputTokens }), ...(output === null ? {} : { outputTokens: output }),
    ...(total === null ? {} : { totalTokens: total }), ...cache
  };
  // Preserve valid observations, but do not charge malformed cache reads as ordinary input.
  const invalid = (cacheFields.read !== undefined && read === null) || (cacheFields.written !== undefined && written === null)
    || (source.total_tokens !== undefined && (reportedTotal === null || (sum !== null && reportedTotal !== sum)));
  return { ...(Object.keys(counts).length ? { observedUsage: counts } : {}), ...(invalid ? { invalidPricingCounts: true as const } : {}) };
}

/** Keep the numeric result shape separate from the counts eligible for accounting. */
export function resultUsage(counts: Pick<ProviderResult, "observedUsage" | "invalidPricingCounts">) {
  return {
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, ...counts.observedUsage },
    usageReported: Boolean(counts.observedUsage),
    ...counts
  };
}
