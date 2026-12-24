import { describe, expect, it, vi } from "vitest";
import { ApiContractError } from "../../packages/client-core/src/errors.js";
import type { IllustrationApi } from "../../packages/client-web/src/illustration-api.js";
import type {
  IllustrationConfigResponse,
  IllustrationSegmentsResponse
} from "../../packages/contracts/src/illustration-client.js";
import { createStoryIllustrationController, storyIllustrationCapabilities } from "../../apps/web-next/src/story-player-illustrations.js";

const campaignId = "11111111-1111-4111-8111-111111111111";
const turnId = "22222222-2222-4222-8222-222222222222";
const anotherTurnId = "33333333-3333-4333-8333-333333333333";
const otherCampaignId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const segmentId = "44444444-4444-4444-8444-444444444444";
const imageJobId = "55555555-5555-4555-8555-555555555555";

function config(overrides: Partial<IllustrationConfigResponse> = {}): IllustrationConfigResponse {
  return {
    enabled: true,
    sourcePolicy: "library_then_generate",
    matchingScope: "campaign",
    confidenceProfile: "balanced",
    repetitionWindow: 3,
    providerProfileId: null,
    model: "illustrator",
    size: "1024x1024",
    aspectRatio: "1:1",
    quality: "standard",
    outputFormat: "png",
    maxAttempts: 3,
    segmentWordCount: 300,
    imagesPerSegment: 2,
    segmentPromptMode: "direct",
    refinementPrompt: "Refine this image.",
    defaultRefinementPrompt: "Refine this image.",
    updatedAt: null,
    ...overrides
  };
}

function segments(turn = turnId, overrides: Record<string, unknown> = {}): IllustrationSegmentsResponse {
  return {
    segments: [{
      setId: "66666666-6666-4666-8666-666666666666",
      turnId: turn,
      setStatus: "completed",
      segmentWordCount: 300,
      imagesPerSegment: 2,
      promptMode: "direct",
      id: segmentId,
      ordinal: 0,
      startOffset: 0,
      endOffset: 24,
      startWord: 0,
      endWord: 4,
      text: "Rain crossed the observatory roof.",
      status: "completed",
      promptSource: "direct",
      directPrompt: "Rainy observatory",
      resolvedPrompt: "Rainy observatory",
      variants: [
        {
          assetId: "77777777-7777-4777-8777-777777777777",
          url: "/assets/one.png",
          variantIndex: 0,
          prompt: "Rainy observatory",
          providerType: "image",
          model: "illustrator",
          createdAt: "2026-08-18T00:00:00.000Z",
          selectionReason: null,
          matchScore: null,
          matchThreshold: null,
          matchingAlgorithm: null
        },
        {
          assetId: "88888888-8888-4888-8888-888888888888",
          url: "/assets/two.png",
          variantIndex: 1,
          prompt: "Rainy observatory at dawn",
          providerType: "image",
          model: "illustrator",
          createdAt: "2026-08-18T00:00:00.000Z",
          selectionReason: null,
          matchScore: null,
          matchThreshold: null,
          matchingAlgorithm: null
        }
      ],
      imageJobId,
      imageJobStatus: "failed",
      providerStatus: "completed",
      providerProgress: 100,
      errorMessage: null,
      promptJobStatus: null,
      ...overrides
    }]
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => { resolve = nextResolve; reject = nextReject; });
  return { promise, resolve, reject };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
}

function illustrationApi(overrides: Partial<IllustrationApi> = {}): IllustrationApi {
  return {
    config: vi.fn().mockResolvedValue(config()),
    segments: vi.fn().mockResolvedValue(segments()),
    generationSegments: vi.fn().mockResolvedValue({ segments: [] }),
    imageJobs: vi.fn().mockResolvedValue({ jobs: [] }),
    retryImageJob: vi.fn().mockResolvedValue({}),
    describeSegment: vi.fn().mockResolvedValue({ segmentId, prompt: "Dusk, a woman with silver hair.", describesPeople: true }),
    regenerateSegmentImage: vi.fn().mockResolvedValue({}),
    generateTurnSegments: vi.fn().mockResolvedValue({}),
    resolution: vi.fn().mockResolvedValue({ status: "matched" }),
    rematch: vi.fn().mockResolvedValue({}),
    ...overrides
  } as unknown as IllustrationApi;
}

