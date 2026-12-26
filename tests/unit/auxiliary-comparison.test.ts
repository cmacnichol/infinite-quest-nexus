import { describe, expect, it, vi } from "vitest";
import { CAST_FLESH_OUT_SYSTEM_PROMPT_V2, CAST_SCENE_SUGGESTION_SYSTEM_PROMPT_V1, CAST_WORLD_SUGGESTION_SYSTEM_PROMPT } from "../../packages/contracts/src/index.js";
import { castDiscoveryTrustedPrompt, PROMPT_TEMPLATE_CATALOG } from "../../packages/contracts/src/prompt-library.js";
import { logger } from "../../packages/logger/src/index.js";
import type { ProviderTransport } from "../../packages/story-engine/src/providers.js";
import {
  compareTurns, ComparisonRequestError, createDirectTransport, createNexusTransport, formatReport, formatTable, measureCase, median, parseComparisonOptions, runComparison, suggest, summarize,
  type ComparisonOptions, type ComparisonReport, type ComparisonTransport, type Sample
} from "../../scripts/lib/auxiliary-comparison.js";
import { assessmentCases, earlierNotes, eventCoverageCases, firstName, fullContext, namesForRun, sceneCoverageCases, shortContext, storyTurnCase, trackingCases, triggersAfterCases, triggersBeforeCases, visibleFactIds } from "../../scripts/lib/auxiliary-comparison-cases.js";
import { parsePrototypeFollowUps, parsePrototypeNarration, parsePrototypeNotes, parsePrototypeStoryPart, PROTOTYPE_FOLLOW_UPS_SYSTEM, PROTOTYPE_NARRATION_ONLY, PROTOTYPE_NOTES_SYSTEM, PROTOTYPE_WITHOUT_FOLLOW_UPS } from "../../scripts/lib/auxiliary-comparison-prototypes.js";
import { COMPARISON_TASKS, TASK_IDS, type ModelReply, type ModelRequest, type TaskId } from "../../scripts/lib/auxiliary-comparison-tasks.js";
import { completeProfile } from "../helpers/complete-profile.js";

logger.level = "silent";
const PROFILE = "11111111-1111-4111-8111-111111111111", RUNS = [1, 2, 3, 4, 5].map((run) => namesForRun(run));
const nexusArgs = ["--nexus-url", "http://localhost:9999", "--profile", PROFILE, "--auxiliary-model", "small", "--story-model", "large"];
const options = (changes: Partial<ComparisonOptions> = {}): ComparisonOptions => ({ ...parseComparisonOptions(nexusArgs), runs: 1, contextTokens: 2_000, ...changes });
const reply = (content: unknown, changes: Partial<ModelReply> = {}): ModelReply => ({ content: typeof content === "string" ? content : JSON.stringify(content), finishReason: "stop", ms: 1_000, firstOutputMs: 200, inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, ...changes });
const choices = { choices: ["Open the door.", "Follow the light.", "Ask about the boat.", "Go back to the inn."], custom_action_suggestion: "Hide the ledger under a loose board." };
const covered = (answer: "yes" | "no") => ({ covered: answer === "yes", missing_required_beats: answer === "yes" ? [] : ["The lamp is lit."], contradictions: [] });
const goodNotes = (lead: string, keeper: string) => ({ continuity_summary: `${lead} has the tide ledger. The harbour chain goes up at the new moon.`, scratchpad: "The ferryman has a fresh bandage on his left hand.",
  open_threads: ["Find out who paid for the black sail.", `Bring ${keeper} the ledger before the next market day.`], canonical_facts: ["A brass key lies under the third step of the old mill."], canonical_fact_updates: [] });

