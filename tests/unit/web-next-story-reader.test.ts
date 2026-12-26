import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import type { CampaignProjection } from "../../packages/client-core/src/index.js";
import type { IllustrationConfigResponse, IllustrationSegment, TurnSummary } from "../../packages/contracts/src/index.js";
import type { StoryIllustrationState } from "../../apps/web-next/src/story-player-illustrations.js";
import { mountStoryReader, type ReaderState } from "../../apps/web-next/src/story/reader/reader.js";
import type { SceneState } from "../../apps/web-next/src/story/reader/scene.js";
import { isRewriting } from "../../apps/web-next/src/story/reader/stream-preview.js";
import { storyPassage as passage, storyTurn as turn } from "../helpers/story-turns.js";

type Generation = NonNullable<CampaignProjection["generation"]>;

const pictures = (segments: readonly IllustrationSegment[] = [], changes: Partial<StoryIllustrationState> = {}): StoryIllustrationState => ({
  status: "ready", campaignId: "campaign", segments, written: null, shown: {}, pending: null, message: null, messageTurnId: null,
  config: { enabled: true, sourcePolicy: "library_then_generate", aspectRatio: "3:2" } as IllustrationConfigResponse, ...changes
});
const noPictures = pictures([], { status: "disabled", config: null });

const scene = (shown: TurnSummary, changes: Partial<SceneState> = {}): SceneState =>
  ({ turn: shown, latest: true, titled: false, locked: false, rewriting: false, illustrations: noPictures, picturesVisible: true, ...changes });

function generation(changes: Record<string, unknown> = {}): Generation {
  return {
    jobId: "job", origin: "submitted", operation: { operationKind: "append", replacementTurnId: null }, narration: "", snapshot: null, hydratedGeneration: null,
    review: null, unsupportedReviewVersion: null, monitoring: "attached", transport: { state: "connected" }, result: { state: "pending" }, ...changes
  } as unknown as Generation;
}

const preview = (written: Generation | null, changes: Partial<ReaderState["preview"]> = {}): ReaderState["preview"] =>
  ({ generation: written, turnNumber: 8, following: true, illustrations: noPictures, picturesVisible: true, ...changes });

const state = (changes: Partial<ReaderState> = {}): ReaderState => ({
  bar: { title: "Campaign", turnNumber: 7, latestTurnNumber: 7, openingTurnNumber: null }, opening: null, scenes: [scene(turn(7))], pictureColumn: false, group: null,
  preview: preview(null), recovery: { generation: null, decisionInFlight: false, decisionError: null },
  notice: null, earlierThan: null, composerVisible: true, ...changes
});

function fixture() {
  const { document, window } = parseHTML("<body><main></main></body>");
  const root = document.querySelector("main")! as unknown as HTMLElement;
  const actions = { picture: vi.fn(), pictures: vi.fn() };
  const onText = vi.fn();
  const reader = mountStoryReader(root, actions, onText);
  const find = <T extends HTMLElement = HTMLElement & { disabled?: boolean }>(selector: string) => root.querySelector<T>(selector);
  const button = (action: string) => find(`[data-action="${action}"]`);
  const labels = (selector: string) => [...root.querySelectorAll(selector)].map((item) => item.textContent?.trim());
  const pick = (menu: string, value: string) => find(`${menu} wa-dropdown, wa-dropdown${menu}`)!
    .dispatchEvent(new window.CustomEvent("wa-select", { bubbles: true, detail: { item: { value } } }) as never);
  return { document, window, root, reader, actions, onText, find, button, labels, pick };
}

