import type { IllustrationApi } from "@infinite-quest/client-web";
import type { IllustrationConfigResponse, IllustrationDescribedPerson, IllustrationSegment } from "@infinite-quest/contracts";
import { ApiContractError } from "@infinite-quest/client-core";
import type { DelayScheduler, IdFactory } from "@infinite-quest/client-core";

export type StoryIllustrationStatus = "idle" | "loading" | "disabled" | "ready" | "unavailable";
export type StoryIllustrationAction = "regenerate" | "retry" | "generate_missing" | "rebuild" | "provenance" | "rematch";

export interface StoryIllustrationState {
  readonly status: StoryIllustrationStatus;
  readonly campaignId: string | null;
  readonly config: IllustrationConfigResponse | null;
  /** The passages of every turn that has pictures. */
  readonly segments: readonly IllustrationSegment[];
  /** Which of its pictures a passage shows, by the passage's id. The first one when it is not named. */
  readonly shown: Readonly<Record<string, number>>;
  readonly pending: Readonly<{ action: StoryIllustrationAction; turnId: string }> | null;
  readonly message: string | null;
  /** The turn that the message is about, or null when it is about all pictures. */
  readonly messageTurnId: string | null;
}

/** `describesPeople`: the text was written again and says how the people look now. `describedPeople`: whom it shows. */
export type PictureDescription = Readonly<{ text: string; describesPeople: boolean; describedPeople?: readonly IllustrationDescribedPerson[] }>;

export interface StoryIllustrationController {
  get(): Readonly<StoryIllustrationState>;
  subscribe(listener: (state: Readonly<StoryIllustrationState>) => void): () => void;
  load(campaignId: string): Promise<void>;
  /** The turns on the page. Their unfinished pictures are asked for again until they are done. */
  watch(turnIds: readonly string[]): void;
  /** The pictures of a new turn can begin a moment after the turn itself. */
  expect(turnId: string): void;
  showVariant(segmentId: string, direction: -1 | 1): void;
  /** A new description of one picture, from the current instructions and character details. Null when there is none. */
  describe(segmentId: string): Promise<PictureDescription | null>;
  regenerate(segmentId: string, description: PictureDescription): Promise<boolean>;
  retryJob(segmentId: string): Promise<boolean>;
  generateMissing(turnId: string): Promise<boolean>;
  rebuild(turnId: string): Promise<boolean>;
  loadProvenance(turnId: string): Promise<boolean>;
  rematch(turnId: string): Promise<boolean>;
  dispose(): void;
}

export interface StoryIllustrationControllerOptions {
  readonly illustrations: IllustrationApi;
  readonly idFactory: IdFactory;
  readonly delay: DelayScheduler;
}

const INITIAL_STATE: StoryIllustrationState = {
  status: "idle", campaignId: null, config: null, segments: [], shown: {}, pending: null, message: null, messageTurnId: null
};

const POLL_INTERVAL_MS = 2_000;
/** How often a new turn is asked for pictures that have not begun yet. */
const EXPECTED_POLLS = 15;

const ACTIVE_SEGMENT_STATUSES = new Set(["queued", "refining", "generating"]);
const ACTIVE_IMAGE_JOB_STATUSES = new Set(["queued", "generating", "provider_pending", "downloading"]);
const ACTIVE_PROMPT_JOB_STATUSES = new Set(["queued", "refining", "recoverable"]);
const RETRYABLE_IMAGE_JOB_STATUSES = new Set(["recoverable", "failed", "cancelled", "expired"]);

export function pictureIsActive(segment: IllustrationSegment): boolean {
  return ACTIVE_SEGMENT_STATUSES.has(segment.status)
    || (segment.imageJobStatus !== null && ACTIVE_IMAGE_JOB_STATUSES.has(segment.imageJobStatus))
    || (segment.promptJobStatus !== null && ACTIVE_PROMPT_JOB_STATUSES.has(segment.promptJobStatus));
}

export function pictureCanBeRetried(segment: IllustrationSegment): boolean {
  return segment.imageJobId !== null && segment.imageJobStatus !== null && RETRYABLE_IMAGE_JOB_STATUSES.has(segment.imageJobStatus);
}

const canGenerate = (config: IllustrationConfigResponse | null): boolean =>
  config?.sourcePolicy === "library_then_generate" || config?.sourcePolicy === "generate_only";
