import { createRecordListCounter } from "./serialized-record-list.js";
import { estimateStoryTokens } from "./token-estimate.js";

export type ContextBudgetBlock = Readonly<{
  id: string;
  revision: string;
  content: string;
  protected: boolean;
  priority: number;
  ordinal: number;
  scope?: string;
}>;

export type ContextBudgetOmission = Readonly<{
  id: string;
  revision: string;
  reason: "context_limit" | "request_limit";
}>;

export type ContextBudgetErrorCode = "context_budget_invalid" | "context_budget_exceeded" | "continuity_output_budget_exceeded" | "extension_narration_limit_exceeded";

export class ContextBudgetError extends Error {
  readonly code: ContextBudgetErrorCode;
  readonly requiredTokens: number;
  readonly availableTokens: number;
  readonly requiredCharacters?: number;
  readonly availableCharacters?: number;
  readonly scope?: "campaign_context" | "provider_request" | "output_skeleton" | "extension_narration";
  readonly protectedBlockIds: readonly string[];

  constructor(
    code: ContextBudgetErrorCode,
    requiredTokens: number,
    availableTokens: number,
    characters?: Readonly<{ required: number; available: number }>,
    details?: Readonly<{ scope?: "campaign_context" | "provider_request" | "output_skeleton" | "extension_narration"; protectedBlockIds?: readonly string[] }>
  ) {
    super(`${code}: requires ${requiredTokens} tokens but only ${availableTokens} are available.`);
    this.name = "ContextBudgetError";
    this.code = code;
    this.requiredTokens = requiredTokens;
    this.availableTokens = availableTokens;
    if (characters) {
      this.requiredCharacters = characters.required;
      this.availableCharacters = characters.available;
    }
    if (details?.scope) this.scope = details.scope;
    this.protectedBlockIds = Object.freeze([...(details?.protectedBlockIds ?? [])]);
  }
}

/** What one optional block adds to each serialization: one or more items of a comma-separated list. */
export type ContextRecordText = Readonly<{ id: string; context: string; request: string }>;

/** A later request with its serialized form, so that its size can be counted from its parts as well. */
export type AdditionalRequestMeasurement = Readonly<{
  tokens: number;
  /** `tokens` is the estimate of `text` and a fixed reserve. `records` holds what each optional block adds, by block ID. */
  parts: () => Readonly<{ text: string; records: ReadonlyMap<string, string> }>;
}>;

export type ContextPlanOptions<TContext = readonly ContextBudgetBlock[]> = Readonly<{
  blocks: readonly ContextBudgetBlock[];
  contextLimit: number;
  inputLimit: number;
  count: (serialized: string) => number;
  serializeContext: (blocks: readonly ContextBudgetBlock[]) => string;
  serializeRequest: (context: TContext) => string;
  /** Input tokens for a later request that must fit the same output reserve. */
  additionalRequestTokens?: (context: TContext) => number | AdditionalRequestMeasurement;
  /** Independent input cap for the later request, including its output reserve. */
  additionalRequestInputLimit?: number;
  safetyAllowanceTokens?: number | ((tokens: number) => number);
  contextSafetyAllowanceTokens?: number | ((tokens: number) => number);
  contextValue?: (blocks: readonly ContextBudgetBlock[]) => TContext;
  protectedScope?: "campaign_context" | "provider_request";
  /**
   * The text of every optional block in the serializations of the context that holds all of them, in their sent order.
   * Give this only when a block adds the same text to every selection. The plan stays the same, but the planner then
   * counts the selections from these texts instead of serializing the complete request for each block. It needs the
   * count of `estimateStoryTokens`.
   */
  recordTexts?: (context: TContext) => readonly ContextRecordText[];
}>;

export type ContextPlan = Readonly<{
  selected: readonly ContextBudgetBlock[];
  omitted: readonly ContextBudgetOmission[];
  serializedContext: string;
  serializedRequest: string;
  contextTokens: number;
  requestTokens: number;
  safetyAllowanceTokens: number;
  additionalRequestTokens: number;
}>;