describe("the bar above the story", () => {
  it("names the campaign and the turn, and offers only the ways that exist", () => {
    const { reader, find, button } = fixture();
    reader.update(state());
    expect(find("h1")?.textContent).toBe("Campaign");
    expect(find("[data-story-context]")?.textContent).toBe("Turn 7 of 7");
    expect([button("previous-turn")!.disabled, button("next-turn")!.disabled, button("jump-to-latest")!.disabled]).toEqual([false, true, true]);
    expect(button("previous-turn")!.textContent).toContain("Previous");

    reader.update(state({ bar: { title: "Campaign", turnNumber: 1, latestTurnNumber: 7, openingTurnNumber: 3 } }));
    expect(find("[data-story-context]")?.textContent).toBe("Opening Turn 3…");
    expect([button("previous-turn")!.disabled, button("next-turn")!.disabled]).toEqual([true, false]);

    reader.update(state({ bar: { title: "Campaign", turnNumber: 0, latestTurnNumber: 0, openingTurnNumber: null }, scenes: [] }));
    expect(find("[data-story-context]")?.textContent).toBe("No turns yet");
    expect(button("open-complete-history")!.disabled).toBe(true);
    reader.update(state({ bar: null }));
    expect(find("[data-story-reader-toolbar]")).toBeNull();
    expect(reader.inset()).toBe(0);
  });
});

describe("a turn on the page", () => {
  it("shows titles and text as text", () => {
    const { reader, find, root } = fixture();
    const shown = turn(7, { action: "<b>Open</b> the gate", narration: "First <img src=x>.\n\n  \nSecond." });
    reader.update(state({ bar: { title: "<img src=x>", turnNumber: 7, latestTurnNumber: 7, openingTurnNumber: null }, scenes: [scene(shown)] }));
    expect(find("h1")?.textContent).toBe("<img src=x>");
    expect(root.querySelector("img")).toBeNull();
    expect(find(".story-action")?.textContent).toBe("<b>Open</b> the gate");
    expect([...root.querySelectorAll(".story-narration")].map((line) => line.textContent)).toEqual(["First <img src=x>.", "Second."]);
  });

  it("says once which turn it is, and what the player wrote", () => {
    const { reader, find } = fixture();
    reader.update(state());
    expect(find("[data-story-leaf]")?.textContent).not.toContain("Turn 7");
    expect(find("[data-story-leaf]")?.getAttribute("aria-label")).toBe("Turn 7");
    expect(find(".story-said-label")?.textContent).toBe("Your action");
    reader.update(state({ scenes: [scene(turn(7, { inputMode: "scene" }), { titled: true })] }));
    expect(find(".story-scene-title")?.textContent).toBe("Turn 7");
    expect(find(".story-said-label")?.textContent).toBe("Your direction");
    reader.update(state({ scenes: [scene(turn(7, { action: " " }))] }));
    expect(find(".story-said")).toBeNull();
  });

  it("lets only the latest turn be edited or undone, and none while a turn is written", () => {
    const { reader, button } = fixture();
    reader.update(state());
    expect([button("edit-response")?.disabled, button("undo-latest")?.disabled]).toEqual([false, false]);
    reader.update(state({ scenes: [scene(turn(7), { locked: true })] }));
    expect([button("edit-response")?.disabled, button("undo-latest")?.disabled, button("inspect-state")?.disabled]).toEqual([true, true, false]);
    reader.update(state({ scenes: [scene(turn(6), { latest: false })] }));
    expect([button("edit-response"), button("undo-latest")]).toEqual([null, null]);
    expect(button("inspect-state")?.dataset.turnNumber).toBe("6");
  });

  it("shows what a turn cost when the provider said so", () => {
    const { reader, find } = fixture();
    reader.update(state({ scenes: [scene(turn(7, { reportedCost: { amount: "0.01", currency: "USD" } as never }))] }));
    expect(find(".story-reported-cost")?.textContent).toBe("0.01 USD");
    reader.update(state());
    expect(find(".story-reported-cost")).toBeNull();
  });

  it("keeps the elements of turns that stay, in the order of the story", () => {
    const { reader, root } = fixture();
    const show = (numbers: readonly number[]) => reader.update(state({ scenes: numbers.map((item) => scene(turn(item), { titled: true, latest: item === 7 })) }));
    show([6, 7]);
    const [six, seven] = reader.scenes();
    show([5, 6, 7]);
    expect(reader.scenes().slice(1)).toEqual([six, seven]);
    expect([...root.querySelectorAll(".story-scene-title")].map((title) => title.textContent)).toEqual(["Turn 5", "Turn 6", "Turn 7"]);
    show([5, 7]);
    expect(reader.scene(6)).toBeNull();
    expect(reader.scene(7)).toBe(seven);
  });
});

