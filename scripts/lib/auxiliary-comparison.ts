import { parseArgs } from "node:util";
import { Agent, fetch as undiciFetch } from "undici";
import { z } from "zod";
import type { ChatCompletions } from "../../packages/contracts/src/chat-completions.js";
import { answerIssues } from "../../packages/contracts/src/answer-issues.js";
import { providerBaseUrlSchema } from "../../packages/contracts/src/provider-endpoint.js";
import { CURRENT_TEXT_DIALECT_REVISION } from "../../packages/contracts/src/text-provider-capabilities.js";
import { estimateTokens } from "../../packages/domain/src/index.js";
import { callTextProvider, ProviderHttpError, type ProviderTransport } from "../../packages/story-engine/src/providers.js";
import { parseStoryOnlyOutput } from "../../packages/story-engine/src/story-only-output.js";
import { consecutiveDirections, fullContext, longDirection, namesForRun, storyTurnCase, type AcceptedTurn, type FactVerdict } from "./auxiliary-comparison-cases.js";
import {
  COMPARISON_TASKS, historyTriggerIds, NARRATION_ONLY, SEPARATE_FOLLOW_UPS, SEPARATE_NOTES, storyTurnRequest, TASK_IDS, TRIGGERS_FULL, TRIGGERS_SHORT, TURN_WITHOUT_FOLLOW_UPS, WHOLE_TURN,
  type Ask, type ComparisonCase, type ModelReply, type ModelRequest, type Role, type TaskId
} from "./auxiliary-comparison-tasks.js";
import { RefusedAnswer, refusedStory } from "./auxiliary-comparison-prototypes.js";
import { endpointChatSettings } from "./endpoint-smoke.js";

export const COMPARISON_MODES = ["idle", "cache", "busy"] as const;
export type ComparisonMode = typeof COMPARISON_MODES[number];
export type ComparisonOptions = {
  connection: { kind: "nexus"; url: string; profileId: string } | { kind: "direct"; baseUrl: string; apiKey?: string; chatCompletions: ChatCompletions };
  auxiliaryModel: string; storyModel: string; runs: number; tasks: TaskId[]; modes: ComparisonMode[]; output?: string; timeoutMs: number; contextTokens: number;
};

export const COMPARISON_USAGE = `Usage: pnpm compare:auxiliary --auxiliary-model NAME --story-model NAME (--nexus-url URL --profile ID | --base-url URL) [options]
  --mode idle|cache|busy|all  What to measure. Default: idle.
  --runs N                    How often each request is sent. Default: 3.
  --tasks a,b                 Only these tasks. All: ${TASK_IDS.join(", ")}.
  --output FILE               Writes the result as JSON, after each task.
  --timeout SECONDS           Limit for one request. Default: 600.
  --context-tokens N          Size of a full story context. Default: 20000.
With --base-url the key comes from OPENAI_COMPATIBLE_API_KEY and the Chat settings from OPENAI_COMPATIBLE_CHAT_SETTINGS.`;

function whole(name: string, value: string | undefined, fallback: number, minimum: number, maximum: number): number {
  const parsed = value === undefined ? fallback : /^\d+$/u.test(value) ? Number(value) : Number.NaN;
  if (!(parsed >= minimum && parsed <= maximum)) throw new Error(`--${name} must be a whole number from ${minimum} to ${maximum}.`);
  return parsed;
}

export function parseComparisonOptions(args: readonly string[], env: Readonly<Record<string, string | undefined>> = {}): ComparisonOptions {
  const text = { type: "string" } as const;
  // pnpm passes a "--" on when somebody writes one.
  const { values } = parseArgs({ args: args[0] === "--" ? args.slice(1) : [...args], allowPositionals: false, options: { "nexus-url": text, profile: text, "base-url": text, "auxiliary-model": text, "story-model": text,
    runs: text, tasks: text, mode: text, output: text, timeout: text, "context-tokens": text } });
  const auxiliaryModel = values["auxiliary-model"]?.trim(), storyModel = values["story-model"]?.trim();
  if (!auxiliaryModel || !storyModel) throw new Error("Give both --auxiliary-model and --story-model.");
  if (auxiliaryModel === storyModel) throw new Error("--auxiliary-model and --story-model must be different models.");
  const nexusUrl = values["nexus-url"], baseUrl = values["base-url"];
  if (Boolean(nexusUrl) === Boolean(baseUrl)) throw new Error("Give either --nexus-url with --profile, or --base-url.");
  if (nexusUrl && !values.profile) throw new Error("--nexus-url needs --profile with the id of a text profile.");
  if (baseUrl && values.profile) throw new Error("--profile belongs to --nexus-url.");
  const tasks = values.tasks?.split(",").map((task) => task.trim()).filter(Boolean) ?? [...TASK_IDS];
  const unknown = tasks.filter((task) => !(TASK_IDS as readonly string[]).includes(task));
  if (unknown.length || !tasks.length) throw new Error(`Unknown task: ${unknown.join(", ") || "none given"}. Tasks: ${TASK_IDS.join(", ")}.`);
  const mode = values.mode ?? "idle";
  if (mode !== "all" && !(COMPARISON_MODES as readonly string[]).includes(mode)) throw new Error(`--mode must be ${COMPARISON_MODES.join(", ")} or all.`);
  const apiKey = env.OPENAI_COMPATIBLE_API_KEY;
  return {
    connection: nexusUrl ? { kind: "nexus", url: z.url({ protocol: /^https?$/u, error: "--nexus-url must be an http or https address." }).parse(nexusUrl), profileId: z.uuid({ error: "--profile must be the id of a text profile." }).parse(values.profile) }
      : { kind: "direct", baseUrl: providerBaseUrlSchema.parse(baseUrl), chatCompletions: endpointChatSettings(env.OPENAI_COMPATIBLE_CHAT_SETTINGS), ...(apiKey ? { apiKey } : {}) },
    auxiliaryModel, storyModel, tasks: TASK_IDS.filter((task) => tasks.includes(task)), modes: mode === "all" ? [...COMPARISON_MODES] : [mode as ComparisonMode],
    runs: whole("runs", values.runs, 3, 1, 50), timeoutMs: whole("timeout", values.timeout, 600, 5, 3_600) * 1_000, contextTokens: whole("context-tokens", values["context-tokens"], 20_000, 2_000, 40_000),
    ...(values.output ? { output: values.output } : {})
  };
}