function assertLimit(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) throw new ContextBudgetError("context_budget_invalid", 0, 0);
  if (!name) throw new ContextBudgetError("context_budget_invalid", 0, 0);
}

/** Resolves an optional persisted job cap without treating invalid supplied values as absent. */
export function resolveEffectiveContextWindowTokens(providerWindowTokens: number, requestedWindowTokens: unknown): number {
  if (!Number.isSafeInteger(providerWindowTokens) || providerWindowTokens <= 0) {
    throw new ContextBudgetError("context_budget_invalid", 0, 0);
  }
  if (requestedWindowTokens === undefined || requestedWindowTokens === null) return providerWindowTokens;
  if (typeof requestedWindowTokens !== "number" || !Number.isSafeInteger(requestedWindowTokens) || requestedWindowTokens <= 0) {
    throw new ContextBudgetError("context_budget_invalid", 0, 0);
  }
  return Math.min(providerWindowTokens, requestedWindowTokens);
}

function contextOrder(left: ContextBudgetBlock, right: ContextBudgetBlock): number {
  return (left.scope ?? "").localeCompare(right.scope ?? "")
    || left.ordinal - right.ordinal
    || left.id.localeCompare(right.id)
    || left.revision.localeCompare(right.revision);
}

function packingOrder(left: ContextBudgetBlock, right: ContextBudgetBlock): number {
  return left.priority - right.priority || contextOrder(left, right);
}

function uniqueBlocks(blocks: readonly ContextBudgetBlock[]): ContextBudgetBlock[] {
  const unique = new Map<string, ContextBudgetBlock>();
  for (const block of blocks) {
    if (!block.id || !block.revision || !Number.isFinite(block.priority) || !Number.isFinite(block.ordinal)) {
      throw new ContextBudgetError("context_budget_invalid", 0, 0);
    }
    const key = `${block.id}\u0000${block.revision}`;
    const existing = unique.get(key);
    if (!existing) {
      unique.set(key, block);
    } else if (existing.content !== block.content
      || existing.protected !== block.protected
      || existing.priority !== block.priority
      || existing.ordinal !== block.ordinal
      || existing.scope !== block.scope) {
      throw new ContextBudgetError("context_budget_invalid", 0, 0);
    }
  }
  return [...unique.values()];
}

type TokenCounts = Readonly<{ contextTokens: number; requestTokens: number; additionalRequestTokens: number }>;
type Measurement = TokenCounts & Readonly<{
  serializedContext: string;
  serializedRequest: string;
  additionalRequest: AdditionalRequestMeasurement | null;
}>;
type OptionalSelection = Readonly<{ selected: readonly ContextBudgetBlock[]; omitted: readonly ContextBudgetOmission[]; current: Measurement }>;
type OmissionReasonFor = (counts: TokenCounts) => ContextBudgetOmission["reason"] | null;

function measured<TContext>(
  selected: readonly ContextBudgetBlock[],
  options: ContextPlanOptions<TContext>
): Measurement {
  const ordered = [...selected].sort(contextOrder);
  const serializedContext = options.serializeContext(ordered);
  const contextValue = options.contextValue ? options.contextValue(ordered) : ordered as TContext;
  const serializedRequest = options.serializeRequest(contextValue);
  const contextTokens = options.count(serializedContext);
  const requestTokens = options.count(serializedRequest);
  const additional = options.additionalRequestTokens?.(contextValue) ?? 0;
  const additionalRequest = typeof additional === "number" ? null : additional;
  const additionalRequestTokens = typeof additional === "number" ? additional : additional.tokens;
  assertLimit(additionalRequestTokens, "additionalRequestTokens");
  if (!Number.isFinite(contextTokens) || !Number.isFinite(requestTokens) || contextTokens < 0 || requestTokens < 0) {
    throw new ContextBudgetError("context_budget_invalid", 0, 0);
  }
  return { serializedContext, serializedRequest, contextTokens, requestTokens, additionalRequestTokens, additionalRequest };
}