describe("pictures of a turn", () => {
  const first = "Rain crossed the roof.", second = "The lamp went out.";
  const shown = turn(7, { narration: `${first}\n\n${second}` });
  const single = [passage(shown, 0, first, 1), passage(shown, 1, second)];

  it("stand beside the passage that they belong to", () => {
    const { reader, find, root } = fixture();
    reader.update(state({ scenes: [scene(shown, { illustrations: pictures([single[1]!, single[0]!]) })], pictureColumn: true }));
    const passages = [...root.querySelectorAll(".story-passage")];
    expect(passages.map((part) => [part.querySelector(".story-prose")?.textContent, part.querySelector("img")?.getAttribute("src") ?? null])).toEqual([
      [first, "/pictures/7-0-0.png"], [second, null]
    ]);
    expect(find("img")?.getAttribute("alt")).toBe("Picture for turn 7: Rain crossed the roof.");
    expect(find(".story-page")?.dataset.pictures).toBe("beside");
  });

  it("stand after the text once a correction moved the passages", () => {
    const { reader, find, root } = fixture();
    reader.update(state({ scenes: [scene({ ...shown, narration: "Corrected text." }, { illustrations: pictures(single) })] }));
    expect(root.querySelectorAll(".story-passage")).toHaveLength(0);
    expect(find(".story-prose")?.textContent).toBe("Corrected text.");
    expect(find(".story-pictures-after")?.textContent).toContain("may no longer match");
    expect(find(".story-pictures-after img")).not.toBeNull();
  });

  it("keep their places when the text goes on after the last passage", () => {
    const { reader, root } = fixture();
    reader.update(state({ scenes: [scene({ ...shown, narration: `${first}\n\n${second}\n\nNobody spoke.` }, { illustrations: pictures(single) })] }));
    expect([...root.querySelectorAll(".story-passage")].map((part) => [part.querySelector(".story-prose")?.textContent, part.querySelector("img") !== null])).toEqual([
      [first, true], [second, false], ["Nobody spoke.", false]
    ]);
  });

  it("can be the one picture of an older turn, and can be hidden", () => {
    const { reader, find, pick, actions } = fixture();
    const old = turn(7, { imageUrl: "/pictures/old.png" });
    reader.update(state({ scenes: [scene(old)] }));
    expect(find("img")?.getAttribute("src")).toBe("/pictures/old.png");
    expect(find("img")?.getAttribute("alt")).toBe("Picture for turn 7");
    pick("[data-scene-pictures]", "hide");
    expect(actions.pictures).toHaveBeenCalledWith("hide", old.id);
    reader.update(state({ scenes: [scene(old, { picturesVisible: false })] }));
    expect(find("img")).toBeNull();
    pick("[data-scene-pictures]", "show");
    expect(actions.pictures).toHaveBeenLastCalledWith("show", old.id);
  });

  it("can be leafed through where a passage has several", () => {
    const { reader, find, button } = fixture();
    const segments = [passage(shown, 0, first, 3), passage(shown, 1, second)];
    const show = (index: number) => reader.update(state({ scenes: [scene(shown, { illustrations: pictures(segments, { shown: { [segments[0]!.id]: index } }) })] }));
    show(0);
    const image = find("img");
    expect(find(".story-picture-count")?.textContent).toBe("1 of 3");
    expect([button("previous-picture")?.dataset.segmentId, button("next-picture")?.dataset.segmentId]).toEqual([segments[0]!.id, segments[0]!.id]);
    show(2);
    expect(find("img")).toBe(image);
    expect(image?.getAttribute("src")).toBe("/pictures/7-0-2.png");
    expect(find(".story-picture-count")?.textContent).toBe("3 of 3");
  });

  it("say how far they are, and what went wrong", () => {
    const { reader, find, labels, actions, pick } = fixture();
    const show = (changes: Partial<IllustrationSegment>, latest = true) => {
      const segments = [passage(shown, 0, first, 0, changes), passage(shown, 1, second)];
      reader.update(state({ scenes: [scene(shown, { latest, illustrations: pictures(segments) })] }));
      return segments[0]!.id;
    };
    show({ status: "refining" });
    expect(find(".story-picture-status")?.textContent).toBe("Describing the picture…");
    show({ status: "generating", providerProgress: 41.6 });
    expect(find(".story-picture-status")?.textContent).toBe("Making the picture… 42%");
    const id = show({ imageJobId: "job", imageJobStatus: "failed", errorMessage: "The provider refused this picture." });
    expect(find(".story-picture-status")?.textContent).toBe("The provider refused this picture.");
    expect(labels(".story-picture wa-dropdown-item")).toEqual(["Describe it differently…", "Try again"]);
    pick(".story-picture-bar", "retry");
    expect(actions.picture).toHaveBeenCalledWith("retry", id, expect.anything());
    show({ imageJobId: "job", imageJobStatus: "failed" }, false);
    expect(find(".story-picture wa-dropdown-item")).toBeNull();
  });

  it("say on the latest turn that one was made without portraits", () => {
    const { reader, find } = fixture();
    const note = (referencePhotoProblem: IllustrationSegment["referencePhotoProblem"], changes: { latest?: boolean; pictures?: number; segment?: Partial<IllustrationSegment> } = {}) => {
      const segments = [passage(shown, 0, first, changes.pictures ?? 1, { ...changes.segment, referencePhotoProblem }), passage(shown, 1, second)];
      reader.update(state({ scenes: [scene(shown, { latest: changes.latest ?? true, illustrations: pictures(segments) })] }));
      const status = find(".story-picture-status");
      return status && !status.hidden ? status.textContent : "";
    };
    expect(note("refused")).toBe("Made without portraits. The image provider did not accept them.");
    expect(note("unsupported")).toBe("Made without portraits. The image model takes none.");
    expect(note("unavailable")).toBe("Made without portraits. They could not be used this time.");
    expect(note(null)).toBe("");
    expect(note("refused", { latest: false })).toBe("");
    // What happens now comes first.
    expect(note("refused", { segment: { status: "generating" } })).toBe("Making the picture…");
  });

  it.each([
    ["library_only", ["Find a match in the image library", "Why these pictures?", "Hide pictures of this turn", "Refresh pictures"]],
    ["library_then_generate", ["Make missing pictures", "Make all pictures again", "Find a match in the image library", "Why these pictures?", "Hide pictures of this turn", "Refresh pictures"]],
    ["generate_only", ["Make missing pictures", "Make all pictures again", "Hide pictures of this turn", "Refresh pictures"]]
  ] as const)("offer what the source %s allows", (sourcePolicy, expected) => {
    const { reader, labels } = fixture();
    const config = { enabled: true, sourcePolicy, aspectRatio: "1:1" } as IllustrationConfigResponse;
    reader.update(state({ scenes: [scene(shown, { illustrations: pictures(single, { config }) })] }));
    expect(labels("[data-scene-pictures] wa-dropdown-item")).toEqual(expected);
  });

  it("offer a first set for a turn without any, and nothing while pictures are turned off", () => {
    const { reader, find, labels } = fixture();
    reader.update(state({ scenes: [scene(shown, { illustrations: pictures() })] }));
    expect(labels("[data-scene-pictures] wa-dropdown-item")).toEqual(["Make pictures for this turn", "Find a match in the image library", "Refresh pictures"]);
    reader.update(state({ scenes: [scene(shown)] }));
    expect(find("[data-scene-pictures]")).toBeNull();
  });

  it("wait for the action that is running, and keep its message at its turn", () => {
    const { reader, root } = fixture();
    const other = turn(6);
    const illustrations = pictures(single, { pending: { action: "rebuild", turnId: shown.id }, message: "Pictures were found.", messageTurnId: other.id });
    reader.update(state({ scenes: [scene(other, { latest: false, illustrations }), scene(shown, { illustrations })] }));
    expect([...root.querySelectorAll(`[data-turn-id="${shown.id}"] [data-scene-pictures] wa-dropdown-item[disabled]`)]).toHaveLength(5);
    expect([...root.querySelectorAll<HTMLElement>(".story-pictures-message")].map((line) => [line.closest<HTMLElement>("[data-turn-id]")?.dataset.turnNumber, line.textContent])).toEqual([["6", "Pictures were found."]]);
  });
});