/** Holds only the kind of a failure. The message of the original error can name an address. */
export class ComparisonRequestError extends Error {
  constructor(readonly kind: string) { super(kind); this.name = "ComparisonRequestError"; }
}
export type ComparisonTransport = { send(model: string, request: ModelRequest): Promise<ModelReply> };

function failureKind(error: unknown): string {
  if (error instanceof ComparisonRequestError) return error.kind;
  const causes: Error[] = [];
  for (let cause: unknown = error; cause instanceof Error && causes.length < 6; cause = cause.cause) causes.push(cause);
  const http = causes.find((cause): cause is ProviderHttpError => cause instanceof ProviderHttpError);
  if (http) return `http ${http.statusCode}`;
  if (causes.some((cause) => /timeout|abort/iu.test(cause.name))) return "timeout";
  return causes.some((cause) => cause instanceof z.ZodError || cause instanceof SyntaxError) ? "unreadable reply" : "no connection";
}

const nexusReplySchema = z.object({ content: z.string(), finishReason: z.string().nullish(), usage: z.object({ inputTokens: z.number(), outputTokens: z.number(), cachedInputTokens: z.number().optional() }) });
const MAX_WAIT_MS = 900_000;
type Clock = { now?: () => number; sleep?: (milliseconds: number) => Promise<void> };
const pause = (milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); });

/** Through a running Nexus. Its answer comes in one piece, so the time to the first output is not known. */
export function createNexusTransport(input: { url: string; profileId: string; timeoutMs: number; fetcher?: typeof fetch; onWait?: (seconds: number) => void } & Clock): ComparisonTransport & { close(): Promise<void> } {
  const { now = () => performance.now(), sleep = pause } = input, address = new URL("/api/v1/provider-text/generate", input.url);
  // Node's own fetch gives up after five minutes without an answer, and a long story can take longer.
  const agent = input.fetcher ? null : new Agent({ headersTimeout: input.timeoutMs + 5_000, bodyTimeout: input.timeoutMs + 5_000 });
  const post = input.fetcher ?? ((url: string | URL | Request, init?: RequestInit) => undiciFetch(url as URL, { ...init, dispatcher: agent } as never) as unknown as Promise<Response>);
  return {
    async send(model, request) {
      const body = JSON.stringify({ providerProfileId: input.profileId, model, messages: [{ role: "system", content: request.systemPrompt }, { role: "user", content: request.input }] });
      for (let waited = 0; ;) {
        const started = now();
        try {
          const response = await post(address, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(input.timeoutMs) });
          const seconds = Number(response.headers.get("retry-after"));
          if (response.status === 429 && seconds > 0 && waited + seconds * 1_000 <= MAX_WAIT_MS) {
            // Nexus limits how many provider requests it takes in a minute. The wait is not part of the measured time.
            await response.body?.cancel();
            input.onWait?.(seconds);
            waited += seconds * 1_000;
            await sleep(seconds * 1_000 + 250);
            continue;
          }
          if (!response.ok) { await response.body?.cancel(); throw new ComparisonRequestError(`http ${response.status}`); }
          const reply = nexusReplySchema.parse(await response.json());
          return { content: reply.content, finishReason: reply.finishReason ?? "", ms: now() - started, firstOutputMs: null, inputTokens: reply.usage.inputTokens, outputTokens: reply.usage.outputTokens, cachedInputTokens: reply.usage.cachedInputTokens ?? null };
        } catch (error) { throw new ComparisonRequestError(failureKind(error)); }
      }
    },
    async close() { await agent?.close(); }
  };
}

