import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_READER_PREFERENCES, type ReaderPreferences } from "../../packages/contracts/src/index.js";
import { createDisplayPreferences } from "../../apps/web-next/src/preferences/display-preferences.js";
import { mountReadingFields } from "../../apps/web-next/src/preferences/reading-fields.js";
import { createReadingSettings } from "../../apps/web-next/src/preferences/reading-settings.js";
import { applyReadingSettings } from "../../apps/web-next/src/story/reading-settings.js";

const preferences = (changes: Partial<ReaderPreferences> = {}): ReaderPreferences => ({ ...DEFAULT_READER_PREFERENCES, ...changes });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup(saved: Partial<ReaderPreferences> | null = {}) {
  const display = createDisplayPreferences(null);
  const save = vi.fn(async (_preferences: ReaderPreferences): Promise<void> => undefined);
  const load = vi.fn(async (): Promise<void> => undefined);
  const settings = createReadingSettings({ display, load, save });
  if (saved) settings.request()(preferences(saved));
  return { display, save, load, settings, wait: () => vi.advanceTimersByTimeAsync(400) };
}

function fields(saved: Partial<ReaderPreferences> | null = {}) {
  const { document, window } = parseHTML("<body></body>");
  const context = setup(saved);
  const mounted = mountReadingFields(document as unknown as Document, context.settings, { sample: true });
  document.body.append(mounted.element);
  const field = (name: string) => mounted.element.querySelector<HTMLElement>(`[data-reading-field="${name}"]`)!;
  const slider = (name: string) => field(name).querySelector<HTMLElement & { value: number; disabled: boolean }>("wa-slider")!;
  const change = (control: HTMLElement & { value: unknown }, value: unknown, event: string) => {
    control.value = value;
    control.dispatchEvent(new window.Event(event, { bubbles: true }));
  };
  return {
    ...context, mounted, slider,
    words: (name: string) => field(name).querySelector(".slider-value")!.textContent,
    move: (name: string, value: number) => change(slider(name), value, "input"),
    choose: (name: string, value: string) => change(field(name) as HTMLElement & { value: unknown }, value, "change"),
    status: () => mounted.element.querySelector("[data-reading-status]")!.textContent
  };
}

it("sets the reader's width, size, spacing, font and colors, and says whether something changed", () => {
  const { document } = parseHTML("<body><main></main></body>");
  const element = document.querySelector("main")! as unknown as HTMLElement;
  expect(applyReadingSettings(element, preferences())).toBe(true);
  // "dark" means the colors of the app, whichever they are.
  expect(element.dataset.readerTheme).toBe("app");
  expect(applyReadingSettings(element, preferences())).toBe(false);

  expect(applyReadingSettings(element, preferences({
    widthCh: 45, theme: "black", fontFamily: "serif", fontSizePx: 23, lineHeight: 2.1, paragraphSpacingEm: 0.25, pictureWidthPercent: 44
  }))).toBe(true);
  expect(element.dataset.readerTheme).toBe("black");
  const style = (name: string) => element.style.getPropertyValue(`--story-${name}`);
  expect(["text-width", "font-size", "line-height", "paragraph-spacing", "picture-share"].map(style)).toEqual(["45ch", "23px", "2.1", "0.25em", "0.44"]);
  expect(style("font-family")).toContain("Georgia");
  applyReadingSettings(element, preferences({ widthCh: "full" }));
  expect(style("text-width")).toBe("100%");
});

it("shows every change at once and saves changes that follow each other together", async () => {
  const { settings, save, wait } = setup();
  settings.change({ fontSizePx: 19 });
  settings.change({ fontSizePx: 20 });
  settings.change({ lineHeight: 1.9 });
  expect(settings.get()).toMatchObject({ fontSizePx: 20, lineHeight: 1.9 });
  expect(save).not.toHaveBeenCalled();
  await wait();
  expect(save).toHaveBeenCalledExactlyOnceWith(preferences({ fontSizePx: 20, lineHeight: 1.9 }));
  expect([settings.status(), settings.get().fontSizePx]).toEqual(["saved", 20]);
});

it("sends a change that is made during a save after that save, so the last one counts", async () => {
  const { settings, save, wait } = setup();
  let finish = () => undefined as void;
  save.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  settings.change({ fontSizePx: 20 });
  await wait();
  settings.change({ fontSizePx: 24 });
  await wait();
  expect(save).toHaveBeenCalledTimes(1);
  settings.request()(preferences({ fontSizePx: 20 }));
  expect(settings.get().fontSizePx).toBe(24);
  finish();
  await wait();
  expect(save.mock.calls.map(([sent]) => sent.fontSizePx)).toEqual([20, 24]);
  expect(settings.status()).toBe("saved");
});

it("ignores an answer to a request that began before a save ended, and takes a later one", async () => {
  const { settings, save, wait } = setup();
  let finish = () => undefined as void;
  save.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  const before = settings.request();
  settings.change({ fontSizePx: 24 });
  await wait();
  const during = settings.request();
  finish();
  await wait();
  before(preferences({ fontSizePx: 18 }));
  during(preferences({ fontSizePx: 18 }));
  expect([settings.status(), settings.get().fontSizePx]).toEqual(["saved", 24]);

  settings.request()(preferences({ fontSizePx: 16 }));
  expect(settings.get().fontSizePx).toBe(16);
});

