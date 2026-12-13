import type { ReportedProviderCost } from "./providers.js";

/** Reads provider-reported usage and cost without inventing values the provider did not send. */

export function limitReason(values: unknown[]): boolean {
  return values.some((value) => /(?:length|max(?:imum)?[_ -]?(?:output[_ -]?)?tokens?|token[_ -]?limit|context[_ -]?(?:length|limit)|incomplete|truncated)/i.test(String(value ?? "")));
}

export function providerCostAmount(rawCost: number | string): string | null {
  const source = String(rawCost).trim().toLowerCase().replace(/^\+/, "");
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/.test(source)) return null;
  const numericCost = Number(source);
  if (!Number.isFinite(numericCost) || numericCost < 0) return null;

  const [coefficient, exponentSource] = source.split("e");
  const exponent = exponentSource === undefined ? 0 : Number(exponentSource);
  const decimalOffset = coefficient!.indexOf(".");
  const digits = coefficient!.replace(".", "");
  const decimalIndex = (decimalOffset === -1 ? digits.length : decimalOffset) + exponent;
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
  if (amount === null) return null;
  const currency = String((usage as { currency?: unknown }).currency || "USD").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return null;
  return { amount, currency };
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