/** Straight to an OpenAI-compatible server, streamed. The temperature and the limits are the defaults of a new text profile. */
export function createDirectTransport(input: { baseUrl: string; apiKey?: string; chatCompletions: ChatCompletions; timeoutMs: number; transport: ProviderTransport } & Clock): ComparisonTransport {
  const { now = () => performance.now() } = input;
  return { async send(model, request) {
    const started = now();
    let firstOutputMs: number | null = null;
    try {
      const reply = await callTextProvider({ providerType: "openai_compatible", baseUrl: input.baseUrl, model, contextWindowTokens: 131_072, maxOutputTokens: 8_192, temperature: 0.8, requestTimeoutMs: input.timeoutMs,
        configuration: { streaming: true, chatCompletions: input.chatCompletions }, dialectRevision: CURRENT_TEXT_DIALECT_REVISION, ...(input.apiKey ? { apiKey: input.apiKey } : {}) },
      { ...request, skipPriceLookup: true, onChunk: () => { firstOutputMs ??= now() - started; } }, input.transport);
      return { content: reply.content, finishReason: reply.finishReason, ms: now() - started, firstOutputMs, inputTokens: reply.usage.inputTokens, outputTokens: reply.usage.outputTokens, cachedInputTokens: reply.usage.cachedInputTokens ?? null };
    } catch (error) { throw new ComparisonRequestError(failureKind(error)); }
  } };
}

/** `repair`: the application would have sent a second request. `invalid`: it would have refused the answer. `failed`: no answer came. */
export type Outcome = "valid" | "repair" | "invalid" | "failed";
export type Sample = {
  mode: ComparisonMode; task: TaskId; step: string; case: string; run: number; role: Role; outcome: Outcome; failure?: string;
  /** Which rules an invalid answer broke, or which parts of a valid one the application set aside. It holds no text of the answer. */
  problems?: readonly string[];
  ms: number; firstOutputMs: number | null; inputTokens: number; outputTokens: number; cachedInputTokens: number | null;
  verdicts: { id: string; correct: readonly string[]; answer: string | null }[]; measures: Record<string, number>; facts?: Record<string, FactVerdict>;
  /** Busy mode: the part of this request during which the story model was writing. */
  storyOverlap?: number;
};
type Measured = Pick<Sample, "outcome" | "failure" | "problems" | "ms" | "firstOutputMs" | "inputTokens" | "outputTokens" | "cachedInputTokens" | "verdicts" | "measures" | "facts">;

function brokenRules(error: unknown): readonly string[] {
  for (let cause = error, depth = 0; cause instanceof Error && depth < 6; cause = cause.cause, depth++) {
    if (cause instanceof RefusedAnswer) return cause.rules;
    if (cause instanceof z.ZodError) return answerIssues(cause);
    if (cause instanceof SyntaxError) return ["not JSON"];
  }
  return ["refused"];
}

/** Sends one request and lets the application's own code judge the answer. It never sends the repair. */
export async function measureCase(transport: ComparisonTransport, model: string, item: ComparisonCase, now: () => number = () => performance.now()): Promise<Measured> {
  const started = now();
  let reply: ModelReply | undefined, failure: string | undefined, calls = 0, failedMs = 0, answer: Awaited<ReturnType<ComparisonCase["ask"]>> | undefined, problems: readonly string[] = [];
  const ask: Ask = async (request) => {
    if (calls++) throw new Error("The application would ask for a repair here.");
    try { return reply = await transport.send(model, request); }
    catch (error) { failure = failureKind(error); failedMs = now() - started; throw new Error("The request failed."); }
  };
  try { answer = await item.ask(ask); } catch (error) { problems = brokenRules(error); }
  const outcome: Outcome = failure ? "failed" : calls > 1 ? "repair" : answer ? "valid" : "invalid";
  return {
    outcome, ...(failure ? { failure } : {}), ...(outcome === "invalid" ? { problems } : answer?.problems ? { problems: answer.problems } : {}),
    ms: Math.round(reply?.ms ?? failedMs), firstOutputMs: reply?.firstOutputMs == null ? null : Math.round(reply.firstOutputMs),
    inputTokens: reply?.inputTokens ?? 0, outputTokens: reply?.outputTokens ?? 0, cachedInputTokens: reply?.cachedInputTokens ?? null,
    verdicts: (item.expected ?? []).map(({ id, correct }) => ({ id, correct, answer: answer?.answers?.[id] ?? null })), measures: answer?.measures ?? {}, ...(answer?.facts ? { facts: answer.facts } : {})
  };
}

export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
const average = (values: readonly number[]) => Math.round(values.reduce((total, value) => total + value, 0) / values.length * 100) / 100;
const share = (part: number, total: number) => total ? part / total : null;

export type SummaryRow = {
  mode: ComparisonMode; task: TaskId; step: string; role: Role; requests: number; valid: number; repair: number; invalid: number; failed: number;
  medianMs: number | null; minMs: number | null; maxMs: number | null; medianFirstOutputMs: number | null; medianInputTokens: number | null; medianOutputTokens: number | null;
  /** `wronglyPassed`: "yes" where the known answer is "no". `wronglyFailed`: the other way round. `unanswered`: no usable answer. */
  verdicts: { total: number; correct: number; wronglyPassed: number; wronglyFailed: number; unanswered: number; compared: number; sameAsStory: number } | null;
  /** Averages. */
  measures: Record<string, number>; medianStoryOverlap?: number;
  /** The planted facts that the story notes kept, and how often each other fact was lost or wrong. */
  facts?: { total: number; kept: number; lost: Record<string, number>; wrong: Record<string, number> };
};

