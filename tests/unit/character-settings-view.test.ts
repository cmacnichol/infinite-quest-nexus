import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import type { CharacterMatchingSetting, CharacterTrackingSetting } from "../../packages/contracts/src/index.js";
import { mountCharacterSettings } from "../../apps/web/src/character-editor/character-settings-view.js";

type Current = { characterTracking: CharacterTrackingSetting | null; characterMatching: CharacterMatchingSetting | null; autoFleshOutNewCharacters?: boolean; autoPhotoNewCharacters?: boolean; characterTrackingProviderChoice?: string; auxiliaryModelChoice?: string };
type Provider = { id: string; name: string; providerRole?: string; providerType: string; enabled?: boolean };
const deferred = <T = void>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const statusOf = ({ characterTracking, characterMatching }: Current, extra: { tracking?: object; matching?: object; editing?: boolean } = {}) => ({
  capabilities: { editing: extra.editing ?? true },
  characterTracking: { setting: characterTracking, effective: characterTracking ?? "track_and_use", limitedBy: null, ...extra.tracking },
  characterMatching: { setting: characterMatching, effective: characterMatching ?? "confident_v3", limitedBy: null, ...extra.matching }
});

/** The section over a server that stores what `save` sends; `current` stands for the host's cached campaign. */
async function mounted(options: { current?: Partial<Current>; providers?: Provider[]; trackingDefault?: object; rules?: string[]; status?: () => Promise<unknown>; save?: (patch: Partial<Current>) => Promise<void>; api?: object; live?: () => boolean; refresh?: boolean } = {}) {
  const { document, window } = parseHTML("<html><body><section id='host'></section></body></html>");
  const focused: Element[] = []; window.HTMLElement.prototype.focus = function () { focused.push(this); };
  const host = document.querySelector<HTMLElement>("#host")!, current: Current = { characterTracking: null, characterMatching: null, ...options.current }, stored = { ...current }, rules = [...options.rules ?? []];
  const save = vi.fn(async (patch: Partial<Current>) => { await options.save?.(patch); Object.assign(stored, patch); Object.assign(current, patch); });
  const workspaceStatus = vi.fn(options.status ?? (async () => statusOf(stored)));
  const nonCharacterRules = { list: vi.fn(async () => ({ rules: [...rules] })), add: vi.fn(), remove: vi.fn(async (_campaign: string, phrase: string) => { rules.splice(rules.indexOf(phrase), 1); return { rules: [...rules] }; }), ...options.api };
  const trackingDefault = { get: vi.fn(async () => ({ auxiliary: null, problem: null })), check: vi.fn(), ...options.trackingDefault };
  const view = mountCharacterSettings(host, { campaignId: "campaign", current: current as never, api: { workspaceStatus, nonCharacterRules, trackingDefault } as never, save, isCurrent: options.live ?? (() => true),
    ...(options.providers ? { providers: () => options.providers! } : {}) });
  if (options.refresh !== false) { void view.refresh(); await settle(); }
  const provider = () => host.querySelector<HTMLSelectElement>('select[data-setting="tracking-provider"]');
  const pickProvider = (value: string) => { [...provider()!.querySelectorAll("option")].find(option => option.value === value)!.selected = true; provider()!.dispatchEvent(new window.Event("change")); };
  const providerShown = () => [...provider()!.querySelectorAll("option")].find(option => option.selected)?.textContent;
  const select = () => host.querySelector("select")!, radio = (value: string) => host.querySelector<HTMLInputElement>(`input[value="${value}"]`)!;
  const track = (value: string) => { [...select().querySelectorAll("option")].find(option => option.value === value)!.selected = true; select().dispatchEvent(new window.Event("change")); };
  const match = (value: string) => { for (const input of host.querySelectorAll<HTMLInputElement>("input[type=radio]")) input.checked = input.value === value; radio(value).dispatchEvent(new window.Event("change")); };
  const tracking = () => [...select().querySelectorAll("option")].find(option => option.selected)?.textContent;
  const matching = () => [...host.querySelectorAll<HTMLInputElement>("input[type=radio]")].filter(input => input.checked).map(input => input.value);
  const phrases = () => [...host.querySelectorAll("li > span")].map(item => item.textContent);
  const buttons = (text: string) => [...host.querySelectorAll("button")].filter(item => item.textContent === text);
  const result = (name: "tracking" | "matching" | "rules") => host.querySelector(`[data-result="${name}"][role="status"]`)!.textContent;
  return { trackingDefault, provider, pickProvider, providerShown, document, host, view, current, stored, rules, save, workspaceStatus, nonCharacterRules, focused, select, radio, track, match, tracking, matching, phrases, buttons, result };
}