/** Tries the optional blocks one after the other. Each trial serializes and counts the complete context and request. */
function selectByMeasuring<TContext>(
  options: ContextPlanOptions<TContext>,
  protectedBlocks: readonly ContextBudgetBlock[],
  optionalBlocks: readonly ContextBudgetBlock[],
  base: Measurement,
  omissionReasonFor: OmissionReasonFor
): OptionalSelection {
  let selected = protectedBlocks;
  let current = base;
  const omitted: ContextBudgetOmission[] = [];
  for (const candidate of optionalBlocks) {
    const trial = measured([...selected, candidate], options);
    const reason = omissionReasonFor(trial);
    if (reason) {
      omitted.push({ id: candidate.id, revision: candidate.revision, reason });
      continue;
    }
    selected = [...selected, candidate].sort(contextOrder);
    current = trial;
  }
  return { selected, omitted, current };
}

/**
 * Makes the same trials as `selectByMeasuring`, but counts them from the texts of the blocks. Only three selections are
 * serialized: without optional blocks, with all of them, and the final one. Each must equal the text put together from
 * its parts. Returns null when one does not, or when the blocks cannot be counted this way.
 */
function selectByCounting<TContext>(
  options: ContextPlanOptions<TContext>,
  protectedBlocks: readonly ContextBudgetBlock[],
  optionalBlocks: readonly ContextBudgetBlock[],
  base: Measurement,
  omissionReasonFor: OmissionReasonFor
): OptionalSelection | null {
  // Two blocks need at most two trials, which is what this function would serialize too.
  if (!options.recordTexts || options.count !== estimateStoryTokens || optionalBlocks.length < 3) return null;
  const everyBlock = [...protectedBlocks, ...optionalBlocks];
  if (new Set(everyBlock.map((block) => block.id)).size !== everyBlock.length) return null;

  const ordered = [...everyBlock].sort(contextOrder);
  const texts = options.recordTexts(options.contextValue ? options.contextValue(ordered) : ordered as TContext);
  const positions = new Map(texts.map((text, index) => [text.id, index]));
  if (positions.size !== texts.length || texts.length !== optionalBlocks.length
    || optionalBlocks.some((block) => !positions.has(block.id))) return null;
  let complete: Measurement;
  try {
    complete = measured(everyBlock, options);
  } catch {
    // If one block causes this, measuring block by block fails too, and at the same block as always.
    return null;
  }

  const contextCounter = createRecordListCounter(base.serializedContext, complete.serializedContext, texts.map((text) => text.context));
  const requestCounter = createRecordListCounter(base.serializedRequest, complete.serializedRequest, texts.map((text) => text.request));
  if (!contextCounter || !requestCounter) return null;
  const additional = additionalRequestCounter(base, complete, texts);
  if (!additional && options.additionalRequestTokens) return null;

  const counters = [contextCounter, requestCounter, ...(additional ? [additional.counter] : [])];
  const accepted: ContextBudgetBlock[] = [];
  const omitted: ContextBudgetOmission[] = [];
  for (const candidate of optionalBlocks) {
    const position = positions.get(candidate.id)!;
    const reason = omissionReasonFor({
      contextTokens: contextCounter.add(position),
      requestTokens: requestCounter.add(position),
      additionalRequestTokens: additional ? additional.counter.add(position) + additional.reserveTokens : 0
    });
    if (reason) {
      omitted.push({ id: candidate.id, revision: candidate.revision, reason });
      for (const counter of counters) counter.remove(position);
    } else {
      accepted.push(candidate);
    }
  }

  const selected = [...protectedBlocks, ...accepted].sort(contextOrder);
  if (!accepted.length) return { selected, omitted, current: base };
  if (!omitted.length) return { selected, omitted, current: complete };
  const current = measured(selected, options);
  return current.serializedContext === contextCounter.text() && current.serializedRequest === requestCounter.text()
    && (!additional || current.additionalRequest?.parts().text === additional.counter.text())
    ? { selected, omitted, current } : null;
}