function controller(api: IllustrationApi, wait: (milliseconds: number, signal: AbortSignal) => Promise<void> = () => new Promise(() => undefined)) {
  const idFactory = { create: vi.fn(() => "99999999-9999-4999-8999-999999999999") };
  const delay = { wait: vi.fn(wait) };
  const subject = createStoryIllustrationController({ illustrations: api, idFactory, delay: delay as never });
  return { subject, idFactory, delay };
}

const idempotencyKey = "99999999-9999-4999-8999-999999999999";

describe("Story illustration controller", () => {
  it("reads the settings and the passages of every turn", async () => {
    const api = illustrationApi({ segments: vi.fn().mockResolvedValue({ segments: [...segments().segments, ...segments(anotherTurnId).segments] }) });
    const { subject } = controller(api);
    const seen: string[] = [];
    subject.subscribe((state) => seen.push(state.status));

    await subject.load(campaignId);

    expect(seen).toEqual(["loading", "ready"]);
    expect(subject.get()).toMatchObject({ status: "ready", campaignId, message: null, pending: null });
    expect(subject.get().segments.map((segment) => segment.turnId)).toEqual([turnId, anotherTurnId]);
  });

  it("says that the server's data cannot be read, and reads again when asked", async () => {
    const api = illustrationApi({ segments: vi.fn().mockRejectedValueOnce(new ApiContractError("bad data", {
      phase: "response", kind: "response_schema_mismatch", method: "GET", path: "/segments"
    })).mockResolvedValue(segments()) });
    const { subject } = controller(api);
    await subject.load(campaignId);
    expect(subject.get()).toMatchObject({ status: "unavailable", message: expect.stringContaining("cannot be read") });

    await subject.load(campaignId);
    expect(subject.get()).toMatchObject({ status: "ready", message: null });
    expect(subject.get().segments).toHaveLength(1);
    expect(api.regenerateSegmentImage).not.toHaveBeenCalled();
    expect(api.generateTurnSegments).not.toHaveBeenCalled();
  });

  it("keeps the pictures on the page when reading them again fails", async () => {
    const api = illustrationApi({ config: vi.fn().mockResolvedValueOnce(config()).mockRejectedValue(new Error("offline")) });
    const { subject } = controller(api);
    await subject.load(campaignId);
    await subject.load(campaignId);
    expect(subject.get()).toMatchObject({ status: "unavailable", message: "Pictures are unavailable. Refresh them to try again." });
    expect(subject.get().segments).toHaveLength(1);
  });

  it.each([
    ["turned off", config({ enabled: false })],
    ["without a source", config({ sourcePolicy: "off" })]
  ] as const)("asks for nothing while pictures are %s", async (_, configuration) => {
    const api = illustrationApi({ config: vi.fn().mockResolvedValue(configuration) });
    const { subject } = controller(api);
    await subject.load(campaignId);

    const answers = [
      await subject.regenerate(segmentId, { text: "Do not send this.", describesPeople: false }), await subject.retryJob(segmentId), await subject.generateMissing(turnId),
      await subject.rebuild(turnId), await subject.loadProvenance(turnId), await subject.rematch(turnId)
    ];

    expect(answers).toEqual([false, false, false, false, false, false]);
    await expect(subject.describe(segmentId)).resolves.toBeNull();
    expect(api.describeSegment).not.toHaveBeenCalled();
    expect(subject.get()).toMatchObject({ status: "disabled", segments: [] });
    for (const call of [api.segments, api.regenerateSegmentImage, api.retryImageJob, api.generateTurnSegments, api.resolution, api.rematch]) expect(call).not.toHaveBeenCalled();
  });

  it("goes round the pictures of one passage and leaves a single one alone", async () => {
    const one = segments(anotherTurnId, { id: "single" }).segments[0]!;
    const api = illustrationApi({ segments: vi.fn().mockResolvedValue({ segments: [...segments().segments, { ...one, variants: one.variants.slice(0, 1) }] }) });
    const { subject } = controller(api);
    await subject.load(campaignId);

    subject.showVariant(segmentId, 1);
    expect(subject.get().shown).toEqual({ [segmentId]: 1 });
    subject.showVariant(segmentId, 1);
    expect(subject.get().shown).toEqual({ [segmentId]: 0 });
    subject.showVariant(segmentId, -1);
    expect(subject.get().shown).toEqual({ [segmentId]: 1 });
    subject.showVariant("single", 1);
    subject.showVariant("unknown", 1);
    expect(subject.get().shown).toEqual({ [segmentId]: 1 });
  });

  it("changes the picture that is shown and reads the pictures again", async () => {
    const api = illustrationApi();
    const { subject } = controller(api);
    await subject.load(campaignId);
    subject.showVariant(segmentId, 1);

    await expect(subject.regenerate(segmentId, { text: "Dawn above the observatory.", describesPeople: false })).resolves.toBe(true);

    expect(api.regenerateSegmentImage).toHaveBeenCalledWith(segmentId, { prompt: "Dawn above the observatory.", variantIndex: 1 }, expect.any(AbortSignal));
    expect(api.segments).toHaveBeenCalledTimes(2);
    expect(subject.get()).toMatchObject({ status: "ready", pending: null, message: null, shown: { [segmentId]: 1 } });
  });

  it("reads a new description without touching the pictures, and sends it as one that describes the people", async () => {
    const api = illustrationApi();
    const { subject } = controller(api), describedPeople = [{ characterId: null, look: "a woman with silver hair" }];
    vi.mocked(api.describeSegment).mockResolvedValueOnce({ segmentId, prompt: "Dusk, a woman with silver hair.", describesPeople: true, describedPeople });
    await expect(subject.describe(segmentId)).resolves.toBeNull();
    await subject.load(campaignId);
    await expect(subject.describe("unknown")).resolves.toBeNull();
    const before = subject.get();

    const written = await subject.describe(segmentId);
    expect(written).toEqual({ text: "Dusk, a woman with silver hair.", describesPeople: true, describedPeople });
    expect(api.describeSegment).toHaveBeenCalledExactlyOnceWith(segmentId, expect.any(AbortSignal));
    expect(subject.get()).toBe(before);
    expect(api.regenerateSegmentImage).not.toHaveBeenCalled();

    await subject.regenerate(segmentId, written!);
    expect(api.regenerateSegmentImage).toHaveBeenCalledWith(segmentId, { prompt: written!.text, variantIndex: 0, describesPeople: true, describedPeople }, expect.any(AbortSignal));

    // The people of the campaign could not be read.
    await expect(subject.describe(segmentId)).resolves.toEqual({ text: "Dusk, a woman with silver hair.", describesPeople: true });
    vi.mocked(api.describeSegment).mockRejectedValueOnce(new Error("offline"));
    await expect(subject.describe(segmentId)).resolves.toBeNull();
    expect(subject.get()).toMatchObject({ status: "ready", message: null });
  });

  it("sends each action for the turn or picture that it was chosen for", async () => {
    const api = illustrationApi();
    const { subject } = controller(api);
    await subject.load(campaignId);

    await subject.retryJob(segmentId);
    await subject.generateMissing(turnId);
    await subject.rebuild(anotherTurnId);
    await subject.rematch(anotherTurnId);

    expect(api.retryImageJob).toHaveBeenCalledWith(imageJobId, expect.any(AbortSignal));
    expect(vi.mocked(api.generateTurnSegments).mock.calls.map((call) => call.slice(0, 2))).toEqual([
      [turnId, { mode: "missing", idempotencyKey }], [anotherTurnId, { mode: "rebuild", idempotencyKey }]
    ]);
    expect(api.rematch).toHaveBeenCalledWith(anotherTurnId, expect.any(AbortSignal));
  });

  it.each([
    ["library_only", false, true],
    ["library_then_generate", true, true],
    ["generate_only", true, false]
  ] as const)("offers and sends only what the source %s allows", async (sourcePolicy, canGenerate, canMatch) => {
    const api = illustrationApi({ config: vi.fn().mockResolvedValue(config({ sourcePolicy })) });
    const { subject } = controller(api);
    await subject.load(campaignId);
    expect(storyIllustrationCapabilities(subject.get())).toEqual({ busy: false, canGenerate, canMatch });

    const generated = [await subject.regenerate(segmentId, "Rain"), await subject.retryJob(segmentId), await subject.generateMissing(turnId), await subject.rebuild(turnId)];
    const matched = [await subject.loadProvenance(turnId), await subject.rematch(turnId)];

    expect(generated).toEqual(Array(4).fill(canGenerate));
    expect(matched).toEqual(Array(2).fill(canMatch));
    expect(api.generateTurnSegments).toHaveBeenCalledTimes(canGenerate ? 2 : 0);
    expect(api.rematch).toHaveBeenCalledTimes(canMatch ? 1 : 0);
  });

  it.each([
    ["matched", "These pictures were found in your image library."],
    ["no_match", "No picture in your image library matched this turn."],
    ["something_new", "Nothing is known about how these pictures were chosen."]
  ])("explains the result %s of the library search beside its turn", async (status, text) => {
    const api = illustrationApi({ resolution: vi.fn().mockResolvedValue({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status }) });
    const { subject } = controller(api);
    await subject.load(campaignId);
    await subject.loadProvenance(turnId);
    expect(api.resolution).toHaveBeenCalledWith(turnId, expect.any(AbortSignal));
    expect(subject.get()).toMatchObject({ message: text, messageTurnId: turnId });
    // An answer changes no picture, so nothing is read again.
    expect(api.segments).toHaveBeenCalledOnce();
  });

  it("does one thing at a time and says when it could not be done", async () => {
    const pending = deferred<unknown>();
    const api = illustrationApi({ generateTurnSegments: vi.fn().mockReturnValue(pending.promise) });
    const { subject, idFactory } = controller(api);
    await subject.load(campaignId);

    const first = subject.generateMissing(turnId);
    expect(subject.get().pending).toEqual({ action: "generate_missing", turnId });
    expect(storyIllustrationCapabilities(subject.get()).busy).toBe(true);
    await expect(subject.generateMissing(turnId)).resolves.toBe(false);
    await expect(subject.rebuild(turnId)).resolves.toBe(false);
    pending.reject(new Error("offline"));

    await expect(first).resolves.toBe(false);
    expect(api.generateTurnSegments).toHaveBeenCalledOnce();
    expect(idFactory.create).toHaveBeenCalledOnce();
    expect(subject.get()).toMatchObject({ pending: null, message: "That could not be done. The pictures are unchanged.", messageTurnId: turnId });
  });

  it("ignores answers for a campaign that is no longer open, and everything after disposal", async () => {
    const slow = deferred<IllustrationConfigResponse>();
    const provenance = deferred<unknown>();
    const api = illustrationApi({
      config: vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValue(config()),
      segments: vi.fn().mockResolvedValue(segments(anotherTurnId)),
      resolution: vi.fn().mockReturnValue(provenance.promise)
    });
    const { subject } = controller(api);
    const first = subject.load(campaignId);
    await subject.load(otherCampaignId);
    slow.resolve(config({ enabled: false }));
    await first;
    expect(subject.get()).toMatchObject({ campaignId: otherCampaignId, status: "ready" });

    const question = subject.loadProvenance(anotherTurnId);
    await subject.load(campaignId);
    provenance.resolve({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", status: "matched" });
    await question;
    expect(subject.get()).toMatchObject({ campaignId, message: null, pending: null });

    subject.dispose();
    const before = subject.get();
    await subject.load(otherCampaignId);
    expect(subject.get()).toBe(before);
  });

  it("asks again only while a picture on the page is unfinished", async () => {
    const waits: { resolve: () => void }[] = [];
    const active = segments(turnId, { imageJobStatus: "generating", status: "generating" });
    const api = illustrationApi({ segments: vi.fn().mockResolvedValueOnce(active).mockResolvedValueOnce(active).mockResolvedValue(segments()) });
    const { subject, delay } = controller(api, () => new Promise((resolve) => { waits.push({ resolve }); }));

    await subject.load(campaignId);
    expect(delay.wait).not.toHaveBeenCalled();
    subject.watch([turnId]);
    subject.watch([turnId]);
    expect(delay.wait).toHaveBeenCalledExactlyOnceWith(2_000, expect.any(AbortSignal));

    waits[0]!.resolve();
    await settle();
    expect(delay.wait).toHaveBeenCalledTimes(2);
    waits[1]!.resolve();
    await settle();
    expect(api.segments).toHaveBeenCalledTimes(3);
    expect(delay.wait).toHaveBeenCalledTimes(2);
    expect(subject.get().segments[0]?.imageJobStatus).toBe("failed");
  });

  it.each(["failed", "expired", "recoverable", "cancelled", "unknown"] as const)("does not wait for a picture whose job is %s", async (imageJobStatus) => {
    const api = illustrationApi({ segments: vi.fn().mockResolvedValue(segments(turnId, { imageJobStatus, status: "completed" })) });
    const { subject, delay } = controller(api);
    subject.watch([turnId]);
    await subject.load(campaignId);
    expect(subject.get().status).toBe("ready");
    expect(delay.wait).not.toHaveBeenCalled();
  });

  it("waits a while for the pictures of a new turn, and then gives up", async () => {
    const api = illustrationApi({ segments: vi.fn().mockResolvedValue(segments(anotherTurnId)) });
    const { subject, delay } = controller(api, async () => undefined);
    await subject.load(campaignId);
    subject.accept({ id: turnId, narration: "The rain stops." });
    // The first question is asked at once.
    await vi.waitFor(() => expect(delay.wait).toHaveBeenCalledTimes(14));
    await settle();
    expect(api.segments).toHaveBeenCalledTimes(16);
    expect(delay.wait).toHaveBeenCalledTimes(14);
    subject.accept({ id: turnId, narration: "The rain stops." });
    await settle();
    expect(api.segments).toHaveBeenCalledTimes(16);
  });

  it("asks for the passages of a turn while it is written, and tells only when they change", async () => {
    const waits: (() => void)[] = [];
    const next = async () => { waits.shift()!(); await settle(); };
    const written = (status: string) => ({ segments: segments(turnId, { status, imageJobStatus: status }).segments.map((segment) => ({ ...segment, turnId: null })) });
    const generationSegments = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(written("generating"));
    const api = illustrationApi({ segments: vi.fn().mockResolvedValue({ segments: [] }), generationSegments });
    const { subject } = controller(api, () => new Promise((resolve) => { waits.push(resolve); }));
    await subject.load(campaignId);
    const told = vi.fn();
    subject.subscribe(told);
    subject.write("job", true);
    expect(subject.get().written).toEqual({ jobId: "job", segments: [] });
    // The turn goes on without its pictures, so a failure is not worth a message.
    await next();
    expect(subject.get()).toMatchObject({ message: null, written: { segments: [] } });
    await next();
    expect(generationSegments).toHaveBeenLastCalledWith("job", expect.any(AbortSignal));
    expect(subject.get().written?.segments).toMatchObject([{ id: segmentId, turnId: null, status: "generating" }]);
    await next();
    expect(told).toHaveBeenCalledTimes(1);

    // The text has stopped, and one picture is still being made.
    subject.write("job", false);
    generationSegments.mockResolvedValue(written("completed"));
    await next();
    expect(subject.get().written?.segments[0]?.status).toBe("completed");
    expect(waits).toHaveLength(0);
    expect(api.segments).toHaveBeenCalledTimes(1);
    subject.write(null, false);
    expect(subject.get().written).toBeNull();
  });

  it("asks for the pictures of a turn that was written before the page opened", async () => {
    const written = { segments: segments(turnId, { imageJobStatus: "completed" }).segments.map((segment) => ({ ...segment, turnId: null })) };
    const generationSegments = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(written);
    const { subject, delay } = controller(illustrationApi({ segments: vi.fn().mockResolvedValue({ segments: [] }), generationSegments }), async () => undefined);
    await subject.load(campaignId);
    subject.write("job", false);
    await vi.waitFor(() => expect(subject.get().written?.segments).toHaveLength(1));
    await settle();
    // The first question does not wait, and the one after a failure does.
    expect(delay.wait).toHaveBeenCalledTimes(1);
    expect(generationSegments).toHaveBeenCalledTimes(2);
    subject.write("job", false);
    await settle();
    expect(generationSegments).toHaveBeenCalledTimes(2);
  });

  it("gives up on a written turn whose pictures cannot be read", async () => {
    const generationSegments = vi.fn().mockRejectedValue(new Error("offline"));
    const { subject } = controller(illustrationApi({ segments: vi.fn().mockResolvedValue({ segments: [] }), generationSegments }), async () => undefined);
    await subject.load(campaignId);
    subject.write("job", false);
    await vi.waitFor(() => expect(generationSegments).toHaveBeenCalledTimes(15));
    await settle();
    expect(generationSegments).toHaveBeenCalledTimes(15);
    expect(subject.get().message).toBeNull();
  });

  it("asks once more after the text has stopped, for the last passage", async () => {
    const waits: (() => void)[] = [];
    const next = async () => { waits.shift()!(); await settle(); };
    const first = segments(turnId, { imageJobStatus: "completed" }).segments.map((segment) => ({ ...segment, turnId: null }));
    let answer: (value: unknown) => void = () => undefined;
    const generationSegments = vi.fn().mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }))
      .mockResolvedValue({ segments: [...first, { ...first[0]!, id: imageJobId, ordinal: 1, text: "The lamp went out." }] });
    const { subject } = controller(illustrationApi({ segments: vi.fn().mockResolvedValue({ segments: [] }), generationSegments }), () => new Promise((resolve) => { waits.push(resolve); }));
    await subject.load(campaignId);
    subject.write("job", true);
    await next();
    // This answer was asked for while the text was still growing.
    subject.write("job", false);
    answer({ segments: first });
    await settle();
    expect(subject.get().written?.segments).toHaveLength(1);
    await next();
    expect(subject.get().written?.segments).toHaveLength(2);
    expect(waits).toHaveLength(0);
  });

  it("keeps the pictures of a written turn when it is accepted, and asks for the rest at once", async () => {
    const own = segments(turnId, { imageJobStatus: "completed" });
    const all = { segments: [...own.segments, { ...own.segments[0]!, id: imageJobId, ordinal: 1, text: "The lamp went out." }] };
    const read = vi.fn().mockResolvedValueOnce({ segments: [] }).mockResolvedValue(all);
    const waits: (() => void)[] = [];
    const { subject } = controller(illustrationApi({
      segments: read, generationSegments: vi.fn().mockResolvedValue({ segments: own.segments.map((segment) => ({ ...segment, turnId: null })) })
    }), () => new Promise((resolve) => { waits.push(resolve); }));
    await subject.load(campaignId);
    subject.write("job", true);
    waits.shift()!();
    await settle();
    subject.accept({ id: turnId, narration: "Rain crossed the observatory roof.\n\nThe lamp went out." });
    expect(subject.get().segments).toMatchObject([{ id: segmentId, turnId }]);
    subject.write(null, false);
    await settle();
    expect(subject.get().segments).toEqual(all.segments);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("leaves out pictures of a text that was not accepted", async () => {
    const waits: (() => void)[] = [];
    const { subject } = controller(illustrationApi({
      segments: vi.fn().mockResolvedValue({ segments: [] }), generationSegments: vi.fn().mockResolvedValue({ segments: segments().segments.map((segment) => ({ ...segment, turnId: null })) })
    }), () => new Promise((resolve) => { waits.push(resolve); }));
    await subject.load(campaignId);
    subject.write("job", true);
    waits.shift()!();
    await settle();
    expect(subject.get().written?.segments).toHaveLength(1);
    subject.accept({ id: turnId, narration: "Another text." });
    expect(subject.get().segments).toEqual([]);
    subject.dispose();
  });

  it("stops asking when it fails, when another campaign opens and after disposal", async () => {
    const active = segments(turnId, { imageJobStatus: "generating", status: "generating" });
    const waits: { resolve: () => void; signal: AbortSignal }[] = [];
    const read = vi.fn().mockResolvedValue(active);
    const { subject } = controller(illustrationApi({ segments: read }), (_, signal) => new Promise((resolve) => { waits.push({ resolve, signal }); }));
    subject.watch([turnId]);
    await subject.load(campaignId);
    read.mockRejectedValueOnce(new Error("offline"));
    waits[0]!.resolve();
    await settle();
    expect(subject.get().message).toBe("The pictures could not be refreshed. Refresh them to try again.");
    expect(waits).toHaveLength(1);

    await subject.load(campaignId);
    expect(waits).toHaveLength(2);
    await subject.load(otherCampaignId);
    expect(waits[1]!.signal.aborted).toBe(true);
    expect(waits).toHaveLength(3);
    subject.dispose();
    expect(waits[2]!.signal.aborted).toBe(true);
    const calls = read.mock.calls.length;
    waits[2]!.resolve();
    await settle();
    expect(read).toHaveBeenCalledTimes(calls);
  });
});
