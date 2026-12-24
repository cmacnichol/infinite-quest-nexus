import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReadingPositionController } from "../../apps/web-next/src/story/reading-position.js";
import { createStoryViewport, type ReadingPosition } from "../../apps/web-next/src/story/reader/viewport.js";
import { readerStores } from "../helpers/reader-stores.js";
import { installLayout } from "../helpers/story-layout.js";

const scope = { userId: "11111111-1111-4111-8111-111111111111", campaignId: "22222222-2222-4222-8222-222222222222" };
const BAR = 50, LINE = BAR + 4, WINDOW = 800;

/** Scenes one below the other. Each paragraph has a height of its own, which a test can change. */
function page(paragraphs: readonly (readonly number[])[], top = 100) {
  const { document, window } = parseHTML("<body><main></main></body>");
  const main = document.querySelector("main")!;
  const heights = new Map<Element, number>();
  paragraphs.forEach((scene, index) => {
    const element = document.createElement("article");
    element.dataset.turnId = `turn-${index + 1}`;
    element.dataset.turnNumber = String(index + 1);
    scene.forEach((height, place) => {
      const paragraph = document.createElement("p");
      paragraph.className = "story-narration";
      paragraph.textContent = `Paragraph ${place + 1} of turn ${index + 1}.`;
      heights.set(paragraph, height);
      element.append(paragraph);
    });
    main.append(element);
  });
  const scenes = () => [...main.querySelectorAll("article")] as unknown as HTMLElement[];
  const every = () => [...main.querySelectorAll("p")];
  const heightOf = (element: Element) => [...element.querySelectorAll("p")].reduce((sum, paragraph) => sum + (heights.get(paragraph) ?? 0), 0);
  const layout = installLayout(window, (element) => {
    if (element.matches("p")) {
      const all = every();
      return { top: top + all.slice(0, all.indexOf(element as never)).reduce((sum, item) => sum + (heights.get(item) ?? 0), 0), height: heights.get(element) ?? 0 };
    }
    const all = scenes();
    const index = all.indexOf(element as HTMLElement);
    return index < 0 ? null : { top: top + all.slice(0, index).reduce((sum, item) => sum + heightOf(item), 0), height: heightOf(element) };
  }, { height: WINDOW, pageHeight: () => top + scenes().reduce((sum, item) => sum + heightOf(item), 0) + WINDOW });
  const onScroll = vi.fn();
  const viewport = createStoryViewport(window as unknown as Window, () => BAR, onScroll);
  return { document, heights, layout, onScroll, scenes, viewport, paragraphs: every };
}

describe("where the reader is on the page", () => {
  it("names the turn at the top of the window and how far through it the reader is", () => {
    const { layout, scenes, viewport } = page([[1000], [1750], [300]]);
    expect(viewport.position(scenes())).toEqual({ turnId: "turn-1", turnNumber: 1, offsetRatio: 0 });
    layout.scroll(1100 - BAR + 500);
    expect(viewport.position(scenes())).toEqual({ turnId: "turn-2", turnNumber: 2, offsetRatio: 0.5 });
    // A scene that fits into the window has no way through it.
    layout.scroll(2850 - LINE);
    expect(viewport.position(scenes())).toEqual({ turnId: "turn-3", turnNumber: 3, offsetRatio: 0 });
    expect(viewport.position([])).toBeNull();
  });

  it("goes back to a saved place, also after the text was drawn at another size", () => {
    const { heights, layout, scenes, viewport } = page([[1000], [1750]]);
    layout.scroll(1100 - BAR + 500);
    const { offsetRatio } = viewport.position(scenes())!;
    for (const paragraph of heights.keys()) heights.set(paragraph, heights.get(paragraph)! * 2);
    layout.scroll(0);
    viewport.restore(scenes()[1]!, offsetRatio);
    expect(viewport.position(scenes())!.turnNumber).toBe(2);
    expect(viewport.position(scenes())!.offsetRatio).toBeCloseTo(offsetRatio, 2);
  });

  it("puts the beginning of a turn below the bar, and only when it cannot be seen", () => {
    const { layout, scenes, viewport } = page([[1000], [1750]]);
    viewport.showStart(scenes()[1]!);
    expect(layout.y).toBe(1100 - LINE);
    const jumps = layout.jumps.length;
    viewport.reveal(scenes()[1]!);
    expect(layout.jumps).toHaveLength(jumps);
    viewport.reveal(scenes()[0]!);
    expect(layout.y).toBe(100 - LINE);
  });

  it("goes down to the end of a text, never up", () => {
    const { layout, scenes, viewport } = page([[1000], [1750]]);
    viewport.showEnd(scenes()[0]!);
    expect(layout.y).toBe(1100 + 24 - WINDOW);
    layout.scroll(1500);
    viewport.showEnd(scenes()[0]!);
    expect(layout.y).toBe(1500);
  });

  it("keeps the words at the top of the window while the text above changes its height", () => {
    const { heights, layout, paragraphs, scenes, viewport } = page([[400, 400, 400, 400], [1000]]);
    layout.scroll(100 + 800 - LINE + 100);
    const third = paragraphs()[2]!;
    const before = third.getBoundingClientRect().top;
    viewport.keepText(scenes, () => { heights.set(paragraphs()[0]!, 900); });
    expect(layout.y).toBe(100 + 1300 - LINE + 100);
    expect(third.getBoundingClientRect().top).toBe(before);
  });

  it("finds the same words after their elements were drawn again", () => {
    const { document, heights, layout, scenes, viewport } = page([[400, 400, 400]]);
    layout.scroll(100 + 400 - LINE + 200);
    viewport.keepText(scenes, () => {
      const scene = scenes()[0]!;
      const texts = [...scene.querySelectorAll("p")].map((paragraph) => paragraph.textContent);
      scene.replaceChildren(...texts.map((text) => {
        const paragraph = document.createElement("p");
        paragraph.className = "story-narration";
        paragraph.textContent = text;
        heights.set(paragraph as never, 600);
        return paragraph as unknown as HTMLElement;
      }));
    });
    expect(layout.y).toBe(100 + 600 - LINE + 300);
  });

  it("leaves the page alone while the text has not reached the top", () => {
    const { heights, layout, paragraphs, scenes, viewport } = page([[1000]], 400);
    viewport.keepText(scenes, () => { heights.set(paragraphs()[0]!, 2000); });
    expect(layout.jumps).toEqual([]);
  });

  it("puts one part where another one was", () => {
    const { layout, scenes, viewport } = page([[1000], [1000]]);
    layout.scroll(300);
    const [first, second] = scenes();
    viewport.keepTop(first!, () => undefined, () => second!);
    expect(layout.y).toBe(1300);
    viewport.keepTop(first!, () => undefined, () => null);
    expect(layout.y).toBe(1300);
    layout.scroll(0);
    expect(viewport.isReading(second!)).toBe(false);
    layout.scroll(1100 - LINE);
    expect(viewport.isReading(second!)).toBe(true);
  });

  it("tells the reader's scrolling from its own", () => {
    const { layout, onScroll, viewport } = page([[3000]]);
    viewport.scrollTo(500);
    layout.settle();
    layout.settle();
    expect(onScroll).not.toHaveBeenCalled();
    layout.scroll(620);
    expect(onScroll).toHaveBeenCalledOnce();
    // Coming back to the same place is the reader's doing as well.
    layout.scroll(500);
    expect(onScroll).toHaveBeenCalledTimes(2);
    // The page ends before the place it was asked to go to.
    viewport.scrollTo(99_999);
    layout.settle();
    expect(onScroll).toHaveBeenCalledTimes(2);
    viewport.dispose();
    layout.scroll(0);
    expect(onScroll).toHaveBeenCalledTimes(2);
  });

  it("does not take a page that became shorter for the reader's scrolling", () => {
    const { heights, layout, onScroll, paragraphs, viewport } = page([[1000, 400]]);
    viewport.scrollTo(1500);
    layout.settle();
    heights.set(paragraphs()[1]!, 100);
    layout.shorten();
    expect(layout.y).toBe(1200);
    expect(onScroll).not.toHaveBeenCalled();
    // From here on, going up is the reader's doing again.
    layout.scroll(1190);
    expect(onScroll).toHaveBeenCalledOnce();
  });
});

