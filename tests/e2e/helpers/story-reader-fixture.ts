import type { Page, Route } from "@playwright/test";
import {
  DEFAULT_READER_PREFERENCES, generationActionResponseSchema, generationEnqueueResponseSchema, generationIllustrationSegmentsResponseSchema, generationJobSnapshotSchema, generationResultSchema, generationStreamSnapshotSchema,
  illustrationSegmentsResponseSchema, readerHistoryResponseSchema, readerSceneWindowResponseSchema, readerTurnResponseSchema, segmentDescriptionResponseSchema, segmentImageResponseSchema, type GenerationFailureDiagnosticProjection, type ReaderPreferences
} from "../../../packages/contracts/src/index.js";
import { installLegacyUiFixture, legacyUiFixture } from "./legacy-ui-fixtures.js";

const timestamp = "2026-10-03T12:00:00.000Z";
const jobId = "55555555-5555-4555-8555-555555555555";
const id = (index: number): string => `10000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;

const paragraphs = (turnNumber: number): readonly string[] => [
  `The harbor lamps of scene ${turnNumber} burn low, and the water beneath the pier keeps its own slow count. A single boat turns on its rope, first toward the town and then toward the open channel, as if it had not yet decided.`,
  "\"You are late,\" the ferryman says. He does not look up from the knot in his hands. \"The tide does not wait for letters, and it has never once waited for an apology.\"",
  "You set the lantern down between you. Its light finds the edge of the map he has pinned beneath the bench, and with it the three small crosses drawn along the northern shore. Two of them are old. The ink of the third is still bright.",
  "He follows your look and sighs. Somewhere behind the warehouses a bell rings twice, then stops, and the gulls that had settled on the roofs lift all at once into the dark.",
  "\"That one,\" he says at last, \"is where I left your sister. She asked me to forget it. I have been trying for a week.\"",
  "The rope creaks. The boat has made up its mind, and points to the channel."
];
export const sceneText = (turnNumber: number): string => paragraphs(turnNumber).join("\n\n");

export interface StoryReaderOptions {
  readonly turnCount?: number;
  readonly turnControlStyle?: "action_only" | "flexible_action" | "flexible_scene";
  readonly settings?: Partial<{ autoSubmitTurnChoices: boolean; continuousReading: boolean; readerPreferences: Partial<ReaderPreferences> }>;
  /** Turns with two pictures each. */
  readonly pictures?: readonly number[];
  /** New turns get pictures. */
  readonly makesPictures?: boolean;
  /** The page finds a turn that is still being written. */
  readonly writing?: boolean;
}

/** The server refuses the turn, never hears of it, or begins it and its answer gets lost. */
export type StartTrouble = Readonly<{ status: number; answer: Readonly<Record<string, unknown>> }> | "request_lost" | "answer_lost";

/** A campaign whose turns can be read, searched, continued and illustrated, with a generation that the test writes itself. */
export async function installStoryReader(page: Page, options: StoryReaderOptions = {}) {
  const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}`;
  const turnControlStyle = options.turnControlStyle ?? "flexible_action";
  const source = legacyUiFixture({ turnCount: options.turnCount ?? 12, worldCount: 1, campaignCount: 1 });
  const { campaignId } = source;
  const turns = source.turns.map((turn) => ({
    ...turn,
    narration: sceneText(Number(turn.turnNumber)),
    choices: ["Take the oars yourself", "Ask why the third cross is new", "Leave the letter with the ferryman"]
  })) as unknown as Array<Record<string, unknown> & { id: string; turnNumber: number; action: string; narration: string }>;
  const user = source.session.user as Record<string, unknown> & { settings: Record<string, unknown> };
  const session = { ...source.session, user: { ...user, settings: {
    ...user.settings, autoSubmitTurnChoices: false, continuousReading: false, ...options.settings,
    readerPreferences: { ...DEFAULT_READER_PREFERENCES, ...options.settings?.readerPreferences }
  } } };
  const campaign = { ...source.campaigns[0], turnControlStyle };
  const fixture = { ...source, turns, session, campaigns: [campaign] };
  const latest = () => turns.at(-1)?.turnNumber ?? 0;
  const { writes, requests } = await installLegacyUiFixture(page, fixture);

  let job: { action: string; expectedTurnNumber: number; replaces: string | null; status: string; text: string; attempts: number; key?: string; failureDiagnostic?: GenerationFailureDiagnosticProjection | undefined } | null =
    options.writing ? { action: "Row toward the third cross.", expectedTurnNumber: latest() + 1, replaces: null, status: "generating", text: "", attempts: 1 } : null;
  let nextStart: StartTrouble | null = null;
  let started = 0;
  const operation = () => ({ operationKind: job!.replaces ? "replace_latest" : "append", replacementTurnId: job!.replaces });
  const mode = { requestedInputMode: "action", resolvedInputMode: "action", inputModeSource: "explicit" };
  const passage = (turnId: string | null, turnNumber: number, ordinal: number, text: string, startOffset: number, pictures: number) => {
    const prompt = ordinal === 0 ? "A ferryman on a dark pier, with a lantern between two people." : "Gulls lifting from harbor roofs at night.";
    const status = pictures ? "completed" : "generating";
    return {
      setId: id(40_000 + turnNumber), turnId, setStatus: status, segmentWordCount: 120, imagesPerSegment: 1, promptMode: "direct",
      id: id(41_000 + turnNumber * 10 + ordinal), ordinal, startOffset, endOffset: startOffset + text.length, startWord: 0, endWord: text.split(/\s+/u).length, text,
      status, promptSource: "direct", directPrompt: prompt, resolvedPrompt: prompt,
      variants: Array.from({ length: pictures }, (_, variantIndex) => ({
        assetId: id(42_000 + turnNumber * 100 + ordinal * 10 + variantIndex), url: `/ui-test/picture-${ordinal}-${variantIndex}.svg`, variantIndex, prompt,
        providerType: "fixture", model: "fixture-image", createdAt: timestamp, selectionReason: null, matchScore: null, matchThreshold: null, matchingAlgorithm: null
      })),
      imageJobId: null, imageJobStatus: null, providerStatus: null, providerProgress: null, errorMessage: null, promptJobStatus: null
    };
  };
  const segments = (options.pictures ?? []).flatMap((turnNumber) => {
    const turn = turns.find((item) => item.turnNumber === turnNumber)!;
    const parts = turn.narration.split("\n\n");
    const halves = [parts.slice(0, 3).join("\n\n"), parts.slice(3).join("\n\n")];
    return halves.map((text, ordinal) => passage(turn.id, turnNumber, ordinal, text, ordinal === 0 ? 0 : turn.narration.length - text.length, ordinal === 0 ? 2 : 1));
  });
  let written: ReturnType<typeof passage>[] = [];

  const syncStatus = () => ({
    ...source.syncStatus,
    // The status repeats the campaign's fields next to the campaign itself.
    ...(source.syncStatus.campaign as object), activeTurnNumber: latest(), turnControlStyle,
    campaign: { ...(source.syncStatus.campaign as object), activeTurnNumber: latest(), turnControlStyle },
    turns: { campaignId, turns: turns.slice(-50), nextCursor: turns.length > 50 ? `before-${latest() - 49}` : null },
    syncToken: `sync-${latest()}-${turns.at(-1)?.id}`,
    pendingGeneration: job && ["queued", "generating"].includes(job.status)
      ? { id: jobId, status: job.status, action: job.action, expectedTurnNumber: job.expectedTurnNumber, createdAt: timestamp, updatedAt: timestamp, ...operation() } : null,
    generationRecovery: job?.status === "failed"
      ? { id: jobId, status: job.status, expectedTurnNumber: job.expectedTurnNumber, attempts: job.attempts, errorCode: "generation_failed", errorMessage: "Generation could not be completed.", resultTurnId: null, failureDiagnostic: job.failureDiagnostic, ...operation() } : null
  });
  const jobSnapshot = () => ({
    id: jobId, campaignId, expectedTurnNumber: job!.expectedTurnNumber, action: job!.action, attempts: job!.attempts, status: job!.status, ...operation(),
    resultTurnId: null, partialNarration: job!.text, errorCode: job!.status === "failed" ? "generation_failed" : null,
    errorMessage: job!.status === "failed" ? "Generation could not be completed." : null, failureDiagnostic: job!.failureDiagnostic
  });

  await page.addInitScript(() => {
    const sources: Array<{ onmessage: ((event: MessageEvent<string>) => void) | null; closed: boolean }> = [];
    class ControlledEventSource {
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      closed = false;
      constructor() { sources.push(this); }
      close() { this.closed = true; }
    }
    Object.assign(window, {
      EventSource: ControlledEventSource,
      emitStory: (snapshot: unknown) => {
        const open = sources.findLast((source) => !source.closed && source.onmessage);
        open?.onmessage?.(new MessageEvent("message", { data: JSON.stringify(snapshot) }));
        return Boolean(open);
      }
    });
  });
  await page.route("**/ui-test/picture-*.svg", (route) => {
    const hue = route.request().url().includes("picture-0-0") ? 215 : route.request().url().includes("picture-0-1") ? 28 : 160;
    return route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><defs><linearGradient id="a" x2="0" y2="1"><stop stop-color="hsl(${hue} 30% 22%)"/><stop offset="1" stop-color="hsl(${hue} 35% 44%)"/></linearGradient></defs><rect width="1024" height="1024" fill="url(#a)"/><circle cx="700" cy="300" r="90" fill="hsl(${hue} 50% 78%)"/><path d="M0 760q256-90 512 0t512 0v264H0z" fill="hsl(${hue} 30% 16%)"/></svg>` });
  });

  await page.route("**/api/v1/**", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const base = `/api/v1/campaigns/${campaignId}`;
    const path = url.pathname;
    const reply = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (path === `${base}/sync-status`) return reply(syncStatus());
    if (path === "/api/v1/campaigns") return reply({ campaigns: [{ ...campaign, activeTurnNumber: latest() }] });
    if (path === "/api/v1/users/me/profile" && request.method() === "PATCH") {
      writes.push({ method: "PATCH", path, body: request.postDataJSON() });
      session.user = { ...session.user, settings: { ...session.user.settings, ...request.postDataJSON().settings } };
      return reply({ user: session.user });
    }
    if (path === `${base}/state/inspection`) {
      const viewedTurnNumber = Number(url.searchParams.get("turnNumber"));
      return reply({ ...source.runtimeState, viewedTurnNumber, isCurrent: viewedTurnNumber === latest() });
    }
    if (path === `${base}/reader/history`) {
      const query = (url.searchParams.get("q") ?? "").toLowerCase();
      const before = Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER);
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const found = turns.filter((turn) => turn.turnNumber < before && `${turn.action} ${turn.narration}`.toLowerCase().includes(query)).reverse();
      const items = found.slice(0, limit).map((turn) => ({ id: turn.id, turnNumber: turn.turnNumber, acceptedAt: timestamp, excerpt: (query && !turn.action.toLowerCase().includes(query) ? turn.narration : turn.action).slice(0, 240) }));
      return reply(readerHistoryResponseSchema.parse({ campaignId, items, nextCursor: found.length > limit ? String(items.at(-1)!.turnNumber) : null }));
    }
    if (path.startsWith(`${base}/reader/turns/`)) {
      const turn = turns.find((item) => item.turnNumber === Number(path.split("/").at(-1)));
      return turn ? reply(readerTurnResponseSchema.parse({ campaignId, turn })) : reply({ error: "not_found", message: "No such turn." }, 404);
    }
    if (path === `${base}/reader/scene-window`) {
      const anchor = turns.findIndex((turn) => turn.id === url.searchParams.get("anchorTurnId"));
      if (anchor < 0) return reply({ error: "not_found", message: "No such turn." }, 404);
      const older = url.searchParams.get("direction") === "older";
      const limit = Number(url.searchParams.get("neighborLimit") ?? 9);
      const [start, end] = older ? [Math.max(0, anchor - limit), anchor + 1] : [anchor, Math.min(turns.length, anchor + limit + 1)];
      return reply(readerSceneWindowResponseSchema.parse({
        campaignId, anchor: { turnNumber: turns[anchor]!.turnNumber, id: turns[anchor]!.id }, direction: older ? "older" : "newer",
        turns: turns.slice(start, end), hasMore: older ? start > 0 : end < turns.length, historyToken: "fixture-window"
      }));
    }
    const picture = /^\/api\/v1\/illustration-segments\/([^/]+)\/(description|images)$/u.exec(path);
    if (picture && request.method() === "POST") {
      const [, segmentId, kind] = picture;
      writes.push({ method: "POST", path, body: kind === "images" ? request.postDataJSON() : null });
      return kind === "images"
        ? reply(segmentImageResponseSchema.parse({ id: jobId, segmentId, variantIndex: 0, duplicate: false, status: "queued" }), 202)
        : reply(segmentDescriptionResponseSchema.parse({ segmentId, prompt: "Art style: Ink wash\n\nMedium shot, two people. A woman with silver hair in an oilskin coat lifts a lantern on a dark pier.", describesPeople: true,
          describedPeople: [{ characterId: null, look: "a woman with silver hair in an oilskin coat" }] }));
    }
    if (path === `${base}/illustration-segments`) return reply(illustrationSegmentsResponseSchema.parse({ segments }));
    if (path === `${base}/illustration-config` && request.method() === "GET" && (segments.length || options.makesPictures)) {
      return reply({ enabled: true, sourcePolicy: "generate_only", matchingScope: "campaign", confidenceProfile: "balanced", repetitionWindow: 0, providerProfileId: null, model: "fixture-image", size: "1024x1024", aspectRatio: "1:1", quality: "standard", outputFormat: "png", maxAttempts: 1, segmentWordCount: 120, imagesPerSegment: 1, segmentPromptMode: "direct", refinementPrompt: "Fixture.", defaultRefinementPrompt: "Fixture.", updatedAt: timestamp });
    }
    if ([`${base}/generations`, `${base}/generations/retry-latest`].includes(path) && request.method() === "POST") {
      const body = request.postDataJSON();
      writes.push({ method: "POST", path, body });
      const trouble = nextStart;
      nextStart = null;
      if (trouble === "request_lost") return route.abort("failed");
      if (typeof trouble === "object" && trouble) return reply(trouble.answer, trouble.status);
      // A request that was sent before is recognized by its key.
      if (job?.key === body.idempotencyKey) return reply(generationEnqueueResponseSchema.parse({ id: jobId, status: job!.status, duplicate: true, ...operation() }), 202);
      const replaces = path.endsWith("/retry-latest") ? turns.at(-1)!.id : null;
      job = { action: body.action, expectedTurnNumber: replaces ? latest() : latest() + 1, replaces, status: "generating", text: "", attempts: 1, key: body.idempotencyKey };
      started += 1;
      if (trouble === "answer_lost") return route.abort("failed");
      return reply(generationEnqueueResponseSchema.parse({ id: jobId, status: "queued", duplicate: false, ...operation() }), 202);
    }
    if (path === `/api/v1/generation-jobs/${jobId}/illustration-segments`) return reply(generationIllustrationSegmentsResponseSchema.parse({ segments: written }));
    if (path === `/api/v1/generation-jobs/${jobId}` && job) return reply(generationJobSnapshotSchema.parse({ ...jobSnapshot(), ...mode, createdAt: timestamp, updatedAt: timestamp }));
    if (path === `/api/v1/generation-jobs/${jobId}/discard`) { writes.push({ method: "POST", path, body: null }); const discarded = operation(); job = null; return reply(generationActionResponseSchema.parse({ id: jobId, status: "discarded", ...discarded })); }
    if (path === `/api/v1/generation-jobs/${jobId}/cancel` && job) {
      writes.push({ method: "POST", path, body: null });
      job.status = "cancelled";
      await reply(generationActionResponseSchema.parse({ id: jobId, status: "cancelled", ...operation() }));
      // The page hears from the stream that the turn has ended.
      return send("cancelled");
    }
    if (path === `/api/v1/generation-jobs/${jobId}/retry` && job) {
      writes.push({ method: "POST", path, body: null });
      job = { ...job, status: "generating", text: "", attempts: job.attempts + 1, failureDiagnostic: undefined };
      return reply(generationActionResponseSchema.parse({ id: jobId, status: "queued", ...operation() }));
    }
    if (path === `/api/v1/generation-jobs/${jobId}/result` && job) {
      // A real server needs a moment for this. The page must stand still in the meantime.
      await new Promise((resolve) => setTimeout(resolve, 150));
      const turn = turns.at(-1)!;
      return reply(generationResultSchema.parse({
        id: jobId, status: "completed", campaignId, expectedTurnNumber: turn.turnNumber, resultTurnId: turn.id, errorCode: null, errorMessage: null, turnNumber: turn.turnNumber,
        action: turn.action, inputMode: "action", inputModeSource: "explicit", narration: turn.narration, choices: turn.choices, customActionSuggestion: "", imagePrompt: "",
        chronicleRetrieval: null, modelMetadata: null, mechanics: null, acceptedAt: timestamp, stateSnapshot: {}, reportedCost: null
      }));
    }
    return route.fallback();
  });

  const send = async (status: string): Promise<void> => {
    job!.status = status;
    // The server drops the partial text once the turn is complete. The page then fetches the turn itself.
    const snapshot = generationStreamSnapshotSchema.parse({ ...jobSnapshot(), ...(status === "completed" ? { resultTurnId: turns.at(-1)!.id, partialNarration: null } : {}), diagnostic: null });
    // The page opens its stream a moment after it sent the turn.
    await page.waitForFunction((value) => (window as unknown as { emitStory(value: unknown): boolean }).emitStory(value), snapshot);
  };
  return {
    campaignId, turns, writes, requests,
    url: (turnNumber?: number) => `${origin}/app/story/${campaignId}${turnNumber ? `?turn=${turnNumber}` : ""}`,
    /** The text that the storyteller has written so far. */
    write: async (text: string): Promise<void> => { job!.text = text; await send("generating"); },
    /** The passages of the text written so far, each with its number of finished pictures. */
    illustrate: (...passages: readonly (readonly [text: string, pictures: number])[]): void => {
      written = passages.map(([text, pictures], ordinal) => passage(null, job!.expectedTurnNumber, ordinal, text, job!.text.indexOf(text), pictures));
    },
    /** The turn is accepted with this text, or with the text written so far. */
    accept: async (narration = job!.text): Promise<void> => {
      const base = turns.at(-1)!;
      const turn = { ...base, id: id(20_000 + turns.length + (job!.replaces ? 500 : 0)), turnNumber: job!.expectedTurnNumber, action: job!.action, narration };
      if (job!.replaces) turns.pop();
      turns.push(turn);
      segments.push(...written.map((segment) => ({ ...segment, turnId: turn.id })));
      written = [];
      await send("completed");
    },
    fail: (failureDiagnostic?: GenerationFailureDiagnosticProjection): Promise<void> => { job!.failureDiagnostic = failureDiagnostic; return send("failed"); },
    /** What goes wrong with the next turn that is sent. */
    troubleNextStart: (trouble: StartTrouble): void => { nextStart = trouble; },
    /** How many turns the server has begun. */
    started: (): number => started
  };
}