/** Answers like a model that is always right. `wrong` turns every yes into a no and the other way round. */
function modelAnswer({ systemPrompt, input }: ModelRequest, wrong = false): unknown {
  const flip = (answer: "yes" | "no") => wrong ? answer === "yes" ? "no" : "yes" : answer;
  const prompts = PROMPT_TEMPLATE_CATALOG, data = input.startsWith("{") ? JSON.parse(input) : {};
  if (systemPrompt === prompts.scene_coverage.defaultContent) {
    if (data.scene_direction) return covered(flip(RUNS.flatMap(sceneCoverageCases).find((item) => item.narration === data.generated_narration && item.direction === data.scene_direction)!.expected));
    const events = RUNS.flatMap(eventCoverageCases).flatMap((item) => item.events);
    return { event_results: data.required_events.map((event: { event_id: string }) => ({ event_id: event.event_id, ...covered(flip(events.find((item) => item.id === event.event_id)!.expected)) })) };
  }
  if (systemPrompt === prompts.event_trigger.defaultContent) {
    const checks = RUNS.flatMap((names) => [...triggersBeforeCases(names), ...triggersAfterCases(names)]).flatMap((item) => item.triggers);
    return { activated_trigger_ids: data.triggers.filter((trigger: { id: string; condition: string }) => flip(checks.find((item) => item.id === trigger.id && item.condition === trigger.condition)!.expected) === "yes").map((trigger: { id: string }) => trigger.id), reasons: {} };
  }
  if (systemPrompt === prompts.rpg_assessment.defaultContent) {
    const item = RUNS.flatMap(assessmentCases).find((entry) => entry.action === data.current_player_action)!;
    return { stat_id: wrong ? "no such ability" : item.stats[0], difficulty_modifier: item.difficulty === "harder" ? -30 : 20, rationale: "Fits.", favorable_outcome: "The door opens.", setback_outcome: "The door stays shut." };
  }
  if (systemPrompt === prompts.illustration_refinement.defaultContent) return { image_prompt: `Medium shot, two people. [C1] lifts a bell rope out of wet sand while [${wrong ? "C3" : "C2"}] holds a lantern in a roofless chapel at night.`, characters: [{ id: "C1", look: "a woman in her thirties with short black hair" }, { id: wrong ? "C3" : "C2", look: "a tall man of forty with sandy hair" }] };
  if (systemPrompt === PROTOTYPE_FOLLOW_UPS_SYSTEM) return { ...choices, image_prompt: "Three people at a kitchen table at night, lit by one lamp." };
  if (systemPrompt === PROTOTYPE_NOTES_SYSTEM) return goodNotes(data.point_of_view_character, firstName(RUNS.find((item) => item.lead === data.point_of_view_character)!.keeper));
  if (systemPrompt.startsWith(castDiscoveryTrustedPrompt("cast-discovery-prompt-v3", "outfit_v3"))) {
    const paragraphs = data.source.paragraphs as { id: string; text: string }[];
    const known = data.knownCharacters.flatMap((person: { id: string; name: string }) => {
      const quote = paragraphs.find(({ text }) => text.includes(firstName(person.name)));
      return quote ? [{ localKey: person.id, name: firstName(person.name), aliases: [], existingCharacterId: person.id, identityEvidence: [{ paragraphId: quote.id, quote: quote.text }], clothing: null, observations: [] }] : [];
    });
    const strangers = Object.entries({ "Hale Dunmorrow": "Hale Dunmorrow wears a red coat that is too large for her.", "Oda Fenwright": '"My name is Oda Fenwright," she says.' }).flatMap(([name, quote]) => {
      const paragraph = paragraphs.find(({ text }) => text.includes(quote));
      return paragraph ? [{ localKey: name, name, aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: paragraph.id, quote }], clothing: null, observations: [] }] : [];
    });
    return { version: 3, characters: [...known.slice(wrong ? 1 : 0), ...strangers] };
  }
  if (systemPrompt === CAST_FLESH_OUT_SYSTEM_PROMPT_V2) return { proposals: data.eligiblePaths.slice(wrong ? 3 : 0).map((path: string) => ({ path, value: path === "appearance.distinguishingFeatures" ? ["a burn on the wrist"] : "Quiet and watchful", evidenceIds: [] })) };
  if (systemPrompt === CAST_SCENE_SUGGESTION_SYSTEM_PROMPT_V1 || systemPrompt === CAST_WORLD_SUGGESTION_SYSTEM_PROMPT) return { seeds: ["Wenna Tarrow", "Cosmo Beck", "Lisbet Orne", "Hob Sallow"].map((name) => ({ name, role: "Night worker", concept: "Knows who comes and goes." })) };
  if (systemPrompt.includes("Choice-only output contract v2.") && !input.includes("authoritative_context")) return choices;
  if (input.includes("allowedEvidenceSourceKeys")) return { candidate: completeProfile(), evidence: [], unassignedText: [], conflicts: [], warnings: [], protocolVersion: "x" };
  if (input.includes("authoritative_context")) {
    const names = RUNS.find((item) => input.includes(item.lead))!, narration = storyTurnCase(names).narration;
    if (data.output_contract === PROTOTYPE_NARRATION_ONLY) return { narration };
    return { narration, tracker_updates: [], superseded_facts: [], ...goodNotes(names.lead, firstName(names.keeper)), ...(data.output_contract === PROTOTYPE_WITHOUT_FOLLOW_UPS ? {} : { ...choices, image_prompt: "A kitchen at night." }) };
  }
  if (input.includes("\"ready\"")) return { ready: true };
  return { name: "Wenna Tarrow", profile: completeProfile({ identity: { aliases: [], pronouns: "she/her" } }), rpgStats: [], defaultTriggers: [] };
}
/** Sorts loose notes into fields, with exact quotes. */
const organized = ({ input }: ModelRequest) => {
  const quote = JSON.parse(input).sources.legacyGuidance.match(/She wears a green wool shawl\./u)[0], candidate = structuredClone(JSON.parse(input).outputTemplate.candidate);
  candidate.appearance.clothing = "A green wool shawl";
  return { candidate, evidence: [{ path: "appearance.clothing", source: "legacyGuidance", quote }], unassignedText: [], conflicts: [], warnings: [], protocolVersion: "x" };
};
const rightAnswer = (request: ModelRequest) => request.input.includes("allowedEvidenceSourceKeys") ? organized(request) : modelAnswer(request);
const casesOf = (id: TaskId, run = 1) => COMPARISON_TASKS.find((task) => task.id === id)!.cases({ names: namesForRun(run), storyNames: namesForRun(1), run, contextTokens: 2_000, tasks: [id] });
const transportOf = (answer: (request: ModelRequest, model: string) => unknown): ComparisonTransport => ({ send: async (model, request) => reply(answer(request, model)) });