describe("the place that is kept on this device", () => {
  afterEach(() => { vi.useRealTimers(); });

  function setup(position: ReadingPosition | null = { turnId: "turn-3", turnNumber: 3, offsetRatio: 0.25 }) {
    vi.useFakeTimers();
    const stores = readerStores();
    const write = vi.spyOn(stores.readerPositions, "write");
    const at = { position };
    return { ...stores, at, write, controller: createReadingPositionController({ store: stores.readerPositions, capture: () => at.position }) };
  }

  it("is saved once the page stands still, and only when it is another one", async () => {
    const { at, controller, saved, write } = setup();
    await controller.open(scope);
    controller.changed();
    await vi.advanceTimersByTimeAsync(200);
    controller.changed();
    await vi.advanceTimersByTimeAsync(200);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);
    expect(saved.position).toEqual({ turnId: "turn-3", turnNumber: 3, offsetRatio: 0.25 });
    controller.changed();
    await vi.advanceTimersByTimeAsync(250);
    expect(write).toHaveBeenCalledOnce();
    at.position = null;
    controller.changed();
    await vi.advanceTimersByTimeAsync(250);
    expect(write).toHaveBeenCalledOnce();
  });

  it("is saved at once when another turn is opened", async () => {
    const { at, controller, saved, write } = setup();
    await controller.open(scope);
    controller.changed();
    at.position = { turnId: "turn-4", turnNumber: 4, offsetRatio: 0 };
    controller.opened();
    expect(saved.position).toEqual({ turnId: "turn-4", turnNumber: 4, offsetRatio: 0 });
    await vi.advanceTimersByTimeAsync(250);
    expect(write).toHaveBeenCalledOnce();
  });

  it("is saved at once when the page closes, if it changed", async () => {
    const { controller, write } = setup();
    await controller.open(scope);
    controller.flush();
    expect(write).not.toHaveBeenCalled();
    controller.changed();
    controller.dispose();
    expect(write).toHaveBeenCalledOnce();
    controller.changed();
    await vi.advanceTimersByTimeAsync(250);
    expect(write).toHaveBeenCalledOnce();
  });

  it("does not hold up the story when the store cannot be read", async () => {
    const { controller, readerPositions, write } = setup();
    vi.spyOn(readerPositions, "read").mockRejectedValueOnce(new Error("blocked")).mockReturnValueOnce(new Promise(() => undefined));
    await expect(controller.open(scope)).resolves.toBeNull();
    const opening = controller.open(scope);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(opening).resolves.toBeNull();
    await expect(controller.open(null)).resolves.toBeNull();
    controller.changed();
    await vi.advanceTimersByTimeAsync(250);
    expect(write).not.toHaveBeenCalled();
  });
});
