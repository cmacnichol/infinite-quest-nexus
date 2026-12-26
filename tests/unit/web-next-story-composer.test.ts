import { parseHTML } from "linkedom";
import { createCampaignStore, NexusApiError } from "../../packages/client-core/src/index.js";
import type { CampaignSyncStatus } from "../../packages/contracts/src/index.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StoryPlayerComposition } from "../../apps/web-next/src/story-player-composition.js";
import { mountStoryPlayerPage } from "../../apps/web-next/src/story-player-page.js";
import { prepareTurnSubmission } from "../../apps/web-next/src/story/submission.js";
import { installDialogs } from "../helpers/dialogs.js";
import { readerStores } from "../helpers/reader-stores.js";
import { setStoryControl, STORY, storyControl, type StoryControl } from "../helpers/web-next-story.js";

const campaignId = "11111111-1111-4111-8111-111111111111";
const worldVersionId = "22222222-2222-4222-8222-222222222222";

function fixture() {
  const { document, window } = parseHTML("<body><div id=app></div></body>");
  const root = document.querySelector<HTMLElement>("#app");
  if (!root) throw new Error("Story composer fixture root is missing.");
  installDialogs(document as unknown as Document);
  return { document, window, root };
}

function campaignSummary(turnControlStyle = "action_only") {
  return {
    id: campaignId,
    title: "Campaign under test",
    status: "active",
    activeTurnNumber: 1,
    createdAt: "2026-08-18T00:00:00.000Z",
    updatedAt: "2026-08-18T00:00:00.000Z",
    storyLengthProfile: "standard",
    turnControlStyle,
    selectedCharacterId: null,
    selectedCharacterName: null,
    worldId: "33333333-3333-4333-8333-333333333333",
    worldTitle: "World under test",
    worldVersionId,
    textProviderProfileId: "44444444-4444-4444-8444-444444444444",
    imageProviderProfileId: null,
    worldVersionNumber: 1,
    latestWorldVersionNumber: 1,
    worldUpdateAvailable: false,
    costInformation: []
  };
}

function sync(choices: readonly string[] = ["Open the door", "Open the door"]): CampaignSyncStatus {
  const campaign = {
    id: campaignId,
    title: "Campaign under test",
    activeTurnNumber: 1,
    worldVersionId,
    storyLengthProfile: "standard",
    updatedAt: "2026-08-18T00:00:00.000Z",
    selectedCharacterId: null,
    selectedCharacterName: "",
    characterSnapshot: null,
    characterProfile: null,
    characterProfileRevision: 0,
    status: "active"
  };
  return {
    ...campaign,
    campaign,
    world: {
      id: "33333333-3333-4333-8333-333333333333",
      title: "World under test",
      versionNumber: 1,
      genre: "",
      tone: "",
      premise: "A real world premise.",
      backgroundStory: "A real world background.",
      character: "",
      firstAction: "Take the real first action.",
      rules: "",
      playableCharacters: []
    },
    playerConfig: {
      selectedCharacterId: null,
      selectedCharacterName: "",
      characterSnapshot: null,
      characterProfile: null,
      characterProfileRevision: 0,
      rpgStats: [], trackers: [], eventTriggers: [], useRpgStats: false, suppressEventTriggers: false
    },
    pendingGeneration: null,
    generationRecovery: null,
    syncToken: "sync-test",
    turnWindowMode: "replace",
    turns: {
      campaignId,
      nextCursor: null,
      turns: [{
        id: "66666666-6666-4666-8666-666666666666",
        turnNumber: 1,
        action: "Proceed.", inputMode: "action", inputModeSource: "explicit",
        narration: "The story continues.", choices, customActionSuggestion: "", imagePrompt: "", imageUrl: null,
        acceptedAt: "2026-08-18T00:00:00.000Z", chronicleRetrieval: null, reportedCost: null
      }]
    }
  } as CampaignSyncStatus;
}

