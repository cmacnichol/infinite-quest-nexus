import { DEFAULT_READER_PREFERENCES, readerPreferencesSchema, type ReaderPreferences } from "@infinite-quest/contracts";

const choices = {
  areaWidth: ["Reading area", ["standard", "wide", "full"]],
  widthCh: ["Text column width", [60, 72, 84, "full"]],
  fontSizePx: ["Text size (pixels)", [16, 18, 20, 22]],
  lineHeight: ["Line spacing", [1.5, 1.7, 1.9]],
  theme: ["Reader theme", ["dark", "light", "sepia"]],
  fontFamily: ["Reader font", ["sans", "serif"]],
  paragraphSpacingEm: ["Paragraph spacing (em)", [0.5, 1, 1.5]]
} as const;
const keys = Object.keys(choices) as (keyof typeof choices)[];

/** Chooses `value`. Web-Next also saves values between these choices, and such a value gets a choice of its own, so that a save keeps it. */
export function chooseSavedValue(select: HTMLSelectElement, value: string | number) {
  const text = String(value);
  for (const option of Array.from(select.querySelectorAll("option[data-saved-value]"))) option.remove();
  if (!Array.from(select.querySelectorAll("option")).some(option => option.value === text)) {
    const option = select.ownerDocument.createElement("option");
    option.value = text;
    option.textContent = text[0]!.toUpperCase() + text.slice(1);
    option.setAttribute("data-saved-value", "");
    select.append(option);
  }
  select.value = text;
}

export function mountReaderPreferenceFields(document: Document) {
  const element = document.createElement("details");
  element.className = "reader-profile-fields";
  const summary = document.createElement("summary");
  summary.textContent = "Reading appearance";
  element.append(summary);
  const selects = new Map<keyof typeof choices, HTMLSelectElement>();
  let saved: ReaderPreferences = DEFAULT_READER_PREFERENCES;
  for (const key of keys) {
    const [name, values] = choices[key];
    const label = document.createElement("label");
    label.textContent = name;
    const select = document.createElement("select");
    select.dataset.readerPreference = key;
    select.setAttribute("aria-label", name);
    for (const value of values) {
      const option = document.createElement("option");
      option.value = String(value);
      option.textContent = typeof value === "string" ? value[0]!.toUpperCase() + value.slice(1) : String(value);
      select.append(option);
    }
    label.append(select); element.append(label); selects.set(key, select);
  }
  function set(value: ReaderPreferences = DEFAULT_READER_PREFERENCES) {
    saved = value;
    for (const [key, select] of selects) chooseSavedValue(select, value[key]);
  }
  set();
  return {element, set, get(): ReaderPreferences {
    const values = Object.fromEntries([...selects].map(([key, select]) => [key, [...choices[key][1]].find(entry => String(entry) === select.value) ?? saved[key]]));
    return readerPreferencesSchema.parse({ ...saved, ...values });
  }};
}