export function summarize(samples: readonly Sample[]): SummaryRow[] {
  const groups = new Map<string, Sample[]>(), storyAnswers = new Map<string, string>();
  const question = (sample: Sample, id: string) => [sample.step, sample.case, sample.run, id].join("|");
  for (const sample of samples) {
    const key = [sample.mode, sample.step, sample.role].join("|");
    groups.set(key, [...groups.get(key) ?? [], sample]);
    // The story model is asked in idle mode only. Its answers there are also the comparison for the busy mode.
    if (sample.role === "story" && sample.mode === "idle") for (const verdict of sample.verdicts) if (verdict.answer !== null) storyAnswers.set(question(sample, verdict.id), verdict.answer);
  }
  return [...groups.values()].map((group) => {
    const { mode, task, step, role } = group[0]!, answered = group.filter((sample) => sample.outcome !== "failed"), count = (outcome: Outcome) => group.filter((sample) => sample.outcome === outcome).length;
    const verdicts = group.flatMap((sample) => sample.verdicts.map((verdict) => ({ ...verdict, right: verdict.answer !== null && verdict.correct.includes(verdict.answer), story: storyAnswers.get(question(sample, verdict.id)) })));
    const compared = verdicts.filter((verdict) => verdict.answer !== null && verdict.story !== undefined), times = answered.map((sample) => sample.ms);
    const names = [...new Set(answered.flatMap((sample) => Object.keys(sample.measures)))], overlaps = group.flatMap((sample) => sample.storyOverlap ?? []);
    const facts = answered.flatMap((sample) => Object.entries(sample.facts ?? {})), tally = (wanted: FactVerdict) => {
      const found = facts.filter(([, verdict]) => verdict === wanted).map(([id]) => id);
      return Object.fromEntries([...new Set(found)].map((id) => [id, found.filter((other) => other === id).length]));
    };
    return { mode, task, step, role, requests: group.length, valid: count("valid"), repair: count("repair"), invalid: count("invalid"), failed: count("failed"),
      medianMs: median(times), minMs: times.length ? Math.min(...times) : null, maxMs: times.length ? Math.max(...times) : null, medianFirstOutputMs: median(answered.flatMap((sample) => sample.firstOutputMs ?? [])),
      medianInputTokens: median(answered.map((sample) => sample.inputTokens)), medianOutputTokens: median(answered.map((sample) => sample.outputTokens)),
      verdicts: verdicts.length ? { total: verdicts.length, correct: verdicts.filter((verdict) => verdict.right).length, wronglyPassed: verdicts.filter((verdict) => !verdict.right && verdict.answer === "yes").length,
        wronglyFailed: verdicts.filter((verdict) => !verdict.right && verdict.answer === "no").length, unanswered: verdicts.filter((verdict) => verdict.answer === null).length,
        compared: compared.length, sameAsStory: compared.filter((verdict) => verdict.answer === verdict.story).length } : null,
      measures: Object.fromEntries(names.map((name) => [name, average(answered.flatMap((sample) => sample.measures[name] ?? []))])), ...(overlaps.length ? { medianStoryOverlap: median(overlaps)! } : {}),
      ...(facts.length ? { facts: { total: facts.length, kept: facts.filter(([, verdict]) => verdict === "kept").length, lost: tally("lost"), wrong: tally("wrong") } } : {}) };
  });
}

export type TurnComparison = { form: "follow-ups" | "follow-ups and notes"; runs: number; wholeTurnMs: number; splitTurnMs: number; differenceMs: number; differencePercent: number; textReadyMs: number; wholeTurnWords: number; splitTurnWords: number };
/**
 * A split turn takes the time of its parts one after another. The parts of one run are added before the median is taken, and a run counts only when
 * each part and the turn written at once gave a valid answer. `textReadyMs` is the first part alone: then the player can read.
 */
export function compareTurns(samples: readonly Sample[]): TurnComparison[] {
  const usable = samples.filter((sample) => sample.mode === "idle" && sample.outcome === "valid");
  const forms = [["follow-ups", TURN_WITHOUT_FOLLOW_UPS, [SEPARATE_FOLLOW_UPS]], ["follow-ups and notes", NARRATION_ONLY, [SEPARATE_FOLLOW_UPS, SEPARATE_NOTES]]] as const;
  return forms.flatMap(([form, text, rest]) => {
    const runs = [...new Set(usable.map((sample) => sample.run))].flatMap((run) => {
      const find = (step: string) => usable.find((sample) => sample.run === run && sample.step === step);
      const whole = find(WHOLE_TURN), first = find(text), others = rest.map(find);
      if (!whole || !first || others.some((sample) => !sample)) return [];
      return [{ whole, first, splitMs: others.reduce((total, sample) => total + sample!.ms, first.ms) }];
    });
    if (!runs.length) return [];
    const middle = (value: (run: (typeof runs)[number]) => number) => median(runs.map(value))!, words = (sample: Sample) => sample.measures.narrationWords ?? 0;
    const whole = middle((run) => run.whole.ms), split = middle((run) => run.splitMs);
    return [{ form, runs: runs.length, wholeTurnMs: Math.round(whole), splitTurnMs: Math.round(split), differenceMs: Math.round(split - whole), differencePercent: Math.round((split - whole) / whole * 100),
      textReadyMs: Math.round(middle((run) => run.first.ms)), wholeTurnWords: middle((run) => words(run.whole)), splitTurnWords: middle((run) => words(run.first)) }];
  });
}