describe("Tracking provider", () => {
  const providers: Provider[] = [
    { id: "b", name: "Local model", providerRole: "text", providerType: "openai_compatible", enabled: true },
    { id: "a", name: "Hosted", providerRole: "text", providerType: "openrouter", enabled: true },
    { id: "e", name: "Off", providerRole: "text", providerType: "openrouter", enabled: false }];
  const line = (host: HTMLElement) => host.querySelector('[data-result="tracking-provider"][role="status"]')!.textContent;

  it("comes after the tracking level, lists the default and the story provider first and shows the saved one", async () => {
    const view = await mounted({ current: { characterTrackingProviderChoice: "b" }, providers });
    expect([...view.provider()!.querySelectorAll("option")].map(option => option.textContent)).toEqual(["Default: story model", "Story provider", "Hosted", "Local model"]);
    expect(view.providerShown()).toBe("Local model");
    expect(view.provider()!.closest("label")!.textContent).toContain("Tracking provider");
    expect(view.host.textContent).toContain("Tracks characters in new turns and in scans of earlier turns.");
    const selects = [...view.host.querySelectorAll("select")], fieldset = view.host.querySelector("fieldset")!;
    expect(selects.indexOf(view.provider()!)).toBe(1);
    const order = [...view.host.children];
    expect(order.findIndex(child => child.contains(view.provider()!))).toBe(order.indexOf(fieldset) - 1);
    // The first select is still the tracking level.
    expect(view.select()).not.toBe(view.provider());
  });
  it("saves the chosen provider at once", async () => {
    const view = await mounted({ current: { characterTrackingProviderChoice: "story" }, providers });
    expect(view.providerShown()).toBe("Story provider");
    view.pickProvider("b"); expect(line(view.host)).toBe("Saving…");
    await settle(); await settle();
    expect(view.save).toHaveBeenCalledWith({ characterTrackingProviderChoice: "b" });
    expect(view.providerShown()).toBe("Local model");
    expect(line(view.host)).toBe("Tracking provider saved. It applies to turns from now on.");
  });
  it("goes back to Story provider or the default", async () => {
    const view = await mounted({ current: { characterTrackingProviderChoice: "b" }, providers });
    view.pickProvider("story"); await settle(); await settle();
    expect(view.save).toHaveBeenCalledWith({ characterTrackingProviderChoice: "story" });
    expect(view.providerShown()).toBe("Story provider");
    view.pickProvider("default"); await settle(); await settle();
    expect(view.save).toHaveBeenLastCalledWith({ characterTrackingProviderChoice: "default" });
    expect(view.providerShown()).toBe("Default: story model");
  });
  describe("the default", () => {
    const auxiliary = { providerProfileId: "h", name: "House auxiliary", model: "small-model" }, current = { characterTrackingProviderChoice: "default" };
    const note = (host: HTMLElement) => host.querySelector("#character-settings-provider-default")!.textContent;
    const check = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-action="check-tracking-default"]')!;
    it("names the Auxiliary model that tracks, and offers no check", async () => {
      const view = await mounted({ current, providers, trackingDefault: { get: async () => ({ auxiliary, problem: null }) } });
      expect(view.providerShown()).toBe("Default: House auxiliary");
      expect(note(view.host)).toBe("Default now uses small-model. When it cannot read a turn, the story model reads that turn.");
      expect(check(view.host).hidden).toBe(true);
    });
    it("says why that model cannot track, checks it again when asked, and says when it passed", async () => {
      const answer = deferred<object>(), view = await mounted({ current, providers, trackingDefault: { get: vi.fn(async () => ({ auxiliary, problem: "invalid_answer" })), check: vi.fn(() => answer.promise) } });
      expect(view.providerShown()).toBe("Default: story model");
      expect(note(view.host)).toContain("instead of House auxiliary. The model did not copy a short test text correctly.");
      expect([check(view.host).textContent, check(view.host).hidden, check(view.host).disabled]).toEqual(["Check again", false, false]);
      check(view.host).click();
      expect(check(view.host).disabled).toBe(true); expect(line(view.host)).toBe("Checking… This can take a minute.");
      // Opening the section again does not overtake the running check.
      await view.view.refresh(); expect(view.trackingDefault.get).toHaveBeenCalledTimes(1);
      answer.resolve({ auxiliary, problem: null }); await settle();
      expect(view.trackingDefault.check).toHaveBeenCalledExactlyOnceWith("campaign");
      expect(line(view.host)).toBe("The model can track characters."); expect(check(view.host).hidden).toBe(true);
      expect(view.providerShown()).toBe("Default: House auxiliary"); expect(view.focused.at(-1)).toBe(view.provider());
    });
    it("keeps the reason that is known when the check itself fails", async () => {
      const view = await mounted({ current, providers, trackingDefault: { get: async () => ({ auxiliary, problem: "check_running" }), check: async () => { throw new Error("The server is away."); } } });
      expect(check(view.host).textContent).toBe("Check now");
      check(view.host).click(); await settle();
      expect(line(view.host)).toBe("The model was not checked: The server is away.");
      expect(note(view.host)).toBe("Default now uses the story model, until Nexus has checked House auxiliary."); expect(check(view.host).disabled).toBe(false);
    });
    it("stays usable when the server cannot say what the default is", async () => {
      const view = await mounted({ current, providers, trackingDefault: { get: async () => { throw new Error("Gone."); } } });
      expect(view.providerShown()).toBe("Default"); expect(note(view.host)).toBe("Nexus could not read which model the default is now.");
      view.pickProvider("b"); await settle(); await settle();
      expect(view.save).toHaveBeenCalledWith({ characterTrackingProviderChoice: "b" });
    });
    it("asks nothing for a campaign that does not carry the setting", async () => {
      expect((await mounted({ providers })).trackingDefault.get).not.toHaveBeenCalled();
    });
  });
  it("is not drawn without a provider list, or for a campaign that does not carry the setting", async () => {
    expect((await mounted({ current: { characterTrackingProviderChoice: "story" } })).provider()).toBeNull();
    const older = await mounted({ providers });
    expect(older.provider()).toBeNull(); expect(older.host.textContent).not.toContain("Tracking provider");
  });
  it("stays enabled while editing is off", async () => {
    const view = await mounted({ current: { characterTrackingProviderChoice: "story" }, providers,
      status: async () => statusOf({ characterTracking: null, characterMatching: null }, { editing: false, tracking: { limitedBy: "editing_disabled" } }) });
    expect(view.select().disabled).toBe(true); expect(view.provider()!.disabled).toBe(false);
  });
  it("shows the saved provider again with the error when a save is refused", async () => {
    const view = await mounted({ current: { characterTrackingProviderChoice: "a" }, providers, save: async () => { throw new Error("That provider cannot be used."); } });
    view.pickProvider("b"); await settle(); await settle();
    expect(view.providerShown()).toBe("Hosted");
    expect(line(view.host)).toBe("Tracking provider was not saved: That provider cannot be used.");
  });
  it("keeps a saved provider that cannot track now in the list, with a warning", async () => {
    const view = await mounted({ current: { characterTrackingProviderChoice: "e" }, providers });
    expect(view.providerShown()).toBe("Off (unavailable)");
    expect([...view.provider()!.querySelectorAll("option")].find(option => option.selected)!.disabled).toBe(true);
    expect(view.host.textContent).toContain("This provider cannot track characters now.");
    view.pickProvider("a"); await settle(); await settle();
    expect(view.host.textContent).not.toContain("This provider cannot track characters now.");
  });
  it("refresh shows a provider that was changed elsewhere and a provider list that arrived later", async () => {
    const list: Provider[] = [];
    const view = await mounted({ current: { characterTrackingProviderChoice: "story" }, providers: list });
    expect([...view.provider()!.querySelectorAll("option")].map(option => option.textContent)).toEqual(["Default: story model", "Story provider"]);
    list.push(...providers); view.current.characterTrackingProviderChoice = "a";
    await view.view.refresh();
    expect(view.providerShown()).toBe("Hosted");
  });
});