describe("a turn that is being written", () => {
  it("adds new words to the text that is there", () => {
    const { reader, find, root, onText } = fixture();
    const write = (narration: string, changes = {}) => reader.update(state({ preview: preview(generation({ narration, ...changes })) }));
    write("The door");
    const paragraph = root.querySelector("[data-story-generation-preview] .story-narration");
    const words = paragraph?.firstChild;
    write("The door opens.\n\nNobody");
    expect(root.querySelector("[data-story-generation-preview] .story-narration")).toBe(paragraph);
    expect(paragraph?.firstChild).toBe(words);
    expect([...root.querySelectorAll("[data-story-generation-preview] .story-narration")].map((line) => line.textContent)).toEqual(["The door opens.", "Nobody"]);
    expect(find(".story-generation-status")?.textContent).toBe("Writing Turn 8…");
    expect(onText).toHaveBeenCalled();
    // A second attempt begins its text again.
    write("");
    expect(root.querySelectorAll("[data-story-generation-preview] .story-narration")).toHaveLength(0);
    write("Another", { jobId: "job-2" });
    expect(find("[data-story-generation-preview] .story-prose")?.textContent).toBe("Another");
  });

  it("shows a picture beside its passage while the rest is still being written", () => {
    const { reader, root, find } = fixture();
    const first = "Rain crossed the roof.", second = "The lamp went out.", written = turn(8);
    const write = (narration: string, segments: readonly IllustrationSegment[], picturesVisible = true) => reader.update(state({
      pictureColumn: true, preview: preview(generation({ narration }), { picturesVisible, illustrations: pictures([], { written: { jobId: "job", segments } }) })
    }));
    const passages = () => [...root.querySelectorAll("[data-story-generation-preview] .story-passage")]
      .map((part) => [part.querySelector(".story-prose")?.textContent, part.querySelector("img")?.getAttribute("src") ?? part.querySelector(".story-picture-status")?.textContent ?? null]);
    const making = { status: "generating", imageJobStatus: "generating" } as Partial<IllustrationSegment>;
    write(`${first} The`, []);
    expect(passages()).toEqual([[`${first} The`, null]]);
    const paragraph = root.querySelector("[data-story-generation-preview] .story-narration");

    write(`${first} The lamp`, [passage(written, 0, first, 0, making)]);
    expect(passages()).toEqual([[first, "Making the picture…"], ["The lamp", null]]);
    const figure = root.querySelector("[data-story-generation-preview] .story-picture");
    // The text of the second passage has not arrived in full, so it has no place yet.
    write(`${first} The lamp went`, [passage(written, 0, first, 1), passage(written, 1, second, 1)]);
    expect(passages()).toEqual([[first, "/pictures/8-0-0.png"], ["The lamp went", null]]);
    write(`${first} ${second}\n\nNobody`, [passage(written, 0, first, 1), passage(written, 1, second, 1)]);
    expect(passages()).toEqual([[first, "/pictures/8-0-0.png"], [second, "/pictures/8-1-0.png"], ["Nobody", null]]);
    // What is on the page stays there, and nothing can be changed yet.
    expect(root.querySelector("[data-story-generation-preview] .story-narration")).toBe(paragraph);
    expect(root.querySelector("[data-story-generation-preview] .story-picture")).toBe(figure);
    expect(find("[data-story-generation-preview] wa-dropdown")).toBeNull();
    expect(reader.texts().at(-1)).toBe(reader.preview);

    // A second attempt can take another way.
    write("The sun", [passage(written, 0, first, 1)]);
    expect(passages()).toEqual([["The sun", null]]);
    write(`${first} ${second}`, [passage(written, 0, first, 1)], false);
    expect(passages()).toEqual([[`${first} ${second}`, null]]);
  });

  it("stands in the place of the old version while a turn is written again", () => {
    const { reader, find, root } = fixture();
    const earlier = scene(turn(6), { latest: false }), latest = turn(7);
    const rewriting = generation({ narration: "Another door", operation: { operationKind: "replace_latest", replacementTurnId: latest.id } });
    const show = (written: Generation, rewrite: boolean) => reader.update(state({ scenes: [earlier, scene(latest, { rewriting: rewrite, locked: true })], preview: preview(written, { turnNumber: 7 }) }));
    const old = () => root.querySelector<HTMLElement>('[data-story-leaf][data-turn-number="7"]')!;
    show(rewriting, true);
    expect(old().hidden).toBe(true);
    expect(find(".story-generation-status")?.textContent).toBe("Writing Turn 7…");
    expect(reader.scenes().map((element) => element.dataset.turnNumber)).toEqual(["6"]);
    expect(reader.scene(7)).toBe(reader.preview);
    show(generation({ ...rewriting, result: { state: "failed" } }), false);
    expect(old().hidden).toBe(false);
    expect(reader.scene(7)).toBe(old());
    expect([isRewriting(rewriting), isRewriting(generation({ ...rewriting, result: { state: "failed" } })), isRewriting(generation()), isRewriting(null)]).toEqual([true, false, false, false]);
  });

  it("keeps its words while the finished turn is fetched", () => {
    const { reader, find } = fixture();
    const write = (narration: string, status: string) => reader.update(state({ preview: preview(generation({ narration, snapshot: { status } })) }));
    write("The door opens.", "generating");
    // The server drops the partial text of a complete turn.
    write("", "completed");
    expect(find("[data-story-generation-preview] .story-prose")?.textContent).toBe("The door opens.");
    expect(find("[data-story-generation-preview]")?.hidden).toBe(false);
  });

  it("can be cancelled while it is written, and followed again", () => {
    const { reader, find, button } = fixture();
    const show = (changes: Record<string, unknown>, following = true) => reader.update(state({ preview: preview(generation(changes), { following }) }));
    show({});
    expect(button("cancel-generation")).not.toBeNull();
    expect(button("resume-generation-following")).toBeNull();
    show({ transport: { state: "degraded" } }, false);
    expect(button("resume-generation-following")).not.toBeNull();
    expect(find(".story-generation-degraded")).not.toBeNull();
    show({ narration: "Half a turn", result: { state: "failed" } }, false);
    expect(find(".story-generation-status")?.textContent).toBe("Turn 8 was not finished");
    expect(button("cancel-generation")).toBeNull();
    expect(button("resume-generation-following")).toBeNull();
    show({ result: { state: "failed" } });
    expect(find("[data-story-generation-preview]")?.hidden).toBe(true);
  });

  it("has a panel only when something is wrong", () => {
    const { reader, find, button } = fixture();
    const show = (changes: Record<string, unknown>) => reader.update(state({ recovery: { generation: generation(changes), decisionInFlight: false, decisionError: null } }));
    show({ narration: "The door" });
    expect(find("[data-story-recovery]")?.hidden).toBe(true);
    show({ result: { state: "failed" }, narration: "The door" });
    expect(find("[data-story-recovery]")?.hidden).toBe(false);
    expect(find("[data-story-recovery] h2")?.textContent).toBe("This turn was not finished");
    const details = () => find<HTMLDetailsElement>("[data-story-recovery] details")!;
    expect(details().open).toBe(false);
    expect(details().textContent).toContain("Attempt ID: ");
    details().open = true;
    reader.update(state({ recovery: { generation: generation({ result: { state: "failed" }, narration: "The door" }), decisionInFlight: true, decisionError: null } }));
    expect(details().open).toBe(true);
    show({ result: { state: "failed" }, narration: "The door" });
    const retry = button("retry-generation");
    show({ result: { state: "failed" }, narration: "The door opens" });
    expect(button("retry-generation")).toBe(retry);
    expect(button("discard-generation")?.textContent).toBe("Discard this attempt");
    show({ monitoring: "detached" });
    expect(button("resume-generation")).not.toBeNull();
    reader.update(state());
    expect(find("[data-story-recovery]")?.textContent).toBe("");
  });
});