function composition(options: {
  turnControlStyle?: string;
  autoSubmitTurnChoices?: boolean;
  classifyTurnInput?: ReturnType<typeof vi.fn>;
} = {}): StoryPlayerComposition {
  return {
    api: {
      campaigns: {
        list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary(options.turnControlStyle)] }),
        classifyTurnInput: options.classifyTurnInput ?? vi.fn(),
        turns: vi.fn(), state: vi.fn()
      },
      generation: { syncStatus: vi.fn().mockResolvedValue(sync()) },
      session: { get: vi.fn().mockResolvedValue({ user: { settings: { autoSubmitTurnChoices: options.autoSubmitTurnChoices === true } } }) }
    },
    campaignStore: createCampaignStore(),
    workflow: {
      submit: vi.fn(async () => ({
        campaignId,
        jobId: "55555555-5555-4555-8555-555555555555",
        operationKind: "append" as const,
        replacementTurnId: null,
        async *watch() { yield { type: "settled" as const, outcome: "discarded" as const, error: new Error("test discard") }; },
        async *retryGeneration() {},
        cancelGeneration: vi.fn(), discardGeneration: vi.fn(), fetchResult: vi.fn()
      })),
      resume: vi.fn(async () => null)
    },
    ...readerStores(),
    illustrations: {}, idFactory: { create: () => "composer-idempotency-key" }, clock: { now: () => 0 }, delay: {}
  } as unknown as StoryPlayerComposition;
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const enter = (page: ReturnType<typeof fixture>, text: string) => setStoryControl(page.document, "draft", text);
const selectTurnLength = (page: ReturnType<typeof fixture>, value: string) => setStoryControl(page.document, "length", value);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => { resolve = nextResolve; });
  return { promise, resolve };
}

afterEach(() => vi.restoreAllMocks());