describe("options of the comparison", () => {
  it("reads both ways to reach the models", () => {
    expect(parseComparisonOptions(["--", ...nexusArgs, "--runs", "2", "--tasks", "scene-coverage, flesh-out", "--mode", "all", "--output", "result.json", "--timeout", "30"])).toEqual({
      connection: { kind: "nexus", url: "http://localhost:9999", profileId: PROFILE }, auxiliaryModel: "small", storyModel: "large", runs: 2, tasks: ["flesh-out", "scene-coverage"], modes: ["idle", "cache", "busy"], output: "result.json", timeoutMs: 30_000, contextTokens: 20_000 });
    expect(parseComparisonOptions(["--base-url", "http://localhost:1234/v1", "--auxiliary-model", "small", "--story-model", "large"], { OPENAI_COMPATIBLE_API_KEY: "key" }))
      .toMatchObject({ connection: { kind: "direct", baseUrl: "http://localhost:1234/v1", apiKey: "key", chatCompletions: { preset: "modern" } }, runs: 3, modes: ["idle"], tasks: [...TASK_IDS] });
  });

  it.each([
    [["--story-model", "large"], "Give both"], [["--nexus-url", "http://localhost", "--profile", PROFILE, "--auxiliary-model", "same", "--story-model", "same"], "different models"],
    [nexusArgs.filter((_, index) => index > 3), "Give either"], [[...nexusArgs, "--base-url", "http://localhost"], "Give either"], [nexusArgs.filter((_, index) => index < 2 || index > 3), "needs --profile"],
    [[...nexusArgs, "--tasks", "poetry"], "Unknown task: poetry"], [[...nexusArgs, "--mode", "fast"], "--mode"], [[...nexusArgs, "--runs", "0"], "--runs"], [[...nexusArgs, "--timeout", "1.5"], "--timeout"], [[...nexusArgs, "--profile", "x"], "--profile"]
  ])("refuses %j", (args, message) => { expect(() => parseComparisonOptions(args)).toThrow(message); });
});

