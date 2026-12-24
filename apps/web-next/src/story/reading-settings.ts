import type { ReaderPreferences } from "@infinite-quest/contracts";
import type { StoryWidth } from "../preferences/display-preferences.js";

/** `page` limits the whole story, pictures included. `text` limits its lines. */
export type ReadingWidths = Readonly<{ page: string; text: string }>;

const PAGE_WIDTHS = { standard: "1040px", wide: "1760px", full: "none" } as const;
/** Pictures stand beside the text, so the narrow page has to be wider with them. */
const STANDARD_PAGE_WITH_PICTURES = "1420px";

/** The profile's reading settings, unless this device has a story width of its own. */
export function readingWidths(device: StoryWidth, preferences: ReaderPreferences, pictures: boolean): ReadingWidths {
  if (device === "full") return { page: "none", text: "100%" };
  if (device === "wide") return { page: "1440px", text: "100ch" };
  if (device === "comfortable") return { page: pictures ? "1160px" : "800px", text: "65ch" };
  return {
    page: preferences.areaWidth === "standard" && pictures ? STANDARD_PAGE_WITH_PICTURES : PAGE_WIDTHS[preferences.areaWidth],
    text: preferences.widthCh === "full" ? "100%" : `${preferences.widthCh}ch`
  };
}

const FONTS = {
  sans: '"Geologica", ui-sans-serif, system-ui, sans-serif',
  serif: 'Georgia, "Times New Roman", serif'
} as const;

/** Sets the variables that the reader's styles use. Returns whether anything changed. */
export function applyReadingSettings(element: HTMLElement, device: StoryWidth, preferences: ReaderPreferences, pictures: boolean): boolean {
  const widths = readingWidths(device, preferences, pictures);
  const values = {
    "--story-page-width": widths.page,
    "--story-text-width": widths.text,
    "--story-font-size": `${preferences.fontSizePx}px`,
    "--story-line-height": String(preferences.lineHeight),
    "--story-paragraph-spacing": `${preferences.paragraphSpacingEm}em`,
    "--story-font-family": FONTS[preferences.fontFamily]
  };
  // "dark" is the default everywhere, so it means the colors of the app.
  const theme = preferences.theme === "dark" ? "app" : preferences.theme;
  const signature = JSON.stringify([values, theme]);
  if (element.dataset.readingSettings === signature) return false;
  element.dataset.readingSettings = signature;
  element.dataset.readerTheme = theme;
  for (const [name, value] of Object.entries(values)) element.style.setProperty(name, value);
  return true;
}
