import { DEFAULT_READER_PREFERENCES, type ReaderPreferences } from "@infinite-quest/contracts";
import type { DisplayPreferencesStore, StoryWidth } from "./display-preferences.js";

/** One change often follows another, such as while a slider is moved with the arrow keys. They are saved together. */
const SAVE_DELAY_MS = 400;

/** `loading` until the profile is there. `failed` means that it could not be read, or that a change is not saved. */
export type ReadingSettingsStatus = "loading" | "ready" | "saving" | "saved" | "failed";

/** The reading settings of the profile, for the story and for every place that can change them. */
export interface ReadingSettings {
  /** What the reader shows now, with changes that are not saved yet. */
  get(): ReaderPreferences;
  status(): ReadingSettingsStatus;
  /** False until the profile was read. A change before that would save defaults over what the user chose. */
  known(): boolean;
  /** Shows a change at once and saves it a moment later. */
  change(values: Partial<ReaderPreferences>): void;
  /** Reads the profile. */
  load(): void;
  /**
   * Call it when a request that brings the profile begins, and give the answer to its result. Changes that are not saved
   * yet stay. After a save since the request began, the answer can be older than what is saved, so it does not count.
   */
  request(): (saved: ReaderPreferences | undefined) => void;
  /** Tries again what failed. */
  retry(): void;
  /** Saves at once what still waits. */
  flush(): void;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

/** Widths that Web-Next used to keep for one device. They count until the user chooses a column width again. */
const DEVICE_WIDTHS: Readonly<Partial<Record<StoryWidth, ReaderPreferences["widthCh"]>>> = { comfortable: 65, wide: 100, full: "full" };
/** A standard Nexus page ends about here, also when its text may take the full width. */
const STANDARD_PAGE_CH = 84;

function shown(preferences: ReaderPreferences, device: StoryWidth): ReaderPreferences {
  const widthCh = DEVICE_WIDTHS[device]
    ?? (preferences.widthCh === "full" && preferences.areaWidth === "standard" ? STANDARD_PAGE_CH : preferences.widthCh);
  return { ...preferences, widthCh };
}

export function createReadingSettings(options: Readonly<{
  display: DisplayPreferencesStore;
  /** Reads the profile, which then arrives through `request`. */
  load(): Promise<unknown>;
  save(preferences: ReaderPreferences): Promise<unknown>;
}>): ReadingSettings {
  const listeners = new Set<() => void>();
  let saved: ReaderPreferences = DEFAULT_READER_PREFERENCES;
  let known = false;
  let edited: Partial<ReaderPreferences> = {};
  let status: ReadingSettingsStatus = "loading";
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Only one at a time, or an older change could arrive last. */
  let sending = false;
  /** Counts the beginning and the end of each save. */
  let saves = 0;
  let disposed = false;

  const publish = (next: ReadingSettingsStatus = status): void => {
    status = next;
    for (const listener of [...listeners]) listener();
  };

  const save = async (): Promise<void> => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (sending) return;
    sending = true;
    saves += 1;
    const sent = revision, preferences = { ...saved, ...edited };
    publish("saving");
    let done = true;
    try {
      await options.save(preferences);
      saved = preferences;
    } catch { done = false; }
    sending = false;
    saves += 1;
    if (sent === revision) {
      if (done) edited = {};
      publish(done ? "saved" : "failed");
    } else if (timer === null) void save();
  };

  const load = (): void => {
    if (disposed || known) return;
    publish("loading");
    options.load().catch(() => { if (!disposed && !known) publish("failed"); });
  };

  const unsubscribeDisplay = options.display.subscribe(() => publish());

  return {
    load,
    get: () => shown({ ...saved, ...edited }, options.display.get().storyWidth),
    status: () => status,
    known: () => known,
    change(values) {
      if (disposed || !known) return;
      revision += 1;
      const before = { ...saved, ...edited };
      edited = { ...edited, ...values };
      if (values.widthCh !== undefined) {
        // Nexus shows the full width only when its reading area is as wide as the window.
        if (values.widthCh === "full") edited.areaWidth = "full";
        else if (before.widthCh === "full") edited.areaWidth = "standard";
        if (options.display.get().storyWidth !== "auto") options.display.setStoryWidth("auto");
      }
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => { void save(); }, SAVE_DELAY_MS);
      publish("saving");
    },
    request() {
      const began = saves;
      return (next) => {
        if (disposed || began !== saves) return;
        saved = next ?? DEFAULT_READER_PREFERENCES;
        const first = !known;
        known = true;
        publish(first ? "ready" : status);
      };
    },
    retry() {
      if (disposed || status !== "failed") return;
      if (known) void save(); else load();
    },
    flush() { if (timer !== null) void save(); },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      if (timer !== null) void save();
      unsubscribeDisplay();
    }
  };
}