export type TriggerContextComparison = { role: Role; sameAnswers: number; compared: number; historyFoundFull: number; historyFoundShort: number; history: number };
/** Whether the check after the story finds the same events with the short context. Events that depend on older history are counted apart. */
export function compareTriggerContexts(samples: readonly Sample[], historyIds: ReadonlySet<string>): TriggerContextComparison[] {
  return (["story", "auxiliary"] as const).flatMap((role) => {
    const answers = (step: string) => new Map(samples.filter((sample) => sample.mode === "idle" && sample.role === role && sample.step === step)
      .flatMap((sample) => sample.verdicts.flatMap((verdict) => verdict.answer === null ? [] : [[`${sample.case}|${sample.run}|${verdict.id}`, { id: verdict.id, answer: verdict.answer }] as const])));
    const full = answers(TRIGGERS_FULL), short = answers(TRIGGERS_SHORT), both = [...full].flatMap(([key, value]) => short.has(key) ? [{ id: value.id, full: value.answer, short: short.get(key)!.answer }] : []);
    if (!both.length) return [];
    const recent = both.filter((item) => !historyIds.has(item.id)), history = both.filter((item) => historyIds.has(item.id));
    return [{ role, compared: recent.length, sameAnswers: recent.filter((item) => item.full === item.short).length, history: history.length,
      historyFoundFull: history.filter((item) => item.full === "yes").length, historyFoundShort: history.filter((item) => item.short === "yes").length }];
  });
}

export type Suggestion = { step: string; suggestion: "move" | "keep" | "look closer"; reason: string };
/** A first reading of the numbers. A person decides. */
export function suggest(rows: readonly SummaryRow[], turns: readonly TurnComparison[]): Suggestion[] {
  const idle = rows.filter((row) => row.mode === "idle"), suggestions: Suggestion[] = [];
  for (const auxiliary of idle.filter((row) => row.role === "auxiliary")) {
    const story = idle.find((row) => row.role === "story" && row.step === auxiliary.step), add = (suggestion: Suggestion["suggestion"], reason: string) => suggestions.push({ step: auxiliary.step, suggestion, reason });
    if (!story) continue;
    const correct = (row: SummaryRow) => row.verdicts ? share(row.verdicts.correct, row.verdicts.total)! : 1;
    if (auxiliary.requests - auxiliary.failed < 3 || story.requests - story.failed < 3) add("look closer", "fewer than three answers");
    else if (auxiliary.valid / auxiliary.requests < story.valid / story.requests - 0.1) add("keep", "fewer valid answers");
    else if (correct(auxiliary) < correct(story) - 0.05) add("keep", "fewer correct answers");
    else if ((auxiliary.verdicts?.wronglyPassed ?? 0) > (story.verdicts?.wronglyPassed ?? 0)) add("look closer", "passes more that it should refuse");
    else if (auxiliary.medianMs! >= story.medianMs!) add("keep", "not faster");
    else add("move", "as good, and faster");
  }
  // The first whole turn reads the long story and the turns after it reuse that, so one or two runs favor the split.
  const validShare = (step: string) => { const row = idle.find((item) => item.step === step); return row ? row.valid / row.requests : 1; };
  for (const turn of turns) suggestions.push({ step: `split turn: ${turn.form}`, ...(turn.runs < 3 ? { suggestion: "look closer" as const, reason: "fewer than three answers" }
    // The times above count only the runs that gave a valid turn, so a split that breaks turns would look good.
    : validShare(turn.form === "follow-ups" ? TURN_WITHOUT_FOLLOW_UPS : NARRATION_ONLY) < validShare(WHOLE_TURN) - 0.1 ? { suggestion: "keep" as const, reason: "fewer valid turns" }
    : turn.differencePercent <= -5 ? { suggestion: "move" as const, reason: "faster; check the facts in the notes too" } : { suggestion: "keep" as const, reason: "not clearly faster" }) });
  return suggestions;
}