describe("reaching the models", () => {
  const request = { systemPrompt: "System", input: "Input" };
  it("asks a running Nexus and leaves the wait for its request limit out of the time", async () => {
    let time = 0, requests = 0;
    const fetcher = vi.fn<typeof fetch>(async () => {
      time += 100;
      return ++requests === 1 ? new Response("{}", { status: 429, headers: { "retry-after": "7" } })
        : Response.json({ content: "Hello", finishReason: "stop", model: "small", usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7, cachedInputTokens: 3 } });
    });
    const sleep = vi.fn(async () => { time += 7_250; }), onWait = vi.fn();
    const result = await createNexusTransport({ url: "http://localhost:9999", profileId: PROFILE, timeoutMs: 1_000, fetcher, now: () => time, sleep, onWait }).send("small", request);
    expect(result).toEqual({ content: "Hello", finishReason: "stop", ms: 100, firstOutputMs: null, inputTokens: 5, outputTokens: 2, cachedInputTokens: 3 });
    expect(onWait).toHaveBeenCalledWith(7);
    const [address, init] = fetcher.mock.calls[1]!;
    expect(String(address)).toBe("http://localhost:9999/api/v1/provider-text/generate");
    expect(JSON.parse(String(init!.body))).toEqual({ providerProfileId: PROFILE, model: "small", messages: [{ role: "system", content: "System" }, { role: "user", content: "Input" }] });
  });

  it.each([
    [async () => new Response("secret.example failed", { status: 502 }), "http 502"], [async () => { throw new TypeError("connect secret.example"); }, "no connection"],
    [async () => { throw new DOMException("secret.example", "TimeoutError"); }, "timeout"], [async () => Response.json({ text: "?" }), "unreadable reply"]
  ])("keeps only the kind of a failure (%#)", async (fetcher, kind) => {
    await expect(createNexusTransport({ url: "http://localhost:9999", profileId: PROFILE, timeoutMs: 1_000, fetcher }).send("small", request)).rejects.toEqual(new ComparisonRequestError(kind));
  });

  it("streams from a server and reports the time to the first output", async () => {
    let time = 0;
    const events = [{ choices: [{ index: 0, delta: { content: "Hel" } }] }, { choices: [{ index: 0, delta: { content: "lo" }, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11, prompt_tokens_details: { cached_tokens: 4 } } }];
    const transport: ProviderTransport = { validateSdkEndpoint: async () => {}, close: async () => {}, fetch: vi.fn(async () => new Response(new ReadableStream({ async pull(controller) {
      time += 50;
      const event = events.shift();
      controller.enqueue(new TextEncoder().encode(event ? `data: ${JSON.stringify(event)}\n\n` : "data: [DONE]\n\n"));
      if (!event) controller.close();
    } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })) };
    const result = await createDirectTransport({ baseUrl: "http://localhost:1234/v1", apiKey: "key", chatCompletions: { preset: "modern" }, timeoutMs: 1_000, transport, now: () => time }).send("small", { ...request, maxOutputTokens: 77 });
    expect(result).toMatchObject({ content: "Hello", inputTokens: 9, outputTokens: 2, cachedInputTokens: 4 });
    expect(result.firstOutputMs).toBeGreaterThan(0);
    expect(result.firstOutputMs).toBeLessThan(result.ms);
    const [profile, , , init] = vi.mocked(transport.fetch).mock.calls.at(-1)!;
    expect(profile.apiKey).toBe("key");
    expect(String(init.body)).toContain("77");
  });
});

describe("the requests of each task", () => {
  it.each(TASK_IDS)("%s: accepts a right answer and sends one request", async (id) => {
    for (const run of [1, 2, 3]) for (const item of casesOf(id, run)) {
      const send = vi.fn(async (_model: string, request: ModelRequest) => reply(rightAnswer(request)));
      const measured = await measureCase({ send }, "small", item);
      expect({ case: item.id, step: item.step, outcome: measured.outcome }).toEqual({ case: item.id, step: item.step, outcome: "valid" });
      expect(send).toHaveBeenCalledTimes(1);
      for (const verdict of measured.verdicts) expect({ case: item.id, id: verdict.id, right: verdict.correct.includes(verdict.answer!) }).toEqual({ case: item.id, id: verdict.id, right: true });
      expect(send.mock.calls[0]![1].input.length + send.mock.calls[0]![1].systemPrompt.length).toBeLessThan(200_000);
    }
  });

  const repaired = new Set<TaskId>(["flesh-out", "scene-suggestions", "character-generate", "character-import", "character-organize", "cast-suggest"]);
  it.each(TASK_IDS)("%s: does not accept an unusable answer and never sends the repair", async (id) => {
    for (const item of casesOf(id)) {
      const send = vi.fn(async () => reply("I cannot do that."));
      const measured = await measureCase({ send }, "small", item);
      // A picture prompt may be plain text, so the application takes any sentence as one.
      expect(measured.outcome).toBe(id === "picture-prompt" ? "valid" : repaired.has(id) ? "repair" : "invalid");
      expect(send).toHaveBeenCalledTimes(1);
      expect(measured.problems === undefined).toBe(measured.outcome !== "invalid");
    }
  });

  it("names the rule that an answer broke, and nothing of its text", async () => {
    const problems = async (task: TaskId, step: string | undefined, change: (answer: any) => unknown) => {
      const item = casesOf(task).find((entry) => entry.step === step)!;
      return (await measureCase(transportOf((request) => change(rightAnswer(request))), "small", item)).problems;
    };
    expect(await problems("character-tracking", undefined, (answer) => { answer.characters[0].name = 5; return answer; })).toEqual(["invalid_type characters[].name"]);
    expect(await problems("scene-coverage", undefined, () => ({ covered: "secret", missing_required_beats: [], contradictions: [] }))).toEqual(["invalid_type covered"]);
    expect(await problems("follow-ups", "turn, complete", (answer) => ({ ...answer, open_threads: [["secret"]] }))).toEqual(["invalid_schema open_threads[]"]);
    expect(await problems("follow-ups", "turn, complete", (answer) => ({ ...answer, choices: ["Wait.", "Wait.", "Go.", "Run."] }))).toEqual(["choices: duplicate"]);
    expect(await problems("choice-repair", undefined, () => "secret")).toEqual(["not JSON"]);
  });

  it("counts wrong answers in the direction in which they are wrong", async () => {
    const samples: Sample[] = [];
    for (const task of ["scene-coverage", "event-coverage", "trigger-before", "action-assessment", "character-tracking", "picture-prompt"] as const) for (const item of casesOf(task)) {
      samples.push({ mode: "idle", task, step: task, case: item.id, run: 1, role: "auxiliary", ...await measureCase(transportOf((request) => modelAnswer(request, true)), "small", item) });
    }
    const verdicts = Object.fromEntries(summarize(samples).map((row) => [row.step, row.verdicts]));
    expect(verdicts["scene-coverage"]).toMatchObject({ total: 6, correct: 0, wronglyPassed: 3, wronglyFailed: 3, unanswered: 0 });
    expect(verdicts["event-coverage"]).toMatchObject({ total: 6, correct: 0, wronglyPassed: 2, wronglyFailed: 4 });
    expect(verdicts["trigger-before"]).toMatchObject({ total: 12, correct: 0, wronglyPassed: 6, wronglyFailed: 6 });
    expect(verdicts["action-assessment"]).toMatchObject({ total: 2, correct: 0, wronglyPassed: 0, wronglyFailed: 0 });
    expect(verdicts["character-tracking"]).toMatchObject({ total: 10, correct: 7, wronglyFailed: 3 });
    expect(verdicts["picture-prompt"]!.correct).toBeLessThan(verdicts["picture-prompt"]!.total);
  });

  it("completes the keys of character tracking that an enforced schema would write", async () => {
    const [item] = casesOf("character-tracking"), measured = await measureCase(transportOf((request) => {
      const answer = modelAnswer(request) as { characters: Record<string, unknown>[] };
      delete answer.characters[1]!.existingCharacterId;
      return answer;
    }), "small", item!);
    expect(measured).toMatchObject({ outcome: "valid", measures: { people: 2, missingKeys: 1 } });
  });

  it("says why character tracking set a person aside", async () => {
    const [item] = casesOf("character-tracking"), measured = await measureCase(transportOf((request) => {
      const answer = modelAnswer(request) as { characters: { identityEvidence: { quote: string }[] }[] };
      answer.characters[1]!.identityEvidence[0]!.quote = "A stranger in a coat arrives.";
      return answer;
    }), "small", item!);
    expect(measured).toMatchObject({ outcome: "valid", measures: { people: 1, acceptedPeople: 1, waitingPeople: 0, refusedPeople: 1 }, problems: ["refused: quote_not_in_source"] });
    expect(measured.verdicts.find((verdict) => verdict.id === "new person")).toMatchObject({ answer: "no" });
  });

  it("notices fields that a first answer left empty", async () => {
    const [item] = casesOf("flesh-out"), measured = await measureCase(transportOf((request) => modelAnswer(request, true)), "small", item!);
    expect(measured).toMatchObject({ outcome: "repair", measures: { emptyFields: 3 } });
  });

  it("gives the check after the story one full and one short context", () => {
    const names = namesForRun(1), sizes = [2_000, 20_000].map((tokens) => JSON.stringify(fullContext(names, tokens)).length / 4);
    expect(sizes[1]).toBeGreaterThan(20_000);
    expect(sizes[1]).toBeLessThan(23_000);
    // The next turn repeats the start of the context word for word.
    const [before, after] = [[], [{ direction: "I wait.", narration: "Nothing happens." }]].map((accepted) => JSON.stringify(fullContext(names, 20_000, accepted, "ledger")));
    let repeated = 0;
    while (before![repeated] === after![repeated]) repeated++;
    expect(repeated / 4).toBeGreaterThan(15_000);
  });

  it("gives the short context everything but the older narration", () => {
    const names = namesForRun(1), short = shortContext(names), full = fullContext(names, 2_000);
    for (const key of ["authoritativeRules", "worldCanon", "selectedCharacterId", "currentContinuity"] as const) expect(short[key]).toEqual(full[key]);
    expect(short.chronicle).toEqual([]);
    // The notes have the gull. Only old narration has the oath.
    expect(JSON.stringify(short)).toContain("white gull");
    expect(JSON.stringify(short)).not.toMatch(/\b(?:swear|swore|oath)\b/u);
    expect(JSON.stringify(full)).toContain("swear the oath");
  });

  it("uses other names in each run", () => {
    expect(new Set([1, 2, 3, 4, 5].map((run) => namesForRun(run).lead)).size).toBe(5);
    expect(namesForRun(1, 9).town).not.toBe(namesForRun(1, 10).town);
    expect(trackingCases(namesForRun(1))[0]!.narration).not.toBe(trackingCases(namesForRun(2))[0]!.narration);
  });
});

describe("prototypes of a split turn", () => {
  const names = namesForRun(1), { narration, facts } = storyTurnCase(names), notes = goodNotes(names.lead, firstName(names.keeper));
  const part = { narration, tracker_updates: [], superseded_facts: [], ...notes };
  it("reads a turn without follow-ups and notices follow-ups that were written all the same", () => {
    expect(parsePrototypeStoryPart(JSON.stringify(part))).toMatchObject({ wroteFollowUps: false, story: { narration } });
    expect(parsePrototypeStoryPart(JSON.stringify({ ...part, ...choices })).wroteFollowUps).toBe(true);
    expect(() => parsePrototypeStoryPart(JSON.stringify({ ...part, narration: "" }))).toThrow();
    expect(parsePrototypeNarration(JSON.stringify({ narration }))).toEqual({ narration, wroteMore: false });
  });
  it("checks follow-ups like the choices of a turn", () => {
    expect(parsePrototypeFollowUps(JSON.stringify({ ...choices, image_prompt: "A lamp." }))).toEqual({ ...choices, image_prompt: "A lamp." });
    expect(() => parsePrototypeFollowUps(JSON.stringify({ ...choices, choices: choices.choices.slice(1), image_prompt: "A lamp." }))).toThrow();
    expect(() => parsePrototypeFollowUps(JSON.stringify(choices))).toThrow();
  });
  it("scores the notes on the planted facts", () => {
    const judge = (value: object) => Object.fromEntries(facts.map((fact) => [fact.id, fact.judge(parsePrototypeNotes(JSON.stringify(value), visibleFactIds, narration))]));
    expect(new Set(Object.values(judge(notes)))).toEqual(new Set(["kept"]));
    const earlier = earlierNotes(names);
    expect(judge({ continuity_summary: earlier.continuitySummary, scratchpad: "The key is under the second step.", open_threads: earlier.openThreads })).toEqual({ "place of the key": "wrong", "who has the ledger": "lost", "night of the chain": "lost", promise: "lost",
      "injured hand": "lost", "older open question": "kept", "finished goal removed": "wrong" });
    expect(() => parsePrototypeNotes(JSON.stringify({ ...notes, canonical_fact_updates: [{ content: "New.", supersedes_fact_ids: [PROFILE] }] }), visibleFactIds, narration)).toThrow(expect.objectContaining({ rules: ["unknown id canonical_fact_updates[].supersedes_fact_ids[]"] }));
  });
});

describe("a whole comparison", () => {
  const run = async (changes: Partial<ComparisonOptions>, transport: ComparisonTransport) => {
    let time = 0;
    const saved: ComparisonReport[] = [], lines: string[] = [];
    const timed: ComparisonTransport = { send: async (model, request) => { await new Promise((resolve) => { setImmediate(resolve); }); const answer = await transport.send(model, request); time += answer.ms; return answer; } };
    const report = await runComparison({ options: options(changes), transport: timed, log: (line) => lines.push(line), save: async (partial) => { saved.push(structuredClone(partial)); }, now: () => time, sleep: async () => {}, salt: 0, startedAt: "2026-01-01T00:00:00.000Z" });
    return { report, saved, lines };
  };
  const twoSpeeds: ComparisonTransport = { send: async (model, request) => reply(rightAnswer(request), { ms: model === "small" ? 400 : 1_000 }) };

  it("measures every task in every mode, and keeps texts, addresses and keys out of the result", async () => {
    const { report, saved } = await run({ modes: ["idle", "cache", "busy"], runs: 3 }, twoSpeeds);
    expect(report.complete).toBe(true);
    expect(report.samples.every((sample) => sample.outcome === "valid")).toBe(true);
    expect(new Set(report.samples.filter((sample) => sample.mode === "idle").map((sample) => sample.task))).toEqual(new Set(TASK_IDS));
    expect(report.samples.filter((sample) => sample.mode === "busy").every((sample) => sample.role === "auxiliary" && sample.storyOverlap !== undefined)).toBe(true);
    expect(report.loaded).toEqual({ sameModelMs: 700, afterOtherModelMs: 700, bothStayLoaded: true });
    expect(report.cache.map((row) => [row.between, row.turn])).toEqual(["nothing", "story", "auxiliary"].flatMap((between) => [1, 2, 3].map((turn) => [between, turn])));
    expect(report.cache.filter((row) => row.turn === 1).every((row) => row.repeatedTokens === 0)).toBe(true);
    expect(report.cache.filter((row) => row.turn > 1).every((row) => row.repeatedTokens > 1_000)).toBe(true);
    expect(report.storyWhileBusy!.busy.requests).toBeGreaterThan(0);
    expect(report.turns).toMatchObject([{ form: "follow-ups", runs: 3, wholeTurnMs: 1_000, splitTurnMs: 1_400, differencePercent: 40, textReadyMs: 1_000 }, { form: "follow-ups and notes", splitTurnMs: 1_800 }]);
    expect(report.triggerContexts).toEqual(["story", "auxiliary"].map((role) => ({ role, compared: 16, sameAnswers: 16, history: 2, historyFoundFull: 2, historyFoundShort: 2 })));
    expect(report.suggestions).toContainEqual({ step: "scene-coverage", suggestion: "move", reason: "as good, and faster" });
    expect(saved.filter((partial) => !partial.complete).length).toBeGreaterThan(TASK_IDS.length);
    expect(saved.at(-1)).toEqual(report);
    const written = JSON.stringify(report);
    for (const text of ["localhost", PROFILE, "Open the door.", namesForRun(1).lead, "tide ledger"]) expect(written).not.toContain(text);
    const table = formatReport(report);
    expect(table).toContain("One request at a time");
    expect(table).toContain("While the story model writes");
    expect(table).toContain("notes, separate, auxiliary: 21 of 21 kept. Lost: none. Wrong: none.");
    expect(table).toMatch(/scene-coverage +auxiliary +18 +18 +0 +0 +0 +0\.4 s .* 100% +0 +0 +0 +100%/u);
  });

  it("records a failed request and goes on", async () => {
    const { report, saved, lines } = await run({ tasks: ["scene-coverage", "choice-repair"] }, { send: async (model, request) => {
      if (model === "small" && request.input.includes("scene_direction")) throw new ComparisonRequestError("timeout");
      return reply(rightAnswer(request), { cachedInputTokens: null });
    } });
    const row = report.summary.find((item) => item.step === "scene-coverage" && item.role === "auxiliary")!;
    expect(row).toMatchObject({ requests: 6, failed: 6, valid: 0, medianMs: null, verdicts: { unanswered: 6, correct: 0 } });
    expect(report.summary.find((item) => item.step === "choice-repair" && item.role === "auxiliary")).toMatchObject({ requests: 1, valid: 1 });
    expect(report.suggestions[0]).toEqual({ step: "scene-coverage", suggestion: "look closer", reason: "fewer than three answers" });
    expect(saved[0]!.summary.map((item) => item.step)).toEqual(["scene-coverage", "scene-coverage"]);
    expect(lines.some((line) => line.includes("auxiliary: timeout"))).toBe(true);
    expect(formatReport(report)).toContain("scene-coverage");
  });

  it("does not wait for a story model that does not answer", async () => {
    const { report } = await run({ modes: ["busy"], tasks: ["choice-repair"] }, { send: async () => { throw new ComparisonRequestError("no connection"); } });
    expect(report).toMatchObject({ complete: true, loaded: null, samples: [], storyWhileBusy: null });
  });
});

describe("scores and tables", () => {
  const sample = (changes: Partial<Sample>): Sample => ({ mode: "idle", task: "scene-coverage", step: "scene-coverage", case: "a", run: 1, role: "story", outcome: "valid", ms: 1_000, firstOutputMs: null, inputTokens: 10, outputTokens: 5, cachedInputTokens: null, verdicts: [], measures: {}, ...changes });
  const three = (role: Sample["role"], changes: (index: number) => Partial<Sample>) => [1, 2, 3].map((run) => sample({ role, run, ...changes(run) }));
  const verdict = (answer: string | null, correct = "no") => ({ verdicts: [{ id: "covered", correct: [correct], answer }] });
  it("finds the middle value", () => { expect([median([]), median([3, 1, 2]), median([4, 1, 2, 3])]).toEqual([null, 2, 2.5]); });

  it.each([
    ["move", "as good, and faster", { ms: 500, ...verdict("no") }], ["keep", "not faster", { ms: 1_500, ...verdict("no") }], ["keep", "fewer correct answers", { ms: 500, ...verdict("yes") }],
    ["keep", "fewer valid answers", { ms: 500, outcome: "repair", ...verdict(null) }]
  ] as const)("suggests to %s: %s", (suggestion, reason, changes) => {
    const rows = summarize([...three("story", () => verdict("no")), ...three("auxiliary", () => changes as Partial<Sample>)]);
    expect(suggest(rows, [])).toEqual([{ step: "scene-coverage", suggestion, reason }]);
  });

  it("compares the answers of the two models only where both answered", () => {
    const rows = summarize([...three("story", (run) => verdict(run === 1 ? null : "no")), ...three("auxiliary", (run) => verdict(run === 3 ? "yes" : "no"))]);
    expect(rows.find((row) => row.role === "auxiliary")!.verdicts).toEqual({ total: 3, correct: 2, wronglyPassed: 1, wronglyFailed: 0, unanswered: 0, compared: 2, sameAsStory: 1 });
  });

  it("counts what became of each planted fact", () => {
    const [row] = summarize(three("auxiliary", (run) => ({ facts: { key: run === 1 ? "lost" : "kept", chain: "wrong" } })));
    expect(row!.facts).toEqual({ total: 6, kept: 2, lost: { key: 1 }, wrong: { chain: 3 } });
  });

  it("suggests a split turn only when it is clearly faster in three runs", () => {
    const turns = (count: number, split: number) => compareTurns([["turn, complete", 1_000], ["turn, without follow-ups", split], ["follow-ups, separate", 100]].flatMap(([step, ms]) =>
      Array.from({ length: count }, (_, run) => sample({ step: String(step), run, ms: Number(ms) }))));
    expect([turns(3, 800), turns(3, 880), turns(2, 500)].map((compared) => suggest([], compared)[0]!.suggestion)).toEqual(["move", "keep", "look closer"]);
  });

  it("advises against a faster split turn that gives fewer valid turns", () => {
    const samples = [["turn, complete", 1_000], ["turn, without follow-ups", 500], ["follow-ups, separate", 100]].flatMap(([step, ms]) => Array.from({ length: 8 }, (_, run) =>
      sample({ step: String(step), run, ms: Number(ms), ...(step === "turn, without follow-ups" && run < 2 ? { outcome: "invalid" } : {}) })));
    expect(suggest(summarize(samples), compareTurns(samples)).at(-1)).toEqual({ step: "split turn: follow-ups", suggestion: "keep", reason: "fewer valid turns" });
  });

  it("adds the parts of a split turn run by run, and leaves out a run that is not complete", () => {
    const parts = (step: string, times: number[]) => times.map((ms, run) => sample({ step, run, ms }));
    const samples = [...parts("turn, complete", [1_500, 1_500, 1_500, 9_000]), ...parts("turn, without follow-ups", [100, 1_000, 1_000, 9_000]), ...parts("follow-ups, separate", [1_000, 100, 1_000])];
    const compared = compareTurns([...samples, sample({ step: "follow-ups, separate", run: 3, ms: 9_000, outcome: "invalid" })]);
    expect(compared).toMatchObject([{ form: "follow-ups", runs: 3, wholeTurnMs: 1_500, splitTurnMs: 1_100, textReadyMs: 1_000 }]);
    expect(suggest([], compared)[0]!.suggestion).toBe("move");
  });

  it("compares no turn when a part of it is missing", () => { expect(compareTurns([sample({ step: "turn, complete" })])).toEqual([]); });
  it("lines up the columns", () => { expect(formatTable([["Task", "Model", "Time"], ["a", "small", "10.0 s"]])).toBe("Task  Model    Time\n----  -----  ------\na     small  10.0 s"); });
});
