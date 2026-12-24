/** Where the reader is: a turn, and how far through it. The Nexus reader saves the same numbers. */
export type ReadingPosition = Readonly<{ turnId: string; turnNumber: number; offsetRatio: number }>;

/** A little below the bar, so a scene that begins right under it counts as the one being read. */
const READING_LINE_OFFSET = 4;

const clamp = (value: number): number => Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
const letters = (element: Element): number => (element.textContent ?? "").replace(/\s+/gu, "").length;

export interface StoryViewport {
  /** Goes there at once. The scroll event that follows is not taken for the reader's own. */
  scrollTo(top: number): void;
  scrollBy(distance: number): void;
  /** Puts the top of `element` right below the bar. */
  showStart(element: HTMLElement): void;
  /** Shows the top of `element`, unless it can be read where it is. */
  reveal(element: HTMLElement): void;
  /** Goes down only as far as needed to show the end of `element`. */
  showEnd(element: HTMLElement): void;
  position(scenes: readonly HTMLElement[]): ReadingPosition | null;
  restore(scene: HTMLElement, offsetRatio: number): void;
  /** Runs `change` and then puts the text that was at the reading line back there. */
  keepText(scenes: () => readonly HTMLElement[], change: () => void): void;
  /** Runs `change` and then puts `after()` where `before` was. */
  keepTop(before: HTMLElement, change: () => void, after: () => HTMLElement | null): void;
  /** True once the top of `element` has passed the reading line. */
  isReading(element: HTMLElement): boolean;
  dispose(): void;
}

export function createStoryViewport(view: Window | null, inset: () => number, onReaderScroll: () => void): StoryViewport {
  let expected: number | null = null;
  const scrollY = (): number => {
    const value = view?.scrollY ?? view?.pageYOffset ?? 0;
    return Number.isFinite(value) ? value : 0;
  };
  const height = (): number => view?.innerHeight || 0;
  const line = (): number => inset() + READING_LINE_OFFSET;

  /** The page became shorter than where it stood, so the browser moved it up to its new end. */
  const wasCutShort = (from: number): boolean =>
    scrollY() < from && scrollY() + height() >= (view?.document.documentElement.scrollHeight ?? Number.POSITIVE_INFINITY) - 1;

  const onScroll = () => {
    if (expected !== null && (Math.abs(scrollY() - expected) <= 1 || wasCutShort(expected))) {
      expected = scrollY();
      return;
    }
    expected = null;
    onReaderScroll();
  };
  view?.addEventListener("scroll", onScroll, { passive: true });

  const scrollTo = (top: number): void => {
    if (typeof view?.scrollTo !== "function") return;
    const target = Math.max(0, top);
    if (Math.abs(target - scrollY()) >= 0.5) view.scrollTo({ top: target, left: view.scrollX, behavior: "instant" });
    // The page can be too short to go that far.
    expected = scrollY();
  };
  const scrollBy = (distance: number): void => scrollTo(scrollY() + distance);
  /** The scene at the reading line, or the first one when the line is above it. */
  const current = (scenes: readonly HTMLElement[]): HTMLElement | null => {
    let found: HTMLElement | null = scenes[0] ?? null;
    for (const scene of scenes) if (scene.getBoundingClientRect().top <= line()) found = scene;
    return found;
  };
  /** How far a scene can be scrolled while it fills the window. */
  const travel = (scene: DOMRect): number => scene.height - (height() - inset());

  /** The paragraph at the line, as its place in the text, because its element can be drawn again. */
  const textAtLine = (scenes: readonly HTMLElement[]) => {
    const scene = current(scenes);
    if (!scene) return null;
    let before = 0;
    for (const paragraph of scene.querySelectorAll<HTMLElement>(".story-narration")) {
      const box = paragraph.getBoundingClientRect();
      if (box.bottom > line()) {
        // Nothing has passed the line yet, so the page can simply stay where it is.
        if (before === 0 && box.top > line()) return null;
        return { turnId: scene.dataset.turnId, before, share: box.height > 0 ? (line() - box.top) / box.height : 0 };
      }
      before += letters(paragraph);
    }
    return null;
  };

  const showStart = (element: HTMLElement): void => scrollBy(element.getBoundingClientRect().top - inset() - READING_LINE_OFFSET);

  return {
    scrollTo,
    scrollBy,
    showStart,
    reveal(element) {
      const { top } = element.getBoundingClientRect();
      if (top < inset() || top > height() / 2) showStart(element);
    },
    showEnd: (element) => scrollBy(Math.max(0, element.getBoundingClientRect().bottom + 24 - height())),
    position(scenes) {
      const scene = current(scenes);
      const turnNumber = Number(scene?.dataset.turnNumber);
      if (!scene?.dataset.turnId || !Number.isSafeInteger(turnNumber) || turnNumber < 1) return null;
      const box = scene.getBoundingClientRect(), room = travel(box);
      return { turnId: scene.dataset.turnId, turnNumber, offsetRatio: room > 0 ? clamp((inset() - box.top) / room) : 0 };
    },
    restore(scene, offsetRatio) {
      // The bar may only begin to cover the page while it scrolls, so the second pass corrects the first.
      for (let pass = 0; pass < 2; pass += 1) {
        const box = scene.getBoundingClientRect();
        scrollBy(box.top - inset() - READING_LINE_OFFSET + clamp(offsetRatio) * Math.max(0, travel(box)));
      }
    },
    keepText(scenes, change) {
      const kept = textAtLine(scenes());
      change();
      if (!kept) return;
      const scene = scenes().find((item) => item.dataset.turnId === kept.turnId);
      let before = 0;
      for (const paragraph of scene?.querySelectorAll<HTMLElement>(".story-narration") ?? []) {
        const length = letters(paragraph);
        if (before + length > kept.before) {
          const box = paragraph.getBoundingClientRect();
          scrollBy(box.top + kept.share * box.height - line());
          return;
        }
        before += length;
      }
    },
    keepTop(before, change, after) {
      const top = before.getBoundingClientRect().top;
      change();
      const target = after();
      if (target) scrollBy(target.getBoundingClientRect().top - top);
    },
    isReading: (element) => element.getBoundingClientRect().top <= line(),
    dispose: () => view?.removeEventListener("scroll", onScroll)
  };
}