describe("Story continuation composer", () => {
  it("renders the compact turn length profile selector and resets it after a durable attachment", async () => {
    const page = fixture();
    const observer = vi.fn();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition(), { onSubmit: observer });
    await settle();

    const select = page.document.querySelector<StoryControl>(STORY.length);
    expect([...select?.querySelectorAll("wa-option") ?? []].map((option) => [option.getAttribute("value"), option.textContent]))
      .toEqual([["", "Campaign default — Standard"], ["brief", "Brief"], ["standard", "Standard"], ["long", "Long"], ["extended", "Extended"]]);
    selectTurnLength(page, "extended");
    enter(page, "Open the observatory.");
    page.document.querySelector<StoryControl>(STORY.submit)?.click();
    await settle();

    expect(observer).toHaveBeenCalledWith(expect.objectContaining({ storyLengthProfileOverride: "extended" }));
    expect(page.document.querySelector<StoryControl>(STORY.length)?.value).toBe("");
    mounted.dispose();
  });

  it("captures the turn length for a direct submission and retains it after a rejected submission", async () => {
    const page = fixture();
    const observer = vi.fn();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition(), { onSubmit: observer });
    await settle();

    selectTurnLength(page, "extended");
    enter(page, "Describe the moment.");
    page.document.querySelector<StoryControl>(STORY.submit)?.click();
    await settle();
    expect(observer).toHaveBeenCalledWith(expect.objectContaining({ storyLengthProfileOverride: "extended", resolvedInputMode: "action" }));
    mounted.dispose();

    const rejectedPage = fixture();
    const base = composition();
    const rejected = {
      ...base,
      workflow: { submit: vi.fn(async () => { throw new Error("workflow unavailable"); }), resume: vi.fn(async () => null) }
    } as StoryPlayerComposition;
    const rejectedMounted = mountStoryPlayerPage(rejectedPage.root, { campaignId, turnNumber: 1 }, rejected);
    await settle();
    selectTurnLength(rejectedPage, "extended");
    enter(rejectedPage, "Try the observatory.");
    rejectedPage.document.querySelector<StoryControl>(STORY.submit)?.click();
    await settle();

    expect(rejectedPage.document.querySelector<StoryControl>(STORY.length)?.value).toBe("extended");
    rejectedMounted.dispose();
  });

  it("says why a turn did not start above the button that sent it, until it is sent again", async () => {
    const page = fixture();
    const base = composition();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, base);
    await settle();
    const submit = vi.mocked(base.workflow.submit);
    submit.mockRejectedValueOnce(new NexusApiError("Set TEXT_SCHEMA_VERIFICATION_FILE.", { statusCode: 409, correlationId: "request-7", details: { code: "required_response_schema_unverified" } }))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockReturnValueOnce(new Promise(() => undefined));
    enter(page, "Try the observatory.");
    const send = page.document.querySelector<StoryControl>(STORY.submit)!, failure = () => page.document.querySelector("[data-start-failure]");
    send.click();
    await settle();
    expect(failure()!.closest("[data-story-composer]")).not.toBeNull();
    const parts = [...page.document.querySelectorAll("[data-start-failure], [data-continue-story]")];
    expect(parts).toEqual([failure(), send]);
    const alert = failure()!.querySelector("[role=alert]")!;
    expect(alert.textContent).toContain("The selected model cannot give the answer format");
    expect(alert.textContent).not.toMatch(/TEXT_SCHEMA|request-7/u);
    expect(failure()!.querySelector("details")).toMatchObject({ open: false });
    expect(failure()!.querySelector("details")!.textContent).toContain("Correlation ID: request-7");
    expect(failure()!.querySelector("a")!.getAttribute("href")).toBe(`/app/settings?section=providers&returnTo=${encodeURIComponent(`/app/story/${campaignId}`)}`);
    expect(storyControl(page.document, "draft").value).toBe("Try the observatory.");

    send.click();
    await settle();
    expect(failure()!.textContent).toContain("it is not known whether it began");
    expect(failure()!.querySelector("a")).toBeNull();
    send.click();
    expect(failure()).toBeNull();
    mounted.dispose();
  });

  it("keeps the text and length of a retry whose first attempt is refused", async () => {
    const page = fixture();
    const base = composition();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, base);
    await settle();

    const replacementTurnId = "66666666-6666-4666-8666-666666666666";
    const submit = vi.fn()
      .mockRejectedValueOnce(new Error("temporary enqueue failure"))
      .mockResolvedValueOnce({
        campaignId,
        jobId: "55555555-5555-4555-8555-555555555555",
        operationKind: "replace_latest" as const,
        replacementTurnId,
        async *watch() {}, async *retryGeneration() {},
        cancelGeneration: vi.fn(), discardGeneration: vi.fn(), fetchResult: vi.fn()
      });
    Object.assign(base.workflow as object, { submit, resume: vi.fn(async () => null) });

    storyControl(page.document, "retry").click();
    const dialog = page.document.querySelector<HTMLElement>("[data-story-retry]")!;
    setStoryControl(dialog, "length", "extended");
    const regenerate = dialog.querySelector<StoryControl>("[data-action='regenerate-turn']")!;
    regenerate.click();
    expect(regenerate.disabled).toBe(true);
    await settle();
    expect(dialog.querySelector("[data-start-failure]")?.textContent).toContain("it is not known whether it began");
    expect(page.document.querySelectorAll("[data-start-failure]")).toHaveLength(1);
    expect(storyControl(dialog, "length").value).toBe("extended");
    regenerate.click();
    await settle();

    const retry = expect.objectContaining({
      operationKind: "replace_latest", request: expect.objectContaining({ action: "Proceed.", storyLengthProfileOverride: "extended", expectedCurrentTurnNumber: 1 })
    });
    expect(submit.mock.calls).toEqual([[campaignId, retry], [campaignId, retry]]);
    expect(page.document.querySelector("[data-story-retry]")).toBeNull();
    mounted.dispose();
  });

  it("keeps interpretation controls for Action styles and hides them for Story Direction", async () => {
    const actionPage = fixture();
    const actionMounted = mountStoryPlayerPage(actionPage.root, { campaignId, turnNumber: 1 }, composition());
    await settle();
    expect([...actionPage.document.querySelectorAll(`${STORY.inputMode} wa-radio`)].map((choice) => choice.textContent))
      .toEqual(["Story Action"]);
    actionMounted.dispose();

    const flexiblePage = fixture();
    const flexibleMounted = mountStoryPlayerPage(flexiblePage.root, { campaignId, turnNumber: 1 }, composition({ turnControlStyle: "flexible_scene" }));
    await settle();
    expect(flexiblePage.document.querySelector<HTMLElement>(".story-input-mode-control")?.hidden ?? true).toBe(true);
    flexibleMounted.dispose();
  });

  it("keeps duplicate generated choices independent and resets their provenance only on manual editing", async () => {
    const page = fixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition());
    await settle();
    const choices = [...page.document.querySelectorAll<StoryControl>(STORY.choice)];
    expect(choices).toHaveLength(2);
    choices[0]?.click();
    page.document.querySelectorAll<StoryControl>(STORY.choice)[1]?.click();
    expect([...page.document.querySelectorAll<StoryControl>(STORY.choice)].map((choice) => choice.getAttribute("aria-pressed"))).toEqual(["true", "true"]);
    expect(page.document.querySelector<StoryControl>(STORY.draft)?.value).toBe("Open the door\nOpen the door");

    enter(page, "Write something else.");
    expect([...page.document.querySelectorAll<StoryControl>(STORY.choice)].map((choice) => choice.getAttribute("aria-pressed")))
      .toEqual(["false", "false"]);
    expect(page.document.querySelector<StoryControl>(STORY.draft)?.value).toBe("Write something else.");
    mounted.dispose();
  });

  it("keeps the textarea mounted for consecutive input and updates the live character count", async () => {
    const page = fixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition());
    await settle();
    const textarea = page.document.querySelector<StoryControl>(STORY.draft);
    if (!textarea) throw new Error("Story composer textarea is missing.");

    textarea.value = "A";
    textarea.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    expect(page.document.querySelector(STORY.draft)).toBe(textarea);
    textarea.value = "AB";
    textarea.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    expect(page.document.querySelector(STORY.draft)).toBe(textarea);
    const count = page.document.querySelector<HTMLElement>(STORY.draftCount);
    expect(count?.textContent).toBe("2 / 12,000");
    // Reading out the count after each letter would talk over the player.
    expect(count?.getAttribute("role")).toBeNull();
    mounted.dispose();
  });

  it("sends the chosen interpretation with the turn", async () => {
    const page = fixture(), submit = vi.fn();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({ turnControlStyle: "flexible_action" }), { onSubmit: submit });
    await settle();
    expect(storyControl(page.document, "inputMode").value).toBe("action");
    setStoryControl(page.document, "inputMode", "scene");
    enter(page, "The lamps go out.");
    storyControl(page.document, "submit").click();
    await settle();
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ requestedInputMode: "scene", inputModeSource: "explicit" }));
    mounted.dispose();
  });

  it("rejects an over-limit choice atomically and announces the error", async () => {
    const page = fixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition());
    await settle();
    enter(page, "x".repeat(11_999));
    page.document.querySelector<StoryControl>(STORY.choice)?.click();
    expect(page.document.querySelector<StoryControl>(STORY.draft)?.value).toBe("x".repeat(11_999));
    expect(page.document.querySelector<StoryControl>(STORY.choice)?.getAttribute("aria-pressed")).toBe("false");
    expect(page.document.querySelector(STORY.status)?.textContent).toContain("12,000");
    mounted.dispose();
  });

  it("clears text and choices before restoring textarea focus", async () => {
    const page = fixture();
    const focus = vi.spyOn(page.window.HTMLElement.prototype, "focus");
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition());
    await settle();
    enter(page, "A cautiously ambiguous prompt.");
    page.document.querySelector<StoryControl>(STORY.choice)?.click();
    expect(page.document.querySelector<StoryControl>(STORY.draft)?.value).toBe("A cautiously ambiguous prompt.\nOpen the door");
    expect(page.document.querySelector<StoryControl>(STORY.choice)?.getAttribute("aria-pressed")).toBe("true");
    page.document.querySelector<StoryControl>(STORY.clearDraft)?.click();
    expect(page.document.querySelector<StoryControl>(STORY.draft)?.value).toBe("");
    expect(page.document.querySelector(STORY.draftCount)?.textContent).toContain("0 / 12,000");
    expect(page.document.querySelector("[data-story-intent-confirmation]")).toBeNull();
    expect([...page.document.querySelectorAll<StoryControl>(STORY.choice)].map((choice) => choice.getAttribute("aria-pressed"))).toEqual(["false", "false"]);
    expect(focus.mock.instances).toContain(page.document.querySelector(STORY.draft));
    mounted.dispose();
  });

  it("focuses empty drafts without classifying or invoking the injected test submission", async () => {
    const page = fixture();
    const focus = vi.spyOn(page.window.HTMLElement.prototype, "focus");
    const classifyTurnInput = vi.fn();
    const submit = vi.fn();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({ turnControlStyle: "flexible_action", classifyTurnInput }), { onSubmit: submit });
    await settle();
    page.document.querySelector<StoryControl>(STORY.submit)?.click();
    expect(classifyTurnInput).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(focus.mock.instances).toContain(page.document.querySelector(STORY.draft));
    mounted.dispose();
  });

  it("treats onSubmit as a post-attachment observer, never as a durable-generation bypass", async () => {
    const page = fixture();
    const observer = vi.fn();
    const durableRun = deferred<unknown>();
    const base = composition();
    const prepared = {
      ...base,
      workflow: { submit: vi.fn(() => durableRun.promise), resume: vi.fn(async () => null) },
      idFactory: { create: () => "observer-idempotency-key" }
    } as StoryPlayerComposition;
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, prepared, { onSubmit: observer });
    await settle();

    enter(page, "Open the observatory.");
    page.document.querySelector<StoryControl>(STORY.submit)?.click();
    await settle();
    expect(observer).not.toHaveBeenCalled();

    durableRun.resolve({
      campaignId,
      jobId: "55555555-5555-4555-8555-555555555555",
      operationKind: "append",
      replacementTurnId: null,
      async *watch() {}, async *retryGeneration() {},
      cancelGeneration: vi.fn(), discardGeneration: vi.fn(), fetchResult: vi.fn()
    });
    await settle();
    expect(observer).toHaveBeenCalledWith(expect.objectContaining({ action: "Open the observatory." }));
    mounted.dispose();
  });

  it("auto-submits a generated choice only when the user profile enables it", async () => {
    const disabledPage = fixture();
    const disabledSubmit = vi.fn();
    const disabledMounted = mountStoryPlayerPage(disabledPage.root, { campaignId, turnNumber: 1 }, composition(), { onSubmit: disabledSubmit });
    await settle();
    disabledPage.document.querySelector<StoryControl>(STORY.choice)?.click();
    expect(disabledSubmit).not.toHaveBeenCalled();
    disabledMounted.dispose();

    const enabledPage = fixture();
    const enabledSubmit = vi.fn();
    const enabledMounted = mountStoryPlayerPage(enabledPage.root, { campaignId, turnNumber: 1 }, composition({ autoSubmitTurnChoices: true }), { onSubmit: enabledSubmit });
    await settle();
    enabledPage.document.querySelector<StoryControl>(STORY.choice)?.click();
    await settle();
    expect(enabledSubmit).toHaveBeenCalledWith(expect.objectContaining({
      action: "Open the door", requestedInputMode: "action", resolvedInputMode: "action", inputModeSource: "explicit"
    }));
    enabledMounted.dispose();
  });

  it("submits direct actions without invoking a classifier", async () => {
    const page = fixture();
    const classifyTurnInput = vi.fn();
    const submit = vi.fn();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({ turnControlStyle: "flexible_action", classifyTurnInput }), { onSubmit: submit });
    await settle();

    enter(page, "Open the observatory.");
    page.document.querySelector<StoryControl>(STORY.submit)?.click();
    await settle();

    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "Open the observatory.", requestedInputMode: "action", resolvedInputMode: "action", inputModeSource: "explicit"
    }));
    expect(classifyTurnInput).not.toHaveBeenCalled();
    expect(page.document.querySelector("[data-story-intent-confirmation]")).toBeNull();
    mounted.dispose();
  });

  it("keeps the spacing of a Story Direction draft", () => {
    expect(prepareTurnSubmission("  Preserve my spacing.  ", "scene")).toEqual({
      action: "  Preserve my spacing.  ",
      requestedInputMode: "scene",
      resolvedInputMode: "scene",
      inputModeSource: "explicit"
    });
  });
});