describe("Character tracking and matching settings", () => {
  it("shows and saves Auto flesh out for new characters, with the calls made so far", async () => {
    const view = await mounted({ status: async () => ({ ...statusOf(view?.stored ?? { characterTracking: null, characterMatching: null }), newCharacters: { autoFleshOut: view?.stored.autoFleshOutNewCharacters ?? false, autoPhoto: false }, automaticCalls: { fleshOut: 3, photo: 0 } }), refresh: false });
    const box = () => view.host.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(box().closest("div")!.hidden).toBe(true);
    await view.view.refresh();
    expect(box().closest("div")!.hidden).toBe(false); expect(box().checked).toBe(false);
    expect(box().closest("div")!.textContent).toContain("Makes one provider call for each new character. You review the result."); expect(view.host.textContent).toContain("Automatic calls in this campaign: 3 Flesh out, 0 photos.");
    box().checked = true; box().dispatchEvent(new (view.document.defaultView as never as { Event: typeof Event }).Event("change")); await settle(); await settle();
    expect(view.save).toHaveBeenCalledWith({ autoFleshOutNewCharacters: true }); expect(box().checked).toBe(true);
    expect(view.host.querySelector('[data-result="auto-flesh-out"]')!.textContent).toBe("Auto flesh out for new characters saved. It applies to characters added from now on.");
  });

  it("shows and saves Auto photo for new characters, and hides it on a server without it", async () => {
    let supported = true;
    const view = await mounted({ status: async () => ({ ...statusOf(view?.stored ?? { characterTracking: null, characterMatching: null }), newCharacters: { autoFleshOut: false, ...(supported ? { autoPhoto: view?.stored.autoPhotoNewCharacters ?? false } : {}) } }), refresh: false });
    await view.view.refresh(); const box = view.host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[1]!;
    expect(box.closest("label")!.textContent).toBe("Auto photo for new characters"); expect(box.closest("div")!.textContent).toContain("Makes a portrait for each new character.");
    box.checked = true; box.dispatchEvent(new (view.document.defaultView as never as { Event: typeof Event }).Event("change")); await settle(); await settle();
    expect(view.save).toHaveBeenCalledWith({ autoPhotoNewCharacters: true });
    expect(view.host.querySelector('[data-result="auto-photo"]')!.textContent).toBe("Auto photo for new characters saved. It applies to characters added from now on.");
    supported = false; await view.view.refresh(); expect(box.closest("div")!.hidden).toBe(true);
  });

  it("shows the tracking select, the matching options and the rules", async () => {
    const view = await mounted({ current: { characterTracking: "track", characterMatching: "strict" }, rules: ["the crowd", "Guards"] });
    expect(view.host.querySelector("h3")?.textContent).toBe("Character tracking and matching");
    expect(view.host.getAttribute("aria-labelledby")).toBe(view.host.querySelector("h3")!.id);
    expect(view.select().closest("label")?.querySelector("span")?.textContent).toBe("Character tracking");
    expect([...view.select().querySelectorAll("option")].map(option => option.textContent)).toEqual(["Off", "Track characters", "Track and use in story"]);
    expect(view.tracking()).toBe("Track characters"); expect(view.matching()).toEqual(["strict"]);
    expect([...view.host.querySelectorAll("fieldset label")].map(label => label.textContent)).toEqual(["Automatic when confident", "Always ask"]);
    for (const text of ["Clear matches are made for you and can be undone. Unclear names still wait for your answer.", "Every new name waits for your answer.",
      "Applies to turns from now on. Items already waiting stay in Needs attention.", "Character tracking: Track characters.", "Character matching: Always ask.",
      "These exact phrases are never suggested as new characters. Longer phrases and known names are not affected."]) expect(view.host.textContent).toContain(text);
    expect(view.host.querySelector("h4")?.textContent).toBe("Not characters");
    expect(view.phrases()).toEqual(["the crowd", "Guards"]); expect(view.buttons("Remove")).toHaveLength(2);
    expect(view.buttons("Remove")[0]!.getAttribute("aria-label")).toBe("Remove “the crowd”");
    // Rules come from review: there is nothing to type here, and no form.
    expect(view.host.querySelector("form, textarea, input:not([type=checkbox]):not([type=radio])")).toBeNull();
    expect(view.focused).toEqual([]);
  });

  it("shows Installation default until a level is chosen, and phrases as text", async () => {
    const view = await mounted({ rules: ["<b>x</b>"] });
    expect(view.tracking()).toBe("Installation default"); expect(view.matching()).toEqual(["confident_v3"]);
    expect(view.phrases()).toEqual(["<b>x</b>"]); expect(view.host.querySelector("b")).toBeNull();
  });

  it("says when there are no rules", async () => {
    const view = await mounted();
    expect(view.host.textContent).toContain("No phrases yet. Answer “Not a character” in Needs attention to add one.");
  });

  it("removes a rule, says so and moves focus to the next one, then to the heading", async () => {
    const view = await mounted({ rules: ["the crowd", "Guards"] });
    view.buttons("Remove")[0]!.click(); await settle();
    expect(view.nonCharacterRules.remove).toHaveBeenCalledWith("campaign", "the crowd");
    expect(view.phrases()).toEqual(["Guards"]); expect(view.result("rules")).toBe("“the crowd” can be suggested again.");
    expect(view.focused.at(-1)).toBe(view.buttons("Remove")[0]);
    view.buttons("Remove")[0]!.click(); await settle();
    expect(view.phrases()).toEqual([]); expect(view.focused.at(-1)).toBe(view.host.querySelector("h4"));
  });

  it("reads the rules again after a failed removal, before another one can be sent", async () => {
    const view = await mounted({ rules: ["the crowd", "Guards"], api: { remove: vi.fn(async () => { throw new Error("Offline."); }) } });
    const read = deferred<{ rules: string[] }>(); view.nonCharacterRules.list.mockImplementationOnce(() => read.promise);
    view.buttons("Remove")[0]!.click(); await settle();
    expect(view.buttons("Remove").every(item => item.disabled)).toBe(true);
    read.resolve({ rules: ["the crowd", "Harbour"] }); await settle();
    expect(view.phrases()).toEqual(["the crowd", "Harbour"]); expect(view.buttons("Remove").some(item => item.disabled)).toBe(false);
    expect(view.result("rules")).toBe("“the crowd” was not removed: Offline.");
    expect(view.focused.at(-1)).toBe(view.buttons("Remove")[0]);
    // The request had reached the server: the phrase is gone from the next read.
    view.nonCharacterRules.list.mockImplementationOnce(async () => ({ rules: ["Harbour"] }));
    view.buttons("Remove")[0]!.click(); await settle();
    expect(view.phrases()).toEqual(["Harbour"]); expect(view.result("rules")).toBe("“the crowd” can be suggested again.");
  });

  it("saves a choice at once and shows its new status", async () => {
    const view = await mounted();
    view.track("off"); await settle();
    expect(view.save.mock.calls).toEqual([[{ characterTracking: "off" }]]);
    expect([...view.select().querySelectorAll("option")].map(option => option.textContent)).toEqual(["Off", "Track characters", "Track and use in story"]);
    expect(view.host.textContent).toContain("Character tracking: Off."); expect(view.result("tracking")).toBe("Character tracking saved. It applies to turns from now on.");
    view.match("strict"); await settle();
    expect(view.save.mock.calls[1]).toEqual([{ characterMatching: "strict" }]);
    expect(view.matching()).toEqual(["strict"]); expect(view.result("matching")).toBe("Character matching saved. It applies to turns from now on.");
  });

  it("shows the saved value again with the error when a save fails", async () => {
    const view = await mounted({ current: { characterMatching: "strict" }, save: async () => { throw new Error("Refused."); } });
    view.track("off"); await settle();
    expect(view.tracking()).toBe("Installation default"); expect(view.result("tracking")).toBe("Character tracking was not saved: Refused.");
    view.match("confident_v3"); await settle();
    expect(view.matching()).toEqual(["strict"]); expect(view.result("matching")).toBe("Character matching was not saved: Refused.");
    expect(view.select().disabled).toBe(false);
  });

  it("shows what the server kept when a failed save had reached it", async () => {
    let stored: Current = { characterTracking: "track", characterMatching: "strict" };
    const view = await mounted({ current: stored, status: async () => statusOf(stored), save: async patch => { stored = { ...stored, ...patch }; throw new Error("Timed out."); } });
    view.track("off"); await settle();
    expect(view.tracking()).toBe("Off"); expect(view.result("tracking")).toBe("Character tracking saved. It applies to turns from now on.");
  });

  it("saves two quick changes in order and shows the last one", async () => {
    const first = deferred(); let saves = 0;
    const view = await mounted({ save: async () => { if (++saves === 1) await first.promise; } });
    view.match("strict"); view.match("confident_v3"); await settle();
    expect(view.save.mock.calls).toEqual([[{ characterMatching: "strict" }]]); expect(view.matching()).toEqual(["confident_v3"]);
    first.resolve(); await settle();
    expect(view.save.mock.calls).toEqual([[{ characterMatching: "strict" }], [{ characterMatching: "confident_v3" }]]);
    expect(view.matching()).toEqual(["confident_v3"]); expect(view.stored.characterMatching).toBe("confident_v3");
  });

  it("goes back to the first of two quick changes when only the second fails", async () => {
    let saves = 0;
    const view = await mounted({ save: async () => { if (++saves === 2) throw new Error("Refused."); } });
    view.track("off"); view.track("track"); await settle();
    expect(view.tracking()).toBe("Off"); expect(view.result("tracking")).toBe("Character tracking was not saved: Refused.");
  });

  it("drops a status read that a newer choice has overtaken", async () => {
    const late = deferred<unknown>(), saving = deferred();
    const view = await mounted({ save: () => saving.promise });
    view.workspaceStatus.mockImplementationOnce(() => late.promise); void view.view.refresh();
    view.match("strict"); late.resolve(statusOf({ characterTracking: "off", characterMatching: "confident_v3" })); await settle();
    expect(view.matching()).toEqual(["strict"]); expect(view.tracking()).toBe("Installation default");
    saving.resolve(); await settle();
    expect(view.matching()).toEqual(["strict"]); expect(view.host.textContent).toContain("Character matching: Always ask.");
  });

  it("refresh shows a setting that was changed elsewhere, even when the status cannot be read", async () => {
    const view = await mounted();
    view.workspaceStatus.mockRejectedValueOnce(new Error("Offline."));
    view.current.characterMatching = view.stored.characterMatching = "strict"; await view.view.refresh();
    expect(view.matching()).toEqual(["strict"]);
  });

  it("keeps the controls working without a status, and shows no notice", async () => {
    const view = await mounted({ rules: ["the crowd"], status: async () => { throw new Error("Offline."); } });
    expect(view.host.textContent).not.toContain("Characters are now matched automatically"); expect(view.buttons("Keep automatic")).toEqual([]);
    expect(view.select().disabled).toBe(false); expect(view.radio("confident_v3").disabled).toBe(false); expect(view.buttons("Remove")).toHaveLength(1);
    view.match("strict"); await settle();
    expect(view.save).toHaveBeenCalledWith({ characterMatching: "strict" }); expect(view.matching()).toEqual(["strict"]);
  });

  it("shows a failed rules read in the rules only, with Retry", async () => {
    const view = await mounted({ rules: ["the crowd"], api: { list: vi.fn().mockRejectedValueOnce(new Error("Offline.")).mockResolvedValue({ rules: ["the crowd"] }) } });
    expect(view.host.textContent).toContain("Could not load the phrases."); expect(view.host.textContent).not.toContain("No phrases yet.");
    expect(view.host.textContent).toContain("Character tracking: Installation default (Track and use in story)."); expect(view.select().disabled).toBe(false);
    view.buttons("Retry")[0]!.click(); await settle();
    expect(view.phrases()).toEqual(["the crowd"]); expect(view.buttons("Retry")).toEqual([]); expect(view.focused.at(-1)).toBe(view.host.querySelector("h4"));
  });

  it("with automatic matching off for the installation, disables only that option and gives the reason", async () => {
    const current: Partial<Current> = { characterMatching: "confident_v3" };
    const view = await mounted({ current, status: async () => statusOf({ characterTracking: null, characterMatching: "confident_v3" }, { matching: { effective: "strict", limitedBy: "auto_match_disabled" } }) });
    expect(view.radio("confident_v3").disabled).toBe(true); expect(view.radio("strict").disabled).toBe(false); expect(view.matching()).toEqual(["confident_v3"]);
    expect(view.host.textContent).toContain("Automatic matching is turned off for this installation.");
  });

  it.each([
    ["a tracked campaign", { characterTracking: "track" } as const, { tracking: { effective: "off", limitedBy: "editing_disabled" }, editing: false }, true],
    ["a campaign without a tracking level", {}, { tracking: { effective: "off" }, editing: false }, false]
  ])("shows the rules read-only while character editing is off: %s", async (_name, current, limits, disabled) => {
    const view = await mounted({ current, rules: ["the crowd"], status: async () => statusOf({ characterTracking: null, characterMatching: null, ...current }, limits) });
    expect(view.phrases()).toEqual(["the crowd"]); expect(view.buttons("Remove")).toEqual([]);
    expect(view.host.textContent).toContain("Character editing is disabled. Saved characters remain available to read."); expect(view.select().disabled).toBe(disabled);
  });

  it("keeps the last known limits when a later status read fails", async () => {
    const current = { characterTracking: "track", characterMatching: "confident_v3" } as const;
    const view = await mounted({ current, rules: ["the crowd"], status: async () => statusOf(current, { tracking: { effective: "off", limitedBy: "editing_disabled" }, matching: { effective: "strict", limitedBy: "auto_match_disabled" }, editing: false }) });
    view.workspaceStatus.mockRejectedValue(new Error("Offline.")); await view.view.refresh();
    expect(view.buttons("Remove")).toEqual([]); expect(view.select().disabled).toBe(true); expect(view.radio("confident_v3").disabled).toBe(true);
    expect(view.host.textContent).toContain("Character editing is turned off for this installation.");
  });

  it("does not describe an older choice when the status read after a save fails", async () => {
    const view = await mounted({ current: { characterTracking: "track", characterMatching: "strict" } });
    view.workspaceStatus.mockRejectedValue(new Error("Offline.")); view.track("off"); view.match("confident_v3"); await settle();
    expect(view.tracking()).toBe("Off"); expect(view.matching()).toEqual(["confident_v3"]);
    expect(view.host.textContent).not.toContain("Character tracking: Track characters."); expect(view.host.textContent).not.toContain("Character matching: Always ask.");
  });

  it("refresh keeps what the server last said when the cached campaign has not changed", async () => {
    const view = await mounted(); view.stored.characterMatching = "strict"; await view.view.refresh(); expect(view.matching()).toEqual(["strict"]);
    view.workspaceStatus.mockRejectedValue(new Error("Offline.")); await view.view.refresh(); expect(view.matching()).toEqual(["strict"]);
  });

  it("reads again when the browser brings the page back as it was left, until it is disposed", async () => {
    const view = await mounted(), show = (persisted: boolean) => view.document.defaultView!.dispatchEvent(Object.assign(new view.document.defaultView!.Event("pageshow"), { persisted }));
    view.rules.push("the crowd"); show(false); await settle(); expect(view.phrases()).toEqual([]);
    show(true); await settle(); expect(view.phrases()).toEqual(["the crowd"]);
    const reads = view.nonCharacterRules.list.mock.calls.length; view.view.dispose(); show(true); await settle();
    expect(view.nonCharacterRules.list).toHaveBeenCalledTimes(reads);
  });

  it("offers Remove only once the status read says whether editing is on", async () => {
    const status = deferred<unknown>();
    const view = await mounted({ rules: ["the crowd"], status: () => status.promise });
    expect(view.phrases()).toEqual(["the crowd"]); expect(view.buttons("Remove")).toEqual([]);
    status.resolve(statusOf({ characterTracking: null, characterMatching: null })); await settle();
    expect(view.buttons("Remove")).toHaveLength(1);
  });

  it("draws nothing after the view is left, and still sends a choice made before that", async () => {
    let live = true; const first = deferred(); let saves = 0;
    const view = await mounted({ live: () => live, save: async () => { if (++saves === 1) await first.promise; } });
    view.track("off"); view.match("strict"); await settle();
    live = false; const before = view.host.innerHTML, reads = view.workspaceStatus.mock.calls.length; first.resolve(); await settle();
    expect(view.save).toHaveBeenCalledTimes(2); expect(view.host.innerHTML).toBe(before); expect(view.workspaceStatus).toHaveBeenCalledTimes(reads);
  });

  it("dispose empties the section and a late read does not fill it", async () => {
    const status = deferred<unknown>(), view = await mounted({ status: () => status.promise });
    view.view.dispose(); status.resolve(statusOf({ characterTracking: null, characterMatching: null })); await settle();
    expect(view.host.children).toHaveLength(0);
  });
});