function additionalRequestCounter(base: Measurement, complete: Measurement, texts: readonly ContextRecordText[]) {
  if (!base.additionalRequest || !complete.additionalRequest) return null;
  const withoutRecords = base.additionalRequest.parts();
  const withAllRecords = complete.additionalRequest.parts();
  const reserveTokens = base.additionalRequestTokens - estimateStoryTokens(withoutRecords.text);
  if (complete.additionalRequestTokens - estimateStoryTokens(withAllRecords.text) !== reserveTokens) return null;
  const counter = createRecordListCounter(withoutRecords.text, withAllRecords.text,
    texts.map((text) => withAllRecords.records.get(text.id) ?? ""));
  return counter && { counter, reserveTokens };
}

/** Plans whole context records without truncating protected state or padding sparse input. */
export function planContext<TContext = readonly ContextBudgetBlock[]>(options: ContextPlanOptions<TContext>): ContextPlan {
  assertLimit(options.contextLimit, "contextLimit");
  assertLimit(options.inputLimit, "inputLimit");
  const safetyAllowanceFor = (tokens: number) => typeof options.safetyAllowanceTokens === "function"
    ? options.safetyAllowanceTokens(tokens)
    : options.safetyAllowanceTokens ?? 0;
  const contextSafetyAllowanceFor = (tokens: number) => typeof options.contextSafetyAllowanceTokens === "function"
    ? options.contextSafetyAllowanceTokens(tokens)
    : options.contextSafetyAllowanceTokens ?? safetyAllowanceFor(tokens);
  const blocks = uniqueBlocks(options.blocks);
  const protectedBlocks = blocks.filter((block) => block.protected).sort(contextOrder);
  const base = measured(protectedBlocks, options);
  const protectedContextSafetyAllowanceTokens = contextSafetyAllowanceFor(base.contextTokens);
  const protectedRequestSafetyAllowanceTokens = safetyAllowanceFor(base.requestTokens);
  const additionalRequestInputLimit = options.additionalRequestInputLimit ?? options.inputLimit;
  assertLimit(additionalRequestInputLimit, "additionalRequestInputLimit");
  assertLimit(protectedContextSafetyAllowanceTokens, "contextSafetyAllowanceTokens");
  assertLimit(protectedRequestSafetyAllowanceTokens, "safetyAllowanceTokens");
  if (base.contextTokens + protectedContextSafetyAllowanceTokens > options.contextLimit) {
    throw new ContextBudgetError("context_budget_exceeded", base.contextTokens + protectedContextSafetyAllowanceTokens, options.contextLimit, undefined, {
      scope: options.protectedScope ?? "campaign_context",
      protectedBlockIds: protectedBlocks.map((block) => block.id)
    });
  }
  const requiredRequestInputTokens = base.requestTokens + safetyAllowanceFor(base.requestTokens);
  if (requiredRequestInputTokens > options.inputLimit) {
    throw new ContextBudgetError("context_budget_exceeded", requiredRequestInputTokens, options.inputLimit, undefined, {
      scope: "provider_request",
      protectedBlockIds: protectedBlocks.map((block) => block.id)
    });
  }
  const requiredAdditionalInputTokens = base.additionalRequestTokens + safetyAllowanceFor(base.additionalRequestTokens);
  if (requiredAdditionalInputTokens > additionalRequestInputLimit) {
    throw new ContextBudgetError("context_budget_exceeded", requiredAdditionalInputTokens, additionalRequestInputLimit, undefined, {
      scope: "provider_request",
      protectedBlockIds: protectedBlocks.map((block) => block.id)
    });
  }

  const omissionReasonFor: OmissionReasonFor = (trial) => {
    const contextSafetyAllowanceTokens = contextSafetyAllowanceFor(trial.contextTokens);
    const safetyAllowanceTokens = safetyAllowanceFor(trial.requestTokens);
    assertLimit(contextSafetyAllowanceTokens, "contextSafetyAllowanceTokens");
    assertLimit(safetyAllowanceTokens, "safetyAllowanceTokens");
    if (trial.contextTokens + contextSafetyAllowanceTokens > options.contextLimit) return "context_limit";
    return trial.requestTokens + safetyAllowanceTokens > options.inputLimit
      || trial.additionalRequestTokens + safetyAllowanceFor(trial.additionalRequestTokens) > additionalRequestInputLimit
      ? "request_limit" : null;
  };
  const optionalBlocks = blocks.filter((block) => !block.protected).sort(packingOrder);
  const { selected, omitted, current } = selectByCounting(options, protectedBlocks, optionalBlocks, base, omissionReasonFor)
    ?? selectByMeasuring(options, protectedBlocks, optionalBlocks, base, omissionReasonFor);
  return Object.freeze({
    selected: Object.freeze([...selected]),
    omitted: Object.freeze(omitted.map((item) => Object.freeze(item))),
    serializedContext: current.serializedContext,
    serializedRequest: current.serializedRequest,
    contextTokens: current.contextTokens,
    requestTokens: current.requestTokens,
    additionalRequestTokens: current.additionalRequestTokens,
    safetyAllowanceTokens: safetyAllowanceFor(current.requestTokens)
  });
}

