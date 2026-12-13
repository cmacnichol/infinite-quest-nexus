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

export function reportedCachedInputTokens(usage: unknown): { cachedInputTokens?: number } {
  const tokens = (usage as { prompt_tokens_details?: { cached_tokens?: unknown } | null } | null | undefined)?.prompt_tokens_details?.cached_tokens;
  return Number.isSafeInteger(tokens) && Number(tokens) >= 0 ? { cachedInputTokens: Number(tokens) } : {};
}

export function observedProviderUsage(value: unknown): import("./preset-route-execution.js").PhysicalAttemptUsage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const fields = { ...Object.fromEntries(([ ["prompt_tokens", "inputTokens"], ["completion_tokens", "outputTokens"], ["total_tokens", "totalTokens"] ] as const).flatMap(([remote, local]) => {
    const tokens = source[remote];
    return Number.isSafeInteger(tokens) && Number(tokens) >= 0 ? [[local, tokens]] : [];
  })), ...reportedCachedInputTokens(source) };
  return Object.keys(fields).length ? fields : null;
}
