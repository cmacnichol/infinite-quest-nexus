import { characterProfileSchema } from "../../packages/contracts/src/index.js";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCampaignCharacters } from "../../apps/web-next/src/campaign-characters.js";
import { renderCastRoster } from "../../apps/web-next/src/characters/cast-roster-view.js";
import { mountCharacterSettings } from "../../apps/web-next/src/characters/character-settings-view.js";

/** In linkedom a Web Awesome control is a plain element whose properties are set directly. */
type Control = HTMLElement & { value: string; disabled: boolean };
const MARA = "11111111-1111-4111-8111-111111111111", IVEN = "22222222-2222-4222-8222-222222222222";
const GENERATION_LOCK = "Finish or resolve the current generation before editing characters.";
const CAST_EDITING_OFF = "Character editing for other Cast members is turned off for this installation.";
const boundary = { turnNumber: 2, timelineRevision: 0 };
type Person = Record<string, unknown> & { id: string; name: string };
const person = (id: string, name: string, extra: Record<string, unknown> = {}): Person => ({ id, name, aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 1, firstObservedTurn: 0, lastObservedTurn: 2, lastMentionedTurn: null, ...extra });
const starting = () => person(IVEN, "Iven Ash", { origin: { kind: "protagonist", selectedCharacterId: "world-iven" } });

const startingProfile = () => ({ name: "Iven Ash", profile: characterProfileSchema.parse({ story: { role: "Scout" } }), revision: 1, inheritedFromSnapshot: false, legacyCharacterText: "A courier who never opens the letters." });
function castApi(people: Person[], capabilities: Record<string, unknown> = { castEditing: true }) {
  return { list: vi.fn(async () => ({ revision: 1, boundary, capabilities, characters: people, nextCursor: null })),
    detail: vi.fn(async (_campaign: string, id: string) => ({ revision: 1, boundary, capabilities, character: people.find(item => item.id === id)!, observations: [], overrides: [], identityEvents: [], unresolvedCandidateIds: [], autoMatches: [],
      ...(id === IVEN ? { startingProfile: startingProfile() } : {}) })),
    candidates: async () => ({ revision: 1, boundary, capabilities, candidates: [], nextCursor: null }),
    editStartingProfile: vi.fn(), discoveryStatus: async () => null, workspaceStatus: async () => { throw new Error("unavailable"); } };
}
/** Web-next's API client, reduced to what the Characters workspace reads. */
function nexusApi(status: Record<string, unknown> = {}) {
  const sync = { value: status };
  return { sync, api: {
    campaigns: {
      state: vi.fn(async () => ({ rpgStats: [{ id: "grit", name: "Grit", value: 4, note: "" }] })),
      organizeCharacter: vi.fn(async () => ({ candidate: startingProfile().profile, evidence: [], unassignedText: [], conflicts: [], warnings: [], protocolVersion: "test" }))
    },
    generation: { syncStatus: vi.fn(async () => sync.value) }
  } };
}