export type CacheRow = { between: "nothing" | Role; turn: number; outcome: Outcome; ms: number; inputTokens: number; cachedInputTokens: number | null; /** What this request repeats from the one before, counted as four characters a token. */ repeatedTokens: number };
export type StorySpeed = { requests: number; medianMs: number | null; medianTokensPerSecond: number | null };
export type ComparisonReport = {
  version: 1; synthetic: true; complete: boolean; startedAt: string; connection: "nexus" | "direct"; models: { auxiliary: string; story: string };
  settings: { runs: number; modes: ComparisonMode[]; tasks: TaskId[]; timeoutSeconds: number; contextTokens: number };
  /** A model that must be loaded again answers slowly after a request to the other one. */
  loaded: { sameModelMs: number; afterOtherModelMs: number; bothStayLoaded: boolean } | null;
  summary: SummaryRow[]; turns: TurnComparison[]; triggerContexts: TriggerContextComparison[]; suggestions: Suggestion[]; cache: CacheRow[]; storyWhileBusy: { alone: StorySpeed; busy: StorySpeed } | null; samples: Sample[];
};

export type RunInput = { options: ComparisonOptions; transport: ComparisonTransport; log?: (line: string) => void; save?: (report: ComparisonReport) => Promise<void>; salt?: number; startedAt?: string } & Clock;

