import { z } from "zod";
import { textProviderCapabilities } from "./text-provider-capabilities.js";

/**
 * Prices a user enters for the models of a profile whose provider publishes none in its model list. They are stored
 * in the profile configuration as `modelPrices`, keyed by model id, in US dollars per token, the unit of the prices
 * a model list publishes. Each price is a decimal string, so the cost of a call is exact.
 */

const PRICE_DECIMALS = 18;
const PER_MILLION_DECIMALS = 12;

/** US dollars per token: at most six whole digits and eighteen decimals. */
export const tokenPriceSchema = z.string().regex(/^\d{1,6}(?:\.\d{1,18})?$/u, "A price is a decimal number of US dollars per token.");

export const modelPriceSchema = z.object({
  input: tokenPriceSchema,
  output: tokenPriceSchema,
  /** Tokens read from the prompt cache. Absent: a call that reads the cache has no cost. */
  cacheRead: tokenPriceSchema.optional(),
  /** Tokens written to the prompt cache. Absent: a call that writes the cache has no cost. */
  cacheWrite: tokenPriceSchema.optional(),
  cacheWrite5m: tokenPriceSchema.optional(),
  cacheWrite1h: tokenPriceSchema.optional()
}).strict();

export const MAX_MODEL_PRICES = 200;

export const modelPricesSchema = z.record(z.string().trim().min(1).max(500), modelPriceSchema)
  .refine((value) => Object.keys(value).length <= MAX_MODEL_PRICES, `A profile has at most ${MAX_MODEL_PRICES} model prices.`);

export type ModelPrice = Readonly<z.infer<typeof modelPriceSchema>>;
export type ModelPrices = Readonly<Record<string, ModelPrice>>;

/** The token counts a cost is computed from. `inputTokens` is the whole prompt; the cache counts are parts of it. */
export type PricedUsage = Readonly<{ inputTokens: number; outputTokens: number; cachedInputTokens?: number; cacheWriteInputTokens?: number }>;

function scaled(value: string, decimals: number): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(`${whole}${fraction.padEnd(decimals, "0")}`);
}

function decimal(value: bigint, decimals: number): string {
  const digits = value.toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, -decimals).replace(/^0+(?=\d)/u, "");
  const fraction = digits.slice(-decimals).replace(/0+$/u, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

/** A price per million tokens, as the editor shows it, from a stored price per token. */
export function pricePerMillionTokens(perToken: string): string {
  return decimal(scaled(perToken, PRICE_DECIMALS), PER_MILLION_DECIMALS);
}

/** A stored price per token from a price per million tokens, or `null` when the text is not a price. */
export function pricePerToken(perMillion: string): string | null {
  const text = perMillion.trim();
  if (!/^\d{1,12}(?:\.\d{1,12})?$/u.test(text)) return null;
  const price = decimal(scaled(text, PER_MILLION_DECIMALS), PRICE_DECIMALS);
  return tokenPriceSchema.safeParse(price).success ? price : null;
}

/** Whether a profile of this provider type takes entered prices. */
export function takesEnteredPrices(providerType: string): boolean {
  return textProviderCapabilities(providerType)?.prices === "entered";
}

/** The entered price of a model, or `null` when the provider type takes none or the model has none. */
export function enteredModelPrice(providerType: string, configuration: unknown, model: string): ModelPrice | null {
  if (!takesEnteredPrices(providerType) || !configuration || typeof configuration !== "object") return null;
  const parsed = modelPricesSchema.safeParse((configuration as { modelPrices?: unknown }).modelPrices);
  return parsed.success && Object.hasOwn(parsed.data, model) ? parsed.data[model]! : null;
}

/**
 * The cost of one call at entered prices. Uncached input is the prompt less the tokens read from and written to the
 * cache, so no token is charged twice. A call that used the cache in a way the model has no price for has no cost,
 * rather than a guessed one.
 */
export function enteredPriceCost(price: ModelPrice, usage: Partial<PricedUsage>,
  writes?: Readonly<{ fiveMinutes: number; oneHour: number }>): Readonly<{ amount: string; currency: "USD" }> | null {
  if (usage.inputTokens === undefined || usage.outputTokens === undefined) return null;
  const read = usage.cachedInputTokens ?? 0, written = usage.cacheWriteInputTokens ?? 0;
  const counts = [usage.inputTokens, usage.outputTokens, read, written];
  if (!counts.every((count) => Number.isSafeInteger(count) && count >= 0)) return null;
  const uncached = usage.inputTokens - read - written;
  if (uncached < 0) return null;
  if (read > 0 && price.cacheRead === undefined) return null;
  if (writes) {
    if (![writes.fiveMinutes, writes.oneHour].every(count => Number.isSafeInteger(count) && count >= 0)
      || writes.fiveMinutes + writes.oneHour !== written
      || (writes.fiveMinutes > 0 && price.cacheWrite5m === undefined)
      || (writes.oneHour > 0 && price.cacheWrite1h === undefined)) return null;
  } else if (written > 0 && price.cacheWrite === undefined) return null;
  const charge = (tokens: number, perToken: string | undefined) => perToken === undefined ? 0n : BigInt(tokens) * scaled(perToken, PRICE_DECIMALS);
  const total = charge(uncached, price.input) + charge(usage.outputTokens, price.output)
    + charge(read, price.cacheRead) + (writes
      ? charge(writes.fiveMinutes, price.cacheWrite5m) + charge(writes.oneHour, price.cacheWrite1h)
      : charge(written, price.cacheWrite));
  return { amount: decimal(total, PRICE_DECIMALS), currency: "USD" };
}

/** A configuration without its prices: prices do not change how a request is made, so they are no part of its identity. */
export function withoutModelPrices<T extends Readonly<Record<string, unknown>>>(configuration: T): Omit<T, "modelPrices"> {
  if (!Object.hasOwn(configuration, "modelPrices")) return configuration;
  const { modelPrices: _prices, ...rest } = configuration;
  return rest;
}