function setup(options: { cast?: unknown; api?: ReturnType<typeof nexusApi>["api"]; turnControlStyle?: unknown; generationActive?: () => boolean; onShown?: () => void } = {}) {
  const { document, window } = parseHTML("<html><body></body></html>");
  vi.stubGlobal("document", document); vi.stubGlobal("window", window); vi.stubGlobal("HTMLElement", window.HTMLElement);
  const dialogPrototype = Object.getPrototypeOf(document.createElement("dialog")) as { showModal?: () => void; close?: () => void };
  dialogPrototype.showModal ??= function (this: HTMLElement) { this.setAttribute("open", ""); };
  dialogPrototype.close ??= function (this: HTMLElement) { this.removeAttribute("open"); this.dispatchEvent(new window.Event("close")); };
  const api = options.api ?? nexusApi().api;
  const characters = createCampaignCharacters({ api: api as never, cast: (options.cast ?? castApi([starting(), person(MARA, "Mara")])) as never,
    campaignId: () => "campaign", turnControlStyle: () => options.turnControlStyle ?? "action_only",
    generationActive: options.generationActive ?? (() => false), navigateToTurn: async () => {}, ...(options.onShown ? { onShown: options.onShown } : {}) });
  const dialog = document.querySelector<HTMLDialogElement>("#campaignCastDialog")!;
  Object.defineProperty(dialog, "open", { get: () => dialog.hasAttribute("open") });
  dialog.showModal = () => dialog.setAttribute("open", ""); dialog.close = () => dialog.removeAttribute("open");
  const click = (text: string) => { const target = find(dialog, text); if (!target) throw new Error(`No button ${text}`); target.click(); };
  const editSection = (name: string) => [...dialog.querySelectorAll(`[data-section="${name}"] wa-button`)].find(button => button.textContent === "Edit")!.dispatchEvent(new window.Event("click"));
  const type = (path: string, value: string) => { const input = dialog.querySelector<Control>(`[data-path="${path}"] :is(wa-input, wa-textarea)`)!; input.value = value; input.dispatchEvent(new window.Event("input")); };
  const pageTitle = () => dialog.querySelector(".character-page h1")?.textContent;
  return { document, dialog, characters, api, click, editSection, type, pageTitle };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("web-next campaign Characters", () => {
  it("wires the panel to web-next's API", async () => {
    const { api } = nexusApi();
    const editStartingProfile = vi.fn(async (_campaign: string, _character: string, body: { name: string; profile: unknown }) => ({ revision: 2, boundary, character: { ...starting(), name: body.name }, startingProfile: { name: body.name, profile: body.profile, revision: 2 } }));
    const { characters, dialog, click, editSection, type, pageTitle } = setup({ api, cast: { ...castApi([starting(), person(MARA, "Mara")]), editStartingProfile } });
    await characters.open("starting");
    await vi.waitFor(() => expect(pageTitle()).toBe("Iven Ash"));
    expect(api.campaigns.state).toHaveBeenCalledWith("campaign");
    editSection("Identity"); type("name", "Iven Vale"); click("Save");
    await vi.waitFor(() => expect(editStartingProfile).toHaveBeenCalledTimes(1));
    expect(editStartingProfile.mock.calls[0]).toMatchObject(["campaign", IVEN, { name: "Iven Vale", expectedProfileRevision: 1 }]);
    expect(api.generation.syncStatus).toHaveBeenCalledWith("campaign");
    await vi.waitFor(() => expect(find(dialog, "Organize with AI")).toBeDefined());
    click("Organize with AI");
    await vi.waitFor(() => expect(api.campaigns.organizeCharacter).toHaveBeenCalledTimes(1));
    expect(api.campaigns.organizeCharacter.mock.calls[0]![1]).toMatchObject({ character: { id: "world-iven", characterText: "A courier who never opens the letters." } });
    expect(dialog.textContent).not.toMatch(/main character/iu);
    characters.dispose();
  });

  it("reports once what open shows, and nothing when loading failed", async () => {
    for (const target of [undefined, "starting", MARA]) {
      const onShown = vi.fn(), { characters } = setup({ onShown });
      await characters.open(target); expect(onShown).toHaveBeenCalledTimes(1);
      characters.dispose();
    }
    const cast = castApi([starting()]);
    cast.list.mockRejectedValueOnce(new Error("offline")); cast.detail.mockRejectedValueOnce(new Error("offline"));
    const onShown = vi.fn(), { characters, click } = setup({ cast, onShown });
    await characters.open(); click("Close"); await characters.open("starting");
    expect(cast.detail).toHaveBeenCalledTimes(1); expect(onShown).not.toHaveBeenCalled();
    characters.dispose();
  });

  it("the lock is read from sync status: a pending or recoverable generation locks the page", async () => {
    for (const [status, held] of [[{ pendingGeneration: { generationId: "g" } }, true], [{ generationRecovery: { status: "recoverable" } }, true], [{ generationRecovery: { status: "resolved" } }, false]] as const) {
      const { api } = nexusApi(status);
      const { characters, dialog, pageTitle } = setup({ api });
      await characters.open("starting");
      await vi.waitFor(() => expect(pageTitle()).toBe("Iven Ash"));
      await vi.waitFor(() => expect(api.generation.syncStatus).toHaveBeenCalledWith("campaign"));
      await vi.waitFor(() => expect(dialog.textContent?.includes(GENERATION_LOCK)).toBe(held));
      const identityEdit = [...dialog.querySelectorAll<Control>('[data-section="Identity"] wa-button')].find(button => button.textContent === "Edit");
      expect(identityEdit?.disabled).toBe(held);
      characters.dispose();
    }
  });

  it("play mode follows the campaign's turn control", async () => {
    const visible = async (turnControlStyle: unknown) => {
      const { characters, dialog, pageTitle } = setup({ turnControlStyle });
      await characters.open("starting");
      await vi.waitFor(() => expect(pageTitle()).toBe("Iven Ash"));
      const shown = dialog.querySelector("[data-point-of-view]") !== null;
      if (shown) expect(dialog.textContent).toContain("Available as point of view");
      characters.dispose();
      return shown;
    };
    expect(await visible("action_only")).toBe(false);
    expect(await visible("flexible_scene")).toBe(true);
    expect(await visible("flexible_action")).toBe(false);
    expect(await visible(undefined)).toBe(false);
    expect(await visible("something_else")).toBe(false);
  });

  it("cast editing follows the list capability", async () => {
    const cast = castApi([starting(), person(MARA, "Mara")], { castEditing: false });
    const { characters, dialog, pageTitle } = setup({ cast });
    await characters.open();
    await vi.waitFor(() => expect(pageTitle()).toBe("Iven Ash"));
    expect(cast.list).toHaveBeenCalled();
    expect(dialog.textContent).toContain(CAST_EDITING_OFF);
    expect(dialog.querySelector(".cast-roster-card")).toBeNull();
    characters.dispose();
    const on = setup();
    await on.characters.open();
    await vi.waitFor(() => expect(on.dialog.querySelectorAll(".cast-roster-card").length).toBe(2));
    expect(on.dialog.textContent).not.toContain(CAST_EDITING_OFF);
    on.characters.dispose();
  });

  // Moved from web-next-characters-workspace.test.ts ("world picker"): the panel suites do not cover Add from world.
  it("Add from world adds a world character and opens its page", async () => {
    const WORLD = "33333333-3333-4333-8333-333333333333";
    const people = [starting(), person(MARA, "Mara")];
    const preview = { worldVersionId: WORLD, castRevision: 1, boundary, previewFingerprint: "fixture", changes: [], eligibleTargets: [] };
    const cast = { ...castApi(people, { castEditing: true, castPresets: true }),
      worldChoices: vi.fn(async () => ({ characters: [{ characterId: WORLD, name: "World Mara", alwaysInContext: false }] })),
      fromWorldPreview: vi.fn(async () => preview), fromWorld: vi.fn(async () => ({ character: people[1] })) };
    const { characters, dialog, document, click, pageTitle } = setup({ cast });
    try {
      await characters.open();
      await vi.waitFor(() => expect(find(dialog, "Add from world")).toBeDefined());
      click("Add from world");
      await vi.waitFor(() => expect(dialog.textContent).toContain("World Mara"));
      const select = [...dialog.querySelectorAll<Control>("wa-select")].find(item => item.querySelector(`wa-option[value="${WORLD}"]`));
      if (!select) throw new Error("World choice is missing.");
      select.value = WORLD;
      select.dispatchEvent(new document.defaultView!.Event("change"));
      await vi.waitFor(() => expect(find(dialog, "Add to campaign")).toBeDefined());
      click("Add to campaign");
      await vi.waitFor(() => expect(pageTitle()).toBe("Mara"));
      expect(cast.fromWorld).toHaveBeenCalledTimes(1);
      expect(cast.fromWorld.mock.calls[0]![0]).toBe("campaign");
    } finally { characters.dispose(); }
  });

  // Moved from web-next-characters-workspace.test.ts ("hides world actions and Removed on older servers").
  it("hides Add from world when the server has no cast presets", async () => {
    const { characters, dialog } = setup();
    await characters.open();
    await vi.waitFor(() => expect(dialog.querySelectorAll(".cast-roster-card").length).toBe(2));
    expect(find(dialog, "Add from world")).toBeUndefined();
    characters.dispose();
  });

  it("a generation that starts while a section is open locks the page", async () => {
    vi.useFakeTimers();
    let generating = false;
    const { api, sync } = nexusApi();
    const { characters, dialog, editSection, type, click, pageTitle } = setup({ api, generationActive: () => generating });
    await characters.open("starting"); await vi.advanceTimersByTimeAsync(0);
    expect(pageTitle()).toBe("Iven Ash");
    editSection("Identity"); type("name", "Iven Vale");
    expect(find(dialog, "Save")?.disabled).toBe(false);
    generating = true; sync.value = { pendingGeneration: { generationId: "g" } };
    await vi.advanceTimersByTimeAsync(2000);
    expect(dialog.textContent).toContain(GENERATION_LOCK);
    expect(find(dialog, "Save")?.disabled).toBe(true);
    generating = false; sync.value = {};
    click("Check again"); await vi.advanceTimersByTimeAsync(0);
    expect(dialog.textContent).not.toContain(GENERATION_LOCK);
    expect(find(dialog, "Save")?.disabled).toBe(false);
    characters.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("with cast editing off, a generation that starts shows on the open page and on Organize with AI", async () => {
    vi.useFakeTimers();
    const { api, sync } = nexusApi();
    const { characters, dialog, pageTitle } = setup({ api, cast: castApi([starting()], { castEditing: false }) });
    await characters.open("starting"); await vi.advanceTimersByTimeAsync(0);
    expect(pageTitle()).toBe("Iven Ash"); expect(find(dialog, "Organize with AI")?.disabled).toBe(false);
    sync.value = { pendingGeneration: { generationId: "g" } }; await vi.advanceTimersByTimeAsync(2000);
    expect(dialog.querySelector(".character-page-lock")).not.toBeNull(); expect(find(dialog, "Organize with AI")?.disabled).toBe(true);
    sync.value = {}; await vi.advanceTimersByTimeAsync(2000);
    expect(dialog.textContent).not.toContain(GENERATION_LOCK); expect(find(dialog, "Organize with AI")?.disabled).toBe(false);
    characters.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

function find(dialog: HTMLElement, text: string) {
  return [...dialog.querySelectorAll<Control>("wa-button")].find(button => button.textContent === text);
}

describe("web-next character list", () => {
  function roster(changes: object = {}) {
    const { document, window } = parseHTML("<html><body><div id=host></div></body></html>");
    const host = document.querySelector<HTMLElement>("#host")!, onQuery = vi.fn();
    let pending: (() => void) | undefined;
    const view = renderCastRoster(host, { characters: [person(MARA, "<img src=x>"), starting()], attention: {}, tracking: null, attentionTotal: 5, filters: [["all", "All"], ["recent", "Recent"]], filter: "all", query: "",
      canAdd: false, addDisabledReason: "Saving", secondaryActions: [], tools: [], onQuery, onOpen: vi.fn(), onAttention: vi.fn(), onAdd: vi.fn(),
      cards: { context: { playMode: "game", editing: true, generationActive: false, pointOfViewCharacterId: null, startingCharacterCastWrites: true } },
      schedule: (run: () => void) => { pending = run; return () => { pending = undefined; }; }, ...changes } as never);
    const send = (target: Element, name: string) => target.dispatchEvent(new window.Event(name, { bubbles: true, cancelable: true }));
    return { host, view, onQuery, send, flush: () => pending?.(), search: host.querySelector<Control>("wa-input")! };
  }

  it("shows the Starting Character's card first, names as text, and why nobody can be added", () => {
    const { host } = roster();
    expect([...host.querySelectorAll(".cast-roster-card")].map(card => card.querySelector("wa-button")?.textContent)).toEqual(["Iven Ash", "<img src=x>"]);
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector<HTMLElement>(".cast-roster-status")?.dataset.tone).toBe("warning");
    expect(find(host, "Needs attention (5)")).toBeDefined();
    expect(find(host, "Add character")?.disabled).toBe(true);
    expect(host.querySelector(".cast-roster-add-reason")?.textContent).toBe("Saving");
  });

  it("asks the server after a pause in typing, and at once for Search and a filter", () => {
    const { host, view, onQuery, send, flush, search } = roster();
    for (const value of ["m", "ma", "mar"]) { search.value = value; send(search, "input"); }
    expect(onQuery).not.toHaveBeenCalled(); flush(); expect(onQuery.mock.calls).toEqual([["mar", "all"]]);
    find(host, "Recent")!.click(); expect(onQuery).toHaveBeenLastCalledWith("mar", "recent");
    send(host.querySelector("form")!, "submit"); expect(onQuery).toHaveBeenCalledTimes(3);
    send(search, "input"); view.dispose(); flush(); expect(onQuery).toHaveBeenCalledTimes(3);
  });
});

it("character settings names each choice and explains it where it is made", async () => {
  const { document } = parseHTML("<html><body><section id=host></section></body></html>");
  const host = document.querySelector<HTMLElement>("#host")!;
  const settings = mountCharacterSettings(host, { campaignId: "campaign", current: { characterTracking: "track", characterMatching: "strict", characterTrackingProviderChoice: "a" as never },
    providers: () => [{ id: "a", name: "Local model", providerRole: "text", providerType: "openai_compatible", enabled: true }] as never,
    api: { workspaceStatus: async () => { throw new Error("unavailable"); }, nonCharacterRules: { list: async () => ({ rules: [] }) }, trackingDefault: { get: async () => ({ auxiliary: null, problem: null }) } } as never, save: vi.fn(), isCurrent: () => true });
  await settings.refresh();
  const controls = [...host.querySelectorAll<Control>("wa-select, wa-radio-group")];
  expect(controls.map(item => [item.getAttribute("label"), item.value])).toEqual([["Character tracking", "track"], ["Tracking provider", "a"], ["Character matching", "strict"]]);
  expect(controls.every(item => item.getAttribute("hint"))).toBe(true);
  expect([...controls[2]!.querySelectorAll("wa-radio")].map(option => option.querySelector("small")?.textContent)).toEqual([
    "Clear matches are made for you and can be undone. Unclear names still wait for your answer.", "Every new name waits for your answer."]);
  settings.dispose();
});