export async function runComparison(input: RunInput): Promise<ComparisonReport> {
  const { options, transport, log = () => {}, save = async () => {}, now = () => performance.now(), sleep = pause, salt = Math.floor(Math.random() * 63) + 1 } = input;
  const modelOf = (role: Role) => role === "story" ? options.storyModel : options.auxiliaryModel, storyNames = namesForRun(1, salt), { runs, contextTokens } = options;
  const samples: Sample[] = [], cache: CacheRow[] = [];
  let loaded: ComparisonReport["loaded"] = null, storyWhileBusy: ComparisonReport["storyWhileBusy"] = null;
  const historyIds = historyTriggerIds(storyNames);
  const report = (complete: boolean): ComparisonReport => {
    const summary = summarize(samples), turns = compareTurns(samples);
    return { version: 1, synthetic: true, complete, startedAt, connection: options.connection.kind, models: { auxiliary: options.auxiliaryModel, story: options.storyModel },
      settings: { runs, modes: options.modes, tasks: options.tasks, timeoutSeconds: options.timeoutMs / 1_000, contextTokens }, loaded, summary, turns, triggerContexts: compareTriggerContexts(samples, historyIds),
      suggestions: suggest(summary, turns), cache, storyWhileBusy, samples };
  };
  const startedAt = input.startedAt ?? new Date().toISOString();
  const casesOf = (id: TaskId, run: number, names = namesForRun(run, salt)) => COMPARISON_TASKS.find((task) => task.id === id)!.cases({ names, storyNames, run, contextTokens, tasks: options.tasks });
  const record = (mode: ComparisonMode, task: TaskId, item: ComparisonCase, run: number, role: Role, measured: Measured) => {
    const sample: Sample = { mode, task, step: item.step ?? task, case: item.id, run, role, ...measured };
    samples.push(sample);
    const correct = sample.verdicts.filter((verdict) => verdict.answer !== null && verdict.correct.includes(verdict.answer)).length;
    log(`${mode} ${sample.step} [${item.id}] ${run}/${runs} ${role}: ${sample.failure ?? sample.outcome}${sample.problems ? ` (${sample.problems.join("; ")})` : ""} ${seconds(sample.ms)}, ${sample.outputTokens} tokens${sample.verdicts.length ? `, ${correct}/${sample.verdicts.length} correct` : ""}`);
    return sample;
  };

  /** Small requests to each model twice, and then in turns. The first two also load the models, so that no measurement below includes it. */
  const probeLoaded = async () => {
    const times: (number | null)[] = [];
    for (const role of ["auxiliary", "auxiliary", "story", "story", "auxiliary", "story"] as const) {
      const measured = await measureCase(transport, modelOf(role), { id: "probe", ask: async (ask) => { await ask({ systemPrompt: "Return only a JSON object, with no other text.", input: "Return this JSON object exactly: {\"ready\": true}" }); return {}; } }, now);
      times.push(measured.outcome === "failed" ? null : measured.ms);
      log(`probe ${role}: ${measured.failure ?? seconds(measured.ms)}`);
    }
    const same = median([times[1], times[3]].flatMap((time) => time ?? [])), other = median([times[4], times[5]].flatMap((time) => time ?? []));
    loaded = same === null || other === null ? null : { sameModelMs: Math.round(same), afterOtherModelMs: Math.round(other), bothStayLoaded: other < Math.max(same * 2, same + 2_000) };
  };

  const runIdle = async () => {
    for (const task of options.tasks) {
      for (let run = 1; run <= runs; run++) for (const item of casesOf(task, run)) for (const role of item.roles ?? ["story", "auxiliary"] as const) record("idle", task, item, run, role, await measureCase(transport, modelOf(role), item, now));
      await save(report(false));
    }
  };

  /** Three turns in a row, three times over. Only what is sent between the turns differs. */
  const runCache = async () => {
    for (const [index, between] of (["nothing", "story", "auxiliary"] as const).entries()) {
      // Other names each time, so that one sequence cannot reuse the start of another.
      const names = namesForRun(index + 2, salt), accepted: AcceptedTurn[] = [], directions = consecutiveDirections(names);
      let previous = "";
      for (const [position, direction] of directions.entries()) {
        const request = storyTurnRequest(fullContext(names, contextTokens, accepted, "ledger"), direction), text = request.systemPrompt + request.input;
        let narration = storyTurnCase(names).narration, repeated = 0;
        while (repeated < previous.length && previous[repeated] === text[repeated]) repeated++;
        const measured = await measureCase(transport, options.storyModel, { id: `turn ${position + 1}`, ask: async (ask) => {
          const parsed = parseStoryOnlyOutput((await ask(request)).content, { trackersInactive: true });
          if (!parsed.ok) throw refusedStory(parsed);
          narration = parsed.story.narration;
          return {};
        } }, now);
        cache.push({ between, turn: position + 1, outcome: measured.outcome, ms: measured.ms, inputTokens: measured.inputTokens, cachedInputTokens: measured.cachedInputTokens, repeatedTokens: estimateTokens(previous.slice(0, repeated)) });
        log(`cache, ${between} between, turn ${position + 1}: ${measured.failure ?? measured.outcome} ${seconds(measured.ms)}, ${measured.cachedInputTokens ?? "unknown"} of ${measured.inputTokens} tokens reused`);
        accepted.push({ direction, narration });
        previous = text;
        if (between === "nothing" || position === directions.length - 1) continue;
        // The small requests that really run between two turns. They say nothing about the turn, so they are not in the table.
        for (const task of ["scene-coverage", "character-tracking", "picture-prompt"] as const) {
          const items = casesOf(task, position + 1, names);
          await measureCase(transport, modelOf(between), items[position % items.length]!, now);
        }
      }
      await save(report(false));
    }
  };

  /** Each small request goes to the Auxiliary model while the story model writes one long turn after another. */
  const runBusy = async () => {
    const request = storyTurnRequest(fullContext(storyNames, 2_000), longDirection(storyNames), "extended");
    const writeStory = () => measureCase(transport, options.storyModel, { id: "long story", ask: async (ask) => { await ask(request); return {}; } }, now);
    const speed = (stories: readonly Measured[]): StorySpeed => {
      const written = stories.filter((story) => story.outcome !== "failed" && story.ms > 0);
      return { requests: stories.length, medianMs: median(written.map((story) => story.ms)), medianTokensPerSecond: median(written.map((story) => story.outputTokens / ((story.ms - (story.firstOutputMs ?? 0)) / 1_000))) };
    };
    const alone = await writeStory();
    log(`busy, story alone: ${alone.failure ?? seconds(alone.ms)}, ${alone.outputTokens} tokens`);
    if (alone.outcome === "failed") { log("busy: the story model did not answer, so nothing was measured"); return; }
    type Span = { from: number; to: number };
    const stories: Measured[] = [], active: Span[] = [], small: { sample: Sample; span: Span }[] = [];
    let finished = false;
    const update = () => {
      for (const { sample, span } of small) {
        const overlap = active.reduce((total, story) => total + Math.max(0, Math.min(span.to, story.to) - Math.max(span.from, story.from)), 0);
        sample.storyOverlap = span.to > span.from ? Math.round(overlap / (span.to - span.from) * 100) / 100 : 1;
      }
      storyWhileBusy = { alone: speed([alone]), busy: speed(stories) };
    };
    const writing = (async () => {
      while (!finished) {
        const span = { from: now(), to: Number.POSITIVE_INFINITY };
        active.push(span);
        const story = await writeStory();
        // Counted back from the end, because a wait for the request limit of Nexus comes before the request.
        span.to = now();
        span.from = span.to - story.ms;
        stories.push(story);
        log(`busy, story: ${story.failure ?? seconds(story.ms)}, ${story.outputTokens} tokens`);
        // A server that refuses at once must not be asked again and again.
        if (story.outcome === "failed") await sleep(5_000);
      }
    })();
    try {
      // The start of the story request was read a moment ago, so the model writes again after a short time.
      await sleep(5_000);
      for (const task of options.tasks) {
        for (let run = 1; run <= runs; run++) for (const item of casesOf(task, run)) {
          if (item.roles && !item.roles.includes("auxiliary")) continue;
          const measured = await measureCase(transport, options.auxiliaryModel, item, now), to = now();
          small.push({ sample: record("busy", task, item, run, "auxiliary", measured), span: { from: to - measured.ms, to } });
        }
        update();
        await save(report(false));
      }
    } finally { finished = true; await writing; }
    update();
  };

  await probeLoaded();
  if (options.modes.includes("idle")) await runIdle();
  if (options.modes.includes("cache")) await runCache();
  // Last, because a request that was given up may keep the server at work for a while.
  if (options.modes.includes("busy")) await runBusy();
  const final = report(true);
  await save(final);
  return final;
}

const seconds = (milliseconds: number | null) => milliseconds === null ? "-" : `${(milliseconds / 1_000).toFixed(1)} s`;
const percent = (part: number, total: number) => total ? `${Math.round(part / total * 100)}%` : "-";
const rounded = (value: number | null) => value === null ? "-" : String(Math.round(value));

