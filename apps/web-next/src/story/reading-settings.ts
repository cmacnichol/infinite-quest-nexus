import type { ReaderPreferences } from "@infinite-quest/contracts";

export const READER_FONTS = {
  sans: '"Geologica", ui-sans-serif, system-ui, sans-serif',
  serif: 'Georgia, "Times New Roman", serif'
} as const;

/** Sets the variables that the reader's styles use. Returns whether anything changed. */
export function applyReadingSettings(element: HTMLElement, preferences: ReaderPreferences): boolean {
  const values = {
    "--story-text-width": preferences.widthCh === "full" ? "100%" : `${preferences.widthCh}ch`,
    "--story-picture-share": String(preferences.pictureWidthPercent / 100),
    "--story-font-size": `${preferences.fontSizePx}px`,
    "--story-line-height": String(preferences.lineHeight),
    "--story-paragraph-spacing": `${preferences.paragraphSpacingEm}em`,
    "--story-font-family": READER_FONTS[preferences.fontFamily]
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
