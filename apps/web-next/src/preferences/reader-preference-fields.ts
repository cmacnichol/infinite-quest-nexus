import { DEFAULT_READER_PREFERENCES, readerPreferencesSchema, type ReaderPreferences } from "@infinite-quest/contracts";
import { createSelect, type SelectControl } from "../ui/controls.js";

const CHOICES = {
  areaWidth: ["Reading area", ["standard", "wide", "full"]],
  widthCh: ["Text column width", [60, 72, 84, "full"]],
  fontSizePx: ["Text size (pixels)", [16, 18, 20, 22]],
  lineHeight: ["Line spacing", [1.5, 1.7, 1.9]],
  theme: ["Reader theme", ["dark", "light", "sepia"]],
  fontFamily: ["Reader font", ["sans", "serif"]],
  paragraphSpacingEm: ["Paragraph spacing (em)", [0.5, 1, 1.5]]
} as const;
/** The app is dark by default, so the reader's "dark" follows the app's own theme. */
const LABELS: Readonly<Record<string, string>> = { dark: "Same as the app" };
const KEYS = Object.keys(CHOICES) as (keyof ReaderPreferences)[];

export interface ReaderPreferenceFields {
  readonly element: HTMLElement;
  set(value?: ReaderPreferences): void;
  get(): ReaderPreferences;
  setDisabled(disabled: boolean): void;
}

export function mountReaderPreferenceFields(document: Document): ReaderPreferenceFields {
  const element = document.createElement("details");
  element.className = "reader-profile-fields";
  const summary = document.createElement("summary");
  summary.textContent = "Reading appearance";
  element.append(summary);
  const selects = new Map<keyof ReaderPreferences, SelectControl>();
  for (const key of KEYS) {
    const [name, values] = CHOICES[key];
    const select = createSelect(document, name, values.map((value) => ({
      value: String(value),
      label: LABELS[value] ?? (typeof value === "string" ? value[0]!.toUpperCase() + value.slice(1) : String(value))
    })), String(DEFAULT_READER_PREFERENCES[key]));
    select.dataset.readerPreference = key;
    element.append(select);
    selects.set(key, select);
  }
  return {
    element,
    set(value = DEFAULT_READER_PREFERENCES) {
      for (const [key, select] of selects) select.value = String(value[key]);
    },
    get() {
      return readerPreferencesSchema.parse(Object.fromEntries([...selects].map(([key, select]) =>
        [key, [...CHOICES[key][1]].find((entry) => String(entry) === select.value) ?? DEFAULT_READER_PREFERENCES[key]])));
    },
    setDisabled(disabled) {
      for (const select of selects.values()) select.disabled = disabled;
    }
  };
}