export function formatTable(rows: readonly (readonly string[])[]): string {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  const line = (row: readonly string[]) => row.map((cell, column) => column < 2 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!)).join("  ").trimEnd();
  return [line(rows[0]!), widths.map((width) => "-".repeat(width)).join("  "), ...rows.slice(1).map(line)].join("\n");
}

export function formatReport(report: ComparisonReport): string {
  const parts: string[] = [`Auxiliary model: ${report.models.auxiliary}\nStory model: ${report.models.story}`];
  if (!report.complete) parts.push("This comparison is not complete.");
  if (report.loaded) parts.push(`Both models stay loaded: ${report.loaded.bothStayLoaded ? "yes" : "no"} (${seconds(report.loaded.sameModelMs)} after the same model, ${seconds(report.loaded.afterOtherModelMs)} after the other one)`);
  for (const mode of ["idle", "busy"] as const) {
    const rows = report.summary.filter((row) => row.mode === mode);
    if (!rows.length) continue;
    parts.push(`${mode === "idle" ? "One request at a time" : "While the story model writes"}\n\n${formatTable([
      ["Task", "Model", "Requests", "Valid", "Repair", "Invalid", "Failed", "Median", "Min", "Max", "First output", "Tokens in", "Tokens out", "Correct", "Wrongly passed", "Wrongly failed", "No answer", "As story"],
      ...rows.map((row) => [row.step, row.role, String(row.requests), String(row.valid), String(row.repair), String(row.invalid), String(row.failed), seconds(row.medianMs), seconds(row.minMs), seconds(row.maxMs), row.medianFirstOutputMs === null ? "n/a" : seconds(row.medianFirstOutputMs),
        rounded(row.medianInputTokens), rounded(row.medianOutputTokens), row.verdicts ? percent(row.verdicts.correct, row.verdicts.total) : "-", ...row.verdicts ? [String(row.verdicts.wronglyPassed), String(row.verdicts.wronglyFailed), String(row.verdicts.unanswered)] : ["-", "-", "-"],
        row.verdicts && row.role === "auxiliary" ? percent(row.verdicts.sameAsStory, row.verdicts.compared) : "-"])])}`);
  }
  const measured = report.summary.filter((row) => row.mode === "idle" && Object.keys(row.measures).length);
  if (measured.length) parts.push(`Details (average)\n\n${measured.map((row) => `${row.step}, ${row.role}: ${Object.entries(row.measures).map(([name, value]) => `${name} ${Math.round(value * 10) / 10}`).join(", ")}`).join("\n")}`);
  const noted = report.summary.filter((row) => row.mode === "idle" && row.facts), listed = (facts: Record<string, number>) => Object.entries(facts).map(([id, times]) => `${id} (${times})`).join(", ") || "none";
  if (noted.length) parts.push(`Facts in the story notes\n\n${noted.map((row) => `${row.step}, ${row.role}: ${row.facts!.kept} of ${row.facts!.total} kept. Lost: ${listed(row.facts!.lost)}. Wrong: ${listed(row.facts!.wrong)}.`).join("\n")}`);
  if (report.turns.length) parts.push(`A whole Storyteller turn, written at once and split\n\n${formatTable([["Split off", "Runs", "At once", "Split", "Difference", "Text ready", "Words at once", "Words split"],
    ...report.turns.map((turn) => [turn.form, String(turn.runs), seconds(turn.wholeTurnMs), seconds(turn.splitTurnMs), `${turn.differencePercent > 0 ? "+" : ""}${turn.differencePercent}%`, seconds(turn.textReadyMs), rounded(turn.wholeTurnWords), rounded(turn.splitTurnWords)])])}`);
  if (report.triggerContexts.length) parts.push(`Event triggers after the story: full and short context\n\n${report.triggerContexts.map((row) => `${row.role}: ${row.sameAnswers} of ${row.compared} answers are the same. Events that depend on older history: ${row.historyFoundFull} of ${row.history} found with the full context, ${row.historyFoundShort} with the short one.`).join("\n")}`);
  if (report.cache.length) parts.push(`Three story turns in a row: what the server reused\n\n${formatTable([["Requests in between", "Turn", "Time", "Tokens in", "Repeated (about)", "Reused"],
    ...report.cache.map((row) => [row.between === "nothing" ? "none" : `to the ${row.between} model`, String(row.turn), row.outcome === "failed" ? "failed" : seconds(row.ms), String(row.inputTokens), String(row.repeatedTokens), row.cachedInputTokens === null ? "not reported" : String(row.cachedInputTokens)])])}`);
  if (report.storyWhileBusy) {
    const speed = (value: StorySpeed) => value.medianTokensPerSecond === null ? "-" : `${value.medianTokensPerSecond.toFixed(1)} tokens a second`;
    parts.push(`Speed of the story model: ${speed(report.storyWhileBusy.alone)} alone, ${speed(report.storyWhileBusy.busy)} while the Auxiliary model works`);
  }
  if (report.suggestions.length) parts.push(`First reading (a person decides)\n\n${formatTable([["Task", "Suggestion", "Reason"], ...report.suggestions.map((item) => [item.step, item.suggestion, item.reason])])}`);
  return parts.join("\n\n");
}
