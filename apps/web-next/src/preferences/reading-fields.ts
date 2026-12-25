import { DEFAULT_READER_PREFERENCES, READER_PREFERENCE_LIMITS as LIMITS, type ReaderPreferences } from "@infinite-quest/contracts";
import { applyReadingSettings, READER_FONTS } from "../story/reading-settings.js";
import { createButton, createSampleChoices, createSlider, type SelectControl, type SliderField } from "../ui/controls.js";
import type { ReadingSettings } from "./reading-settings.js";
import "./reading-fields.css";

/** Average text is this much denser than its "0", which a ch is. Measured in both reader fonts. */
const LETTERS_PER_CH = 1.45;
const LETTERS = { min: 40, max: 150, step: 5 };
/** The last place of the slider stands for the whole window. */
const FULL_WIDTH = LETTERS.max + LETTERS.step;

const lettersOf = (widthCh: ReaderPreferences["widthCh"]): number => widthCh === "full" ? FULL_WIDTH
  : Math.min(LETTERS.max, Math.max(LETTERS.min, Math.round(widthCh * LETTERS_PER_CH / LETTERS.step) * LETTERS.step));
const widthOf = (letters: number): ReaderPreferences["widthCh"] => letters >= FULL_WIDTH ? "full" : Math.round(letters / LETTERS_PER_CH);
const timesTextSize = (value: number): string => `${value} × text size`;

const SAMPLE_TEXT = [
  "A thin bell sounds somewhere beyond the empty platform, then falls silent before its echo can find the roof.",
  "“You are early,” says a voice from the ticket window. “Or very, very late.”"
];

export interface ReadingFields {
  readonly element: HTMLElement;
  dispose(): void;
}

/** The reading settings with their status. `sample` adds a short text for places where no story is in view. */
export function mountReadingFields(document: Document, settings: ReadingSettings, options: Readonly<{ sample?: boolean }> = {}): ReadingFields {
  const element = document.createElement("div");
  element.className = "reading-fields";
  const now = settings.get();

  const slider = (key: string, label: string, limits: Readonly<{ min: number; max: number; step: number }>, value: (from: ReaderPreferences) => number,
    format: (value: number) => string, change: (value: number) => Partial<ReaderPreferences>): SliderField & { update(from: ReaderPreferences): void } => {
    const field = createSlider(document, label, { ...limits, value: value(now), format, onInput: (next) => settings.change(change(next)) });
    field.element.dataset.readingField = key;
    return { ...field, update: (from) => field.set(value(from)) };
  };
  const width = slider("width", "Column width", { ...LETTERS, max: FULL_WIDTH }, ({ widthCh }) => lettersOf(widthCh),
    (letters) => letters >= FULL_WIDTH ? "Full width" : `about ${letters} letters per line`, (letters) => ({ widthCh: widthOf(letters) }));
  const sliders = [
    width,
    slider("text-size", "Text size", { ...LIMITS.fontSizePx, step: 1 }, ({ fontSizePx }) => fontSizePx, (value) => `${value} px`, (fontSizePx) => ({ fontSizePx })),
    slider("line-spacing", "Line spacing", { ...LIMITS.lineHeight, step: 0.1 }, ({ lineHeight }) => lineHeight, timesTextSize, (lineHeight) => ({ lineHeight })),
    slider("paragraph-spacing", "Paragraph spacing", { ...LIMITS.paragraphSpacingEm, step: 0.25 }, ({ paragraphSpacingEm }) => paragraphSpacingEm,
      (value) => value === 0 ? "None" : timesTextSize(value), (paragraphSpacingEm) => ({ paragraphSpacingEm })),
    slider("picture-size", "Picture size", { ...LIMITS.pictureWidthPercent, step: 2 }, ({ pictureWidthPercent }) => pictureWidthPercent,
      (value) => `${value}% of the page`, (pictureWidthPercent) => ({ pictureWidthPercent }))
  ];

  const page = (theme: string): HTMLElement => {
    const sample = document.createElement("span");
    sample.className = "page-color-sample";
    // The app's own colors are already there.
    if (theme !== "dark") sample.dataset.readerTheme = theme;
    sample.textContent = "Aa";
    return sample;
  };
  const colors = createSampleChoices(document, "Page color", [["dark", "Same as the app"], ["light", "Light"], ["sepia", "Sepia"], ["black", "Black"]]
    .map(([value, label]) => ({ value: value!, label: label!, sample: page(value!) })), now.theme);
  colors.dataset.readingField = "page-color";
  const letter = (font: ReaderPreferences["fontFamily"]): HTMLElement => {
    const sample = document.createElement("span");
    sample.className = "font-sample";
    sample.style.fontFamily = READER_FONTS[font];
    sample.textContent = "Ag";
    return sample;
  };
  const fonts = createSampleChoices(document, "Font", [
    { value: "sans", label: "Sans serif", sample: letter("sans") }, { value: "serif", label: "Serif", sample: letter("serif") }
  ], now.fontFamily);
  fonts.dataset.readingField = "font";
  const choose = (group: SelectControl, change: (value: string) => Partial<ReaderPreferences>): void =>
    group.addEventListener("change", () => { if (group.value !== null) settings.change(change(group.value)); });
  choose(colors, (theme) => ({ theme: theme as ReaderPreferences["theme"] }));
  choose(fonts, (fontFamily) => ({ fontFamily: fontFamily as ReaderPreferences["fontFamily"] }));

  const sample = options.sample ? document.createElement("div") : null;
  if (sample) {
    sample.className = "reading-sample";
    sample.setAttribute("aria-hidden", "true");
    sample.append(...SAMPLE_TEXT.map((text) => Object.assign(document.createElement("p"), { textContent: text })));
    element.append(sample);
  }

  const foot = document.createElement("div");
  foot.className = "reading-fields-foot";
  const reset = createButton(document, "Back to standard", { onClick: () => settings.change(DEFAULT_READER_PREFERENCES) });
  reset.dataset.readingReset = "";
  const status = document.createElement("p");
  status.dataset.readingStatus = "";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const retry = createButton(document, "Retry", { onClick: () => settings.retry() });
  retry.dataset.readingRetry = "";
  foot.append(reset, status, retry);

  element.append(...sliders.map((field) => field.element), colors, fonts, foot);

  const update = (): void => {
    const preferences = settings.get(), state = settings.status(), known = settings.known();
    for (const field of sliders) { field.update(preferences); field.slider.disabled = !known; }
    if (colors.value !== preferences.theme) colors.value = preferences.theme;
    if (fonts.value !== preferences.fontFamily) fonts.value = preferences.fontFamily;
    for (const group of [colors, fonts]) group.disabled = !known;
    reset.disabled = !known;
    const text = state === "loading" ? "Loading your settings…" : state === "saving" ? "Saving…" : state === "saved" ? "Saved."
      : state === "failed" ? known ? "Your changes could not be saved." : "Your settings could not be loaded." : "";
    if (status.textContent !== text) status.textContent = text;
    status.dataset.state = state;
    retry.hidden = state !== "failed";
    if (sample) applyReadingSettings(sample, preferences);
  };
  update();
  const unsubscribe = settings.subscribe(update);
  return { element, dispose: unsubscribe };
}
