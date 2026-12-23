import { parseHTML } from "linkedom";
import { expect, it } from "vitest";
import { DEFAULT_READER_PREFERENCES, type ReaderPreferences } from "../../packages/contracts/src/index.js";
import type { StoryWidth } from "../../apps/web-next/src/preferences/display-preferences.js";
import { applyReadingSettings, readingWidths } from "../../apps/web-next/src/story/reading-settings.js";

const preferences = (changes: Partial<ReaderPreferences> = {}): ReaderPreferences => ({ ...DEFAULT_READER_PREFERENCES, ...changes });
const usual = "profile" as StoryWidth;

it.each([
  ["the usual widths", usual, {}, false, { page: "1040px", text: "72ch" }],
  ["more room for pictures beside the text", usual, {}, true, { page: "1420px", text: "72ch" }],
  ["the full width that the profile asks for", usual, { areaWidth: "full", widthCh: "full" }, false, { page: "none", text: "100%" }],
  ["a wide page with long lines", usual, { areaWidth: "wide", widthCh: 84 }, true, { page: "1760px", text: "84ch" }],
  ["this device's comfortable width", "comfortable", { areaWidth: "full", widthCh: "full" }, false, { page: "800px", text: "65ch" }],
  ["this device's comfortable width with pictures", "comfortable", {}, true, { page: "1160px", text: "65ch" }],
  ["this device's wide width", "wide", {}, false, { page: "1440px", text: "100ch" }],
  ["this device's full width", "full", {}, false, { page: "none", text: "100%" }]
] as const)("uses %s", (_, device, changes, pictures, widths) => {
  expect(readingWidths(device, preferences(changes as Partial<ReaderPreferences>), pictures)).toEqual(widths);
});

it("sets the reader's size, spacing, font and colors, and says whether something changed", () => {
  const { document } = parseHTML("<body><main></main></body>");
  const element = document.querySelector("main")! as unknown as HTMLElement;
  expect(applyReadingSettings(element, usual, preferences(), false)).toBe(true);
  // "dark" means the colors of the app, whichever they are.
  expect(element.dataset.readerTheme).toBe("app");
  expect(applyReadingSettings(element, usual, preferences(), false)).toBe(false);

  expect(applyReadingSettings(element, usual, preferences({ theme: "sepia", fontFamily: "serif", fontSizePx: 22, lineHeight: 1.9, paragraphSpacingEm: 1.5 }), false)).toBe(true);
  expect(element.dataset.readerTheme).toBe("sepia");
  expect(element.style.getPropertyValue("--story-font-size")).toBe("22px");
  expect(element.style.getPropertyValue("--story-line-height")).toBe("1.9");
  expect(element.style.getPropertyValue("--story-paragraph-spacing")).toBe("1.5em");
  expect(element.style.getPropertyValue("--story-font-family")).toContain("Georgia");
});