const canMatch = (config: IllustrationConfigResponse | null): boolean =>
  config?.sourcePolicy === "library_only" || config?.sourcePolicy === "library_then_generate";

export function storyIllustrationCapabilities(state: Readonly<StoryIllustrationState>) {
  const ready = state.status === "ready" || (state.status === "loading" && state.config !== null);
  return {
    busy: state.pending !== null || state.status === "loading",
    canGenerate: ready && canGenerate(state.config),
    canMatch: ready && canMatch(state.config)
  } as const;
}

const PROVENANCE_TEXT: Readonly<Record<string, string>> = {
  matched: "These pictures were found in your image library.",
  no_match: "No picture in your image library matched this turn.",
  generation_queued: "Nothing in your image library matched, so new pictures are being made.",
  completed: "The search for these pictures has finished.",
  queued: "The search for matching pictures has not begun yet.",
  matching: "Your image library is being searched for this turn.",
  failed: "The search for matching pictures failed.",
  recoverable: "The search for matching pictures stopped and can be tried again.",
  cancelled: "The search for matching pictures was cancelled."
};

/**
 * Holds what the page knows about the campaign's pictures. It never reads or writes turns,
 * so a failure here leaves the story as it is.
 */
export function createStoryIllustrationController(options: StoryIllustrationControllerOptions): StoryIllustrationController {
  const listeners = new Set<(state: Readonly<StoryIllustrationState>) => void>();
  let state = INITIAL_STATE;
  let disposed = false;
  let epoch = 0;
  let requests: AbortController | null = null;
  let polling: AbortController | null = null;
  let watched = new Set<string>();
  const expected = new Map<string, number>();

  const publish = (next: StoryIllustrationState) => {
    if (disposed) return;
    state = next;
    for (const listener of [...listeners]) listener(state);
  };
  const isCurrent = (requestEpoch: number) => !disposed && requestEpoch === epoch;
  const stopPolling = () => { polling?.abort(); polling = null; };

  const workRemains = (): boolean => {
    for (const turnId of [...expected.keys()]) {
      if (state.segments.some((segment) => segment.turnId === turnId)) expected.delete(turnId);
    }
    return expected.size > 0 || state.segments.some((segment) => watched.has(segment.turnId) && pictureIsActive(segment));
  };

  const poll = (): void => {
    const campaignId = state.campaignId;
    if (disposed || polling || campaignId === null || state.status !== "ready" || !workRemains()) return;
    const controller = new AbortController();
    const requestEpoch = epoch;
    polling = controller;
    void (async () => {
      while (!controller.signal.aborted && isCurrent(requestEpoch) && workRemains()) {
        try {
          await options.delay.wait(POLL_INTERVAL_MS, controller.signal);
          if (controller.signal.aborted || !isCurrent(requestEpoch)) break;
          for (const [turnId, left] of expected) {
            if (left > 1) expected.set(turnId, left - 1); else expected.delete(turnId);
          }
          const { segments } = await options.illustrations.segments(campaignId, controller.signal);
          if (!controller.signal.aborted && isCurrent(requestEpoch)) publish({ ...state, segments });
        } catch {
          if (!controller.signal.aborted && isCurrent(requestEpoch)) {
            publish({ ...state, message: "The pictures could not be refreshed. Refresh them to try again.", messageTurnId: null });
          }
          break;
        }
      }
      if (polling === controller) polling = null;
    })();
  };

  const load = async (campaignId: string): Promise<void> => {
    if (disposed) return;
    const requestEpoch = ++epoch;
    requests?.abort();
    stopPolling();
    const controller = new AbortController();
    requests = controller;
    // What is shown stays in place while the same campaign is read again.
    publish(state.campaignId === campaignId
      ? { ...state, status: "loading", message: null, messageTurnId: null }
      : { ...INITIAL_STATE, status: "loading", campaignId });
    try {
      const config = await options.illustrations.config(campaignId, controller.signal);
      if (!isCurrent(requestEpoch)) return;
      if (!config.enabled || config.sourcePolicy === "off") {
        publish({ ...state, config, segments: [], status: "disabled" });
        return;
      }
      const { segments } = await options.illustrations.segments(campaignId, controller.signal);
      if (!isCurrent(requestEpoch)) return;
      publish({ ...state, config, segments, status: "ready" });
      poll();
    } catch (error) {
      if (controller.signal.aborted || !isCurrent(requestEpoch)) return;
      publish({
        ...state, status: "unavailable", messageTurnId: null,
        message: error instanceof ApiContractError
          ? "Pictures are unavailable: the server sent data that cannot be read. Refresh them to try again."
          : "Pictures are unavailable. Refresh them to try again."
      });
    }
  };

  const act = async (
    action: StoryIllustrationAction,
    turnId: string,
    supported: (config: IllustrationConfigResponse | null) => boolean,
    request: (signal: AbortSignal) => Promise<string | null | void>,
    refresh = true
  ): Promise<boolean> => {
    const { campaignId } = state;
    const signal = requests?.signal;
    if (disposed || campaignId === null || !signal || signal.aborted || state.status !== "ready" || state.pending !== null || !supported(state.config)) return false;
    const requestEpoch = epoch;
    publish({ ...state, pending: { action, turnId }, message: null, messageTurnId: null });
    try {
      const message = await request(signal) ?? null;
      if (!isCurrent(requestEpoch)) return true;
      publish({ ...state, pending: null, message, messageTurnId: message === null ? null : turnId });
      if (refresh) await load(campaignId);
      return true;
    } catch {
      if (isCurrent(requestEpoch)) {
        publish({ ...state, pending: null, message: "That could not be done. The pictures are unchanged.", messageTurnId: turnId });
      }
      return false;
    }
  };
  const segmentById = (segmentId: string) => state.segments.find((segment) => segment.id === segmentId) ?? null;

  return {
    get: () => state,
    subscribe(listener) {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    load,
    watch(turnIds) {
      watched = new Set(turnIds);
      poll();
    },
    expect(turnId) {
      expected.set(turnId, EXPECTED_POLLS);
      poll();
    },
    showVariant(segmentId, direction) {
      const count = segmentById(segmentId)?.variants.length ?? 0;
      if (count < 2) return;
      const current = Math.min(state.shown[segmentId] ?? 0, count - 1);
      publish({ ...state, shown: { ...state.shown, [segmentId]: (current + direction + count) % count } });
    },
    async describe(segmentId) {
      const signal = requests?.signal;
      if (disposed || !signal || signal.aborted || !segmentById(segmentId) || !storyIllustrationCapabilities(state).canGenerate) return null;
      try {
        const { prompt, describesPeople, describedPeople } = await options.illustrations.describeSegment(segmentId, signal);
        return { text: prompt, describesPeople, ...(describedPeople ? { describedPeople } : {}) };
      } catch {
        return null;
      }
    },
    async regenerate(segmentId, { text, describesPeople, describedPeople }) {
      const segment = segmentById(segmentId);
      if (!segment) return false;
      const variantIndex = segment.variants[Math.min(state.shown[segmentId] ?? 0, Math.max(segment.variants.length - 1, 0))]?.variantIndex ?? 0;
      return act("regenerate", segment.turnId, canGenerate, async (signal) => {
        await options.illustrations.regenerateSegmentImage(segment.id, {
          prompt: text, variantIndex, ...(describesPeople ? { describesPeople } : {}), ...(describedPeople ? { describedPeople } : {})
        }, signal);
      });
    },
    async retryJob(segmentId) {
      const segment = segmentById(segmentId);
      if (!segment?.imageJobId || !pictureCanBeRetried(segment)) return false;
      const jobId = segment.imageJobId;
      return act("retry", segment.turnId, canGenerate, async (signal) => { await options.illustrations.retryImageJob(jobId, signal); });
    },
    generateMissing: (turnId) => act("generate_missing", turnId, canGenerate, async (signal) => {
      await options.illustrations.generateTurnSegments(turnId, { mode: "missing", idempotencyKey: options.idFactory.create() }, signal);
    }),
    rebuild: (turnId) => act("rebuild", turnId, canGenerate, async (signal) => {
      await options.illustrations.generateTurnSegments(turnId, { mode: "rebuild", idempotencyKey: options.idFactory.create() }, signal);
    }),
    loadProvenance: (turnId) => act("provenance", turnId, canMatch, async (signal) => {
      const { status } = await options.illustrations.resolution(turnId, signal);
      return PROVENANCE_TEXT[status] ?? "Nothing is known about how these pictures were chosen.";
    }, false),
    rematch: (turnId) => act("rematch", turnId, canMatch, async (signal) => { await options.illustrations.rematch(turnId, signal); }),
    dispose() {
      if (disposed) return;
      disposed = true;
      epoch += 1;
      requests?.abort();
      stopPolling();
      listeners.clear();
    }
  };
}
