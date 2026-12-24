import { castDetailSchema, characterProfileOrganizationRequestSchema, characterProfileSchema } from "../../packages/contracts/src/index.js";
import { buildPresetRequest, changePresetField, createPresetDraft, presetField } from "../../packages/client-core/src/characters/preset-editor.js";
import { recentFilterLabel } from "../../packages/client-core/src/characters/workspace.js";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLegacyCastPanel, untrackedRangeText } from "../../apps/web/src/campaign-cast-panel.js";

const MARA = "11111111-1111-4111-8111-111111111111", IVEN = "22222222-2222-4222-8222-222222222222", SERA = "33333333-3333-4333-8333-333333333333";
const boundary = { turnNumber: 2, timelineRevision: 0 };
type Person = Record<string, unknown> & { id: string; name: string };
const person = (id: string, name: string, extra: Record<string, unknown> = {}): Person => ({ id, name, aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 1, firstObservedTurn: 0, lastObservedTurn: 2, lastMentionedTurn: null, ...extra });
const starting = (extra: Record<string, unknown> = {}) => person(IVEN, "Iven Ash", { origin: { kind: "protagonist", selectedCharacterId: null }, ...extra });
const detailOf = (character: Person, capabilities: Record<string, unknown> = { castEditing: true }, extra: Record<string, unknown> = {}) =>
  ({ revision: 1, boundary, capabilities, character, observations: [], overrides: [], identityEvents: [], unresolvedCandidateIds: [], autoMatches: [], ...extra });
const profileOf = (name = "Iven Ash", role = "Scout", revision = 1) => ({ profile: { name, profile: characterProfileSchema.parse({ story: { role } }) }, revision });

/** What the combined save answers: the cast write, and the Starting Character's profile as it left it. */
const savedStarting = (profile: ReturnType<typeof profileOf>, castRevision = 2) =>
  ({ revision: castRevision, boundary, character: starting({ name: profile.profile.name }), startingProfile: { ...profile.profile, revision: profile.revision } });

