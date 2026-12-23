import { onTestFinished } from "vitest";

export type Box = Readonly<{ top: number; height: number }>;

export interface PageLayout {
  /** How far the page is scrolled. */
  readonly y: number;
  /** Every place that the code under test went to. */
  readonly jumps: readonly number[];
  /** Sends the scroll event that a browser sends after it moved the page. */
  settle(): void;
  /** Scrolls the page as the reader does. */
  scroll(top: number): void;
  /** Does what a browser does after the page became shorter: it goes back to the new end, if it stood below that. */
  shorten(): void;
}

/**
 * Linkedom draws nothing. This gives its elements a place on a page that scrolls: `place` returns where an element
 * stands from the top of the page, and is asked again each time, because the page changes.
 */
export function installLayout(window: object, place: (element: Element) => Box | null, options: Readonly<{ height: number; pageHeight?: () => number }>): PageLayout {
  const { HTMLElement, Event } = window as { HTMLElement: typeof globalThis.HTMLElement; Event: typeof globalThis.Event };
  const prototype = HTMLElement.prototype;
  let y = 0;
  const jumps: number[] = [];
  const clamp = (top: number) => Math.max(0, Math.min(top, (options.pageHeight?.() ?? Number.POSITIVE_INFINITY) - options.height));
  const values: Record<string, PropertyDescriptor> = {
    scrollY: { configurable: true, get: () => y },
    scrollX: { configurable: true, get: () => 0 },
    innerHeight: { configurable: true, get: () => options.height },
    scrollTo: { configurable: true, value: ({ top }: { top: number }) => { y = clamp(top); jumps.push(y); } }
  };
  // Elements answer 0 here in linkedom, as if nothing were drawn.
  const root = (window as { document: Document }).document.documentElement;
  Object.defineProperty(root, "scrollHeight", { configurable: true, get: () => options.pageHeight?.() ?? Number.POSITIVE_INFINITY });
  const rectangle = Object.getOwnPropertyDescriptor(prototype, "getBoundingClientRect");
  const saved = Object.keys(values).map((name) => [name, Object.getOwnPropertyDescriptor(window, name)] as const);
  onTestFinished(() => {
    if (rectangle) Object.defineProperty(prototype, "getBoundingClientRect", rectangle);
    else delete (prototype as Partial<Element>).getBoundingClientRect;
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(window, name, descriptor);
      else delete (window as Record<string, unknown>)[name];
    }
  });
  Object.defineProperties(window, values);
  Object.defineProperty(prototype, "getBoundingClientRect", {
    configurable: true,
    value: function (this: Element) {
      const { top, height } = place(this) ?? { top: y, height: 0 };
      return { x: 0, y: top - y, left: 0, right: 0, width: 0, top: top - y, height, bottom: top - y + height };
    }
  });
  const settle = () => { (window as unknown as EventTarget).dispatchEvent(new Event("scroll")); };
  return { get y() { return y; }, jumps, settle, scroll(top) { y = clamp(top); settle(); }, shorten() { y = clamp(y); settle(); } };
}