it("keeps a change that could not be saved, and saves it on Retry", async () => {
  const { settings, save, wait } = setup();
  save.mockRejectedValueOnce(new Error("offline"));
  settings.change({ theme: "black" });
  await wait();
  expect([settings.status(), settings.get().theme]).toEqual(["failed", "black"]);
  settings.retry();
  await wait();
  expect(save).toHaveBeenCalledTimes(2);
  expect(settings.status()).toBe("saved");
});

it("saves nothing before it knows what is saved, and can try again to read that", async () => {
  const { settings, save, load, wait } = setup(null);
  load.mockRejectedValueOnce(new Error("offline"));
  settings.load();
  settings.change({ fontSizePx: 28 });
  await wait();
  expect([settings.status(), settings.known(), save.mock.calls.length]).toEqual(["failed", false, 0]);
  settings.retry();
  settings.request()(preferences({ fontSizePx: 16 }));
  expect([load.mock.calls.length, settings.status(), settings.get().fontSizePx]).toEqual([2, "ready", 16]);
});

it("still saves the last change when the page goes away", async () => {
  const { settings, save } = setup();
  settings.change({ fontSizePx: 26 });
  settings.dispose();
  expect(save).toHaveBeenCalledExactlyOnceWith(preferences({ fontSizePx: 26 }));
});

it("uses the width that this device had until the reader chooses a new one", async () => {
  const { settings, display, save, wait } = setup({ widthCh: 60 });
  display.setStoryWidth("comfortable");
  expect(settings.get().widthCh).toBe(65);
  settings.change({ fontSizePx: 20 });
  await wait();
  // Another setting neither saves this device's width in the profile nor takes it away.
  expect([save.mock.calls[0]![0].widthCh, display.get().storyWidth]).toEqual([60, "comfortable"]);
  settings.change({ widthCh: 80 });
  expect([settings.get().widthCh, display.get().storyWidth]).toEqual([80, "auto"]);
});

it("keeps the reading area of the old interface in step with the full width", () => {
  const { settings } = setup({ widthCh: "full", areaWidth: "standard" });
  // That interface ends a standard page long before the window does.
  expect(settings.get().widthCh).toBe(84);
  settings.change({ widthCh: "full" });
  expect(settings.get()).toMatchObject({ widthCh: "full", areaWidth: "full" });
  settings.change({ widthCh: 90 });
  expect(settings.get()).toMatchObject({ widthCh: 90, areaWidth: "standard" });
});

it("counts the column width in letters and ends with the full width", () => {
  const { settings, words, move, slider } = fields();
  expect([slider("width").value, words("width")]).toEqual([105, "about 105 letters per line"]);
  move("width", 40);
  expect([settings.get().widthCh, words("width")]).toEqual([28, "about 40 letters per line"]);
  move("width", 155);
  expect([settings.get().widthCh, words("width")]).toEqual(["full", "Full width"]);
});

it.each([60, 72, 84, 28, 103])("leaves the slider where it is after a width of %s was saved", (widthCh) => {
  const { settings, slider, move } = fields({ widthCh });
  const { value } = slider("width");
  move("width", value);
  expect(slider("width").value).toBe(value);
  expect(Math.abs(Number(settings.get().widthCh) - widthCh)).toBeLessThanOrEqual(2);
});

it("changes every setting, says so, and goes back to the standard ones", async () => {
  const { settings, mounted, move, choose, words, status, wait } = fields();
  move("text-size", 22);
  move("line-spacing", 1.4);
  move("paragraph-spacing", 0);
  move("picture-size", 44);
  choose("page-color", "black");
  choose("font", "serif");
  expect(settings.get()).toEqual(preferences({ fontSizePx: 22, lineHeight: 1.4, paragraphSpacingEm: 0, pictureWidthPercent: 44, theme: "black", fontFamily: "serif" }));
  expect(["text-size", "line-spacing", "paragraph-spacing", "picture-size"].map(words)).toEqual(["22 px", "1.4 × text size", "None", "44% of the page"]);
  expect(mounted.element.querySelector<HTMLElement>(".reading-sample")!.dataset.readerTheme).toBe("black");
  expect(status()).toBe("Saving…");
  await wait();
  expect(status()).toBe("Saved.");
  mounted.element.querySelector<HTMLElement>("[data-reading-reset]")!.click();
  expect(settings.get()).toEqual(preferences());
  expect(words("text-size")).toBe("18 px");
});

it("holds the controls until the profile is there, and offers to try again", async () => {
  const { slider, status, settings, load, mounted, wait } = fields(null);
  const retry = mounted.element.querySelector<HTMLElement>("[data-reading-retry]")!;
  expect([slider("width").disabled, status(), retry.hidden]).toEqual([true, "Loading your settings…", true]);
  load.mockRejectedValueOnce(new Error("offline"));
  settings.load();
  await wait();
  expect([status(), retry.hidden]).toEqual(["Your settings could not be loaded.", false]);
  retry.click();
  settings.request()(preferences({ fontSizePx: 24 }));
  expect([slider("text-size").disabled, slider("text-size").value, status(), retry.hidden]).toEqual([false, 24, "", true]);
});