export type OutputFeasibilityOptions = Readonly<{
  inputTokens: number;
  contextWindowTokens: number;
  outputReserveTokens: number;
  count: (serialized: string) => number;
  serializeOutput: (output: unknown) => string;
  output: unknown;
  safetyAllowanceTokens?: number;
  extension?: Readonly<{
    preservedNarration: string;
    appendedNarration: string;
    narrationCharacterLimit: number;
  }>;
}>;

export type OutputFeasibility = Readonly<{
  outputTokens: number;
  totalTokens: number;
  narrationCharacters: number | null;
}>;

/** Checks the minimum complete output before any provider transport begins. */
export function assertOutputFeasible(options: OutputFeasibilityOptions): OutputFeasibility {
  assertLimit(options.inputTokens, "inputTokens");
  assertLimit(options.contextWindowTokens, "contextWindowTokens");
  assertLimit(options.outputReserveTokens, "outputReserveTokens");
  const safetyAllowanceTokens = options.safetyAllowanceTokens ?? 0;
  assertLimit(safetyAllowanceTokens, "safetyAllowanceTokens");
  const outputTokens = options.count(options.serializeOutput(options.output));
  if (!Number.isFinite(outputTokens) || outputTokens < 0) throw new ContextBudgetError("context_budget_invalid", 0, 0);
  const totalTokens = options.inputTokens + options.outputReserveTokens + safetyAllowanceTokens;
  if (totalTokens > options.contextWindowTokens) {
    throw new ContextBudgetError("context_budget_exceeded", totalTokens, options.contextWindowTokens, undefined, { scope: "provider_request" });
  }
  if (outputTokens > options.outputReserveTokens) {
    throw new ContextBudgetError("continuity_output_budget_exceeded", outputTokens, options.outputReserveTokens, undefined, { scope: "output_skeleton" });
  }
  if (options.extension) {
    assertLimit(options.extension.narrationCharacterLimit, "narrationCharacterLimit");
    const narrationCharacters = options.extension.preservedNarration.length + options.extension.appendedNarration.length;
    if (narrationCharacters > options.extension.narrationCharacterLimit) {
      throw new ContextBudgetError(
        "extension_narration_limit_exceeded",
        totalTokens,
        options.contextWindowTokens,
        { required: narrationCharacters, available: options.extension.narrationCharacterLimit },
        { scope: "extension_narration" }
      );
    }
    return Object.freeze({ outputTokens, totalTokens, narrationCharacters });
  }
  return Object.freeze({ outputTokens, totalTokens, narrationCharacters: null });
}