describe("what surrounds the turns", () => {
  it("offers more scenes at either end and says why they are missing", () => {
    const { reader, button, labels, root } = fixture();
    reader.update(state({ group: { older: true, newer: false, loading: null, failed: null } }));
    const edges = () => [...root.querySelectorAll<HTMLElement>(".story-scene-group")].map((edge) => !edge.hidden);
    expect(edges()).toEqual([true, false]);
    reader.update(state({ group: { older: true, newer: true, loading: "older", failed: null } }));
    expect([button("load-older-scenes")!.disabled, button("load-newer-scenes")!.disabled]).toEqual([true, true]);
    expect(labels(".story-scene-group-status")).toEqual(["Loading scene group…", ""]);
    reader.update(state({ group: { older: true, newer: true, loading: null, failed: { direction: "newer", text: "Try again." } } }));
    expect(labels(".story-scene-group-status")).toEqual(["", "Try again."]);
    expect(button("retry-scene-group")?.closest(".story-scene-group")).toBe([...root.querySelectorAll(".story-scene-group")][1]);
    reader.update(state());
    expect(edges()).toEqual([false, false]);
  });

  it("shows a notice with its one action until it is settled", () => {
    const { reader, button, find } = fixture();
    reader.update(state({ notice: { text: "Turn 8 is ready.", action: { action: "jump-to-latest", label: "Read Turn 8" } } }));
    const offered = find('[data-story-notice] [data-action="jump-to-latest"]');
    expect(offered?.textContent).toBe("Read Turn 8");
    reader.update(state({ notice: { text: "Turn 8 is ready.", action: { action: "jump-to-latest", label: "Read Turn 8" } } }));
    expect(find('[data-story-notice] [data-action="jump-to-latest"]')).toBe(offered);
    reader.update(state());
    expect(find("[data-story-notice]")?.hidden).toBe(true);
    expect(button("jump-to-latest")?.closest("[data-story-notice]")).toBeNull();
  });

  it("keeps a button that is pressed until its click has come, and shows the news right after", () => {
    vi.useFakeTimers();
    const { document, window, reader, find, button } = fixture();
    const failed = (decisionError: string | null) => state({ recovery: { generation: generation({ result: { state: "failed" } }), decisionInFlight: false, decisionError } });
    const detached = state({ recovery: { generation: generation({ monitoring: "detached" }), decisionInFlight: false, decisionError: null } });
    const press = (target: EventTarget, type: string) => target.dispatchEvent(new window.Event(type, { bubbles: true }) as never);
    reader.update(failed(null));
    const discard = button("discard-generation")!;
    press(discard, "pointerdown");
    reader.update(detached);
    expect(button("discard-generation")).toBe(discard);
    press(document, "pointerup");
    // The click arrives in the same task as the release, and what it leads to is shown at once.
    press(discard, "click");
    reader.update(state());
    expect(find("[data-story-recovery]")!.hidden).toBe(true);
    vi.runAllTimers();
    expect(find("[data-story-recovery]")!.hidden).toBe(true);

    reader.update(failed(null));
    press(button("discard-generation")!, "pointerdown");
    reader.update(detached);
    press(document, "pointerup");
    vi.runAllTimers();
    expect(button("discard-generation")).toBeNull();
    expect(button("resume-generation")).not.toBeNull();
    reader.dispose();
    vi.useRealTimers();
  });

  it("puts the way to the latest turn in the place of the composer on an earlier turn", () => {
    const { reader, find } = fixture();
    reader.update(state({ composerVisible: false, earlierThan: 7 }));
    expect(find("[data-composer-root]")?.hidden).toBe(true);
    expect(find("[data-story-earlier]")?.textContent).toContain("The story continues after Turn 7.");
    reader.update(state());
    expect(find("[data-composer-root]")?.hidden).toBe(false);
    expect(find("[data-story-earlier]")?.hidden).toBe(true);
  });

  it("opens a new story with its background, the first action and Begin Story", () => {
    const { reader, button, find, labels } = fixture();
    const world = { backgroundStory: "A cold station.\nA late train.", firstAction: "Step onto the platform." } as NonNullable<CampaignProjection["world"]>;
    const show = (hasProvider: boolean, writing = false) => reader.update(state({ scenes: [], composerVisible: false, opening: { kind: "begin", world, hasProvider, writing } }));
    show(true);
    expect(labels("[data-story-background] p")).toEqual(["A cold station.", "A late train."]);
    expect(find("[data-first-action]")?.textContent).toBe("Step onto the platform.");
    expect(button("begin-story")?.disabled).toBe(false);
    show(false);
    expect(button("begin-story")?.disabled).toBe(true);
    expect(find("[data-story-setup]")?.getAttribute("href")).toBe("/app/settings?section=providers");
    show(false, true);
    expect(button("begin-story")).toBeNull();
    expect(find("[data-story-setup]")).toBeNull();
  });
});