function api(people: Person[], overrides: Record<string, unknown> = {}, capabilities: Record<string, unknown> = { castEditing: true }) {
  return { list: vi.fn(async () => ({ revision: 1, boundary, capabilities, characters: people, nextCursor: null })),
    detail: vi.fn(async (_campaign: string, id: string) => detailOf(people.find(item => item.id === id)!, capabilities)),
    candidates: async () => ({ revision: 1, boundary, capabilities, candidates: [], nextCursor: null }),
    editStartingProfile: vi.fn(), discoveryStatus: async () => null, workspaceStatus: async () => { throw new Error("unavailable"); }, ...overrides };
}
/** The first page of the list does not hold the Starting Character, so the panel asks for it. */
function unlistedStarting() {
  const cast = api([person(MARA, "Mara"), starting()]), all = cast.list.getMockImplementation()!;
  cast.list = vi.fn(async (_campaign?: string, query?: { filter?: string }) => { const page = await all(); return query?.filter === "main" ? page : { ...page, characters: page.characters.slice(0, 1) }; });
  return cast;
}
type ReadProfile = () => Promise<{ profile: { name: string; profile: unknown }; revision: number; legacyCharacterText?: string }>;
/** Adds the Starting Character's profile to its detail, as the server does. */
const withStartingProfile = (castApi: { detail: (...args: never[]) => Promise<{ character: Person }> }, read: ReadProfile) => Object.create(castApi, { detail: { value: async (...args: never[]) => {
  const detail = await castApi.detail(...args); if ((detail.character.origin as { kind: string }).kind !== "protagonist") return detail;
  const { profile, revision, legacyCharacterText = "" } = await read(); return { ...detail, startingProfile: { ...profile, revision, inheritedFromSnapshot: false, legacyCharacterText } };
} } });
function setup(castApi: unknown, { readProfile = async () => profileOf(), ...options }: Record<string, unknown> & { readProfile?: ReadProfile } = {}, html = "<html><body></body></html>", prepare?: (window: ReturnType<typeof parseHTML>["window"]) => void) {
  const { document, window } = parseHTML(html);
  vi.stubGlobal("document", document); vi.stubGlobal("window", window); vi.stubGlobal("HTMLElement", window.HTMLElement);
  prepare?.(window);
  // Lifecycle dialogs open themselves; linkedom has no modal dialogs.
  const dialogPrototype = Object.getPrototypeOf(document.createElement("dialog")) as { showModal?: () => void; close?: () => void };
  dialogPrototype.showModal ??= function (this: HTMLElement) { this.setAttribute("open", ""); };
  dialogPrototype.close ??= function (this: HTMLElement) { this.removeAttribute("open"); this.dispatchEvent(new window.Event("close")); };
  const panel = createLegacyCastPanel({ api: withStartingProfile(castApi as never, readProfile) as never, campaignId: () => "campaign", generationActive: () => false, playMode: () => "game", castEditing: () => true,
    loadState: async () => ({ rpgStats: [{ id: "grit", name: "Grit", value: 4, note: "" }] }), navigateToTurn: async () => {}, ...options } as never);
  const dialog = document.querySelector<HTMLDialogElement>("#campaignCastDialog")!;
  Object.defineProperty(dialog, "open", { get: () => dialog.hasAttribute("open") });
  dialog.showModal = () => dialog.setAttribute("open", ""); dialog.close = () => dialog.removeAttribute("open");
  const buttons = () => [...dialog.querySelectorAll("button")];
  const find = (text: string) => buttons().find(button => button.textContent === text);
  const click = (text: string) => { const target = find(text); if (!target) throw new Error(`No button ${text}`); target.click(); };
  const card = (name: string) => [...dialog.querySelectorAll<HTMLElement>(".cast-roster-card")].find(item => item.querySelector("button")?.textContent === name)!;
  const editSection = (name: string) => [...dialog.querySelectorAll(`[data-section="${name}"] button`)].find(button => button.textContent === "Edit")!.dispatchEvent(new window.Event("click"));
  const type = (path: string, value: string) => { const input = dialog.querySelector<HTMLInputElement>(`[data-path="${path}"] input, [data-path="${path}"] textarea`)!; input.value = value; input.dispatchEvent(new window.Event("input")); return input; };
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  return { document, window, panel, dialog, buttons, find, click, card, editSection, type, settle };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("legacy cast panel", () => {
  it("labels a match the user confirmed", async () => {
    const mara = person(MARA, "Mara"), match = (confirmed: boolean) => ({ eventId: crypto.randomUUID(), characterId: MARA, basis: "unique_name", sourceRanges: [], observationIds: [],
      turnNumber: 2, quote: confirmed ? "Your mother nods." : "Mara nods.", ...(confirmed ? { confirmed: true } : {}) });
    const view = setup(api([mara], { detail: async () => detailOf(mara, { castEditing: true }, { autoMatches: [match(true), match(false)] }) }));
    await view.panel.open(); view.click("Mara"); await view.settle();
    const rows = [...view.dialog.querySelectorAll("section > p")].map(item => item.textContent);
    expect(rows).toContain("Confirmed by you · turn 2: “Your mother nods.”");
    expect(rows).toContain("Unique campaign name · turn 2: “Mara nods.”");
  });
  it("projects each seeded field badge and builds one edit from reset, clear and restore actions", () => {
    const id = "10000000-0000-4000-8000-000000000001";
    const world = characterProfileSchema.parse({ story: { role: "Ferryman", goals: "Find the boat" }, appearance: { eyes: "Green" } });
    const campaign = characterProfileSchema.parse({ ...world, story: { ...world.story, role: "Guide", background: "From the coast" } });
    const detail = castDetailSchema.parse({ revision: 4, boundary: { turnNumber: 2, timelineRevision: 0 },
      character: { id, name: "Marin", aliases: ["Captain"], origin: { kind: "world", entityId: "marin", worldVersionId: id },
        originProfile: { seedEventId: id, worldVersionId: id, entityId: "marin", rosterName: "Marin", rosterAliases: [], legacyCharacterText: "", profile: world,
          evidence: { kind: "world", worldVersionId: id, sourcePath: "/playableCharacters/0" } },
        campaignProfile: campaign, profile: { "story.role": "Guide", "story.goals": "Make port", "story.personality": "Patient" },
        fieldSources: { "appearance.eyes": "authored", "story.role": "campaign_edit", "story.background": "campaign_edit", "story.personality": "observation", "story.goals": "override" },
        revision: 3, pinned: false, ignored: false, firstObservedTurn: 0, lastObservedTurn: 2 },
      observations: [], identityEvents: [], overrides: [], unresolvedCandidateIds: [] });
    detail.observations = ["Tinker", "Sailor"].map(value => ({ id: crypto.randomUUID(), characterId: id, field: "story.motivations", value,
      mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "world", worldVersionId: id, sourcePath: "/characters/0" } }));
    expect(Object.fromEntries(["appearance.eyes", "story.role", "story.background", "story.personality", "state.location", "story.goals", "appearance.description", "story.motivations"]
      .map(path => [path, presetField(detail, path).badge]))).toEqual({
      "appearance.eyes": "World canon", "story.role": "Edited for this campaign", "story.background": "Added for this campaign",
      "story.personality": "From story", "state.location": "Updates with story", "story.goals": "Your edit",
      "appearance.description": "Observed in story", "story.motivations": "Needs attention"
    });
    const state = createPresetDraft(detail);
    changePresetField(state, "identity.aliases", [], "reset");
    changePresetField(state, "story.role", "Ferryman", "reset");
    changePresetField(state, "story.goals", "Find the boat", "restore");
    changePresetField(state, "appearance.description", "", "hide");
    expect(buildPresetRequest(state, id)).toEqual({ expectedCastRevision: 4, expectedCharacterRevision: 3, expectedBoundary: detail.boundary,
      idempotencyKey: id, resetIdentity: true, reset: ["story.role"], restoreAuthoredGoals: true, setOverrides: { "appearance.description": "" } });
  });

  it("cards show initials, role, badges and last seen; the Starting Character is first", async () => {
    const mara = person(MARA, "Mara Vell", { profile: { "story.role": "Guide", "state.status": "missing" }, pinned: true, lastObservedTurn: 5 });
    const castApi = api([mara, starting()]);
    castApi.list = vi.fn(async () => ({ revision: 1, boundary, capabilities: { castEditing: true }, characters: [mara, starting()], nextCursor: null, attention: [{ characterId: MARA, review: true, conflict: true, reviewCount: 2, conflictCount: 1 }] }));
    const { panel, dialog, card } = setup(castApi);
    await panel.open();
    const cards = [...dialog.querySelectorAll<HTMLElement>(".cast-roster-card")];
    expect(cards.map(item => item.querySelector("button")?.textContent)).toEqual(["Iven Ash", "Mara Vell"]);
    expect(card("Iven Ash").querySelector(".cast-card-initials")?.textContent).toBe("IA");
    expect([...card("Iven Ash").querySelectorAll(".cast-badge")].map(badge => badge.textContent)).toEqual(["Started as", "Point of view"]);
    expect(card("Iven Ash").querySelector(".cast-card-role")?.textContent).toBe("No role");
    expect(card("Mara Vell").querySelector(".cast-card-initials")?.textContent).toBe("MV");
    expect(card("Mara Vell").querySelector(".cast-card-role")?.textContent).toBe("Guide");
    expect([...card("Mara Vell").querySelectorAll(".cast-badge")].map(badge => badge.textContent)).toEqual(["Missing", "Pinned", "Needs review (2)", "Conflict (1)"]);
    expect(card("Mara Vell").querySelector(".cast-roster-last-seen")?.textContent).toBe("Last seen turn 5");
    panel.requestClose();
  });

  it("the Point of view badge follows the host's current character, and Pin is hidden for them", async () => {
    let current: { characterId: string | null; fallbackName: string } | null = { characterId: MARA, fallbackName: "Iven Ash" };
    const pointOfView = vi.fn(async () => { if (!current) throw new Error("offline"); return current; });
    const { panel, card, click, find, settle } = setup(api([starting(), person(MARA, "Mara"), person(SERA, "Sera")]), { playMode: () => "storyteller", pointOfView });
    const badges = (name: string) => [...card(name).querySelectorAll(".cast-badge")].map(badge => badge.textContent);
    await panel.open();
    expect(pointOfView).toHaveBeenCalledWith("campaign");
    expect(badges("Mara")).toEqual(["Point of view"]); expect(badges("Iven Ash")).toEqual(["Started as"]);
    click("Mara"); await settle(); expect(find("Pin")).toBeUndefined();
    current = { characterId: SERA, fallbackName: "Iven Ash" };
    click("Back to characters"); await settle();
    expect(badges("Sera")).toEqual(["Point of view"]); expect(badges("Mara")).toEqual([]);
    // A failed read keeps the last answer.
    current = null; click("Mara"); await settle(); expect(find("Pin")).toBeDefined();
    panel.requestClose();
  });

  it("instant search still narrows the cards as the user types", async () => {
    const people = [starting(), person(MARA, "Mara Vell", { aliases: ["The Guide"] }), person(SERA, "Sera")];
    const castApi = api(people);
    const { panel, dialog, window, card } = setup(castApi);
    await panel.open(); vi.useFakeTimers();
    const search = dialog.querySelector<HTMLInputElement>("#cast-search")!;
    search.value = "guide"; search.dispatchEvent(new window.Event("input"));
    expect(card("Mara Vell").hidden).toBe(false); expect(card("Sera").hidden).toBe(true); expect(card("Iven Ash").hidden).toBe(true);
    expect(castApi.list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(castApi.list).toHaveBeenLastCalledWith("campaign", { query: "guide", filter: "all" });
    panel.requestClose();
  });

  it("filter chips filter the roster; there is no Main chip", async () => {
    const castApi = api([starting(), person(MARA, "Mara", { pinned: true })], {}, { castEditing: true, castLifecycle: true });
    const { panel, dialog, click } = setup(castApi);
    await panel.open();
    expect(dialog.querySelector("#cast-filter")).toBeNull();
    const chips = () => [...dialog.querySelectorAll<HTMLButtonElement>(".cast-roster-chip")];
    expect(chips().map(chip => chip.textContent)).toEqual(["All", recentFilterLabel(undefined), "Pinned", "Needs review", "Conflicts", "Ignored", "Removed"]);
    expect(chips().find(chip => chip.textContent === "All")?.getAttribute("aria-pressed")).toBe("true");
    click("Pinned");
    await vi.waitFor(() => expect(castApi.list).toHaveBeenLastCalledWith("campaign", { query: "", filter: "pinned" }));
    await vi.waitFor(() => expect(chips().find(chip => chip.textContent === "Pinned")?.getAttribute("aria-pressed")).toBe("true"));
    panel.requestClose();
    const withoutLifecycle = setup(api([starting()]));
    await withoutLifecycle.panel.open();
    expect([...withoutLifecycle.dialog.querySelectorAll(".cast-roster-chip")].map(chip => chip.textContent)).not.toContain("Removed");
    withoutLifecycle.panel.requestClose();
  });

  it("opening a character mounts the page; the Starting Character page has no Pin, Ignore, Merge or Remove", async () => {
    const castApi = api([starting(), person(MARA, "Mara", { origin: { kind: "discovered" } })], { lifecycle: {} }, { castEditing: true, castLifecycle: true });
    const { panel, dialog, click, find, settle } = setup(castApi);
    await panel.open(); click("Iven Ash"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Iven Ash"));
    expect(dialog.querySelector("#cast-title")?.textContent).toBe("Iven Ash");
    expect(dialog.querySelector('[data-section="Campaign stats"]')?.textContent).toContain("Grit");
    for (const label of ["Pin", "Unpin", "Ignore", "Merge", "Remove", "More actions"]) expect(find(label)).toBeUndefined();
    click("Mara"); await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Mara"));
    expect(find("Pin")).toBeDefined(); expect(find("More actions")).toBeDefined();
    panel.requestClose();
  });

  it("More actions lists only the actions actionPolicy allows, for a Discovered character and a removed one", async () => {
    const changeRemoval = vi.fn();
    const people = [person(MARA, "Mara", { origin: { kind: "discovered" } }), person(SERA, "Sera", { removed: true })];
    const castApi = api(people, { lifecycle: { changeRemoval } }, { castEditing: true, castLifecycle: true });
    const { panel, dialog, document, click, settle } = setup(castApi);
    const menu = () => [...dialog.querySelectorAll('[role="menuitem"]')].map(item => item.textContent);
    await panel.open(); click("Mara"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    click("More actions");
    expect(menu()).toEqual(["Merge", "Remove", "Add to world draft", "Ignore"]);
    click("Back to characters"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".cast-roster-card")).not.toBeNull());
    click("Sera"); await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Sera"));
    click("More actions"); expect(menu()).toEqual(["Restore"]);
    click("Restore");
    await vi.waitFor(() => expect(document.querySelector("dialog.cast-lifecycle h2")?.textContent).toBe("Restore Sera"));
    panel.requestClose();
  });

  it("Ignore and Pin save the toggle through the cast edit route", async () => {
    let mara = person(MARA, "Mara", { origin: { kind: "discovered" } });
    const edit = vi.fn(async (_campaign: string, _id: string, body: { pinned?: boolean; ignored?: boolean }) => {
      mara = { ...mara, ...body.pinned === undefined ? {} : { pinned: body.pinned }, ...body.ignored === undefined ? {} : { ignored: body.ignored }, revision: 2 };
      return { revision: 2, boundary, character: mara };
    });
    const castApi = api([mara], { edit });
    castApi.detail = vi.fn(async () => detailOf(mara));
    const { panel, dialog, click, settle } = setup(castApi);
    await panel.open(); click("Mara"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    click("Pin");
    await vi.waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
    expect(edit.mock.calls[0]![2]).toMatchObject({ expectedCastRevision: 1, expectedCharacterRevision: 1, pinned: true });
    await vi.waitFor(() => expect([...dialog.querySelectorAll("button")].some(button => button.textContent === "Unpin")).toBe(true));
    panel.requestClose();
  });

  it.each([true, false])("tracking banner names the untracked range and retries (campaignPage %s)", async campaignPage => {
    const jobId = "44444444-4444-4444-8444-444444444444";
    const discovery = { enabled: true, state: "failed" as const, activeTurnNumber: 5, coverageStartTurn: 1, trackedThroughTurn: 2, unresolvedCount: 0,
      firstGap: { turnNumber: 3, jobId, status: "failed" as const, diagnosticCode: "provider_failed" as const } };
    const retryDiscovery = vi.fn(async () => { throw Object.assign(new Error("busy"), { statusCode: 409 }); });
    const castApi = api([starting()], { discoveryStatus: async () => discovery, retryDiscovery,
      workspaceStatus: async () => ({ revision: 1, boundary, capabilities: { autoMatch: false }, counts: { identities: 0, details: 0, conflicts: 0 }, recovery: { kind: "forward", turnNumber: 3, jobId, scanId: null, scanStatus: null } }) });
    const { panel, dialog, click } = setup(castApi, { campaignPage });
    await panel.open();
    const alerts = dialog.querySelector(".cast-roster-alerts")!;
    expect(alerts.textContent).toContain("Turns 3–5 are not tracked");
    click("Retry character tracking");
    await vi.waitFor(() => expect(retryDiscovery).toHaveBeenCalledWith("campaign", jobId, expect.objectContaining({ expectedCastRevision: 1, expectedBoundary: boundary })));
    await vi.waitFor(() => expect(dialog.textContent).toContain("The story or cast changed, or generation is active. Refresh characters before retrying."));
    panel.requestClose();
  });

  it("names a single untracked turn", () => {
    const status = { enabled: true, state: "failed" as const, activeTurnNumber: 9, coverageStartTurn: 1, trackedThroughTurn: 9, unresolvedCount: 0,
      firstGap: { turnNumber: 4, jobId: null, status: "failed" as const, diagnosticCode: null } };
    expect(untrackedRangeText(status)).toBe("Turn 4 is not tracked");
    expect(untrackedRangeText({ ...status, trackedThroughTurn: 3 })).toBe("Turns 4–9 are not tracked");
    expect(untrackedRangeText({ ...status, firstGap: null })).toBeNull();
  });

  it("cast editing off shows only the Starting Character page with profile fields editable", async () => {
    let profile = profileOf();
    const editStartingProfile = vi.fn(async (_campaign: string, _id: string, _body: unknown) => savedStarting(profile));
    const castApi = api([starting()], { editStartingProfile });
    const loadProfile = vi.fn(async () => profile);
    const { panel, dialog, find, editSection, type, click } = setup(castApi, { castEditing: () => false, readProfile: loadProfile });
    await panel.open();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Iven Ash"));
    expect(castApi.list).toHaveBeenCalledWith("campaign", { filter: "main", limit: 1 });
    expect(dialog.textContent).toContain("Character editing for other Cast members is turned off for this installation.");
    expect(dialog.querySelector(".cast-roster-card")).toBeNull();
    for (const label of ["Pin", "More actions", "Back to characters", "Add character", "Needs attention"]) expect(find(label)).toBeUndefined();
    editSection("Story");
    expect(dialog.querySelector('[data-path="state.location"]')).toBeNull();
    click("Cancel");
    editSection("Identity"); type("story.role", "Ranger");
    profile = profileOf("Iven Ash", "Ranger", 2);
    click("Save");
    await vi.waitFor(() => expect(editStartingProfile).toHaveBeenCalledTimes(1));
    expect(editStartingProfile.mock.calls[0]![1]).toBe(IVEN);
    expect(editStartingProfile.mock.calls[0]![2]).toMatchObject({ name: "Iven Ash", expectedProfileRevision: 1, expectedCastRevision: 1, profile: { story: { role: "Ranger" } } });
    await vi.waitFor(() => expect(dialog.textContent).toContain("Saved Role."));
    panel.requestClose();
  });

  it("back and switch ask before leaving a dirty section", async () => {
    const castApi = api([person(MARA, "Mara", { profile: { "story.role": "Guard" } }), person(SERA, "Sera")]);
    const { panel, dialog, click, editSection, type, settle, find } = setup(castApi);
    await panel.open(); click("Mara"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Mara"));
    editSection("Identity"); const input = type("story.role", "Captain");
    click("Back to characters"); await settle();
    expect(dialog.textContent).toContain("Discard unsaved changes to Identity?");
    click("Keep editing"); await settle();
    expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Mara");
    expect(dialog.querySelector<HTMLTextAreaElement>('[data-path="story.role"] textarea')?.value).toBe("Captain"); void input;
    click("Sera"); await settle();
    expect(dialog.textContent).toContain("Discard unsaved changes to Identity?");
    click("Keep editing"); await settle();
    expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Mara");
    panel.requestClose(); await settle();
    expect(dialog.hasAttribute("open")).toBe(true); expect(dialog.textContent).toContain("Discard unsaved changes to Identity?");
    click("Keep editing"); await settle();
    click("Sera"); await settle(); click("Discard changes");
    await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Sera"));
    expect(find("Keep editing")).toBeUndefined();
    panel.requestClose(); await settle(); expect(dialog.hasAttribute("open")).toBe(false);
  });

  it("no \"Edit main character\" or \"Edit character\" form editor, and no text matching /main character/iu", async () => {
    const castApi = api([starting(), person(MARA, "Mara")]);
    const { panel, dialog, click, find, settle } = setup(castApi);
    await panel.open();
    expect(dialog.textContent).not.toMatch(/main character/iu);
    click("Iven Ash"); await settle(); await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    expect(find("Edit main character")).toBeUndefined(); expect(find("Edit character")).toBeUndefined();
    expect(dialog.querySelector("form.cast-editor")).toBeNull(); expect(dialog.textContent).not.toMatch(/main character/iu);
    click("Mara"); await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Mara"));
    expect(find("Edit character")).toBeUndefined(); expect(dialog.querySelector("form.cast-editor")).toBeNull();
    expect(dialog.textContent).not.toMatch(/main character/iu);
    panel.requestClose();
  });

  it("conflict link opens that character's page at the conflicting field", async () => {
    let focused: Element | null = null;
    const conflicted = person(MARA, "Marin");
    const observations = ["Tinker", "Sailor"].map(value => ({ id: crypto.randomUUID(), characterId: MARA, field: "story.role", value, mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "world", worldVersionId: MARA, sourcePath: "/characters/0" } }));
    const castApi = api([conflicted], { detail: async () => detailOf(conflicted, { castEditing: true }, { observations }) });
    const { panel, dialog, window, click } = setup(castApi);
    window.HTMLElement.prototype.focus = function () { focused = this; };
    await panel.open(); click("Needs attention");
    await vi.waitFor(() => expect(dialog.textContent).toContain("Marin · Role"));
    click("Marin · Role");
    await vi.waitFor(() => expect(dialog.querySelector('[data-path="story.role"]')?.textContent).toContain("Tinker"));
    const row = dialog.querySelector('[data-path="story.role"]')!;
    expect(row.textContent).toContain("Sailor");
    expect(focused).toBe(row);
    panel.requestClose();
  });

  it("ignores an older conflict navigation after a newer character opens", async () => {
    const people = [person(MARA, "Marin"), person(SERA, "Mara")];
    const details = people.map(character => detailOf(character, { castEditing: true }, { observations: ["story.role", "story.motivations"].flatMap(field => ["First", "Second"].map(value => ({ id: crypto.randomUUID(), characterId: character.id, field, value, mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "world", worldVersionId: character.id, sourcePath: "/characters/0" } }))) }));
    let defer = false; const pending = new Map<string, (value: typeof details[number]) => void>();
    const castApi = api(people, { detail: async (_campaign: string, id: string) => defer ? await new Promise<typeof details[number]>(resolve => pending.set(id, resolve)) : details.find(item => item.character.id === id)! });
    const { panel, dialog, find, settle, click } = setup(castApi);
    await panel.open(); click("Needs attention");
    await vi.waitFor(() => expect(dialog.textContent).toContain("Mara · Motivations"));
    const first = find("Marin · Role")!, second = find("Mara · Motivations")!;
    defer = true; first.click(); second.click();
    await vi.waitFor(() => expect(pending.size).toBe(2));
    pending.get(SERA)!(details[1]!);
    await vi.waitFor(() => expect(dialog.querySelector('[data-path="story.motivations"] .character-page-choice')).not.toBeNull());
    pending.get(MARA)!(details[0]!); await settle();
    expect(dialog.querySelector("#cast-title")?.textContent).toBe("Mara");
    expect(dialog.querySelector('[data-path="story.role"] .character-page-choice')?.textContent).not.toContain("Marin");
    panel.requestClose();
  });

  it("offers one section Edit on an Added Character page and no per-field Edit", async () => {
    const { panel, dialog, click, settle, buttons } = setup(api([person(MARA, "Marin")]));
    await panel.open(); click("Marin"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    expect(dialog.querySelectorAll('[data-section="Identity"] button').length).toBeGreaterThan(0);
    expect(buttons().some(button => button.textContent === "Edit Name")).toBe(false);
    expect(buttons().filter(button => button.textContent === "Edit").length).toBe(dialog.querySelectorAll("[data-section]").length);
    panel.requestClose();
  });

  it("saves an Added Character section with a receipt-fenced Undo", async () => {
    const mara = person(MARA, "Marin", { profile: { "story.role": "Guard" } });
    let detail = detailOf(mara);
    const edit = vi.fn(async (_campaign: string, _id: string, body: { setOverrides?: Record<string, string> }) => { detail = { ...detail, revision: detail.revision + 1, character: { ...detail.character, revision: (detail.character.revision as number) + 1, profile: { "story.role": body.setOverrides?.["story.role"] ?? "Guard" } } }; return { revision: detail.revision, boundary, character: detail.character }; });
    const castApi = api([mara], { edit, detail: async () => detail });
    const { panel, dialog, click, settle, editSection, type } = setup(castApi);
    await panel.open(); click("Marin"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    editSection("Identity"); type("story.role", "Captain"); click("Save");
    await vi.waitFor(() => expect(dialog.textContent).toContain("Saved Role."));
    expect(edit.mock.calls[0]![2]).toEqual({ expectedCastRevision: 1, expectedCharacterRevision: 1, expectedBoundary: boundary, idempotencyKey: expect.any(String), setOverrides: { "story.role": "Captain" } });
    await vi.waitFor(() => expect(dialog.querySelector('[data-path="story.role"]')?.textContent).toContain("Captain"));
    click("Undo"); await vi.waitFor(() => expect(dialog.textContent).toContain("Undone"));
    expect(edit.mock.calls[1]![2]).toEqual({ expectedCastRevision: 2, expectedCharacterRevision: 2, expectedBoundary: boundary, idempotencyKey: expect.any(String), clearOverrides: ["story.role"] });
    panel.requestClose();
  });

  it.each(["before refresh", "after refresh"] as const)("does not rebase an Added Character's Undo when the character changes %s", async scenario => {
    const mara = person(MARA, "Marin", { profile: { "story.role": "Guard" } });
    let detail = detailOf(mara), reads = 0;
    const read = vi.fn(async () => { reads++; if (reads === 2 && scenario === "before refresh") detail = { ...detail, revision: 3 }; return detail; });
    const edit = vi.fn(async () => { if (scenario === "after refresh" && detail.revision === 2) throw Object.assign(new Error("conflict"), { statusCode: 409 }); detail = { ...detail, revision: 2, character: { ...mara, revision: 2, profile: { "story.role": "Captain" } } }; return { revision: 2, boundary, character: detail.character }; });
    const { panel, dialog, click, settle, editSection, type, find } = setup(api([mara], { detail: read, edit }));
    await panel.open(); click("Marin"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    editSection("Identity"); type("story.role", "Captain"); click("Save");
    await vi.waitFor(() => expect(dialog.textContent).toContain("Saved Role."));
    if (scenario === "before refresh") { await vi.waitFor(() => expect(find("Undo")).toBeUndefined()); expect(edit).toHaveBeenCalledTimes(1); }
    else { await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2)); click("Undo"); await vi.waitFor(() => expect(dialog.textContent).toContain("Could not undo. The character changed; review the latest values.")); expect(edit).toHaveBeenCalledTimes(2); }
    panel.requestClose();
  });

  it("uses the authored-profile endpoint for a Starting Cast Character", async () => {
    const profile = characterProfileSchema.parse({ story: { role: "Scout" } });
    const marin = person(MARA, "Marin", { origin: { kind: "world", entityId: "marin", worldVersionId: MARA }, originProfile: { seedEventId: MARA, worldVersionId: MARA, entityId: "marin", rosterName: "Marin", rosterAliases: [], legacyCharacterText: "", profile, evidence: { kind: "world", worldVersionId: MARA, sourcePath: "/characters/0" } }, campaignProfile: profile, profile: { "story.role": "Scout" } });
    const editAuthoredProfile = vi.fn(async (_campaign: string, _id: string, _body: unknown) => ({ revision: 2, boundary, character: { ...marin, revision: 2 } }));
    const { panel, dialog, click, settle, editSection, type } = setup(api([marin], { editAuthoredProfile, detail: async () => detailOf(marin, { castEditing: true }, { authoredHistory: [] }) }));
    await panel.open(); click("Marin"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    editSection("Identity"); type("story.role", "Guide"); click("Save");
    await vi.waitFor(() => expect(editAuthoredProfile).toHaveBeenCalled());
    expect(editAuthoredProfile.mock.calls[0]![2]).toEqual({ expectedCastRevision: 1, expectedCharacterRevision: 1, expectedBoundary: boundary, idempotencyKey: expect.any(String), set: { "story.role": "Guide" } });
    panel.requestClose();
  });

  it("keeps a Starting Character edit on conflict and offers Compare latest", async () => {
    const editStartingProfile = vi.fn(async () => { throw Object.assign(new Error("conflict"), { statusCode: 409 }); });
    let profile = profileOf("Iven Ash", "Scout", 3);
    const loadProfile = vi.fn(async () => profile);
    const { panel, dialog, click, settle, editSection, type } = setup(api([starting()], { editStartingProfile }), { readProfile: loadProfile });
    await panel.open(); click("Iven Ash"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    editSection("Identity"); type("story.role", "Guide"); click("Save");
    await vi.waitFor(() => expect(dialog.textContent).toContain("This character changed. Your edit is kept"));
    expect(dialog.querySelector<HTMLTextAreaElement>('[data-path="story.role"] textarea')?.value).toBe("Guide"); expect(editStartingProfile).toHaveBeenCalledOnce();
    profile = profileOf("Iven Ash", "Pilot", 4);
    click("Compare latest");
    await vi.waitFor(() => expect(dialog.textContent).toContain("Latest: Pilot"));
    expect(dialog.querySelector<HTMLTextAreaElement>('[data-path="story.role"] textarea')?.value).toBe("Guide");
    expect(dialog.textContent).not.toMatch(/main character/iu);
    panel.requestClose();
  });

  it("previews and applies a Retraction before refreshing the page", async () => {
    const observationId = "55555555-5555-4555-8555-555555555555";
    const mara = person(MARA, "Marin", { profile: { "story.role": "Guard" }, lastObservedTurn: 1 });
    const observation = { id: observationId, characterId: MARA, field: "story.role" as const, value: "Guard", mode: "fact" as const, speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn" as const, turnNumber: 1, turnId: MARA, quote: "A guard appeared", startOffset: 0, endOffset: 16, invalidated: false } };
    const capabilities = { castEditing: true, castObservationDecisions: true };
    const detail = detailOf(mara, capabilities, { boundary: { turnNumber: 1, timelineRevision: 0 }, observations: [observation], observationDecisionStatus: [{ observationId, state: "eligible", retractionEventId: null, reason: null }] });
    const previewObservationDecision = vi.fn(async () => ({ currentValue: "Guard", projectedValue: null }));
    const applyObservationDecision = vi.fn(async (_campaign: string, _id: string, _observation: string, _body: unknown) => ({}));
    const read = vi.fn(async () => detail);
    const { panel, dialog, click, settle } = setup(api([mara], { detail: read, previewObservationDecision, applyObservationDecision }, capabilities));
    await panel.open(); click("Marin"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    click("This is wrong"); await vi.waitFor(() => expect(dialog.textContent).toContain("After this")); click("Confirm");
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(previewObservationDecision).toHaveBeenCalledOnce(); expect(applyObservationDecision).toHaveBeenCalledOnce();
    expect(applyObservationDecision.mock.calls[0]![3]).toEqual({ action: "retract", expectedCastRevision: 1, expectedCharacterRevision: 1, expectedBoundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: expect.any(String) });
    panel.requestClose();
  });

  it.each(["before refresh", "after refresh"] as const)("fences the Starting Character's Undo %s", async scenario => {
    let profile = profileOf("Iven Ash", "Scout", 1), reads = 0;
    const loadProfile = vi.fn(async () => { reads++; if (reads === 2 && scenario === "before refresh") profile = { ...profile, revision: 3 }; return profile; });
    const editStartingProfile = vi.fn(async () => {
      if (scenario === "after refresh" && profile.revision === 2) throw Object.assign(new Error("conflict"), { statusCode: 409 });
      profile = profileOf("Iven Ash", "Guide", 2); return savedStarting(profile);
    });
    const { panel, dialog, click, settle, editSection, type, find } = setup(api([starting()], { editStartingProfile, detail: async () => detailOf(starting(), undefined, { revision: profile.revision }) }), { readProfile: loadProfile });
    await panel.open(); click("Iven Ash"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    editSection("Identity"); type("story.role", "Guide"); click("Save");
    await vi.waitFor(() => expect(dialog.textContent).toContain("Saved Role."));
    if (scenario === "before refresh") { await vi.waitFor(() => expect(find("Undo")).toBeUndefined()); expect(editStartingProfile).toHaveBeenCalledTimes(1); }
    else { await vi.waitFor(() => expect(loadProfile).toHaveBeenCalledTimes(2)); click("Undo"); await vi.waitFor(() => expect(dialog.textContent).toContain("Could not undo. The character changed")); expect(editStartingProfile).toHaveBeenCalledTimes(2); }
    panel.requestClose();
  });

  it("waits for a section save before switching character", async () => {
    const first = person(MARA, "Marin", { profile: { "story.role": "Guard" } }), second = person(SERA, "Mara", { profile: { "story.role": "Guard" } });
    let finish!: (value: unknown) => void; const edit = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const { panel, dialog, click, settle, editSection, type } = setup(api([first, second], { edit }));
    await panel.open(); click("Marin"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    editSection("Identity"); type("story.role", "Guide"); click("Save");
    await vi.waitFor(() => expect(edit).toHaveBeenCalled());
    click("Mara"); await settle(); expect(dialog.querySelector("#cast-title")?.textContent).toBe("Marin");
    finish({ revision: 2, boundary, character: { ...first, revision: 2, profile: { "story.role": "Guide" } } });
    await vi.waitFor(() => expect(dialog.textContent).toContain("Saved Role."));
    click("Mara"); await vi.waitFor(() => expect(dialog.querySelector("#cast-title")?.textContent).toBe("Mara")); expect(dialog.textContent).not.toContain("Saved Role.");
    panel.requestClose();
  });

  it("debounces search once and ignores an older response", async () => {
    const authority = { revision: 1, boundary: { turnNumber: 0, timelineRevision: 0 }, capabilities: { castEditing: true, castLifecycle: false }, nextCursor: null };
    const named = (name: string) => person(name, name);
    const pending = new Map<string, (value: unknown) => void>();
    const list = vi.fn((_campaign: string, args?: { query?: string }) => args?.query ? new Promise(resolve => pending.set(args.query!, resolve)) : Promise.resolve({ ...authority, characters: [] }));
    const { panel, dialog, window } = setup({ list, discoveryStatus: async () => null, workspaceStatus: async () => { throw new Error("unavailable"); } });
    await panel.open(); expect([...dialog.querySelectorAll(".cast-roster-chip")].map(chip => chip.textContent)).toContain("Removed");
    vi.useFakeTimers();
    const search = dialog.querySelector<HTMLInputElement>("#cast-search")!;
    search.value = "a"; search.dispatchEvent(new window.Event("input")); search.value = "old"; search.dispatchEvent(new window.Event("input"));
    await vi.advanceTimersByTimeAsync(249); expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(list).toHaveBeenCalledTimes(2);
    search.value = "new"; search.dispatchEvent(new window.Event("input"));
    pending.get("old")!({ ...authority, characters: [named("Old")] }); await vi.advanceTimersByTimeAsync(0);
    expect(dialog.querySelector<HTMLInputElement>("#cast-search")?.value).toBe("new");
    await vi.advanceTimersByTimeAsync(250); expect(list).toHaveBeenCalledTimes(3);
    pending.get("new")!({ ...authority, characters: [named("New")] }); await vi.advanceTimersByTimeAsync(0);
    expect(dialog.textContent).toContain("New"); expect(dialog.textContent).not.toContain("Old");
    const nextSearch = dialog.querySelector<HTMLInputElement>("#cast-search")!;
    nextSearch.value = "first"; nextSearch.dispatchEvent(new window.Event("input")); await vi.advanceTimersByTimeAsync(250);
    nextSearch.value = "second"; nextSearch.dispatchEvent(new window.Event("input")); await vi.advanceTimersByTimeAsync(250);
    pending.get("second")!({ ...authority, characters: [named("Second")] }); await vi.advanceTimersByTimeAsync(0);
    pending.get("first")!({ ...authority, characters: [named("First")] }); await vi.advanceTimersByTimeAsync(0);
    expect(dialog.textContent).toContain("Second"); expect(dialog.textContent).not.toContain("First");
    panel.requestClose();
  });

  it("renders hostile names as text and keeps the roster's tracking and tools", async () => {
    const hostile = person(MARA, "<img src=x onerror=alert(1)>");
    const castApi = api([hostile], {
      discoveryStatus: async () => ({ enabled: true, state: "catching_up" as const, activeTurnNumber: 3, coverageStartTurn: 2, trackedThroughTurn: 2, unresolvedCount: 1, firstGap: { turnNumber: 3, jobId: null, status: "missing" as const, diagnosticCode: null } }),
      list: async (_campaign?: string, query?: { cursor?: string }) => ({ revision: 1, boundary, capabilities: { castEditing: true }, characters: query?.cursor ? [person(SERA, "Mara")] : [hostile], nextCursor: query?.cursor ? null : "page-two" })
    });
    let generationActive = true;
    const { panel, dialog, buttons, find, settle } = setup(castApi, { generationActive: () => generationActive });
    await panel.open();
    expect(buttons().filter(button => button.textContent === "Needs attention")).toHaveLength(1);
    expect(dialog.textContent).toContain("Character tracking is catching up");
    expect(dialog.textContent).toContain("Tracked turns 2–2");
    expect(dialog.textContent).toContain("1 character match needs review");
    expect(dialog.querySelector(".cast-roster-alerts")?.textContent).toContain("Turn 3 is not tracked");
    expect(dialog.querySelector("img")).toBeNull();
    expect(dialog.textContent).toContain("Finish or resolve the current generation");
    expect(find("Add character")?.disabled).toBe(true);
    const tools = dialog.querySelector(".cast-roster-tools")!;
    expect(tools.textContent).toContain("Refresh characters"); expect(tools.textContent).toContain("Likely included for this input");
    expect(dialog.querySelector('.cast-roster-chip[data-filter="removed"]')).toBeNull();
    generationActive = false;
    buttons().find(button => button.textContent?.includes("<img"))!.click(); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    expect(dialog.querySelector("img")).toBeNull();
    expect(dialog.querySelector('[aria-current="true"]')?.textContent).toContain("<img");
    panel.requestClose();
  });

  it("Add character creates from a name, keeps a failed draft and opens the new page", async () => {
    let fails = true;
    const created = person(SERA, "Sera");
    const create = vi.fn(async () => { if (fails) throw new Error("offline"); return { revision: 2, boundary, character: created }; });
    const castApi = api([person(MARA, "Mara")], { create });
    castApi.detail = vi.fn(async () => detailOf(created));
    const { panel, dialog, window, click, settle } = setup(castApi);
    await panel.open(); click("Add character"); await settle();
    const name = dialog.querySelector<HTMLInputElement>("#cast-name")!;
    name.value = "Mara"; name.dispatchEvent(new window.Event("input"));
    expect(dialog.textContent).toContain("A character with this name already exists. You can still save.");
    name.value = "Sera"; name.dispatchEvent(new window.Event("input"));
    dialog.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(dialog.textContent).toContain("offline"));
    expect(dialog.querySelector<HTMLInputElement>("#cast-name")!.value).toBe("Sera");
    fails = false;
    dialog.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Sera"));
    expect(create.mock.calls.at(-1)).toEqual(["campaign", expect.objectContaining({ name: "Sera", aliases: [], expectedCastRevision: 1, expectedBoundary: boundary })]);
    panel.requestClose();
  });

  it("Add character keeps the typed name on a create 409, re-reads the cast and saves again", async () => {
    let fails = true;
    const created = person(SERA, "Sera");
    const create = vi.fn(async () => { if (fails) throw Object.assign(new Error("conflict"), { statusCode: 409 }); return { revision: 3, boundary, character: created }; });
    const castApi = api([person(MARA, "Mara")], { create });
    castApi.detail = vi.fn(async () => detailOf(created));
    const { panel, dialog, window, click, settle } = setup(castApi);
    await panel.open(); click("Add character"); await settle();
    const listsBefore = castApi.list.mock.calls.length;
    castApi.list.mockImplementation(async () => ({ revision: 2, boundary, capabilities: { castEditing: true }, characters: [person(MARA, "Mara")], nextCursor: null }));
    const name = dialog.querySelector<HTMLInputElement>("#cast-name")!;
    name.value = "Sera"; name.dispatchEvent(new window.Event("input"));
    dialog.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));

    await vi.waitFor(() => expect(dialog.querySelector(".cast-add [role=alert]")?.textContent).toBe("The cast changed, or generation is active. Your name is kept; save again to add the character."));
    expect(dialog.querySelector<HTMLInputElement>("#cast-name")!.value).toBe("Sera");
    await vi.waitFor(() => expect(castApi.list.mock.calls.length).toBe(listsBefore + 1));
    expect(create.mock.calls[0]).toEqual(["campaign", expect.objectContaining({ name: "Sera", expectedCastRevision: 1 })]);

    fails = false;
    await vi.waitFor(() => expect(dialog.querySelector<HTMLButtonElement>("#cast-save")!.disabled).toBe(false));
    dialog.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Sera"));
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]).toEqual(["campaign", expect.objectContaining({ name: "Sera", expectedCastRevision: 2, expectedBoundary: boundary })]);
    panel.requestClose();
  });

  it("Flesh out previews, then saves the chosen suggestions with their evidence fences", async () => {
    let mara = person(MARA, "Mara", { origin: { kind: "discovered" } });
    const evidence = { evidenceId: "e1", characterId: MARA, turnId: SERA, turnNumber: 2, narrationRevision: 1, sourceHash: "h", paragraphId: "p1", start: 0, end: 10, quote: "Mara rows the ferry." };
    const fence = { path: "story.role", value: "Ferryman", evidence: [evidence] };
    const fleshOutPreview = vi.fn(async () => ({ boundary, castRevision: 1, characterRevision: 1, profileRevision: null, proposals: [{ path: "story.role", value: "Ferryman", tag: "story", evidence: [evidence] }], omitted: [] }));
    const edit = vi.fn(async (_campaign: string, _id: string, body: { setOverrides?: Record<string, string> }) => { mara = { ...mara, profile: { ...body.setOverrides }, revision: 2 }; return { revision: 2, boundary, character: mara }; });
    const castApi = api([mara], { fleshOutPreview, edit });
    castApi.detail = vi.fn(async () => detailOf(mara, { castEditing: true }));
    const { panel, dialog, click, settle } = setup(castApi);
    await panel.open(); click("Mara"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    const toggle = dialog.querySelector<HTMLButtonElement>(".character-page button[aria-controls='cast-flesh-out']")!;
    expect(toggle.textContent).toBe("Flesh out"); toggle.click();
    // The region opens right under the page header, not at the end of the dialog.
    expect(dialog.querySelector(".character-page > header")?.nextElementSibling?.className).toContain("cast-flesh-out");
    [...dialog.querySelectorAll<HTMLButtonElement>(".cast-flesh-out > button")].find(item => item.textContent === "Generate complete character")!.click();
    await vi.waitFor(() => expect(dialog.querySelector(".cast-flesh-out")?.querySelector("[data-path='story.role'] input, [data-path='story.role'] textarea")).toBeTruthy());
    expect(fleshOutPreview).toHaveBeenCalledWith("campaign", MARA, { expectedCastRevision: 1, expectedBoundary: boundary });
    expect(edit).not.toHaveBeenCalled();
    click("Save selected");
    await vi.waitFor(() => expect(dialog.textContent).toContain("Saved Role"));
    expect(edit.mock.calls[0]![2]).toMatchObject({ setOverrides: { "story.role": "Ferryman" }, draftEvidenceFences: [fence] });
    expect(dialog.querySelector('[data-section="Identity"]')?.textContent).toContain("Ferryman");
    panel.requestClose();
  });

  it.each([
    ["offers the Removed filter", { lifecycle: { changeRemoval: vi.fn() } }, { castEditing: true, castLifecycle: true }, "A removed character already has this name. Use another name, or restore that character from the Removed filter."],
    ["asks for another name when characters cannot be restored", {}, { castEditing: true, castLifecycle: false }, "A removed character already has this name. Use another name."]
  ])("Add character with a removed character's name %s", async (_case, overrides, capabilities, expected) => {
    const create = vi.fn(async () => { throw Object.assign(new Error("cast_character_removed"), { statusCode: 409, domainCode: "cast_character_removed" }); });
    const { panel, dialog, window, click, settle } = setup(api([person(MARA, "Mara")], { create, ...overrides }, capabilities));
    await panel.open(); click("Add character"); await settle();
    const name = dialog.querySelector<HTMLInputElement>("#cast-name")!;
    name.value = "Sera"; name.dispatchEvent(new window.Event("input"));
    dialog.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(dialog.querySelector(".cast-add [role=alert]")?.textContent).toBe(expected));
    expect(name.value).toBe("Sera");
    panel.requestClose();
  });

  describe("an automatic Flesh out run", () => {
    const proposals = [{ path: "story.role", value: "Ferryman", tag: "suggested", evidence: [] }, { path: "story.personality", value: "<b>Calm</b>", tag: "suggested", evidence: [] }];
    function waiting(overrides: Record<string, unknown> = {}) {
      let mara = person(MARA, "Mara", { origin: { kind: "discovered" }, automation: { autoFleshOut: true, autoPhoto: false } }), run: object | undefined = { jobId: SERA, characterId: MARA, name: "Mara", proposals };
      const resolveFleshOut = vi.fn(async (_campaign: string, _job: string, body: { accept: { path: string; value: string }[] }) => {
        run = undefined; if (body.accept.length) mara = { ...mara, revision: 2, profile: Object.fromEntries(body.accept.map(item => [item.path, item.value])) };
        return { revision: body.accept.length ? 2 : 1, boundary, character: mara };
      });
      const setAutomation = vi.fn(async (_campaign: string, _id: string, body: { autoFleshOut: boolean }) => { mara = { ...mara, revision: 2, automation: { autoFleshOut: body.autoFleshOut, autoPhoto: false } }; return { revision: 2, boundary, character: mara }; });
      const edit = vi.fn(), castApi = api([mara], { fleshOutPreview: vi.fn(), resolveFleshOut, setAutomation, edit, ...overrides });
      castApi.detail = vi.fn(async () => ({ ...detailOf(mara, { castEditing: true }), revision: mara.revision as number, ...(run ? { fleshOut: run } : {}) }));
      const candidates = castApi.candidates as (...input: unknown[]) => Promise<object>;
      castApi.candidates = vi.fn(async (...input: unknown[]) => ({ ...await candidates(...input), ...(run ? { fleshOut: [run] } : {}) })) as never;
      return { ...setup(castApi), resolveFleshOut, setAutomation, edit };
    }
    const open = async (view: ReturnType<typeof waiting>) => { await view.panel.open(MARA); await vi.waitFor(() => expect(view.dialog.querySelector(".character-page")).not.toBeNull()); };
    const clear = (view: ReturnType<typeof waiting>, path: string) => { const check = view.dialog.querySelector<HTMLInputElement>(`[data-path="${path}"] input[type=checkbox]`)!; check.checked = false; check.dispatchEvent(new view.window.Event("change")); };

    it("is reviewed from Needs attention and saved in one request", async () => {
      const view = waiting(); await view.panel.open();
      [...view.dialog.querySelectorAll("button")].find(entry => entry.textContent?.startsWith("Needs attention"))!.click();
      await vi.waitFor(() => expect(view.find("Mara · 2 suggestions")).toBeDefined()); view.click("Mara · 2 suggestions");
      await vi.waitFor(() => expect(view.dialog.querySelector(".cast-flesh-out fieldset")).not.toBeNull());
      expect(view.dialog.querySelector(".cast-flesh-out b")).toBeNull(); expect(view.find("Generate complete character")).toBeUndefined();
      clear(view, "story.personality"); view.click("Save selected");
      await vi.waitFor(() => expect(view.dialog.textContent).toContain("Saved Role"));
      expect(view.resolveFleshOut.mock.calls).toEqual([["campaign", SERA, expect.objectContaining({ expectedCastRevision: 1, expectedBoundary: boundary, accept: [{ path: "story.role", value: "Ferryman" }] })]]);
      expect(view.edit).not.toHaveBeenCalled(); expect(view.find("Undo")).toBeDefined(); expect(view.find("Flesh out")).toBeDefined(); view.panel.requestClose();
    });
    it("asks about the open section and the suggestions before leaving, and keeps both until each is answered", async () => {
      const view = waiting(); await open(view); view.click("Review suggestions"); clear(view, "story.personality");
      const fleshOut = () => view.dialog.querySelector(".cast-flesh-out")!, answer = (root: Element, text: string) => [...root.querySelectorAll("button")].find(item => item.textContent === text)!.click();
      view.editSection("Identity"); view.type("identity.pronouns", "she/her");
      view.panel.requestClose(); await view.settle();
      expect(view.dialog.textContent).toContain("Discard unsaved changes to Identity?"); expect(fleshOut().textContent).not.toContain("Discard your choices");
      view.click("Discard changes"); await view.settle();
      expect(fleshOut().textContent).toContain("Discard your choices in Flesh out?"); expect(view.dialog.hasAttribute("open")).toBe(true);
      answer(fleshOut(), "Keep editing"); await view.settle();
      expect(view.dialog.hasAttribute("open")).toBe(true); expect(view.dialog.querySelector<HTMLInputElement>(".cast-flesh-out [data-path='story.personality'] input[type=checkbox]")!.checked).toBe(false);
      view.panel.requestClose(); await view.settle();
      if (view.find("Discard changes")) { view.click("Discard changes"); await view.settle(); }
      answer(fleshOut(), "Discard"); await view.settle(); expect(view.dialog.hasAttribute("open")).toBe(false);
    });
    it("is dismissed with an empty list", async () => {
      const view = waiting(); await open(view); view.click("Review suggestions"); view.click("Dismiss suggestions");
      await vi.waitFor(() => expect(view.dialog.textContent).toContain("The suggestions were dismissed."));
      expect(view.resolveFleshOut.mock.calls[0]![2]).toMatchObject({ accept: [] }); view.panel.requestClose();
    });
    it("is turned off on the character's page", async () => {
      const view = waiting(); await open(view); const box = view.dialog.querySelector<HTMLInputElement>(".cast-automation input")!;
      expect(box.checked).toBe(true); box.checked = false; box.dispatchEvent(new view.window.Event("change"));
      await vi.waitFor(() => expect(view.dialog.textContent).toContain("Auto flesh out is off."));
      expect(view.setAutomation).toHaveBeenCalledWith("campaign", MARA, expect.objectContaining({ expectedCharacterRevision: 1, autoFleshOut: false })); view.panel.requestClose();
    });
    it("has Auto photo when the server has photos, and reads the photo again after a change", async () => {
      const read = vi.fn(async () => ({ photos: [], generation: { available: true, hasAppearance: true, job: null } })), setAutomation = vi.fn(async () => ({ revision: 2, boundary, character: person(MARA, "Mara", { origin: { kind: "discovered" }, revision: 2, automation: { autoFleshOut: true, autoPhoto: true } }) }));
      const view = waiting({ photos: () => ({ read, linksFinished: true }), setAutomation }); await open(view);
      const box = view.dialog.querySelectorAll<HTMLInputElement>(".cast-automation input")[1]!; box.checked = true; box.dispatchEvent(new view.window.Event("change"));
      await vi.waitFor(() => expect(view.dialog.textContent).toContain("Auto photo is on."));
      expect(setAutomation).toHaveBeenCalledWith("campaign", MARA, expect.objectContaining({ autoPhoto: true })); await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(1)); view.panel.requestClose();
    });
    it("opens with the character when the selector asks for it", async () => {
      const view = waiting(); await view.panel.open(MARA, null, { fleshOut: true });
      expect(view.dialog.querySelector<HTMLElement>(".cast-flesh-out")!.hidden).toBe(false); view.panel.requestClose();
    });
  });

  it("Flesh out applies nothing while no suggestion is ticked", async () => {
    const mara = person(MARA, "Mara", { origin: { kind: "discovered" } });
    const evidence = { evidenceId: "e1", characterId: MARA, turnId: SERA, turnNumber: 2, narrationRevision: 1, sourceHash: "h", paragraphId: "p1", start: 0, end: 10, quote: "Mara rows the ferry." };
    const fleshOutPreview = vi.fn(async () => ({ boundary, castRevision: 1, characterRevision: 1, profileRevision: null, proposals: [{ path: "story.role", value: "Ferryman", tag: "story", evidence: [evidence] }], omitted: [] }));
    const edit = vi.fn();
    const castApi = api([mara], { fleshOutPreview, edit });
    castApi.detail = vi.fn(async () => detailOf(mara, { castEditing: true }));
    const { panel, dialog, window, click, find, settle } = setup(castApi);
    await panel.open(); click("Mara"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    dialog.querySelector<HTMLButtonElement>("button[aria-controls='cast-flesh-out']")!.click();
    [...dialog.querySelectorAll<HTMLButtonElement>(".cast-flesh-out > button")].find(item => item.textContent === "Generate complete character")!.click();
    await vi.waitFor(() => expect(dialog.querySelector(".cast-flesh-out")?.querySelector("[data-path='story.role'] input, [data-path='story.role'] textarea")).toBeTruthy());
    const apply = find("Save selected") as HTMLButtonElement, check = dialog.querySelector<HTMLInputElement>(".cast-flesh-out input[type=checkbox]")!;
    expect(apply.disabled).toBe(false);
    check.checked = false; check.dispatchEvent(new window.Event("change"));
    expect(apply.disabled).toBe(true);
    apply.click(); await settle();
    expect(edit).not.toHaveBeenCalled();
    expect(dialog.querySelector(".cast-flesh-out")?.querySelector("[data-path='story.role'] input, [data-path='story.role'] textarea")).toBeTruthy();
    expect(dialog.querySelector(".cast-flesh-out")?.textContent).not.toContain("Save character");
    check.checked = true; check.dispatchEvent(new window.Event("change"));
    expect(apply.disabled).toBe(false);
    panel.requestClose();
  });

  it("Flesh out passes on what to change about a model without a verification, and nothing else the server says", async () => {
    const refusal = (domainCode: string, text: string) => Object.assign(new Error(text), { statusCode: 503, domainCode }), unverified = "The text model is not verified for this task.";
    const fleshOutPreview = vi.fn().mockRejectedValueOnce(refusal("cast_model_unverified", unverified)).mockRejectedValue(refusal("cast_discovery_unavailable", "cast_discovery_unavailable"));
    const castApi = api([person(MARA, "Mara")], { fleshOutPreview }); castApi.detail = vi.fn(async () => detailOf(person(MARA, "Mara"), { castEditing: true }));
    const { panel, dialog, click, settle } = setup(castApi);
    await panel.open(); click("Mara"); await settle(); await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    const region = () => dialog.querySelector(".cast-flesh-out")!, press = (text: string) => [...region().querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === text)!.click();
    dialog.querySelector<HTMLButtonElement>("button[aria-controls='cast-flesh-out']")!.click(); press("Generate complete character");
    await vi.waitFor(() => expect(region().textContent).toContain(unverified)); press("Try again");
    await vi.waitFor(() => expect(region().textContent).toContain("Check the campaign's text provider")); expect(region().textContent).not.toMatch(/cast_|not verified/u);
    panel.requestClose();
  });

  it("Flesh out refuses under the generation lock without reading the story", async () => {
    let active = false;
    const fleshOutPreview = vi.fn();
    const mara = person(MARA, "Mara", { origin: { kind: "discovered" } });
    const castApi = api([mara], { fleshOutPreview });
    castApi.detail = vi.fn(async () => detailOf(mara, { castEditing: true }));
    const { panel, dialog, settle } = setup(castApi, { checkLock: async () => active });
    await panel.open(); [...dialog.querySelectorAll("button")].find(button => button.textContent === "Mara")!.click(); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    dialog.querySelector<HTMLButtonElement>("button[aria-controls='cast-flesh-out']")!.click();
    active = true;
    [...dialog.querySelectorAll<HTMLButtonElement>(".cast-flesh-out > button")].find(item => item.textContent === "Generate complete character")!.click();
    await vi.waitFor(() => expect(dialog.querySelector(".cast-flesh-out")?.textContent).toContain("Finish or resolve the current generation before editing characters."));
    expect(fleshOutPreview).not.toHaveBeenCalled();
    panel.requestClose();
  });

  it.each([
    ["the capability is off", { lifecycle: { changeRemoval: vi.fn() } }, { castEditing: true, castLifecycle: false }],
    ["the lifecycle API is missing", {}, { castEditing: true, castLifecycle: true }]
  ])("hides Merge, Remove, Add to world draft and Undo merge when %s", async (_case, overrides, capabilities) => {
    const mara = person(MARA, "Mara", { origin: { kind: "discovered" }, activeMerges: [{ mergeEventId: SERA, sourceName: "Sera", canUndo: true }] });
    const { panel, dialog, click, find, settle } = setup(api([mara], overrides, capabilities));
    await panel.open(); click("Mara"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    click("More actions");
    expect([...dialog.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)).toEqual(["Ignore"]);
    expect(find("Undo merge")).toBeUndefined(); expect(dialog.textContent).not.toContain("Merged from Sera");
    expect(dialog.textContent).not.toContain("disabled on this server");
    panel.requestClose();
  });

  it("a cast list with editing off shows only the Starting Character page", async () => {
    const castApi = api([starting(), person(MARA, "Mara")], {}, { castEditing: false });
    const { panel, dialog, find } = setup(castApi);
    await panel.open();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Iven Ash"));
    expect(dialog.textContent).toContain("Character editing for other Cast members is turned off for this installation.");
    expect(dialog.querySelector(".cast-roster-card")).toBeNull();
    for (const label of ["Back to characters", "Add character", "More actions"]) expect(find(label)).toBeUndefined();
    panel.requestClose();
  });

  it("open(\"starting\") opens the Starting Character's page", async () => {
    const listed = api([person(MARA, "Mara"), starting()]);
    const cast = setup(listed);
    await cast.panel.open("starting");
    await vi.waitFor(() => expect(cast.dialog.querySelector(".character-page h1")?.textContent).toBe("Iven Ash"));
    expect(listed.detail).toHaveBeenCalledWith("campaign", IVEN);
    expect(cast.dialog.querySelector(".cast-sheet-roster")).not.toBeNull();
    cast.panel.requestClose();
    // Cast editing off, from the installation or from the cast list, goes through the Starting-only page.
    for (const [castApi, options] of [[api([starting()]), { castEditing: () => false }], [api([starting(), person(MARA, "Mara")], {}, { castEditing: false }), {}]] as const) {
      const off = setup(castApi, options);
      await off.panel.open("starting");
      await vi.waitFor(() => expect(off.dialog.querySelector(".character-page h1")?.textContent).toBe("Iven Ash"));
      expect(off.dialog.textContent).toContain("Character editing for other Cast members is turned off for this installation.");
      expect(castApi.detail).toHaveBeenCalledWith("campaign", IVEN);
      off.panel.requestClose();
    }
    const missing = unlistedStarting(), unlisted = setup(missing);
    await unlisted.panel.open("starting");
    await vi.waitFor(() => expect(unlisted.dialog.querySelector(".character-page h1")?.textContent).toBe("Iven Ash"));
    expect(missing.list).toHaveBeenLastCalledWith("campaign", { filter: "main", limit: 1 });
    expect(unlisted.dialog.textContent).not.toContain("Character editing for other Cast members is turned off for this installation.");
    expect(unlisted.dialog.textContent).not.toMatch(/main character/iu);
    unlisted.panel.requestClose();
  });

  it("open reports once what it shows; a list on the way to a page does not count", async () => {
    const people = [person(MARA, "Mara"), starting()];
    for (const [castApi, options, target, shown] of [
      [api(people), {}, undefined, ".cast-roster-card"], [api(people), {}, MARA, ".character-page"], [api(people), {}, "starting", ".character-page"],
      [unlistedStarting(), {}, "starting", ".character-page"], [api(people), { castEditing: () => false }, undefined, ".character-page"],
      [api(people, {}, { castEditing: false }), {}, undefined, ".character-page"],
      // The list failed, but the page that was asked for is shown.
      [api(people, { list: async () => { throw new Error("offline"); } }), {}, MARA, ".character-page"]
    ] as const) {
      const onShown = vi.fn(), { panel, dialog } = setup(castApi, { ...options, onShown });
      await panel.open(target); expect(onShown).toHaveBeenCalledTimes(1);
      expect(dialog.querySelector(shown)).not.toBeNull();
      // Already open: nothing opened.
      await panel.open(); expect(onShown).toHaveBeenCalledTimes(1);
      panel.dispose();
    }
  });

  it("open reports nothing when loading failed or there is no campaign", async () => {
    const fails = async () => { throw new Error("offline"); }, people = [person(MARA, "Mara"), starting()];
    for (const [castApi, options, target] of [
      [api(people, { list: fails }), {}, undefined], [api(people, { detail: fails }), {}, MARA], [api(people, { detail: fails }), {}, "starting"],
      [api(people), { loadState: fails }, "starting"], [api(people), { castEditing: () => false, loadState: fails }, undefined],
      [api(people, {}, { castEditing: false }), { loadState: fails }, "starting"]
    ] as const) {
      const onShown = vi.fn(), { panel, dialog } = setup(castApi, { ...options, onShown });
      await panel.open(target); expect(onShown).not.toHaveBeenCalled();
      expect(dialog.textContent).toContain("offline");
      panel.dispose();
    }
    const onShown = vi.fn(), none = setup(api(people), { campaignId: () => null, onShown });
    await none.panel.open(); expect(onShown).not.toHaveBeenCalled();
    expect(none.dialog.open).toBe(false);
  });

  it("an open that was closed, replaced or disposed before its load ended reports nothing", async () => {
    const roster = { revision: 1, boundary, capabilities: { castEditing: true }, characters: [person(MARA, "Mara"), starting()], nextCursor: null };
    const answers: Array<() => void> = [];
    const castApi = api(roster.characters, { list: () => new Promise(resolve => { answers.push(() => resolve(roster)); }) });
    const onShown = vi.fn(), { panel, dialog } = setup(castApi, { onShown });
    const closed = panel.open(MARA); panel.requestClose(); answers[0]!();
    await closed; expect(onShown).not.toHaveBeenCalled();
    // The first open does not take its character into the panel that was opened after it.
    const first = panel.open(MARA); panel.requestClose();
    const second = panel.open();
    answers[1]!(); await first; expect(onShown).not.toHaveBeenCalled();
    answers[2]!(); await second; expect(onShown).toHaveBeenCalledTimes(1);
    expect(castApi.detail).not.toHaveBeenCalled();
    expect(dialog.querySelectorAll(".cast-roster-card")).toHaveLength(2);
    panel.requestClose();
    const disposed = panel.open("starting"); panel.dispose(); answers[3]!();
    await disposed; expect(onShown).toHaveBeenCalledTimes(1);
  });

  it("dispose removes the dialog, the beforeunload listener and the lock poll", async () => {
    vi.useFakeTimers();
    const checkLock = vi.fn(async () => false);
    // Linkedom's window is a proxy that vi.spyOn cannot patch, so the listener methods are wrapped by hand.
    let added: unknown;
    const removed = vi.fn();
    const { panel, document, window, dialog, editSection, type } = setup(api([person(MARA, "Mara", { profile: { "story.role": "Guard" } })]), { checkLock }, undefined, target => {
      const add = target.addEventListener.bind(target), remove = target.removeEventListener.bind(target);
      target.addEventListener = ((name: string, listener: never, ...rest: []) => { if (name === "beforeunload") added = listener; return add(name, listener, ...rest); }) as typeof target.addEventListener;
      target.removeEventListener = ((name: string, listener: never, ...rest: []) => { removed(name, listener); return remove(name, listener, ...rest); }) as typeof target.removeEventListener;
    });
    expect(added).toBeTypeOf("function");
    await panel.open(MARA); await vi.advanceTimersByTimeAsync(0);
    expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Mara");
    editSection("Identity"); type("story.role", "Captain");
    const unload = () => { const event = new window.Event("beforeunload", { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; };
    expect(unload()).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    const polled = checkLock.mock.calls.length;
    expect(polled).toBeGreaterThan(0);
    panel.dispose();
    expect(document.querySelector("#campaignCastDialog")).toBeNull();
    expect(dialog.textContent).not.toContain("Discard unsaved changes");
    await vi.advanceTimersByTimeAsync(4000);
    expect(checkLock).toHaveBeenCalledTimes(polled);
    expect(vi.getTimerCount()).toBe(0);
    // The exact listener the panel added is the one it removed.
    expect(removed).toHaveBeenCalledWith("beforeunload", added);
    expect(unload()).toBe(false);
  });

  it("the lock poll shows a generation the host reports between polls", async () => {
    vi.useFakeTimers();
    let generating = false;
    const checkLock = vi.fn(async () => false);
    const { panel, dialog, editSection, type } = setup(api([person(MARA, "Mara", { profile: { "story.role": "Guard" } })]), { checkLock, generationActive: () => generating });
    await panel.open(MARA); await vi.advanceTimersByTimeAsync(0);
    editSection("Identity"); type("story.role", "Captain");
    const save = () => [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Save");
    expect(save()?.disabled).toBe(false);
    generating = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(dialog.textContent).toContain("Finish or resolve the current generation before editing characters.");
    expect(save()?.disabled).toBe(true);
    panel.dispose();
  });

  it("refreshes the Starting Character page after a profile save", async () => {
    let profile = profileOf("Iven", "Scout", 1);
    const editStartingProfile = vi.fn(async (_campaign: string, _character: string, body: { name: string }) => { profile = profileOf(body.name, "Scout", 2); return savedStarting(profile); }), onProfileSaved = vi.fn();
    const { panel, dialog, click, settle, editSection, type } = setup(api([starting({ name: "Iven" })], { editStartingProfile }), { onProfileSaved, readProfile: async () => profile });
    await panel.open(); click("Iven"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Iven"));
    editSection("Identity"); type("name", "Updated Iven"); click("Save");
    await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Updated Iven"));
    expect(editStartingProfile.mock.calls[0]![2]).toMatchObject({ name: "Updated Iven", expectedProfileRevision: 1, expectedCastRevision: 1 });
    // The story page keeps its own copy of the profile, so it hears about every save.
    expect(onProfileSaved).toHaveBeenCalledWith("campaign", { name: "Updated Iven", profile: profile.profile.profile, revision: 2 });
    expect(dialog.querySelector("#cast-title")?.textContent).toBe("Updated Iven");
    panel.requestClose();
  });

  it("Organize with AI works from the legacy character text alone and sends it", async () => {
    const view = { profile: { name: "Iven", profile: characterProfileSchema.parse({}) }, revision: 4, legacyCharacterText: "A courier who never opens the letters." };
    const organizeCharacter = vi.fn(async (_campaign: string, _request: unknown) => ({ candidate: view.profile.profile, evidence: [], unassignedText: [], conflicts: [], warnings: [], protocolVersion: "test" }));
    const { panel, dialog, click, settle } = setup(api([starting({ name: "Iven", origin: { kind: "protagonist", selectedCharacterId: "world-iven" } })]), { organizeCharacter, readProfile: async () => view });
    await panel.open(); click("Iven"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Iven"));
    click("Organize with AI");
    await vi.waitFor(() => expect(organizeCharacter).toHaveBeenCalledTimes(1));
    expect(organizeCharacter.mock.calls[0]![1]).toEqual({ expectedRevision: 4, character: { id: "world-iven", name: "Iven", characterText: "A courier who never opens the letters.", profile: view.profile.profile,
      // The server reads the stats and triggers itself.
      rpgStats: [], defaultTriggers: [], source: {}, campaignUse: "playable", startingCastDefault: true, alwaysInContext: false } });
    expect(characterProfileOrganizationRequestSchema.safeParse(organizeCharacter.mock.calls[0]![1]).success).toBe(true);
    expect(dialog.textContent).not.toContain("Add notes or story details");
    // Organize with AI's region sits right under the page header, not at the end of the dialog.
    expect(dialog.querySelector(".character-page > header")?.nextElementSibling?.className).toContain("cast-organize");
    panel.requestClose();
  });

  it("Organize with AI still refuses an empty profile without legacy text", async () => {
    const view = { profile: { name: "Iven", profile: characterProfileSchema.parse({}) }, revision: 4, legacyCharacterText: "  " };
    const organizeCharacter = vi.fn();
    const { panel, dialog, click, settle } = setup(api([starting({ name: "Iven" })]), { organizeCharacter, readProfile: async () => view });
    await panel.open(); click("Iven"); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Iven"));
    click("Organize with AI");
    await vi.waitFor(() => expect(dialog.textContent).toContain("Add notes or story details to this character before organizing it."));
    expect(organizeCharacter).not.toHaveBeenCalled();
    panel.requestClose();
  });
});

describe("the generation lock on an open page", () => {
  const LOCK = "Finish or resolve the current generation before editing characters.";
  const refusedFor = (domainCode: string) => Object.assign(new Error("Refused."), { statusCode: 409, domainCode });
  /** A panel whose lock is held by the server. `poll` waits for one poll. */
  function lockPage(options: Record<string, unknown> = {}, capabilities: Record<string, unknown> = { castEditing: true }, overrides: Record<string, unknown> = {}) {
    vi.useFakeTimers();
    const server = { active: false }, checkLock = vi.fn(async () => server.active);
    const organizeCharacter = vi.fn(async () => ({ candidate: profileOf("Iven Ash", "Ranger").profile.profile, evidence: [], unassignedText: [], conflicts: [], warnings: [], protocolVersion: "test" }));
    // Linkedom has no focus or text selection of its own. As in a browser, a removed element does not keep the focus.
    const focus = { on: null as HTMLElement | null, selection: [] as unknown[] };
    const view = setup(api([starting(), person(MARA, "Mara Vell", { profile: { "story.role": "Guard" } })], overrides, capabilities), { checkLock, organizeCharacter, ...options }, undefined, window => {
      const prototype = window.HTMLElement.prototype as HTMLElement & { setSelectionRange(...range: unknown[]): void };
      prototype.focus = function () { if (!(this as unknown as HTMLButtonElement).disabled) focus.on = this; };
      prototype.setSelectionRange = (...range) => { focus.selection = range; };
      Object.defineProperty(window.document, "activeElement", { configurable: true, get: () => focus.on?.isConnected ? focus.on : window.document.body });
    });
    const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
    const organize = () => view.find("Organize with AI") as HTMLButtonElement, region = () => view.dialog.querySelector(".cast-organize")!;
    const locked = () => view.dialog.querySelector(".character-page-lock") !== null, drawn = () => view.dialog.querySelector(".character-page");
    const role = () => view.dialog.querySelector<HTMLInputElement>('[data-path="story.role"] input, [data-path="story.role"] textarea')!;
    /** Makes the next lock read wait for its answer. */
    const slowRead = () => { let answer!: (active: boolean) => void; checkLock.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; })); return (active: boolean) => answer(active); };
    return { ...view, focus, server, checkLock, organizeCharacter, tick, poll: () => tick(2000), organize, region, locked, drawn, role, slowRead };
  }

  it.each([true, false])("Organize with AI is disabled when the page opens during a generation (campaignPage %s)", async campaignPage => {
    const view = lockPage({ campaignPage }); view.server.active = true;
    await view.panel.open("starting"); await view.tick();
    expect(view.organize().disabled).toBe(true); expect(view.region().textContent).toContain(LOCK);
    view.server.active = false; view.click("Check again"); await view.tick();
    expect(view.organize().disabled).toBe(false); expect(view.region().textContent).not.toContain(LOCK);
    view.panel.dispose();
  });

  it("Organize with AI follows a generation that starts and ends while the page is open, and keeps an open proposal", async () => {
    const view = lockPage();
    await view.panel.open("starting"); await view.tick();
    view.organize().click(); await view.tick();
    const tick = view.region().querySelector<HTMLInputElement>('input[data-profile-path="story.role"]')!; tick.checked = false;
    view.server.active = true; await view.poll();
    expect(view.locked()).toBe(true); expect(view.organize().disabled).toBe(true); expect(view.region().textContent).toContain(LOCK);
    view.server.active = false; await view.poll();
    expect(view.locked()).toBe(false); expect(view.organize().disabled).toBe(false);
    expect(view.region().querySelector('input[data-profile-path="story.role"]')).toBe(tick); expect(tick.checked).toBe(false);
    view.panel.dispose();
  });

  it.each([["Organize", true], ["Organize", false], ["Apply", true], ["Apply", false]] as const)("%s that finds a generation shows the lock on the page (campaignPage %s)", async (step, campaignPage) => {
    const view = lockPage({ campaignPage });
    await view.panel.open("starting"); await view.tick();
    if (step === "Apply") { view.organize().click(); await view.tick(); }
    const asked = view.organizeCharacter.mock.calls.length;
    view.server.active = true; view.click(step === "Apply" ? "Apply selected" : "Organize with AI"); await view.tick();
    expect(view.locked()).toBe(true); expect(view.organize().disabled).toBe(true); expect(view.organizeCharacter).toHaveBeenCalledTimes(asked);
    view.server.active = false; view.click("Check again"); await view.tick();
    expect(view.locked()).toBe(false); expect(view.organize().disabled).toBe(false); expect(view.find("Apply selected") !== undefined).toBe(step === "Apply");
    view.panel.dispose();
  });

  it.each([true, false])("a save the server refuses for a generation also disables Organize with AI (campaignPage %s)", async campaignPage => {
    const view = lockPage({ campaignPage }, undefined, { editStartingProfile: vi.fn(async () => { throw refusedFor("generation_in_progress"); }) });
    await view.panel.open("starting"); await view.tick();
    view.editSection("Identity"); view.type("story.role", "Ranger"); view.click("Save"); await view.tick();
    expect(view.locked()).toBe(true); expect(view.organize().disabled).toBe(true);
    // The generation has ended by the next read: the refusal goes with the lock, and the edit is kept.
    if (campaignPage) view.click("Check again");
    await view.poll();
    expect(view.locked()).toBe(false); expect(view.organize().disabled).toBe(false); expect(view.dialog.textContent).not.toContain(LOCK);
    expect(view.role().value).toBe("Ranger");
    view.panel.dispose();
  });

  it.each([["castEditing() is false", { castEditing: () => false }, { castEditing: true }], ["the list's capability is false", {}, { castEditing: false }]] as const)("with cast editing off because %s, a generation shows on the open page within one poll", async (_name, options, capabilities) => {
    const view = lockPage(options, capabilities);
    await view.panel.open(); await view.tick();
    expect(view.dialog.textContent).toContain("Character editing for other Cast members is turned off for this installation."); expect(view.locked()).toBe(false);
    view.server.active = true; await view.poll();
    expect(view.locked()).toBe(true); expect(view.organize().disabled).toBe(true);
    view.server.active = false; await view.poll(); expect(view.locked()).toBe(false);
    view.click("Close"); let reads = view.checkLock.mock.calls.length; await view.tick(6000);
    expect(view.checkLock).toHaveBeenCalledTimes(reads); expect(vi.getTimerCount()).toBe(0);
    await view.panel.open(); await view.poll(); expect(view.checkLock).toHaveBeenCalledTimes(reads + 2);
    view.panel.dispose(); reads = view.checkLock.mock.calls.length; await view.tick(6000);
    expect(view.checkLock).toHaveBeenCalledTimes(reads); expect(vi.getTimerCount()).toBe(0);
  });

  it("closing while the list is still loading leaves no poll behind", async () => {
    let answer!: (value: unknown) => void;
    const view = lockPage({}, undefined, { list: () => new Promise(resolve => { answer = resolve; }) });
    const opening = view.panel.open(); await view.tick(); view.click("Close");
    answer({ revision: 1, boundary, capabilities: { castEditing: true }, characters: [], nextCursor: null }); await opening; await view.tick();
    expect(vi.getTimerCount()).toBe(0);
    view.panel.dispose();
  });

  it("the list is never polled", async () => {
    const view = lockPage();
    await view.panel.open(); await view.tick(6000);
    expect(view.checkLock).not.toHaveBeenCalled();
    view.click("Mara Vell"); await view.tick(); const opened = view.checkLock.mock.calls.length; await view.poll();
    expect(view.checkLock).toHaveBeenCalledTimes(opened + 1);
    view.click("Back to characters"); await view.tick(6000);
    expect(view.checkLock).toHaveBeenCalledTimes(opened + 1);
    view.panel.dispose();
  });

  it.each([true, false])("Nexus reads the lock when a page opens and does not poll (cast editing %s)", async castEditing => {
    const view = lockPage({ campaignPage: true, castEditing: () => castEditing });
    await view.panel.open("starting"); await view.tick(); expect(view.checkLock).toHaveBeenCalledTimes(1);
    view.server.active = true; await view.tick(6000);
    expect(view.checkLock).toHaveBeenCalledTimes(1); expect(view.locked()).toBe(false);
    view.panel.dispose();
  });

  it("a poll that finds no change leaves the page as it is", async () => {
    const view = lockPage();
    await view.panel.open(MARA); await view.tick();
    view.editSection("Identity"); const input = view.type("story.role", "Captain"), page = view.drawn();
    await view.tick(6000);
    expect(view.drawn()).toBe(page); expect(input.isConnected).toBe(true); expect(input.value).toBe("Captain");
    view.server.active = true; await view.poll(); const held = view.drawn(); expect(view.locked()).toBe(true);
    await view.tick(6000); expect(view.drawn()).toBe(held); expect(view.role().value).toBe("Captain");
    view.panel.dispose();
  });

  it("a poll that fails changes nothing", async () => {
    const view = lockPage();
    await view.panel.open(MARA); await view.tick();
    view.checkLock.mockRejectedValueOnce(new Error("offline")); await view.poll(); expect(view.locked()).toBe(false);
    view.server.active = true; await view.poll(); expect(view.locked()).toBe(true);
    view.checkLock.mockRejectedValueOnce(new Error("offline")); await view.poll(); expect(view.locked()).toBe(true);
    view.panel.dispose();
  });

  it("only one poll runs at a time", async () => {
    const view = lockPage();
    await view.panel.open(MARA); await view.tick(); const opened = view.checkLock.mock.calls.length, answer = view.slowRead();
    await view.tick(8000); expect(view.checkLock).toHaveBeenCalledTimes(opened + 1);
    answer(true); await view.tick(); expect(view.locked()).toBe(true);
    await view.poll(); expect(view.checkLock).toHaveBeenCalledTimes(opened + 2); expect(view.locked()).toBe(false);
    view.panel.dispose();
  });

  it("a poll waits while the page itself is reading the lock", async () => {
    const view = lockPage();
    await view.panel.open(MARA); await view.tick(); view.editSection("Identity"); view.type("story.role", "Captain");
    const reads = view.checkLock.mock.calls.length, answer = view.slowRead(); view.click("Save"); await view.tick(6000);
    expect(view.checkLock).toHaveBeenCalledTimes(reads + 1);
    answer(true); await view.tick(); expect(view.locked()).toBe(true);
    view.panel.dispose();
  });

  it("a late poll does not touch the page opened after it", async () => {
    const view = lockPage();
    await view.panel.open(MARA); await view.tick(); const answer = view.slowRead(); await view.poll();
    view.click("Iven Ash"); await view.tick(); const page = view.drawn();
    expect(page?.querySelector("h1")?.textContent).toBe("Iven Ash");
    answer(true); await view.tick();
    expect(view.drawn()).toBe(page); expect(view.locked()).toBe(false);
    view.panel.dispose();
  });

  it("a lock change keeps the focus, the selection and the text of an input in an open section", async () => {
    const view = lockPage();
    await view.panel.open(MARA); await view.tick(); view.editSection("Identity");
    const input = view.type("story.role", "Captain"); Object.assign(input, { selectionStart: 2, selectionEnd: 5, selectionDirection: "backward" }); input.focus();
    for (const active of [true, false]) {
      view.focus.selection = []; view.server.active = active; await view.poll(); expect(view.locked()).toBe(active);
      expect(view.role()).not.toBe(input); expect(view.focus.on).toBe(view.role()); expect(view.role().value).toBe("Captain"); expect(view.focus.selection).toEqual([2, 5, "backward"]);
      Object.assign(view.role(), { selectionStart: 2, selectionEnd: 5, selectionDirection: "backward" });
    }
    view.panel.dispose();
  });

  it("a lock change under an open menu leaves the focus at the menu, and Escape closes only the menu", async () => {
    const view = lockPage();
    await view.panel.open(MARA); await view.tick(); view.click("More actions");
    const items = () => [...view.dialog.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]; expect(view.focus.on).toBe(items()[0]);
    view.server.active = true; await view.poll();
    // Every action is off during a generation, so the menu's button has the focus.
    expect(items().length).toBeGreaterThan(0); expect(view.focus.on?.textContent).toBe("More actions");
    const escape = Object.assign(new view.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" }); view.focus.on!.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true); expect(items()).toHaveLength(0); expect(view.dialog.hasAttribute("open")).toBe(true); expect(view.focus.on?.textContent).toBe("More actions");
    view.panel.dispose();
  });

  it.each(["poll", "click"] as const)("when the lock clears by a %s, the focus on Check again moves to the page's heading", async how => {
    const view = lockPage(); view.server.active = true;
    await view.panel.open(MARA); await view.tick(); view.find("Check again")!.focus();
    if (how === "click") { view.click("Check again"); await view.tick(); expect(view.focus.on).toBe(view.find("Check again")); expect(view.locked()).toBe(true); }
    view.server.active = false; if (how === "click") { view.click("Check again"); await view.tick(); } else await view.poll();
    expect(view.locked()).toBe(false); expect(view.focus.on).toBe(view.dialog.querySelector(".character-page h1"));
    view.panel.dispose();
  });

  it("a section's button that goes off hands the focus to the section's heading", async () => {
    const view = lockPage();
    await view.panel.open(MARA); await view.tick(); [...view.dialog.querySelectorAll<HTMLButtonElement>('[data-section="Story"] button')].find(item => item.textContent === "Edit")!.focus();
    view.server.active = true; await view.poll();
    expect(view.focus.on?.textContent).toBe("Story"); expect(view.focus.on?.tagName).toBe("H2"); expect(view.focus.on?.isConnected).toBe(true);
    view.server.active = false; await view.poll(); expect(view.focus.on?.textContent).toBe("Story"); expect(view.focus.on?.isConnected).toBe(true);
    view.panel.dispose();
  });

  it("a lock change does not take the focus from outside the page", async () => {
    const view = lockPage();
    await view.panel.open(MARA); await view.tick();
    for (const target of [view.find("Close")!, null]) { view.focus.on = target; view.server.active = !view.server.active; await view.poll(); expect(view.locked()).toBe(view.server.active); expect(view.focus.on).toBe(target); }
    view.panel.dispose();
  });

  it("Flesh out keeps the focus in its direction", async () => {
    const mara = person(MARA, "Mara", { origin: { kind: "discovered" } });
    const view = lockPage({}, undefined, { fleshOutPreview: vi.fn(), detail: async () => detailOf(mara, { castEditing: true }) });
    await view.panel.open(MARA); await view.tick(); view.dialog.querySelector<HTMLButtonElement>("button[aria-controls='cast-flesh-out']")!.click();
    const fact = () => view.dialog.querySelector<HTMLTextAreaElement>("#flesh-out-direction")!; fact().focus(); const before = fact();
    view.server.active = true; await view.poll();
    // The direction is off during a generation; the focus stays on the page.
    expect(fact()).not.toBe(before); expect(view.focus.on?.isConnected).toBe(true); expect(view.dialog.querySelector(".character-page")!.contains(view.focus.on)).toBe(true);
    view.panel.dispose();
  });

  it("Undo merge, Retract fact and Restore fact follow the lock", async () => {
    const turn = { kind: "turn", turnNumber: 1, quote: "A guard.", invalidated: false }, observation = (id: string) => ({ id, field: "story.role", mode: "observation", value: "Guard", evidence: turn });
    const mara = person(MARA, "Mara", { origin: { kind: "discovered" }, activeMerges: [{ mergeEventId: "m1", sourceCharacterId: SERA, sourceName: "Sera", canUndo: true }, { mergeEventId: "m2", sourceCharacterId: IVEN, sourceName: "Old", canUndo: false }] });
    const capabilities = { castEditing: true, castLifecycle: 1, castObservationDecisions: true };
    const view = lockPage({}, capabilities, { lifecycle: {}, detail: async () => detailOf(mara, capabilities, { observations: [observation("a"), observation("b")],
      observationDecisionStatus: [{ observationId: "a", state: "active" }, { observationId: "b", state: "retracted", retractionEventId: "r" }] }) });
    const off = () => ["Undo merge", "Retract fact", "Restore fact"].flatMap(text => view.buttons().filter(item => item.textContent === text).map(item => item.disabled));
    view.server.active = true; await view.panel.open(MARA); await view.tick(); expect(off()).toEqual([true, true, true, true]);
    view.server.active = false; await view.poll(); expect(off()).toEqual([false, true, false, false]);
    // An edit in progress does not decide what the lock change turns on.
    view.server.active = true; await view.poll(); expect(off()).toEqual([true, true, true, true]);
    view.server.active = false; view.click("Check again"); await view.tick(); expect(off()).toEqual([false, true, false, false]);
    view.editSection("Identity"); view.type("story.role", "Captain"); view.server.active = true; await view.poll(); view.server.active = false; await view.poll();
    expect(off()).toEqual([false, true, false, false]);
    view.panel.dispose();
  });

  it.each(["Pin", "Ignore"])("%s refused for a generation shows only the lock", async action => {
    const view = lockPage({}, undefined, { edit: vi.fn(async () => { throw refusedFor("cast_generation_active"); }) });
    await view.panel.open(MARA); await view.tick(); if (action === "Ignore") view.click("More actions"); view.click(action); await view.tick();
    expect(view.locked()).toBe(true); expect(view.dialog.textContent).not.toContain("This character changed");
    view.panel.dispose();
  });

  it("Flesh out refused for a generation shows the lock, and drops it when the lock clears", async () => {
    const mara = person(MARA, "Mara", { origin: { kind: "discovered" } }), evidence = { evidenceId: "e", turnNumber: 1, quote: "A guard." };
    const fleshOutPreview = vi.fn(async () => ({ boundary, castRevision: 1, characterRevision: 1, profileRevision: null, proposals: [{ path: "story.role", value: "Guard", tag: "story", evidence: [evidence] }], omitted: [] }));
    const edit = vi.fn(async () => { throw refusedFor("cast_generation_active"); });
    const view = lockPage({}, undefined, { fleshOutPreview, edit, detail: async () => detailOf(mara, { castEditing: true }) });
    await view.panel.open(MARA); await view.tick(); view.dialog.querySelector<HTMLButtonElement>("button[aria-controls='cast-flesh-out']")!.click();
    [...view.dialog.querySelectorAll<HTMLButtonElement>(".cast-flesh-out > button")].find(item => item.textContent === "Generate complete character")!.click(); await view.tick();
    view.click("Save selected"); await view.tick(); expect(edit).toHaveBeenCalledTimes(1);
    const region = () => view.dialog.querySelector(".cast-flesh-out")!.textContent;
    expect(view.locked()).toBe(true); expect(region()).toContain(LOCK); expect(region()).not.toContain("This character changed");
    await view.poll(); expect(view.locked()).toBe(false); expect(region()).not.toContain(LOCK);
    view.panel.dispose();
  });

  it("a late poll does not undo a newer reading of the lock", async () => {
    const view = lockPage();
    await view.panel.open(MARA); await view.tick();
    view.editSection("Identity"); view.type("story.role", "Captain"); const answer = view.slowRead(); await view.poll();
    view.server.active = true; view.click("Save"); await view.tick(); expect(view.locked()).toBe(true);
    answer(false); await view.tick(); expect(view.locked()).toBe(true);
    view.panel.dispose();
  });
});

describe("the Add form", () => {
  const ASK = "Discard the new name?";
  async function addForm(overrides: Record<string, unknown> = {}) {
    const view = setup(api([person(MARA, "Mara")], overrides));
    await view.panel.open(); view.click("Add character"); await view.settle();
    const input = () => view.dialog.querySelector<HTMLInputElement>("#cast-name")!;
    const typeName = (value: string) => { input().value = value; input().dispatchEvent(new view.window.Event("input")); };
    const submit = () => view.dialog.querySelector("form")!.dispatchEvent(new view.window.Event("submit", { cancelable: true }));
    const escape = () => view.dialog.dispatchEvent(new view.window.Event("cancel", { cancelable: true }));
    const unload = () => { const event = new view.window.Event("beforeunload", { cancelable: true }); view.window.dispatchEvent(event); return event.defaultPrevented; };
    return { ...view, input, typeName, submit, escape, unload };
  }

  it("asks before Back, Close or Escape leaves a typed name", async () => {
    const view = await addForm(); expect(view.unload()).toBe(false);
    view.typeName("Sera"); expect(view.unload()).toBe(true);
    for (const leave of [() => view.click("Back to characters"), () => view.click("Close"), view.escape]) {
      leave(); await view.settle(); expect(view.dialog.textContent).toContain(ASK);
      // The form cannot be used while the question is open.
      expect(view.dialog.querySelector("form")!.closest("[inert]")).not.toBeNull();
      const focus = vi.fn(); view.input().focus = focus;
      view.click("Keep editing"); await view.settle();
      expect(view.dialog.textContent).not.toContain(ASK); expect(view.input().value).toBe("Sera"); expect(focus).toHaveBeenCalled(); expect(view.dialog.querySelector("[inert]")).toBeNull();
    }
    view.click("Back to characters"); await view.settle(); view.click("Discard"); await view.settle();
    expect(view.card("Mara")).toBeDefined(); expect(view.unload()).toBe(false);
    view.panel.requestClose(); expect(view.dialog.hasAttribute("open")).toBe(false);
  });

  it.each(["", "   "])("does not ask about an empty name (%j)", async name => {
    const view = await addForm(); view.typeName(name); view.click("Back to characters"); await view.settle();
    expect(view.dialog.textContent).not.toContain(ASK); expect(view.card("Mara")).toBeDefined();
    view.click("Add character"); await view.settle(); view.typeName(name); view.click("Close");
    expect(view.dialog.hasAttribute("open")).toBe(false);
  });

  it("does not ask about a saved name, and leaving waits for the save", async () => {
    let finish!: (value: unknown) => void;
    const created = person(SERA, "Sera"), view = await addForm({ create: vi.fn(() => new Promise(resolve => { finish = resolve; })), detail: async () => detailOf(created) });
    view.typeName("Sera"); view.submit(); await view.settle(); expect(view.input().readOnly).toBe(true);
    for (const leave of ["Back to characters", "Close"]) { view.click(leave); await view.settle(); expect(view.dialog.textContent).not.toContain(ASK); expect(view.input().isConnected).toBe(true); }
    finish({ revision: 2, boundary, character: created });
    await vi.waitFor(() => expect(view.dialog.querySelector(".character-page h1")?.textContent).toBe("Sera"));
    expect(view.dialog.textContent).not.toContain(ASK); view.click("Close"); expect(view.dialog.hasAttribute("open")).toBe(false);
  });

  it("asks again after a failed save", async () => {
    const view = await addForm({ create: vi.fn(async () => { throw new Error("offline"); }) });
    view.typeName("Sera"); view.submit(); await vi.waitFor(() => expect(view.dialog.textContent).toContain("offline"));
    expect(view.input().readOnly).toBe(false);
    view.click("Back to characters"); await view.settle(); expect(view.dialog.textContent).toContain(ASK);
    view.panel.dispose();
  });
});

describe("Add character during a search", () => {
  function searching(options: Record<string, unknown> = {}) {
    vi.useFakeTimers();
    const created = person(SERA, "Sera"), answer = { revision: 4, boundary, capabilities: { castEditing: true }, characters: [person(MARA, "Mara")], nextCursor: null };
    const list = vi.fn(async (_campaign: string, _input?: unknown): Promise<typeof answer> => answer), create = vi.fn(async () => ({ revision: 5, boundary, character: created }));
    const view = setup(api([], { list, create, detail: async () => detailOf(created) }), options), tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
    const typeSearch = (value: string) => { const search = view.dialog.querySelector<HTMLInputElement>("#cast-search")!; search.value = value; search.dispatchEvent(new view.window.Event("input")); };
    const input = () => view.dialog.querySelector<HTMLInputElement>("#cast-name")!;
    const typeName = (value: string) => { input().value = value; input().dispatchEvent(new view.window.Event("input")); };
    const save = async () => { view.dialog.querySelector("form")!.dispatchEvent(new view.window.Event("submit", { cancelable: true })); await tick(); };
    /** Opens Add character while the search's own answer is still out. */
    const addWhileLoading = async () => { await view.panel.open(); typeSearch("mar"); list.mockImplementationOnce(() => new Promise(() => {})); await tick(250); expect(list).toHaveBeenCalledTimes(2); view.click("Add character"); await tick(); };
    const opened = () => view.dialog.querySelector(".character-page h1")?.textContent;
    return { ...view, list, create, tick, typeSearch, input, typeName, save, addWhileLoading, opened };
  }

  it("saves, and warns about a name that is taken", async () => {
    const view = searching(); await view.addWhileLoading();
    view.typeName("Mara"); expect(view.dialog.textContent).toContain("A character with this name already exists.");
    view.typeName("Sera"); expect(view.dialog.textContent).not.toContain("already exists"); await view.save();
    expect(view.create).toHaveBeenCalledWith("campaign", expect.objectContaining({ name: "Sera", expectedCastRevision: 4 })); expect(view.opened()).toBe("Sera");
    view.panel.dispose();
  });

  it("warns once about a taken name when the cast is only read by Save", async () => {
    const view = searching(); let answer!: () => void; const ready = await view.list("campaign"); view.list.mockClear();
    await view.panel.open(); view.typeSearch("mar"); view.list.mockImplementationOnce(() => new Promise(() => {})); await view.tick(250);
    view.list.mockImplementationOnce(() => new Promise(resolve => { answer = () => resolve(ready); })); view.click("Add character"); await view.tick();
    view.typeName("Mara"); await view.save(); expect(view.create).not.toHaveBeenCalled(); expect(view.list).toHaveBeenCalledTimes(3);
    answer(); await view.tick(); expect(view.create).not.toHaveBeenCalled(); expect(view.dialog.textContent).toContain("A character with this name already exists. You can still save.");
    await view.save(); expect(view.create).toHaveBeenCalledTimes(1); expect(view.opened()).toBe("Sera");
    view.panel.dispose();
  });

  it("shows why Save failed when the cast cannot be read, and reads it again on the next Save", async () => {
    const view = searching(); await view.panel.open(); view.typeSearch("mar"); view.list.mockImplementationOnce(() => new Promise(() => {})); await view.tick(250);
    view.list.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline")); view.click("Add character"); await view.tick();
    view.typeName("Sera"); await view.save();
    expect(view.dialog.querySelector(".cast-add [role=alert]")?.textContent).toBe("offline"); expect(view.create).not.toHaveBeenCalled(); expect(view.input().value).toBe("Sera"); expect(view.input().readOnly).toBe(false);
    await view.save(); expect(view.create).toHaveBeenCalledTimes(1); expect(view.opened()).toBe("Sera");
    view.panel.dispose();
  });

  it("opens when the search delay ends during a slow lock read, and keeps the search text", async () => {
    const view = searching({ checkLock: () => new Promise(resolve => setTimeout(() => resolve(false), 1000)) });
    await view.panel.open(); view.typeSearch("mar"); view.click("Add character"); await view.tick(500);
    expect(view.dialog.querySelector('#cast-title')?.textContent).toBe("Add character"); expect(view.dialog.querySelector('[role="status"]')?.textContent).toBe("Loading…"); expect(view.list).toHaveBeenCalledTimes(1);
    await view.tick(500); expect(view.input()).not.toBeNull(); expect(view.list).toHaveBeenCalledTimes(1);
    view.click("Back to characters"); await view.tick(); expect(view.list).toHaveBeenLastCalledWith("campaign", { query: "mar", filter: "all" });
    view.panel.dispose();
  });

  it.each([true, false])("says why it does not open during a generation, and can be opened afterwards (campaignPage %s)", async campaignPage => {
    let active = true; const view = searching({ campaignPage, checkLock: async () => active });
    await view.panel.open(); view.click("Add character"); await view.tick();
    expect(view.input()).toBeNull(); expect(view.dialog.textContent).toContain("Finish or resolve the current generation before editing characters.");
    active = false; view.click("Back to characters"); await view.tick(); view.click("Add character"); await view.tick(); expect(view.input()).not.toBeNull();
    view.panel.dispose();
  });
});

describe("text typed just before leaving the list", () => {
  function searching(options: Record<string, unknown> = {}, nextCursor: string | null = null) {
    const people = [person(MARA, "Mara"), person(SERA, "Dana")];
    const list = vi.fn(async (_campaign: string, input: { query?: string }) => ({ revision: 1, boundary, capabilities: { castEditing: true, castPresets: true }, characters: people.filter(item => item.name.toLowerCase().includes(input.query ?? "")), nextCursor }));
    const view = setup(api(people, { list, worldChoices: async () => ({ characters: [] }), fromWorldPreview: vi.fn(), fromWorld: vi.fn() }), options);
    const search = () => view.dialog.querySelector<HTMLInputElement>("#cast-search")!;
    const typeSearch = (value: string) => { search().value = value; search().dispatchEvent(new view.window.Event("input")); };
    return { ...view, list, search, typeSearch };
  }

  it.each([0, 1000])("is still there after Add from world (lock read of %i ms)", async delay => {
    vi.useFakeTimers();
    const view = searching({ checkLock: () => new Promise(resolve => setTimeout(() => resolve(false), delay)) });
    await view.panel.open(); view.typeSearch("dan"); const title = vi.fn(); view.window.HTMLElement.prototype.focus = function () { title(this.id); };
    view.click("Add from world"); expect(view.dialog.querySelector('[role="status"]')?.textContent).toBe("Loading…"); expect(title).toHaveBeenLastCalledWith("cast-title");
    await vi.advanceTimersByTimeAsync(1500); expect(view.dialog.textContent).not.toContain("Loading…");
    expect(view.dialog.querySelector("#cast-title")?.textContent).toBe("Add from world");
    view.click("Back to characters"); await vi.advanceTimersByTimeAsync(0);
    expect(view.search().value).toBe("dan"); expect(view.list).toHaveBeenLastCalledWith("campaign", { query: "dan", filter: "all" });
    expect(view.card("Dana")).toBeDefined(); expect(view.card("Mara")).toBeUndefined();
    view.panel.dispose();
  });

  it("Load more before the search has run starts the new list instead of continuing the old one", async () => {
    const view = searching({}, "next");
    await view.panel.open(); view.click("Load more characters"); await view.settle();
    expect(view.list).toHaveBeenLastCalledWith("campaign", { query: "", filter: "all", cursor: "next" });
    view.typeSearch("dan"); view.click("Load more characters"); await view.settle();
    expect(view.list).toHaveBeenLastCalledWith("campaign", { query: "dan", filter: "all" }); expect(view.search().value).toBe("dan");
    view.panel.dispose();
  });
});

describe("needs attention", () => {
  const LOCK = "Finish or resolve the current generation before editing characters.";
  const ASK = "Discard the new name?";
  const refused = (statusCode: number, domainCode: string) => Object.assign(new Error("Refused."), { statusCode, domainCode });
  type Suggestion = { answer: "same_as" | "new_character" | "not_a_character" | null; targets: { characterId: string; reason: "exact_name" }[] };
  const identity = (name: string, suggestion: Suggestion, observations: unknown[] = []) => ({ id: crypto.randomUUID(), reason: "identity_needs_review", suggestion,
    proposal: { localKey: name, name, aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: `${name} speaks.` }], observations },
    source: { turnId: crypto.randomUUID(), turnNumber: 2, narrationRevision: 0, sourceHash: "a".repeat(64) } });
  const same = (characterId: string): Suggestion => ({ answer: "same_as", targets: [{ characterId, reason: "exact_name" }] });
  const fresh: Suggestion = { answer: "new_character", targets: [] }, nobody: Suggestion = { answer: "not_a_character", targets: [] }, unsure: Suggestion = { answer: null, targets: [] };
  type Resolve = { action: string; characterId?: string; expectedCastRevision: number; expectedReviewRevision: number };
  /** A cast whose review list, revisions and fences move with every write. */
  function reviewServer(pending: ReturnType<typeof identity>[], details: unknown[] = []) {
    const people = [person(MARA, "Mara Vell"), person(SERA, "Sera")], items = [...pending], hidden = new Map<string, typeof items[number]>(), rules: string[] = [];
    const capabilities = { castEditing: true, castReviewDecisions: true, castReviewDecisionReadVersion: 1 };
    let revision = 1, reviewRevision = 0;
    const take = (id: string) => items.splice(items.findIndex(entry => entry.id === id), 1)[0]!;
    const check = (input: { expectedCastRevision: number; expectedReviewRevision: number }) => { if (input.expectedCastRevision !== revision || input.expectedReviewRevision !== reviewRevision) throw refused(409, "cast_revision_conflict"); };
    return { ...api(people, {}, capabilities), people, rules, bump: () => { revision++; },
      list: vi.fn(async (_campaign?: string, query?: { filter?: string }) => ({ revision, boundary, capabilities, characters: query?.filter === "conflicts" ? [] : [...people], nextCursor: null })),
      detail: vi.fn(async (_campaign: string, id: string) => ({ ...detailOf(people.find(entry => entry.id === id)!, capabilities), revision })),
      candidates: vi.fn(async () => ({ revision, boundary, candidates: [...items.map(entry => ({ ...entry, reviewRevision })), ...details], nextCursor: null, counts: { identities: items.length, details: details.length } })),
      resolveCandidate: vi.fn(async (_campaign: string, id: string, input: Resolve) => {
        check(input); const entry = take(id); revision++;
        let character = people.find(known => known.id === input.characterId);
        if (!character) { character = person(crypto.randomUUID(), entry.proposal.name, { origin: { kind: "discovered" } }); people.push(character); }
        return { candidateId: id, character, revision, boundary, observationIds: [] };
      }),
      reviewDecision: vi.fn(async (_campaign: string, id: string, input: Resolve) => {
        check(input);
        if (input.action === "restore") { items.push(hidden.get(id)!); hidden.delete(id); } else hidden.set(id, take(id));
        return { decisionId: crypto.randomUUID(), candidateId: id, reviewRevision: ++reviewRevision, revision, boundary, disposition: input.action };
      }),
      edit: vi.fn(async (_campaign: string, id: string, body: { name?: string }) => {
        const character = people.find(entry => entry.id === id)!; Object.assign(character, body.name ? { name: body.name } : {}, { revision: (character.revision as number) + 1 });
        return { revision: ++revision, boundary, character };
      }),
      nonCharacterRules: { list: vi.fn(async () => ({ rules: [...rules] })), add: vi.fn(async (_campaign: string, phrase: string) => { rules.push(phrase); return { rules: [...rules] }; }),
        remove: vi.fn(async (_campaign: string, phrase: string) => { rules.splice(rules.indexOf(phrase), 1); return { rules: [...rules] }; }) },
      workspaceStatus: async () => ({ revision, boundary, capabilities: { autoMatch: true }, counts: { identities: 40, details: 40, conflicts: 0 }, characterMatching: { setting: "confident_v3", effective: "confident_v3", limitedBy: null } }) };
  }
  async function attention(server: ReturnType<typeof reviewServer>, options: Record<string, unknown> = {}) {
    const focused: Element[] = [];
    const view = setup(server, options, undefined, window => { window.HTMLElement.prototype.focus = function () { focused.push(this); }; });
    const cards = () => [...view.dialog.querySelectorAll<HTMLElement>(".review-group")];
    const group = (name: string) => cards().find(entry => entry.querySelector("h4")?.textContent === name)!;
    const answerButton = (name: string, text: string) => [...group(name).querySelectorAll("button")].find(entry => entry.textContent === text)!;
    const answer = (name: string, text: string) => answerButton(name, text).click();
    const status = () => view.dialog.querySelector('.review-result [role="status"]')?.textContent ?? "";
    const typeName = (value: string) => { const input = view.dialog.querySelector<HTMLInputElement>("#review-create-name")!; input.value = value; input.dispatchEvent(new view.window.Event("input")); };
    const create = () => view.dialog.querySelector("form")!.dispatchEvent(new view.window.Event("submit", { cancelable: true }));
    const title = () => view.dialog.querySelector("#cast-title")?.textContent;
    await view.panel.open();
    view.buttons().find(entry => entry.textContent?.startsWith("Needs attention"))!.click();
    await vi.waitFor(() => { expect(title()).toBe("Needs attention"); expect(view.dialog.textContent).not.toContain("Loading"); });
    return { ...view, focused, cards, group, answerButton, answer, status, typeName, create, title };
  }

  it("shows groups, withheld details and conflicts in that order, counted by the list read", async () => {
    const detail = { ...identity("Mara Vell", unsure), resolvedCharacterId: MARA, details: [{ observationIndex: 0, field: "story.role", value: "guide", quote: "q", reason: "unverified", sourceHash: "a".repeat(64) }] };
    const view = await attention(reviewServer([identity("Sera", same(SERA)), identity("Someone", unsure)], [detail]));
    expect([...view.dialog.querySelectorAll("h3")].map(entry => entry.textContent)).toEqual(["Identity questions (2)", "Withheld details (1)", "Conflicts (0)"]);
    const note = "Names you confirm can be matched automatically next time. You can remove them on the character's page.";
    expect([...view.dialog.querySelectorAll("p")].filter(entry => entry.textContent === note)).toHaveLength(1);
    expect(view.cards().map(entry => entry.querySelector("h4")?.textContent)).toEqual(["Sera", "Someone"]);
    expect(view.find("Mara Vell · Role · turn 2")).toBeDefined();
    view.panel.requestClose();
  });

  it("opens on the screen's title, from the list and back from the review of one item at a time", async () => {
    const view = await attention(reviewServer([])), onTitle = () => view.title() === "Needs attention" && view.focused.at(-1) === view.dialog.querySelector("#cast-title");
    expect(onTitle()).toBe(true);
    view.click("Review identity questions and details"); await vi.waitFor(() => expect(view.focused.at(-1)?.textContent).toBe("Nothing needs review."));
    view.click("Back to characters"); expect(onTitle()).toBe(true);
    // Reading the list does not move the focus again.
    await vi.waitFor(() => expect(view.dialog.textContent).not.toContain("Loading")); expect(onTitle()).toBe(true);
    view.panel.requestClose();
  });

  it("saves an answer, reports it and moves focus to the next group, then to the list heading", async () => {
    const view = await attention(reviewServer([identity("Sera", same(SERA)), identity("Mara", same(MARA))]));
    view.answer("Sera", "Accept"); await vi.waitFor(() => expect(view.focused.at(-1)?.textContent).toBe("Mara"));
    expect(view.status()).toBe("Saved “Sera” as Sera.");
    view.answer("Mara", "Accept"); await vi.waitFor(() => expect(view.focused.at(-1)?.textContent).toBe("Identity questions (0)"));
    expect(view.status()).toBe("Saved “Mara” as Mara Vell."); expect(view.dialog.textContent).toContain("No identity questions.");
    view.panel.requestClose();
  });

  it("Accept all keeps a changed card as the user left it, until the panel is closed", async () => {
    const server = reviewServer([identity("Sera", same(SERA)), identity("Mara", same(MARA))]), view = await attention(server);
    const choice = (kind: string) => view.group("Mara").querySelector<HTMLInputElement>(`input[value="${kind}"]`)!;
    choice("not_a_character").dispatchEvent(new view.window.Event("change"));
    view.click("Accept all suggestions (1)"); await vi.waitFor(() => expect(view.status()).toBe("Saved 1 group. 1 group is left to answer."));
    await vi.waitFor(() => expect(view.cards()).toHaveLength(1));
    expect(choice("not_a_character").checked).toBe(true); expect(view.find("Accept all suggestions (0)")?.disabled).toBe(true);
    expect(server.resolveCandidate).toHaveBeenCalledTimes(1); expect(server.reviewDecision).not.toHaveBeenCalled(); expect(server.rules).toEqual([]);
    view.panel.requestClose(); await view.panel.open();
    view.buttons().find(entry => entry.textContent?.startsWith("Needs attention"))!.click(); await vi.waitFor(() => expect(view.cards()).toHaveLength(1));
    expect(choice("same_as").checked).toBe(true); expect(view.find("Accept all suggestions (1)")?.disabled).toBe(false);
    view.panel.requestClose();
  });

  it.each([["Accept", "same_as"], ["Dismiss", "same_as"], ["Accept", null], ["Dismiss", null]] as const)("after %s and Undo, a changed card shows its suggestion again (%s)", async (how, suggested) => {
    const view = await attention(reviewServer([identity("Mara", suggested ? same(MARA) : unsure)]));
    const checked = () => [...view.group("Mara").querySelectorAll<HTMLInputElement>('input[type="radio"]')].filter(entry => entry.checked).map(entry => entry.value);
    view.group("Mara").querySelector('input[value="not_a_character"]')!.dispatchEvent(new view.window.Event("change")); expect(checked()).toEqual(["not_a_character"]);
    view.answer("Mara", how); await vi.waitFor(() => expect(view.dialog.textContent).toContain("No identity questions."));
    view.click("Undo"); await vi.waitFor(() => { expect(view.status()).toBe("Undone. It is back in review."); expect(view.cards()).toHaveLength(1); });
    expect(checked()).toEqual(suggested ? [suggested] : []);
    view.panel.requestClose();
  });

  it("a created character's choice is dropped, also when its passage comes back to review", async () => {
    const orla = identity("Orla", unsure), server = reviewServer([orla]), view = await attention(server), read = server.candidates.getMockImplementation()!;
    view.group("Orla").querySelector('input[value="new_character"]')!.dispatchEvent(new view.window.Event("change"));
    view.answer("Orla", "Accept"); view.click("Back to review"); await vi.waitFor(() => expect(view.cards()).toHaveLength(1));
    // Nothing was created yet, so the choice is still there.
    expect(view.group("Orla").querySelector<HTMLInputElement>('input[value="new_character"]')!.checked).toBe(true);
    view.answer("Orla", "Accept"); view.create(); await vi.waitFor(() => expect(view.dialog.querySelector(".character-page h1")?.textContent).toBe("Orla"));
    server.candidates.mockImplementation(async () => ({ ...await read(), candidates: [{ ...orla, reviewRevision: 0 }] }));
    view.click("Back to review"); await vi.waitFor(() => expect(view.cards()).toHaveLength(1));
    expect(view.group("Orla").querySelector<HTMLInputElement>('input[value="new_character"]')!.checked).toBe(false);
    view.panel.requestClose();
  });

  it("New character opens a form with the story's details; the new page leads back to review", async () => {
    const server = reviewServer([identity("Orla", fresh, [{ field: "story.role", value: "gatekeeper", mode: "fact", quote: "Orla keeps the gate." }])]), view = await attention(server);
    view.answer("Orla", "Accept");
    expect(view.dialog.querySelector<HTMLInputElement>("#review-create-name")?.value).toBe("Orla");
    expect(view.dialog.textContent).toContain("Role: gatekeeper"); expect(view.dialog.textContent).toContain("Orla keeps the gate.");
    expect(server.resolveCandidate).not.toHaveBeenCalled();
    view.create();
    await vi.waitFor(() => expect(view.dialog.querySelector(".character-page h1")?.textContent).toBe("Orla"));
    expect(server.resolveCandidate).toHaveBeenCalledTimes(1); expect(server.edit).not.toHaveBeenCalled();
    expect(view.find("Back to characters")).toBeUndefined();
    view.click("Back to review"); await vi.waitFor(() => expect(view.dialog.textContent).toContain("No identity questions."));
    view.panel.requestClose();
  });

  it("saves a changed name on the new character after creating it", async () => {
    const server = reviewServer([identity("Orla", fresh)]), view = await attention(server);
    view.answer("Orla", "Accept"); view.typeName("Orla Finn"); view.create();
    await vi.waitFor(() => expect(view.dialog.querySelector(".character-page h1")?.textContent).toBe("Orla Finn"));
    expect(server.edit).toHaveBeenCalledWith("campaign", server.people[2]!.id, expect.objectContaining({ name: "Orla Finn", expectedCastRevision: 2, expectedCharacterRevision: 1, expectedBoundary: boundary }));
    expect(view.find("Keep editing")).toBeUndefined();
    view.panel.requestClose();
  });

  it("renames a world-seeded character through its own endpoint", async () => {
    const server = reviewServer([identity("Orla", fresh)]), resolve = server.resolveCandidate.getMockImplementation()!, profile = characterProfileSchema.parse({});
    server.resolveCandidate.mockImplementation(async (...args) => {
      const result = await resolve(...args);
      Object.assign(result.character, { origin: { kind: "world", entityId: "orla", worldVersionId: MARA }, campaignProfile: profile,
        originProfile: { seedEventId: MARA, worldVersionId: MARA, entityId: "orla", rosterName: "Orla", rosterAliases: [], legacyCharacterText: "", profile, evidence: { kind: "world", worldVersionId: MARA, sourcePath: "/characters/0" } } });
      return result;
    });
    const editAuthoredProfile = vi.fn(async (_campaign: string, id: string, _body: unknown) => ({ revision: 3, boundary, character: server.people.find(entry => entry.id === id)! }));
    const view = await attention(Object.assign(server, { editAuthoredProfile }));
    view.answer("Orla", "Accept"); view.typeName("Orla Finn"); view.create();
    await vi.waitFor(() => expect(view.dialog.querySelector(".character-page")).not.toBeNull());
    expect(editAuthoredProfile).toHaveBeenCalledTimes(1);
    expect(editAuthoredProfile.mock.calls[0]![2]).toMatchObject({ expectedCastRevision: 2, expectedCharacterRevision: 1 }); expect(JSON.stringify(editAuthoredProfile.mock.calls[0]![2])).toContain("Orla Finn");
    expect(server.edit).not.toHaveBeenCalled();
    view.panel.requestClose();
  });

  it("opens the page and says so when the new name was not saved", async () => {
    const server = reviewServer([identity("Orla", fresh)]); server.edit.mockRejectedValue(refused(409, "cast_revision_conflict"));
    const view = await attention(server);
    view.answer("Orla", "Accept"); view.typeName("Orla Finn"); view.create();
    await vi.waitFor(() => expect(view.dialog.querySelector(".cast-page-feedback")?.textContent).toBe("The character was created as “Orla”. The new name was not saved."));
    expect(view.dialog.querySelector(".character-page h1")?.textContent).toBe("Orla"); expect(view.find("Back to review")).toBeDefined();
    view.panel.requestClose();
  });

  it("keeps the form and the name when the server refuses every passage", async () => {
    const server = reviewServer([identity("Orla", fresh)]); server.resolveCandidate.mockRejectedValue(refused(422, "cast_invalid_request"));
    const view = await attention(server);
    view.answer("Orla", "Accept"); view.typeName("Orla Finn"); view.create();
    await vi.waitFor(() => expect(view.dialog.querySelector('form [role="alert"]')?.textContent).toBe("“Orla” could not be saved from this passage and is still in review. You can dismiss it, or add the character yourself."));
    expect(view.dialog.querySelector<HTMLInputElement>("#review-create-name")?.value).toBe("Orla Finn");
    view.panel.dispose();
  });

  it("reads the review again after a failed create, and creates from the new revision", async () => {
    const server = reviewServer([identity("Orla", fresh)]), view = await attention(server);
    view.answer("Orla", "Accept"); server.bump(); view.create();
    await vi.waitFor(() => expect(view.dialog.querySelector('form [role="alert"]')?.textContent).toBe("The story or characters changed. Check the details and create the character again."));
    expect(server.resolveCandidate).toHaveBeenCalledTimes(1);
    view.create(); await vi.waitFor(() => expect(view.dialog.querySelector(".character-page h1")?.textContent).toBe("Orla"));
    expect(server.resolveCandidate.mock.calls.map(call => call[2].expectedCastRevision)).toEqual([1, 2]);
    view.panel.requestClose();
  });

  it("returns to the list instead of creating twice when a lost response had saved the character", async () => {
    const server = reviewServer([identity("Orla", fresh)]), resolve = server.resolveCandidate.getMockImplementation()!;
    server.resolveCandidate.mockImplementation(async (...args) => { await resolve(...args); throw new Error("offline"); });
    const view = await attention(server);
    view.answer("Orla", "Accept"); view.create();
    await vi.waitFor(() => expect(view.status()).toBe("“Orla” may already be in the cast. Passages that were not saved are still here."));
    expect(view.title()).toBe("Needs attention"); expect(server.resolveCandidate).toHaveBeenCalledTimes(1);
    view.panel.requestClose();
  });

  it("a lock keeps the create form open with the lock copy", async () => {
    let active = false;
    const server = reviewServer([identity("Orla", fresh)]), view = await attention(server, { checkLock: async () => active });
    view.answer("Orla", "Accept"); active = true; view.create();
    await vi.waitFor(() => expect(view.dialog.querySelector('form [role="alert"]')?.textContent).toBe(LOCK));
    expect(server.resolveCandidate).not.toHaveBeenCalled();
    active = false; view.create(); await vi.waitFor(() => expect(view.dialog.querySelector(".character-page h1")?.textContent).toBe("Orla"));
    view.panel.requestClose();
  });

  it("asks before Back, Close or Escape leaves a form with a changed name", async () => {
    const server = reviewServer([identity("Orla", fresh)]), view = await attention(server);
    const escape = () => view.dialog.dispatchEvent(new view.window.Event("cancel", { cancelable: true }));
    const unload = () => { const event = new view.window.Event("beforeunload", { cancelable: true }); view.window.dispatchEvent(event); return event.defaultPrevented; };
    view.answer("Orla", "Accept"); expect(unload()).toBe(false); view.typeName("Orla Finn"); expect(unload()).toBe(true);
    for (const leave of [() => view.click("Back to review"), () => view.click("Close"), escape]) {
      leave(); await view.settle(); expect(view.dialog.textContent).toContain(ASK);
      view.click("Keep editing"); await view.settle();
      expect(view.dialog.textContent).not.toContain(ASK); expect(view.dialog.querySelector<HTMLInputElement>("#review-create-name")?.value).toBe("Orla Finn");
    }
    // Escape on the question keeps editing.
    escape(); await view.settle(); escape(); await view.settle(); expect(view.dialog.textContent).not.toContain(ASK); expect(view.title()).toBe("New character");
    view.click("Back to review"); await view.settle(); view.click("Discard");
    await vi.waitFor(() => expect(view.cards()).toHaveLength(1));
    view.answer("Orla", "Accept"); view.click("Close"); await view.settle(); expect(view.dialog.hasAttribute("open")).toBe(false);
    expect(server.resolveCandidate).not.toHaveBeenCalled();
  });

  it.each([
    ["Accept", "The guard", nobody, "Not a character: “The guard”. Saved to the campaign's \"Not characters\" list."],
    ["Dismiss", "Someone", unsure, "Dismissed “Someone”."]
  ] as const)("Undo after %s brings the group back", async (action, name, suggestion, message) => {
    const server = reviewServer([identity(name, suggestion)]), view = await attention(server);
    view.answer(name, action); await vi.waitFor(() => expect(view.dialog.textContent).toContain("No identity questions."));
    expect(view.status()).toBe(message); expect(server.rules).toEqual(action === "Accept" ? [name] : []);
    view.click("Undo"); await vi.waitFor(() => expect(view.focused.at(-1)?.textContent).toBe(name));
    expect(view.group(name)).toBeDefined(); expect(view.status()).toBe("Undone. It is back in review."); expect(server.rules).toEqual([]);
    view.panel.requestClose();
  });

  it("makes the form inert while its question is open", async () => {
    const server = reviewServer([identity("Orla", fresh)]), view = await attention(server);
    view.answer("Orla", "Accept"); view.typeName("Orla Finn"); view.click("Back to review"); await view.settle();
    expect(view.dialog.querySelector("form")!.hasAttribute("inert")).toBe(true); expect(view.find("Keep editing")!.closest("[inert]")).toBeNull();
    view.click("Keep editing"); await view.settle();
    expect(view.dialog.querySelector("[inert]")).toBeNull();
    view.panel.dispose();
  });

  it("still closes after a view change dropped the form's question", async () => {
    const server = reviewServer([identity("Orla", fresh)]), view = await attention(server);
    view.answer("Orla", "Accept"); view.typeName("Orla Finn"); view.click("Close"); await view.settle(); expect(view.dialog.textContent).toContain(ASK);
    view.dialog.close(); await view.panel.open(); await view.settle();
    // The dropped question is not an answer, so the new view stays open.
    expect(view.dialog.hasAttribute("open")).toBe(true); expect(view.title()).toBe("Characters");
    view.click("Close"); expect(view.dialog.hasAttribute("open")).toBe(false);
  });

  it("draws no answers while an Undo clicked during the load is running", async () => {
    const server = reviewServer([identity("Someone", unsure), identity("Sera", same(SERA))]), view = await attention(server);
    const read = server.candidates.getMockImplementation()!; let finishRead = () => {}, finishUndo = () => {};
    server.candidates.mockImplementationOnce(() => new Promise(resolve => { finishRead = () => { void read().then(resolve); }; }));
    view.answer("Someone", "Dismiss"); await vi.waitFor(() => expect(view.find("Undo")).toBeDefined());
    const restore = server.reviewDecision.getMockImplementation()!;
    server.reviewDecision.mockImplementationOnce((...input) => new Promise(resolve => { finishUndo = () => { void restore(...input).then(resolve); }; }));
    view.click("Undo"); await vi.waitFor(() => expect(server.reviewDecision).toHaveBeenCalledTimes(2));
    const focused = view.focused.length; finishRead(); await view.settle(); await view.settle();
    expect(view.cards()).toHaveLength(0); expect(view.focused).toHaveLength(focused); expect(view.status()).toBe("Undoing…");
    finishUndo(); await vi.waitFor(() => expect(view.cards()).toHaveLength(2));
    expect(view.status()).toBe("Undone. It is back in review."); expect(view.focused.at(-1)?.textContent).toBe("Someone");
    view.panel.requestClose();
  });

  it("Back to review from the new page focuses the screen's heading", async () => {
    const view = await attention(reviewServer([identity("Orla", fresh)]));
    view.answer("Orla", "Accept"); view.create(); await vi.waitFor(() => expect(view.dialog.querySelector(".character-page h1")?.textContent).toBe("Orla"));
    view.click("Back to review"); await vi.waitFor(() => expect(view.dialog.textContent).toContain("No identity questions."));
    expect(view.focused.at(-1)).toBe(view.dialog.querySelector("#cast-title")); expect(view.title()).toBe("Needs attention");
    view.panel.requestClose();
  });

  it("withdraws Undo as soon as the next answer is being saved", async () => {
    const server = reviewServer([identity("Someone", unsure), identity("Sera", same(SERA))]), view = await attention(server);
    view.answer("Someone", "Dismiss"); await vi.waitFor(() => { expect(view.cards()).toHaveLength(1); expect(view.find("Undo")).toBeDefined(); });
    server.resolveCandidate.mockImplementationOnce(() => new Promise(() => {}));
    view.answer("Sera", "Accept"); await vi.waitFor(() => expect(server.resolveCandidate).toHaveBeenCalledTimes(1));
    expect(view.find("Undo")).toBeUndefined();
    view.panel.requestClose();
  });

  it("an Undo refused by the lock keeps the Undo and shows the lock copy", async () => {
    let active = false;
    const server = reviewServer([identity("Someone", unsure)]), view = await attention(server, { checkLock: async () => active });
    view.answer("Someone", "Dismiss"); await vi.waitFor(() => expect(view.dialog.textContent).toContain("No identity questions."));
    active = true; view.click("Undo"); await vi.waitFor(() => expect(view.status()).toBe(LOCK));
    expect(server.reviewDecision).toHaveBeenCalledTimes(1);
    active = false; view.click("Undo"); await vi.waitFor(() => expect(view.group("Someone")).toBeDefined());
    view.panel.requestClose();
  });

  it("an Undo after the cast changed is not retried and points to Dismissed", async () => {
    const server = reviewServer([identity("Someone", unsure)]), view = await attention(server);
    view.answer("Someone", "Dismiss"); await vi.waitFor(() => expect(view.dialog.textContent).toContain("No identity questions."));
    server.bump(); view.click("Undo");
    await vi.waitFor(() => expect(view.status()).toBe("The story or characters changed, so this was not undone. You can undo it under Dismissed, in the review of one item at a time."));
    expect(view.find("Undo")).toBeUndefined(); expect(server.reviewDecision).toHaveBeenCalledTimes(2);
    view.panel.requestClose();
  });

  it.each([true, false])("a generation stops an answer with the lock copy (campaignPage %s)", async campaignPage => {
    let active = false;
    const server = reviewServer([identity("Sera", same(SERA))]), view = await attention(server, { campaignPage, checkLock: async () => active });
    active = true; view.answer("Sera", "Accept"); await vi.waitFor(() => expect(view.find("Check again")).toBeDefined());
    expect(view.status()).toBe(LOCK); expect(view.dialog.textContent!.split(LOCK)).toHaveLength(2);
    expect(server.resolveCandidate).not.toHaveBeenCalled(); expect(view.answerButton("Sera", "Accept").disabled).toBe(true);
    active = false; view.click("Check again"); await vi.waitFor(() => expect(view.group("Sera")).toBeDefined());
    expect(view.dialog.textContent).not.toContain(LOCK);
    view.answer("Sera", "Accept"); await vi.waitFor(() => expect(server.resolveCandidate).toHaveBeenCalledTimes(1));
    view.panel.requestClose();
  });

  it("closing during Accept all starts no further write and draws nothing", async () => {
    const server = reviewServer([identity("Sera", same(SERA)), identity("Mara", same(MARA))]), resolve = server.resolveCandidate.getMockImplementation()!;
    let release!: () => void; const gate = new Promise<void>(done => { release = done; });
    server.resolveCandidate.mockImplementation(async (...args) => { await gate; return resolve(...args); });
    const view = await attention(server);
    view.click("Accept all suggestions (2)"); await vi.waitFor(() => expect(server.resolveCandidate).toHaveBeenCalledTimes(1));
    view.click("Close"); expect(view.dialog.hasAttribute("open")).toBe(false);
    const drawn = view.dialog.innerHTML; release(); await view.settle(); await view.settle();
    expect(server.resolveCandidate).toHaveBeenCalledTimes(1); expect(view.dialog.innerHTML).toBe(drawn);
  });

  it("offers Reload when the review cannot be read", async () => {
    const server = reviewServer([identity("Sera", same(SERA))]), read = server.candidates.getMockImplementation()!;
    server.candidates.mockRejectedValue(new Error("offline"));
    const view = await attention(server);
    expect(view.dialog.textContent).toContain("Could not load identity questions.");
    server.candidates.mockImplementation(read); view.click("Reload"); await vi.waitFor(() => expect(view.group("Sera")).toBeDefined());
    view.panel.requestClose();
  });

  it("One at a time opens that group's item and states how the campaign matches", async () => {
    const view = await attention(reviewServer([identity("Orla", fresh), identity("Someone", unsure)]));
    Object.defineProperty(view.document.createElement("select").constructor.prototype, "value", { configurable: true, get() { return this._testValue ?? ""; }, set(value) { this._testValue = value; } });
    view.answer("Someone", "One at a time"); await vi.waitFor(() => expect(view.dialog.textContent).toContain("Identity: Someone"));
    expect(view.dialog.textContent).toContain("Clear matches are made automatically. These need your answer.");
    view.panel.requestClose();
  });
});

describe("matched automatically", () => {
  const LOCK = "Finish or resolve the current generation before editing characters.", MATCH = "44444444-4444-4444-8444-444444444444";
  const refused = (statusCode: number, domainCode: string | null = null) => Object.assign(new Error("Refused."), { statusCode, domainCode });
  type Fence = { expectedCastRevision: number; expectedCharacterRevision: number; alias?: string };
  /** One character with one confirmed match that taught "your mother"; every write moves the revisions. */
  function matchServer({ leaves = false, origin = { kind: "discovered" } as object } = {}) {
    const capabilities = { castEditing: true, castObservationDecisions: true }, fact = { id: "55555555-5555-4555-8555-555555555555", characterId: MARA, field: "story.role", value: "Guide", mode: "fact", speakerCharacterId: null, supersedesObservationId: null,
      evidence: { kind: "turn", turnId: "66666666-6666-4666-8666-666666666666", turnNumber: 2, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", quote: "Mara guides them." } };
    const mara = person(MARA, "Mara", { origin, profile: { "story.role": "Guide" }, learnedAliases: [{ alias: "your mother", learnedFromTurn: 2 }] }), people = [mara];
    let revision = 1, matched = true;
    const check = (input: Fence) => { if (input.expectedCastRevision !== revision || input.expectedCharacterRevision !== mara.revision) throw refused(409, "cast_revision_conflict"); };
    const written = () => { revision++; mara.revision = (mara.revision as number) + 1; return { revision, boundary, character: { ...mara } }; };
    return { ...api(people), mara, bump: () => { revision++; },
      list: vi.fn(async () => ({ revision, boundary, capabilities: { castEditing: true }, characters: [...people], nextCursor: null })),
      detail: vi.fn(async () => {
        if (!people.length) throw refused(404, "cast_not_found");
        const match = { eventId: MATCH, characterId: MARA, basis: "unique_name", sourceRanges: [], observationIds: [], turnNumber: 2, quote: "Your mother nods.", confirmed: true };
        return { ...detailOf({ ...mara }, capabilities, { autoMatches: matched ? [match] : [], observations: [fact], observationDecisionStatus: [{ observationId: fact.id, state: "eligible", retractionEventId: null, reason: null }] }), revision };
      }),
      matches: vi.fn(async () => ({ revision, boundary, nextCursor: null, matches: matched ? [{ eventId: MATCH, characterId: MARA, characterName: "Mara", characterRevision: mara.revision, kind: "confirmed", turnNumber: 2, quote: "Your mother nods.", matchedName: "your mother", learnedAlias: "your mother" }] : [] })),
      detachAttachment: vi.fn(async (_campaign: string, _id: string, eventId: string, input: Fence) => {
        check(input); matched = false; delete mara.learnedAliases; const result = written();
        if (leaves) people.length = 0;
        return { ...result, character: { ...result.character, ...(leaves ? { removed: true } : {}) }, detachedEventId: eventId };
      }),
      forgetAlias: vi.fn(async (_campaign: string, _id: string, input: Fence) => { check(input); delete mara.learnedAliases; return written(); }),
      edit: vi.fn(async (_campaign: string, _id: string, input: Fence) => { check(input); return written(); }),
      previewObservationDecision: vi.fn(async () => ({ currentValue: "Guide", projectedValue: "" })),
      applyObservationDecision: vi.fn(async (_campaign: string, _id: string, _observation: string, input: Fence) => { check(input); return written(); }) };
  }
  async function open(server: ReturnType<typeof matchServer>, where: "feed" | "page", options: Record<string, unknown> = {}) {
    const focused: Element[] = [], view = setup(server, options, undefined, window => { window.HTMLElement.prototype.focus = function () { focused.push(this); }; });
    const title = () => view.dialog.querySelector("#cast-title")?.textContent, feedback = () => view.dialog.querySelector(".cast-page-feedback")?.textContent;
    await view.panel.open(); view.click(where === "feed" ? "Matched automatically" : "Mara");
    await vi.waitFor(() => expect(view.find("Not this person")).toBeDefined());
    return { ...view, focused, title, feedback };
  }

  it("is a roster action beside Needs attention and opens the feed on its heading", async () => {
    const roster = setup(matchServer()); await roster.panel.open();
    const actions = [...roster.dialog.querySelectorAll(".cast-roster-actions button")].map(item => item.textContent);
    expect(actions[actions.findIndex(text => text?.startsWith("Needs attention")) + 1]).toBe("Matched automatically"); roster.panel.requestClose();
    const view = await open(matchServer(), "feed");
    expect(view.title()).toBe("Matched automatically"); expect(view.focused.at(-1)).toBe(view.dialog.querySelector("#cast-title")); expect(view.dialog.textContent).toContain("“your mother” is Mara");
    view.panel.requestClose();
  });

  it("opens the character and comes back, opens the turn, and opens Needs attention after an undo", async () => {
    const navigateToTurn = vi.fn(async () => {}), view = await open(matchServer(), "feed", { navigateToTurn });
    view.click("Open Mara"); await vi.waitFor(() => expect(view.dialog.querySelector(".character-page h1")?.textContent).toBe("Mara"));
    view.click("Back to Matched automatically"); await vi.waitFor(() => expect(view.find("Open Mara")).toBeDefined());
    view.click("Not this person"); await vi.waitFor(() => expect(view.dialog.textContent).toContain("No automatic matches yet."));
    expect(view.dialog.textContent).toContain("“your mother” is no longer a name for Mara.");
    view.click("Open Needs attention"); expect(view.title()).toBe("Needs attention"); expect(view.focused.at(-1)).toBe(view.dialog.querySelector("#cast-title")); view.panel.requestClose();
    const turn = await open(matchServer(), "feed", { navigateToTurn }); turn.click("Turn 2");
    expect(navigateToTurn).toHaveBeenCalledWith(2); expect(turn.dialog.hasAttribute("open")).toBe(false);
  });

  it.each([["feed", true], ["feed", false], ["page", true], ["page", false]] as const)("the %s undo checks the lock before it writes (campaignPage %s)", async (where, campaignPage) => {
    let active = false; const server = matchServer(), view = await open(server, where, { campaignPage, checkLock: async () => active });
    active = true; view.click("Not this person"); await vi.waitFor(() => expect(view.dialog.textContent).toContain(LOCK));
    expect(server.detachAttachment).not.toHaveBeenCalled(); expect(view.find("Not this person")!.disabled).toBe(true); expect(view.focused.at(-1)?.textContent).toBe("Check again");
    active = false; view.click("Check again"); await vi.waitFor(() => expect(view.find("Not this person")?.disabled).toBe(false));
    view.click("Not this person"); await vi.waitFor(() => expect(view.find("Not this person")).toBeUndefined()); expect(server.detachAttachment).toHaveBeenCalledTimes(1);
    await view.settle(); view.panel.requestClose();
  });

  it.each([true, false])("Remove on a Learned alias checks the lock before it writes (campaignPage %s)", async campaignPage => {
    let active = false; const server = matchServer(), view = await open(server, "page", { campaignPage, checkLock: async () => active });
    active = true; view.click("Remove"); await vi.waitFor(() => expect(view.dialog.textContent).toContain(LOCK)); expect(server.forgetAlias).not.toHaveBeenCalled();
    active = false; view.click("Check again"); await vi.waitFor(() => expect(view.find("Remove")?.disabled).toBe(false));
    view.click("Remove"); await vi.waitFor(() => expect(view.dialog.textContent).toContain("“your mother” was removed. It affects future turns only."));
    expect(server.forgetAlias).toHaveBeenCalledWith("campaign", MARA, { expectedCastRevision: 1, expectedBoundary: boundary, expectedCharacterRevision: 1, alias: "your mother", idempotencyKey: expect.any(String) });
    // The match row is fenced to what the removal left behind.
    view.click("Not this person"); await vi.waitFor(() => expect(view.feedback()).toBe("Undone. The passage is back in Needs attention."));
    expect(server.detachAttachment.mock.calls[0]![3]).toMatchObject({ expectedCastRevision: 2, expectedCharacterRevision: 2 });
    view.panel.requestClose();
  });

  it("a removal stays saved on the page when the read after it fails", async () => {
    const server = matchServer(), view = await open(server, "page"); server.detail.mockRejectedValueOnce(new Error("offline"));
    view.click("Remove"); await vi.waitFor(() => expect(view.dialog.textContent).toContain("“your mother” was removed. It affects future turns only."));
    expect(view.find("Remove")).toBeUndefined(); expect(server.forgetAlias).toHaveBeenCalledTimes(1);
    view.panel.requestClose();
  });

  it("the page undo reads the page again and says what happened", async () => {
    const server = matchServer(), view = await open(server, "page");
    view.click("Not this person"); await vi.waitFor(() => expect(view.feedback()).toBe("Undone. The passage is back in Needs attention. “your mother” is no longer a name for Mara."));
    expect(view.find("Not this person")).toBeUndefined(); expect(view.focused.at(-1)).toBe(view.dialog.querySelector("#cast-title"));
    view.panel.requestClose();
  });

  it("returns to the list when the undo takes the character out of the cast", async () => {
    const server = matchServer({ leaves: true }), view = await open(server, "page");
    view.click("Not this person"); await vi.waitFor(() => expect(view.dialog.textContent).toContain("Undone. Mara had no other evidence and left the cast."));
    await view.settle(); expect(view.title()).toBe("Characters"); expect(server.detail).toHaveBeenCalledTimes(1); expect(view.focused.at(-1)).toBe(view.dialog.querySelector("#cast-title"));
    view.panel.requestClose();
  });

  it("a page undo after the cast changed is not retried; the page is read again first", async () => {
    const server = matchServer(), view = await open(server, "page"); server.bump();
    view.click("Not this person"); await vi.waitFor(() => expect(view.feedback()).toBe("The story or characters changed, so this match was not undone. Check it and try again."));
    expect(server.detachAttachment).toHaveBeenCalledTimes(1); expect(server.detail).toHaveBeenCalledTimes(2);
    view.click("Not this person"); await vi.waitFor(() => expect(view.find("Not this person")).toBeUndefined());
    expect(server.detachAttachment.mock.calls[1]![3]).toMatchObject({ expectedCastRevision: 2 });
    await view.settle(); view.panel.requestClose();
  });

  it("a failed page undo whose read also fails leaves nothing to write with", async () => {
    const server = matchServer(), view = await open(server, "page");
    server.detachAttachment.mockRejectedValueOnce(refused(503)); server.detail.mockRejectedValueOnce(new Error("offline"));
    view.click("Not this person"); await vi.waitFor(() => expect(view.dialog.textContent).toContain("Could not confirm the undo. Check the match and try again."));
    expect(view.dialog.querySelector(".character-page")).toBeNull(); expect(view.find("Not this person")).toBeUndefined();
    expect(view.focused.at(-1)).toBe(view.dialog.querySelector("#cast-title")); expect(view.find("Back to characters")).toBeDefined();
    view.panel.requestClose();
  });

  it("the page undo asks about unsaved edits before it writes", async () => {
    const server = matchServer(), view = await open(server, "page");
    view.editSection("Story"); view.type("story.personality", "Stern"); view.click("Not this person"); await view.settle();
    expect(server.detachAttachment).not.toHaveBeenCalled(); view.click("Keep editing"); await view.settle(); expect(server.detachAttachment).not.toHaveBeenCalled();
    view.click("Not this person"); await view.settle(); view.click("Discard changes"); await vi.waitFor(() => expect(view.feedback()).toContain("Undone."));
    expect(server.detachAttachment).toHaveBeenCalledTimes(1); view.panel.requestClose();
  });

  it.each(["feed", "page"] as const)("nothing leaves the %s or writes beside an undo in flight", async where => {
    const server = matchServer(), view = await open(server, where), detach = server.detachAttachment.getMockImplementation()!;
    let release = () => {}; const gate = new Promise<void>(done => { release = done; });
    server.detachAttachment.mockImplementationOnce(async (...input) => { await gate; return detach(...input); });
    view.click("Not this person"); await vi.waitFor(() => expect(server.detachAttachment).toHaveBeenCalledTimes(1));
    view.click("Close"); view.click("Back to characters"); view.click("Not this person"); await view.settle();
    expect(view.dialog.hasAttribute("open")).toBe(true); expect(view.title()).toBe(where === "feed" ? "Matched automatically" : "Mara"); expect(server.detachAttachment).toHaveBeenCalledTimes(1);
    if (where === "page") expect(view.dialog.querySelector(".character-page")!.closest("[inert]")).not.toBeNull();
    release(); await vi.waitFor(() => expect(view.dialog.textContent).toContain("Undone.")); expect(view.dialog.querySelector("[inert]")).toBeNull();
    await view.settle(); view.click("Close"); expect(view.dialog.hasAttribute("open")).toBe(false);
  });

  it("a match undo after a failed, unread alias removal reads the character first", async () => {
    const server = matchServer(), view = await open(server, "page"); server.bump(); server.detail.mockRejectedValueOnce(new Error("offline"));
    view.click("Remove"); await vi.waitFor(() => expect(view.dialog.textContent).toContain("The story or characters changed, so “your mother” was not removed."));
    view.click("Not this person"); await vi.waitFor(() => expect(view.feedback()).toContain("Undone."));
    expect(server.detachAttachment).toHaveBeenCalledTimes(1); expect(server.detachAttachment.mock.calls[0]![3]).toMatchObject({ expectedCastRevision: 2 });
    view.panel.requestClose();
  });

  type View = Awaited<ReturnType<typeof open>>;
  /** Both controls must be fenced to the server's revision on their first request. */
  const controls = [["Remove", "forgetAlias"], ["Not this person", "detachAttachment"]] as const;
  async function writesFresh(server: ReturnType<typeof matchServer>, view: View, [text, method]: readonly [typeof controls[number][0], typeof controls[number][1]], revision: number) {
    const before = server[method].mock.calls.length;
    view.click(text); await vi.waitFor(() => expect(view.dialog.textContent).toContain(text === "Remove" ? "“your mother” was removed." : "Undone."));
    expect(server[method]).toHaveBeenCalledTimes(before + 1); expect(server[method].mock.calls.at(-1)!.at(-1)).toMatchObject({ expectedCastRevision: revision });
    await view.settle(); view.panel.requestClose();
  }
  const failures: Record<string, (server: ReturnType<typeof matchServer>, view: View) => Promise<void>> = {
    async Pin(server, view) { view.click("Pin"); await vi.waitFor(() => expect(view.feedback()).toBe("This character changed. Review the latest values and try again.")); expect(server.edit).toHaveBeenCalledTimes(1); },
    async "section save"(_server, view) {
      view.editSection("Story"); view.type("story.personality", "Stern"); view.click("Save"); await vi.waitFor(() => expect(view.dialog.textContent).toContain("This character changed. Your edit is kept"));
      view.click("Cancel"); await view.settle(); view.click("Discard changes"); await view.settle();
    },
    async "This is wrong"(server, view) {
      view.click("This is wrong"); await vi.waitFor(() => expect(view.find("Confirm")).toBeDefined()); view.click("Confirm");
      await vi.waitFor(() => expect(view.dialog.textContent).toContain("This character changed.")); expect(server.applyObservationDecision).toHaveBeenCalledTimes(1);
    }
  };
  it.each(Object.keys(failures).flatMap(name => controls.map(control => [name, control[0], control] as const)))("after a failed %s, %s reads the character before it writes", async (name, _text, control) => {
    const server = matchServer(), view = await open(server, "page"); server.bump();
    await failures[name]!(server, view); await writesFresh(server, view, control, 2);
  });

  it("Remove reports an alias that the read after a failed write no longer finds", async () => {
    const server = matchServer(), view = await open(server, "page"); server.bump();
    await failures.Pin!(server, view); delete server.mara.learnedAliases; view.click("Remove");
    await vi.waitFor(() => expect(view.dialog.textContent).toContain("“your mother” was removed. It affects future turns only.")); expect(server.forgetAlias).not.toHaveBeenCalled();
    view.panel.requestClose();
  });

  it("Remove sends nothing while the read after a failed write keeps failing", async () => {
    const server = matchServer(), view = await open(server, "page"); server.bump();
    await failures.Pin!(server, view); const read = server.detail.getMockImplementation()!; server.detail.mockRejectedValue(new Error("offline")); view.click("Remove");
    await vi.waitFor(() => expect(view.dialog.textContent).toContain("“your mother” could not be removed. Try again.")); expect(server.forgetAlias).not.toHaveBeenCalled();
    server.detail.mockImplementation(read); await writesFresh(server, view, controls[0], 2);
  });

  it.each(controls)("a Starting Character whose profile read failed is still unread for %s", async (...control) => {
    const server = matchServer({ origin: { kind: "protagonist", selectedCharacterId: null } }), loadProfile = vi.fn(async () => profileOf()), view = await open(server, "page", { readProfile: loadProfile });
    server.bump(); loadProfile.mockRejectedValueOnce(new Error("offline")); view.click("Remove");
    await vi.waitFor(() => expect(view.dialog.textContent).toContain("so “your mother” was not removed.")); expect(loadProfile).toHaveBeenCalledTimes(2);
    await writesFresh(server, view, control, 2);
  });

  it.each(controls)("a read that started before the failed write does not count as a new one for %s", async (...control) => {
    const server = matchServer(), view = await open(server, "page"), read = server.detail.getMockImplementation()!; let release = () => {};
    server.detail.mockImplementationOnce(async () => { const early = await read(); await new Promise<void>(done => { release = done; }); return early; });
    view.click("Pin"); await vi.waitFor(() => expect(server.detail).toHaveBeenCalledTimes(2)); await view.settle();
    server.bump(); view.click("Pin"); await vi.waitFor(() => expect(view.feedback()).toContain("This character changed."));
    release(); await view.settle(); await writesFresh(server, view, control, 3);
  });

  it("a read that ends after the page was left does not rename the new screen", async () => {
    const server = matchServer(), view = await open(server, "page"), read = server.detail.getMockImplementation()!; let release = () => {};
    server.bump(); server.detail.mockImplementationOnce(async () => { await new Promise<void>(done => { release = done; }); return read(); });
    view.click("Remove"); await vi.waitFor(() => expect(server.detail).toHaveBeenCalledTimes(2)); await view.settle();
    view.click("Back to characters"); await vi.waitFor(() => expect(view.title()).toBe("Characters")); release(); await view.settle(); expect(view.title()).toBe("Characters");
    view.panel.requestClose();
  });

  it("an alias removal and a match undo never write side by side", async () => {
    const server = matchServer(); let answer = (_active: boolean) => {}, slow = false;
    const view = await open(server, "page", { checkLock: () => slow ? new Promise<boolean>(done => { slow = false; answer = done; }) : Promise.resolve(false) });
    slow = true; view.click("Remove"); view.click("Not this person"); answer(false);
    await vi.waitFor(() => expect(view.feedback()).toContain("Undone.")); await view.settle();
    expect(server.detachAttachment).toHaveBeenCalledTimes(1); expect(server.forgetAlias).not.toHaveBeenCalled();
    view.panel.requestClose();
  });
});

describe("the upgrade notice on the roster", () => {
  const NOTICE = "Characters are now matched automatically when the match is clear. This applies to new turns only.", LOCK = "Finish or resolve the current generation before editing characters.";
  type Matching = { setting: string | null; effective: string; limitedBy: string | null };
  const fresh: Matching = { setting: null, effective: "confident_v3", limitedBy: null };
  function matchingServer(matching = fresh) {
    const server = { matching, ...api([person(MARA, "Mara")]),
      workspaceStatus: vi.fn(async (): Promise<unknown> => ({ revision: 1, boundary, capabilities: {}, counts: { identities: 0, details: 0, conflicts: 0 }, characterMatching: server.matching })),
      setCharacterMatching: vi.fn(async (_campaign: string, value: string): Promise<void> => { server.matching = { setting: value, effective: value, limitedBy: null }; }) };
    return server;
  }
  async function roster(server: ReturnType<typeof matchingServer>, options: Record<string, unknown> = {}) {
    const focused: Element[] = [], onMatchingChanged = vi.fn();
    const view = setup(server, { onMatchingChanged, ...options }, undefined, window => { window.HTMLElement.prototype.focus = function () { focused.push(this); }; });
    await view.panel.open(); await view.settle();
    return { ...view, focused, onMatchingChanged, result: () => view.dialog.querySelector('.cast-matching-notice [role="status"]')?.textContent };
  }
  /** Makes the next save wait for the returned function. */
  function slowSave(server: ReturnType<typeof matchingServer>) {
    let finish = () => {}; server.setCharacterMatching.mockImplementationOnce(() => new Promise<void>(done => { finish = done; })); return () => finish();
  }

  it.each([["Keep automatic", "confident_v3", "Automatic when confident"], ["Always ask", "strict", "Always ask"]])("%s saves the choice, removes the notice and tells the host", async (text, value, label) => {
    const server = matchingServer(), view = await roster(server);
    expect(view.dialog.textContent).toContain(NOTICE);
    view.click(text); await view.settle();
    expect(server.setCharacterMatching.mock.calls).toEqual([["campaign", value]]); expect(view.onMatchingChanged.mock.calls).toEqual([["campaign", value]]);
    expect(view.dialog.textContent).not.toContain(NOTICE); expect(view.find("Keep automatic")).toBeUndefined();
    expect(view.result()).toBe(`Saved: ${label}. You can change this in the campaign settings.`); expect(view.focused.at(-1)?.id).toBe("cast-title");
    view.panel.requestClose();
  });

  it.each([
    ["a stored choice", { setting: "confident_v3", effective: "confident_v3", limitedBy: null }],
    ["automatic matching off for the installation", { setting: null, effective: "strict", limitedBy: "auto_match_disabled" }]
  ])("does not show with %s", async (_name, matching) => {
    const view = await roster(matchingServer(matching)); expect(view.dialog.textContent).not.toContain(NOTICE); view.panel.requestClose();
  });

  it("does not show without a matching status", async () => {
    const server = matchingServer(); server.workspaceStatus.mockRejectedValue(new Error("Offline."));
    const view = await roster(server); expect(view.card("Mara")).toBeDefined(); expect(view.dialog.textContent).not.toContain(NOTICE); view.panel.requestClose();
  });

  it("a failed save keeps the notice, shows the error and can be tried again", async () => {
    const server = matchingServer(), view = await roster(server); server.setCharacterMatching.mockRejectedValueOnce(new Error("Refused."));
    view.click("Always ask"); await view.settle();
    expect(view.dialog.textContent).toContain(NOTICE); expect(view.result()).toBe("Your choice was not saved: Refused."); expect(view.onMatchingChanged).not.toHaveBeenCalled();
    expect(view.focused.at(-1)?.textContent).toBe("Always ask"); expect(view.find("Always ask")!.disabled).toBe(false);
    view.click("Always ask"); await view.settle();
    expect(view.dialog.textContent).not.toContain(NOTICE); expect(view.onMatchingChanged).toHaveBeenCalledTimes(1);
    view.panel.requestClose();
  });

  it.each([["the server's lock", (active: () => boolean) => ({ checkLock: async () => active() })], ["the host's own lock", (active: () => boolean) => ({ generationActive: active })]])("saves nothing under %s", async (_name, lock) => {
    let active = true; const server = matchingServer(), view = await roster(server, lock(() => active));
    view.click("Always ask"); await view.settle();
    expect(server.setCharacterMatching).not.toHaveBeenCalled(); expect(view.result()).toBe(LOCK); expect(view.dialog.textContent).toContain(NOTICE);
    active = false; view.click("Always ask"); await view.settle();
    expect(server.setCharacterMatching).toHaveBeenCalledTimes(1); expect(view.dialog.textContent).not.toContain(NOTICE);
    view.panel.requestClose();
  });

  it("a status from before the choice does not bring the notice back", async () => {
    const server = matchingServer(), view = await roster(server);
    view.click("Always ask"); await view.settle(); server.matching = fresh;
    view.click("Refresh characters"); await view.settle();
    expect(view.card("Mara")).toBeDefined(); expect(view.dialog.textContent).not.toContain(NOTICE);
    view.panel.requestClose();
  });

  it("a failed save still shows its error when the status became unreadable meanwhile", async () => {
    const server = matchingServer(), view = await roster(server); let fail = (_error: Error) => {};
    server.setCharacterMatching.mockImplementationOnce(() => new Promise<void>((_done, reject) => { fail = reject; }));
    view.click("Always ask"); await view.settle(); server.workspaceStatus.mockRejectedValue(new Error("Offline."));
    view.click("Refresh characters"); await view.settle(); expect(view.dialog.textContent).not.toContain(NOTICE);
    fail(new Error("Refused.")); await view.settle();
    expect(view.result()).toBe("Your choice was not saved: Refused."); expect(view.onMatchingChanged).not.toHaveBeenCalled();
    view.panel.requestClose();
  });

  it("one choice is saved at a time, also when the roster is drawn again meanwhile", async () => {
    const server = matchingServer(), view = await roster(server), finish = slowSave(server);
    view.click("Always ask"); await view.settle(); view.click("Refresh characters"); await view.settle();
    expect(view.find("Keep automatic")!.disabled).toBe(true); view.click("Keep automatic");
    finish(); await view.settle();
    expect(server.setCharacterMatching.mock.calls).toEqual([["campaign", "strict"]]); expect(view.dialog.textContent).not.toContain(NOTICE);
    view.panel.requestClose();
  });

  it("a save that ends on another screen tells the host and draws nothing there", async () => {
    const server = { ...matchingServer(), matches: async () => ({ revision: 1, boundary, nextCursor: null, matches: [] }) }, view = await roster(server), finish = slowSave(server);
    view.click("Always ask"); await view.settle(); view.click("Matched automatically"); await view.settle();
    const before = view.dialog.innerHTML, focused = view.focused.length; finish(); await view.settle();
    expect(view.onMatchingChanged).toHaveBeenCalledWith("campaign", "strict"); expect(view.dialog.innerHTML).toBe(before); expect(view.focused).toHaveLength(focused);
    view.panel.requestClose();
  });
});
