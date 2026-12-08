import { describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import { characterProfileSchema, type CastDetail } from "../../packages/contracts/src/index.js";
import type { CharacterPolicyContext } from "../../packages/client-core/src/characters/field-policy.js";
import type { SheetRequest } from "../../packages/client-core/src/characters/sheet-changes.js";
import { campaignSubject, startingSubject, type CampaignSubject, type StartingProfile } from "../../packages/client-core/src/characters/subject.js";
import { mountCharacterPage, saveOutcomeMessage, type CharacterPageOptions } from "../../apps/web/src/character-editor/character-page-view.js";

const id = "10000000-0000-4000-8000-000000000001";
const detail = (origin: CastDetail["character"]["origin"] = { kind: "protagonist", selectedCharacterId: null }, name = "Ada Lovelace"): CastDetail => ({ character: { id, name, aliases: [], origin, profile: {}, revision: 2, pinned: false, ignored: false, firstObservedTurn: 0, lastObservedTurn: 7, lastMentionedTurn: null }, revision: 5, boundary: { turnNumber: 9, timelineRevision: 0 }, observations: [], overrides: [], identityEvents: [], autoMatches: [], unresolvedCandidateIds: [], editorDestination: null });
const profile = (story: Record<string, string> = {}, revision = 3): StartingProfile => ({ name: "Ada Lovelace", profile: characterProfileSchema.parse({ story: { role: "Guide", personality: "Calm", goals: "Find the map", ...story }, appearance: { hair: "Dark" }, unclassifiedNotes: "Owes the ferryman" }), revision });
const starting = (story?: Record<string, string>, revision?: number): CampaignSubject => startingSubject(profile(story, revision), detail());
const context = (overrides: Partial<CharacterPolicyContext> = {}): CharacterPolicyContext => ({ playMode: "game", editing: true, generationActive: false, pointOfViewCharacterId: null, startingCharacterCastWrites: true, ...overrides });
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function setup(extra: Partial<CharacterPageOptions> = {}) {
  const { document, Event, HTMLElement } = parseHTML("<html><body><div id='root'></div></body></html>");
  const root = document.getElementById("root") as unknown as HTMLElement;
  const options: CharacterPageOptions = { subject: starting(), context: context(), playMode: "game", stats: [{ name: "Strength", value: 3 }],
    write: vi.fn(async () => ({ subject: starting() })), checkLock: vi.fn(async () => false), onAction: vi.fn(), ...extra };
  const page = mountCharacterPage(root, options);
  const buttons = (text: string) => Array.from(root.querySelectorAll("button")).filter(b => b.textContent === text) as HTMLButtonElement[];
  const sectionNode = (name: string) => Array.from(root.querySelectorAll("section")).find(s => s.querySelector("h2")?.textContent === name) as HTMLElement;
  const click = (node: Element | undefined) => { expect(node).toBeTruthy(); node!.dispatchEvent(new Event("click", { bubbles: true })); };
  const clickIn = (section: string, text: string) => click(Array.from(sectionNode(section).querySelectorAll("button")).find(b => b.textContent === text));
  const input = (path: string) => root.querySelector(`[data-path="${path}"] textarea, [data-path="${path}"] input, [data-path="${path}"] select`) as HTMLTextAreaElement;
  const type = (path: string, value: string) => { const node = input(path); node.value = value; node.dispatchEvent(new Event("input", { bubbles: true })); };
  return { root, options, page, buttons, sectionNode, click, clickIn, input, type, Event, HTMLElement };
}

describe("character page view", () => {
  it("renders the summary and sections in §7.3 order", () => {
    const { root } = setup();
    const header = root.querySelector("header")!;
    expect(header.querySelector(".character-page-initials")?.textContent).toBe("AL");
    expect(header.querySelector("h1")?.textContent).toBe("Ada Lovelace");
    expect(Array.from(header.querySelectorAll(".character-page-badge")).map(b => b.textContent)).toEqual(["Started as", "Point of view"]);
    // Each badge is its own list item, so assistive technology does not read "Started asPoint of view".
    expect(Array.from(header.querySelectorAll("ul.character-page-badges > li")).map(b => b.textContent)).toEqual(["Started as", "Point of view"]);
    expect(header.textContent).toContain("Guide");
    expect(Array.from(root.querySelectorAll("section > h2")).map(h => h.textContent)).toEqual(["Appearance", "Story", "Identity", "Campaign stats", "Notes"]);
  });

  it("the page header shows the situation line", () => {
    const situated = detail(); situated.character.profile = { "state.location": "The docks", "state.condition": "Wounded" };
    const { root } = setup({ subject: startingSubject(profile(), situated) });
    const header = root.querySelector("header")!;
    expect(header.querySelector(".character-page-as-of")?.textContent).toBe("The docks · Wounded, as of turn 7");
    expect(header.textContent).not.toMatch(/As of turn/u);
    expect(setup().root.querySelector("header .character-page-as-of")?.textContent).toBe("Last seen turn 7");
    const before = setup({ subject: startingSubject(profile(), null) });
    expect(before.root.querySelector("header .character-page-as-of")).toBeNull();
    expect(before.root.querySelector("header")!.textContent).not.toMatch(/as of turn|Last seen/u);
  });

  it("one Edit per section; per-field Edit buttons are absent", () => {
    const { root, buttons, clickIn, input } = setup();
    expect(buttons("Edit")).toHaveLength(4);
    expect(Array.from(root.querySelectorAll("button")).some(b => /^Edit ./u.test(b.textContent ?? ""))).toBe(false);
    clickIn("Story", "Edit");
    for (const path of ["story.motivations", "story.personality", "story.goals", "state.location"]) expect(input(path), path).toBeTruthy();
    expect(input("appearance.hair")).toBeNull();
    expect(buttons("Save")).toHaveLength(1); expect(buttons("Cancel")).toHaveLength(1);
    expect(Array.from(root.querySelectorAll("button")).some(b => /^Edit ./u.test(b.textContent ?? ""))).toBe(false);
  });

  it("saves a mixed Story section in one request", async () => {
    const write = vi.fn(async (_request: SheetRequest) => ({ subject: starting({ personality: "Stern" }, 4) }));
    const { root, clickIn, type, buttons } = setup({ write });
    clickIn("Story", "Edit"); type("story.personality", "Stern"); type("story.goals", "Reach the tower");
    clickIn("Story", "Save"); await flush();
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0]![0]).toMatchObject({ endpoint: "startingProfile", body: { profile: { story: { personality: "Stern", goals: "Find the map" } }, situation: [{ action: "set", field: "story.goals", value: "Reach the tower" }] } });
    expect(root.textContent).toContain("Saved "); expect(root.textContent).toMatch(/Personality/u); expect(root.textContent).not.toContain("not saved");
    expect(buttons("Save")).toHaveLength(0);
    // Undo takes both back in one request as well.
    clickIn("Story", "Undo"); await flush();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]![0]).toMatchObject({ endpoint: "startingProfile", body: { expectedProfileRevision: 4, profile: { story: { personality: "Calm" } }, situation: [{ action: "clear", field: "story.goals" }] } });
  });

  it("a fence mismatch on a mixed section keeps every typed value and saves nothing", async () => {
    const write = vi.fn(async (_request: SheetRequest): Promise<{ subject: CampaignSubject }> => { throw { statusCode: 409, message: "stale" }; });
    const { root, clickIn, type, input, buttons } = setup({ write });
    clickIn("Story", "Edit"); type("story.personality", "Stern"); type("story.goals", "Reach the tower"); clickIn("Story", "Save"); await flush();
    expect(write).toHaveBeenCalledOnce();
    expect(root.textContent).toContain("This character changed. Your edit is kept; compare the latest before saving.");
    expect(root.textContent).not.toContain("Saved ");
    expect([input("story.personality").value, input("story.goals").value]).toEqual(["Stern", "Reach the tower"]);
    expect(buttons("Save")).toHaveLength(1);
  });

  it("shows Undo after a save and writes the inverse", async () => {
    const write = vi.fn(async (request: SheetRequest) => ({ subject: request.endpoint === "startingProfile" && (request.body as { profile: { story: { personality: string } } }).profile.story.personality === "Stern" ? starting({ personality: "Stern" }, 4) : starting(undefined, 5) }));
    const { root, clickIn, type, buttons } = setup({ write });
    clickIn("Story", "Edit"); type("story.personality", "Stern"); clickIn("Story", "Save"); await flush();
    expect(root.textContent).toContain("Saved Personality.");
    expect(buttons("Save")).toHaveLength(0);
    clickIn("Story", "Undo"); await flush();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]![0]).toMatchObject({ endpoint: "startingProfile", body: { expectedProfileRevision: 4, profile: { story: { personality: "Calm" } } } });
    expect(root.textContent).toContain("Undone.");
  });

  it("locks Edit while a generation is active and re-enables after Check again", async () => {
    const checkLock = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const { root, buttons, click } = setup({ context: context({ generationActive: true }), checkLock });
    expect(root.textContent).toContain("Finish or resolve the current generation before editing characters.");
    expect(buttons("Edit").every(b => b.disabled)).toBe(true);
    click(buttons("Check again")[0]); await flush();
    expect(buttons("Edit").every(b => b.disabled)).toBe(true);
    click(buttons("Check again")[0]); await flush();
    expect(checkLock).toHaveBeenCalledTimes(2);
    expect(buttons("Edit").every(b => !b.disabled)).toBe(true);
    expect(buttons("Check again")).toHaveLength(0);
  });

  it("refuses Save when a generation starts while a section is open, keeping the edits", async () => {
    const checkLock = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const write = vi.fn(async () => ({ subject: starting({ personality: "Stern" }, 4) }));
    const { root, buttons, click, clickIn, type, input } = setup({ checkLock, write });
    clickIn("Story", "Edit"); type("story.personality", "Stern"); clickIn("Story", "Save"); await flush();
    expect(write).not.toHaveBeenCalled();
    expect(root.textContent).toContain("Finish or resolve the current generation before editing characters.");
    expect(input("story.personality").value).toBe("Stern");
    expect(buttons("Save")[0]!.disabled).toBe(true);
    click(buttons("Check again")[0]); await flush();
    expect(buttons("Save")[0]!.disabled).toBe(false);
    // The server can still refuse for a generation; the edits stay.
    write.mockRejectedValueOnce({ statusCode: 409, domainCode: "generation_in_progress", message: "busy" });
    checkLock.mockResolvedValue(false);
    clickIn("Story", "Save"); await flush();
    expect(input("story.personality").value).toBe("Stern");
    expect(buttons("Save")[0]!.disabled).toBe(true);
    expect(buttons("Check again")).toHaveLength(1);
  });

  it("a 409 offers Compare latest and keeps the edits", async () => {
    const write = vi.fn(async (_request: SheetRequest): Promise<{ subject: CampaignSubject }> => { throw { statusCode: 409, message: "stale" }; });
    const reload = vi.fn(async () => ({ subject: starting({ personality: "Wary" }, 9) }));
    const { root, buttons, clickIn, type, input } = setup({ write, reload });
    clickIn("Story", "Edit"); type("story.personality", "Stern"); clickIn("Story", "Save"); await flush();
    expect(root.textContent).toContain("This character changed. Your edit is kept; compare the latest before saving.");
    expect(input("story.personality").value).toBe("Stern");
    clickIn("Story", "Compare latest"); await flush();
    expect(reload).toHaveBeenCalledOnce();
    expect(input("story.personality").value).toBe("Stern");
    expect(root.querySelector('[data-path="story.personality"]')!.textContent).toContain("Latest: Wary");
    write.mockImplementation(async () => ({ subject: starting({ personality: "Stern" }, 10) }));
    clickIn("Story", "Save"); await flush();
    expect(write.mock.calls.at(-1)![0]).toMatchObject({ endpoint: "startingProfile", body: { expectedProfileRevision: 9 } });
    expect(buttons("Save")).toHaveLength(0);
  });

  it("confirmLeave asks when a section is dirty", async () => {
    const { page, buttons, click, clickIn, type, input } = setup();
    await expect(page.confirmLeave()).resolves.toBe(true);
    clickIn("Story", "Edit"); expect(page.dirty()).toBe(false);
    type("story.personality", "Stern"); expect(page.dirty()).toBe(true);
    const staying = page.confirmLeave();
    click(buttons("Keep editing")[0]);
    await expect(staying).resolves.toBe(false);
    expect(input("story.personality").value).toBe("Stern");
    const leaving = page.confirmLeave();
    click(buttons("Discard changes")[0]);
    await expect(leaving).resolves.toBe(true);
    expect(page.dirty()).toBe(false);
    expect(buttons("Save")).toHaveLength(0);
  });

  it("an edit that fails validation still counts as unsaved, so leaving asks first", async () => {
    const discovered = campaignSubject(detail({ kind: "discovered" } as CastDetail["character"]["origin"], "Mira"));
    const write = vi.fn(async () => ({ subject: discovered }));
    const { root, page, buttons, click, clickIn, type, input } = setup({ subject: discovered, context: context({ playMode: "storyteller" }), playMode: "storyteller", write });
    clickIn("Identity", "Edit");
    const tooMany = Array.from({ length: 21 }, (_, i) => `Alias ${i + 1}`).join("\n");
    type("identity.aliases", tooMany);
    clickIn("Identity", "Save"); await flush();
    expect(write).not.toHaveBeenCalled();
    expect(root.textContent).toMatch(/at most 20 entries/u);
    expect(page.dirty()).toBe(true);
    const staying = page.confirmLeave();
    click(buttons("Keep editing")[0]);
    await expect(staying).resolves.toBe(false);
    expect(input("identity.aliases").value).toBe(tooMany);
  });

  it("Campaign stats are read-only and appear only in game mode on the Starting Character", () => {
    const game = setup();
    const stats = game.sectionNode("Campaign stats");
    expect(stats.textContent).toContain("Strength"); expect(stats.textContent).toContain("3");
    expect(stats.querySelectorAll("button, input, textarea, select")).toHaveLength(0);
    const headings = (root: HTMLElement) => Array.from(root.querySelectorAll("section > h2")).map(h => h.textContent);
    expect(headings(setup({ playMode: "storyteller", context: context({ playMode: "storyteller" }) }).root)).not.toContain("Campaign stats");
    expect(headings(setup({ subject: campaignSubject(detail({ kind: "manual" }, "Mira")) }).root)).not.toContain("Campaign stats");
  });

  it("header actions follow actionPolicy: Pin toggle and More actions", () => {
    const onAction = vi.fn();
    const startingPage = setup({ onAction });
    expect(startingPage.buttons("Pin")).toHaveLength(0);
    expect(startingPage.buttons("More actions")).toHaveLength(0);
    const extra = startingPage.root.ownerDocument.createElement("button"); extra.textContent = "Organize with AI";
    const identity = startingPage.root.ownerDocument.createElement("p"); identity.textContent = "Available as point of view";
    const withExtras = setup({ headerActions: [extra], extraIdentity: identity });
    expect(withExtras.root.querySelector("header")!.textContent).toContain("Organize with AI");
    expect(withExtras.sectionNode("Identity").textContent).toContain("Available as point of view");
    const other = setup({ subject: campaignSubject(detail({ kind: "manual" }, "Mira")), onAction });
    other.click(other.buttons("Pin")[0]); expect(onAction).toHaveBeenCalledWith("pin");
    other.click(other.buttons("More actions")[0]);
    expect(Array.from(other.root.querySelectorAll("[role=menu] button")).map(b => b.textContent)).toEqual(["Merge", "Remove", "Add to world draft", "Ignore"]);
    other.click(other.buttons("Merge")[0]); expect(onAction).toHaveBeenCalledWith("merge");
  });

  it("More actions: Escape closes only the menu and returns to the button, arrows move between items, an outside press closes it", () => {
    const { root, buttons, click, Event } = setup({ subject: campaignSubject(detail({ kind: "manual" }, "Mira")) });
    const doc = root.ownerDocument, focused: Element[] = [];
    const proto = Object.getPrototypeOf(doc.createElement("button")) as { focus?(): void };
    proto.focus = function (this: Element) { focused.push(this); };
    try {
      const host = root.parentElement!, reachedHost: string[] = []; host.addEventListener("keydown", event => reachedHost.push((event as KeyboardEvent).key));
      const key = (target: Element, name: string) => { const event = new Event("keydown", { bubbles: true, cancelable: true }) as Event & { key: string }; Object.defineProperty(event, "key", { value: name }); target.dispatchEvent(event); return event; };
      const items = () => Array.from(root.querySelectorAll('[role="menuitem"]')) as HTMLElement[];
      const trigger = () => buttons("More actions")[0]!;
      click(trigger());
      expect(trigger().getAttribute("aria-expanded")).toBe("true");
      // Opening moves focus to the first item; the arrows, Home and End move between items and wrap.
      expect(focused.at(-1)?.textContent).toBe("Merge");
      key(items()[0]!, "ArrowDown"); expect(focused.at(-1)?.textContent).toBe("Remove");
      key(items()[0]!, "ArrowUp"); expect(focused.at(-1)?.textContent).toBe("Ignore");
      key(items()[1]!, "End"); expect(focused.at(-1)?.textContent).toBe("Ignore");
      key(items()[3]!, "Home"); expect(focused.at(-1)?.textContent).toBe("Merge");
      // Escape is handled by the menu: it never bubbles to the host dialog, whose cancel would close the workspace.
      const escape = key(items()[2]!, "Escape");
      expect(escape.defaultPrevented).toBe(true);
      expect(reachedHost).not.toContain("Escape");
      expect(root.querySelector('[role="menu"]')).toBeNull();
      expect(trigger().getAttribute("aria-expanded")).toBe("false");
      expect(focused.at(-1)).toBe(trigger());
      // A press outside the menu closes it in place; a press inside does not.
      click(trigger());
      items()[0]!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      expect(root.querySelector('[role="menu"]')).not.toBeNull();
      root.querySelector("h1")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      expect(root.querySelector('[role="menu"]')).toBeNull();
      expect(trigger().getAttribute("aria-expanded")).toBe("false");
    } finally { delete proto.focus; }
  });

  it("no text matches /main character/iu", () => {
    const { root, clickIn } = setup();
    expect(root.textContent).not.toMatch(/main character/iu);
    clickIn("Story", "Edit");
    expect(root.textContent).not.toMatch(/main character/iu);
    expect(setup({ subject: campaignSubject(detail({ kind: "manual" }, "Mira")) }).root.textContent).not.toMatch(/main character/iu);
  });

  it("an update under an open section changes untouched fields without marking them edited", async () => {
    const write = vi.fn(async (_request: SheetRequest) => ({ subject: starting({ personality: "Stern", motivations: "Revenge" }, 5) }));
    const { page, clickIn, type, input } = setup({ write });
    clickIn("Story", "Edit");
    page.update(starting({ motivations: "Revenge" }, 4), context());
    expect(page.dirty()).toBe(false);
    expect(input("story.motivations").value).toBe("Revenge");
    type("story.personality", "Stern"); expect(page.dirty()).toBe(true);
    clickIn("Story", "Save"); await flush();
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0]![0]).toMatchObject({ endpoint: "startingProfile", body: { expectedProfileRevision: 4, profile: { story: { personality: "Stern", motivations: "Revenge" } } } });
  });

  it("Compare latest shows only edited fields and keeps the reloaded untouched values", async () => {
    const write = vi.fn(async (_request: SheetRequest): Promise<{ subject: CampaignSubject }> => { throw { statusCode: 409, message: "stale" }; });
    const reload = vi.fn(async () => ({ subject: starting({ personality: "Wary", motivations: "Revenge" }, 9) }));
    const { root, page, clickIn, type, input } = setup({ write, reload });
    clickIn("Story", "Edit"); type("story.personality", "Stern"); clickIn("Story", "Save"); await flush();
    clickIn("Story", "Compare latest"); await flush();
    expect(root.querySelector('[data-path="story.personality"]')!.textContent).toContain("Latest: Wary");
    expect(root.querySelector('[data-path="story.motivations"]')!.textContent).not.toContain("Latest:");
    expect(input("story.motivations").value).toBe("Revenge");
    write.mockImplementation(async () => ({ subject: starting({ personality: "Stern", motivations: "Revenge" }, 10) }));
    clickIn("Story", "Save"); await flush();
    expect(write.mock.calls.at(-1)![0]).toMatchObject({ body: { expectedProfileRevision: 9, profile: { story: { personality: "Stern", motivations: "Revenge" } } } });
    expect(page.dirty()).toBe(false);
  });

  describe("clear-edit actions inside the open section", () => {
    const edited = (edit: (d: CastDetail) => void = () => {}) => {
      const d = detail({ kind: "manual" }, "Mira");
      d.character.profile["story.role"] = "Captain";
      d.overrides = [{ field: "story.role", value: "Captain", evidence: { kind: "user", editId: id, effectiveTurnNumber: 4 } }];
      edit(d); return campaignSubject(d);
    };
    it("Clear my edit clears the override", async () => {
      const write = vi.fn(async () => ({ subject: campaignSubject(detail({ kind: "manual" }, "Mira")) }));
      const { buttons, clickIn } = setup({ subject: edited(), write });
      expect(buttons("Clear my edit")).toHaveLength(0);
      clickIn("Identity", "Edit"); clickIn("Identity", "Clear my edit"); await flush();
      expect(write).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "edit", body: expect.objectContaining({ clearOverrides: ["story.role"] }) }));
    });
    it("Use story value sits next to Story differs", async () => {
      const write = vi.fn(async () => ({ subject: campaignSubject(detail({ kind: "manual" }, "Mira")) }));
      const subject = edited(d => { d.observations = [{ id: "20000000-0000-4000-8000-000000000001", characterId: id, field: "story.role", value: "Sailor", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn", turnId: id, turnNumber: 8, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p", quote: "Sailor" } }]; });
      const { root, clickIn } = setup({ subject, write });
      clickIn("Identity", "Edit");
      expect(root.querySelector('[data-path="story.role"]')!.textContent).toContain("Story differs: Sailor · turn 8");
      clickIn("Identity", "Use story value"); await flush();
      expect(write).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "edit", body: expect.objectContaining({ clearOverrides: ["story.role"] }) }));
    });
    it("Reset to world resets an authored field of a Starting Cast Character", async () => {
      const d = detail({ kind: "world", worldVersionId: id, entityId: "mira" } as unknown as CastDetail["character"]["origin"], "Mira");
      const authored = characterProfileSchema.parse({ story: { role: "Guide" } });
      d.character.originProfile = { seedEventId: id, worldVersionId: id, entityId: "mira", rosterName: "Mira", rosterAliases: [], legacyCharacterText: "", profile: authored, evidence: { kind: "world", worldVersionId: id, sourcePath: "/x" } };
      d.character.campaignProfile = characterProfileSchema.parse({ story: { role: "Captain" } });
      d.character.fieldSources = { "story.role": "campaign_edit" }; d.character.profile["story.role"] = "Captain";
      d.authoredHistory = [{ eventId: id, seedEventId: id, effectiveTurnNumber: 3, set: { "story.role": "Captain" }, reset: [] }];
      const write = vi.fn(async () => ({ subject: campaignSubject(d) }));
      const { clickIn } = setup({ subject: campaignSubject(d), write });
      clickIn("Identity", "Edit"); clickIn("Identity", "Reset to world"); await flush();
      expect(write).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "editAuthoredProfile", body: expect.objectContaining({ reset: ["story.role"] }) }));
    });
    it("no clear action for name, aliases or the Starting Character's profile fields", () => {
      const subject = edited(d => { d.identityEvents = []; });
      const { root, clickIn } = setup({ subject });
      clickIn("Identity", "Edit");
      for (const path of ["name", "identity.aliases"]) expect(Array.from(root.querySelectorAll(`[data-path="${path}"] button`)).map(b => b.textContent)).toEqual([]);
      const startingPage = setup();
      startingPage.clickIn("Story", "Edit");
      expect(startingPage.buttons("Clear my edit")).toHaveLength(0); expect(startingPage.buttons("Reset to world")).toHaveLength(0);
    });
  });

  describe("restoring a Starting Cast Character's authored values", () => {
    const seeded = (edit: (d: CastDetail) => void = () => {}) => {
      const d = detail({ kind: "world", worldVersionId: id, entityId: "mira" } as unknown as CastDetail["character"]["origin"], "Mira");
      const authored = characterProfileSchema.parse({ story: { goals: "Find the lighthouse" } });
      d.character.originProfile = { seedEventId: id, worldVersionId: id, entityId: "mira", rosterName: "Mira", rosterAliases: ["The Keeper"], legacyCharacterText: "", profile: authored, evidence: { kind: "world", worldVersionId: id, sourcePath: "/x" } };
      d.character.campaignProfile = authored; d.character.aliases = ["The Keeper"]; d.authoredHistory = [];
      edit(d); return campaignSubject(d);
    };
    it("identity Reset to world saves resetIdentity and offers Undo of name and aliases", async () => {
      const subject = seeded(d => { d.character.name = "Mira Vane"; d.character.aliases = ["Vane"]; });
      const write = vi.fn(async () => ({ subject: seeded() }));
      const { clickIn, root, type, buttons, click, input } = setup({ subject, write });
      clickIn("Identity", "Edit"); type("name", "Typed over");
      expect(Array.from(root.querySelectorAll('[data-path="name"] button')).map(b => b.textContent)).toEqual(["Reset to world"]);
      clickIn("Identity", "Reset to world"); await flush();
      expect(write).toHaveBeenCalledTimes(1);
      const body = (write.mock.calls[0] as unknown as [SheetRequest])[0];
      expect(body).toMatchObject({ endpoint: "editAuthoredProfile", body: { resetIdentity: true } });
      expect(body.body).not.toHaveProperty("name"); expect(body.body).not.toHaveProperty("aliases");
      expect(root.textContent).toContain("Saved Name and aliases.");
      expect(input("name").value).toBe("Mira");
      click(buttons("Undo")[0]); await flush();
      expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ endpoint: "editAuthoredProfile", body: expect.objectContaining({ name: "Mira Vane", aliases: ["Vane"] }) }));
    });
    it("no identity Reset to world while name and aliases match the world roster", () => {
      const { root, clickIn } = setup({ subject: seeded() });
      clickIn("Identity", "Edit");
      for (const path of ["name", "identity.aliases"]) expect(Array.from(root.querySelectorAll(`[data-path="${path}"] button`)).map(b => b.textContent)).toEqual([]);
    });
    it("Restore authored goals saves restoreAuthoredGoals and keeps other typed values", async () => {
      const subject = seeded(d => { d.character.profile["story.goals"] = "Sink the fleet"; d.character.fieldSources = { "story.goals": "override" }; d.overrides = [{ field: "story.goals", value: "Sink the fleet", evidence: { kind: "user", editId: id, effectiveTurnNumber: 3 } }]; });
      const write = vi.fn(async () => ({ subject: seeded() }));
      const { clickIn, type, input } = setup({ subject, write });
      clickIn("Story", "Edit"); type("story.motivations", "Revenge");
      clickIn("Story", "Restore authored goals"); await flush();
      expect(write).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "editAuthoredProfile", body: expect.objectContaining({ restoreAuthoredGoals: true }) }));
      const body = (write.mock.calls[0] as unknown as [SheetRequest])[0].body as Record<string, unknown>;
      expect(body).not.toHaveProperty("setOverrides");
      expect(input("story.motivations").value).toBe("Revenge");
    });
    it("hides both restores outside a Starting Cast Character", () => {
      const { buttons, clickIn } = setup();
      clickIn("Story", "Edit");
      expect(buttons("Restore authored goals")).toHaveLength(0);
    });
  });

  it("hides actions the host cannot carry out", () => {
    const discovered = campaignSubject(detail({ kind: "discovered" }, "Mira"));
    const { buttons, click, root } = setup({ subject: discovered, actionAvailable: action => !["merge", "remove", "addToWorldDraft"].includes(action) });
    click(buttons("More actions")[0]);
    expect(Array.from(root.querySelectorAll('[role="menuitem"]')).map(item => item.textContent)).toEqual(["Ignore"]);
    expect(buttons("Pin")).toHaveLength(1);
  });

  describe("Available as point of view", () => {
    const storyteller = { playMode: "storyteller" as const, context: context({ playMode: "storyteller" }) };
    const checkbox = (root: HTMLElement) => root.querySelector('[data-section="Identity"] [data-point-of-view] input[type="checkbox"]') as HTMLInputElement | null;
    const discovered = (eligible?: boolean, revision = 2) => { const d = detail({ kind: "discovered" }, "Mira"); d.character.revision = revision; if (eligible !== undefined) d.character.pointOfViewEligible = eligible; return campaignSubject(d); };

    it("Identity shows Available as point of view: checked and locked on the Starting Character, unchecked on an older Discovered row, hidden in game mode", () => {
      const startingPage = setup(storyteller);
      expect(startingPage.sectionNode("Identity").querySelector("[data-point-of-view]")!.textContent).toContain("Available as point of view");
      expect(checkbox(startingPage.root)!.checked).toBe(true);
      expect(checkbox(startingPage.root)!.disabled).toBe(true);
      // Locked on even inside Identity's Edit, and with no cast record loaded (Cast editing off).
      startingPage.clickIn("Identity", "Edit");
      expect(checkbox(startingPage.root)!.checked).toBe(true); expect(checkbox(startingPage.root)!.disabled).toBe(true);
      const castOff = setup({ ...storyteller, subject: startingSubject(profile(), null) });
      expect(checkbox(castOff.root)!.checked).toBe(true); expect(checkbox(castOff.root)!.disabled).toBe(true);
      // A row written before the field existed reads false: read-only outside Edit, editable inside it.
      const older = setup({ ...storyteller, subject: discovered() });
      expect(checkbox(older.root)!.checked).toBe(false);
      expect(checkbox(older.root)!.disabled).toBe(true);
      older.clickIn("Identity", "Edit");
      expect(checkbox(older.root)!.disabled).toBe(false);
      expect(checkbox(setup({ ...storyteller, subject: discovered(true) }).root)!.checked).toBe(true);
      // Game campaigns hide it; nothing is written.
      for (const subject of [starting(), discovered(true)]) {
        const game = setup({ subject });
        expect(checkbox(game.root)).toBeNull();
        expect(game.root.textContent).not.toContain("Available as point of view");
        expect(game.options.write).not.toHaveBeenCalled();
      }
      // Locked while a generation runs, like every other edit.
      expect(checkbox(setup({ subject: discovered(), playMode: "storyteller", context: context({ playMode: "storyteller", generationActive: true }) }).root)!.disabled).toBe(true);
      expect(setup({ ...storyteller, subject: discovered() }).root.textContent).not.toMatch(/main character/iu);
    });

    it("ticking it in the Identity section saves pointOfViewEligible with the current expectedCharacterRevision, Undo restores it, and a 409 keeps the section edit with Compare latest", async () => {
      const write = vi.fn(async (_request: SheetRequest): Promise<{ subject: CampaignSubject }> => { throw { statusCode: 409, domainCode: "cast_revision_conflict", message: "stale" }; });
      const reload = vi.fn(async () => ({ subject: discovered(false, 4) }));
      const { root, page, buttons, click, sectionNode, clickIn, Event } = setup({ ...storyteller, subject: discovered(), write, reload });
      const tick = (value = true) => { const box = checkbox(root)!; box.checked = value; box.dispatchEvent(new Event("change", { bubbles: true })); };
      // Cancel reverts the tick and sends nothing.
      clickIn("Identity", "Edit"); tick(); expect(page.dirty()).toBe(true);
      clickIn("Identity", "Cancel"); click(buttons("Discard changes")[0]); await flush();
      expect(checkbox(root)!.checked).toBe(false); expect(checkbox(root)!.disabled).toBe(true);
      expect(write).not.toHaveBeenCalled();
      // A 409 keeps the section open with the tick and offers Compare latest.
      clickIn("Identity", "Edit"); tick(); clickIn("Identity", "Save"); await flush();
      expect(write).toHaveBeenCalledOnce();
      expect(write.mock.calls[0]![0]).toMatchObject({ endpoint: "edit", body: { pointOfViewEligible: true, expectedCharacterRevision: 2, expectedCastRevision: 5, expectedBoundary: { turnNumber: 9, timelineRevision: 0 } } });
      expect(Object.keys(write.mock.calls[0]![0].body)).not.toContain("name");
      expect(checkbox(root)!.checked).toBe(true); expect(buttons("Save")).toHaveLength(1);
      expect(sectionNode("Identity").querySelector('[role="alert"]')!.textContent).toContain("This character changed.");
      clickIn("Identity", "Compare latest"); await flush();
      expect(reload).toHaveBeenCalledOnce();
      expect(checkbox(root)!.checked).toBe(true);
      expect(sectionNode("Identity").querySelector("[data-point-of-view]")!.textContent).toContain("Latest: not checked");
      // Saving again is fenced to the latest character.
      write.mockImplementation(async (request: SheetRequest) => ({ subject: discovered((request.body as { pointOfViewEligible: boolean }).pointOfViewEligible, 5) }));
      clickIn("Identity", "Save"); await flush();
      expect(write.mock.calls.at(-1)![0]).toMatchObject({ endpoint: "edit", body: { pointOfViewEligible: true, expectedCharacterRevision: 4 } });
      expect(buttons("Save")).toHaveLength(0);
      expect(checkbox(root)!.checked).toBe(true); expect(checkbox(root)!.disabled).toBe(true);
      expect(sectionNode("Identity").textContent).toContain("Saved Available as point of view.");
      // Undo writes the saved value back.
      clickIn("Identity", "Undo"); await flush();
      expect(write.mock.calls.at(-1)![0]).toMatchObject({ endpoint: "edit", body: { pointOfViewEligible: false, expectedCharacterRevision: 5 } });
      expect(checkbox(root)!.checked).toBe(false);
      expect(sectionNode("Identity").textContent).toContain("Undone.");
    });

    it("unticking it on the current point of view asks first, and names who the next turn follows", async () => {
      const write = vi.fn(async (_request: SheetRequest) => ({ subject: discovered(false, 3) }));
      const subject = discovered(true), current = context({ playMode: "storyteller", pointOfViewCharacterId: subject.detail!.character.id });
      const { root, page, buttons, click, clickIn, Event } = setup({ playMode: "storyteller", context: current, subject, write, pointOfViewFallback: () => "Iven" });
      const untick = () => { const box = checkbox(root)!; box.checked = false; box.dispatchEvent(new Event("change", { bubbles: true })); };
      const question = () => root.querySelector('[role="alertdialog"] p')?.textContent;
      clickIn("Identity", "Edit"); untick(); clickIn("Identity", "Save"); await flush();
      expect(question()).toBe("Mira is the current point of view. The next turn will follow Iven instead.");
      expect(write).not.toHaveBeenCalled();
      // Keep editing leaves the section as it was.
      click(buttons("Keep editing")[0]); await flush();
      expect(question()).toBeUndefined(); expect(checkbox(root)!.checked).toBe(false); expect(page.dirty()).toBe(true);
      // Leaving meanwhile asks about the edits instead, and does not save.
      clickIn("Identity", "Save"); const leaving = page.confirmLeave(); await flush();
      expect(question()).toBe("Discard unsaved changes to Identity?"); click(buttons("Keep editing")[0]); expect(await leaving).toBe(false);
      expect(write).not.toHaveBeenCalled();
      clickIn("Identity", "Save"); await flush(); click(buttons("Save anyway")[0]); await flush();
      expect(write).toHaveBeenCalledOnce();
      expect(write.mock.calls[0]![0]).toMatchObject({ endpoint: "edit", body: { pointOfViewEligible: false } });
      // Anybody else is saved at once.
      const other = setup({ ...storyteller, subject: discovered(true), write, pointOfViewFallback: () => "Iven" });
      other.clickIn("Identity", "Edit"); const box = checkbox(other.root)!; box.checked = false; box.dispatchEvent(new other.Event("change", { bubbles: true }));
      other.clickIn("Identity", "Save"); await flush();
      expect(write).toHaveBeenCalledTimes(2);
    });

    it("a Starting Cast Identity save sends name to the authored profile, then the checkbox fenced to that write", async () => {
      const seededDetail = (revision: number, name: string) => {
        const d = detail({ kind: "world", worldVersionId: id, entityId: "mira" } as unknown as CastDetail["character"]["origin"], name);
        d.character.originProfile = { seedEventId: id, worldVersionId: id, entityId: "mira", rosterName: "Mira", rosterAliases: [], legacyCharacterText: "", profile: characterProfileSchema.parse({}), evidence: { kind: "world", worldVersionId: id, sourcePath: "/x" } };
        d.character.campaignProfile = characterProfileSchema.parse({}); d.authoredHistory = []; d.character.revision = revision; return campaignSubject(d);
      };
      const write = vi.fn(async (request: SheetRequest) => ({ subject: seededDetail(request.endpoint === "editAuthoredProfile" ? 3 : 4, "Mira Vane") }));
      const { clickIn, type, Event, root } = setup({ ...storyteller, subject: seededDetail(2, "Mira"), write });
      clickIn("Identity", "Edit"); type("name", "Mira Vane");
      const box = checkbox(root)!; box.checked = true; box.dispatchEvent(new Event("change", { bubbles: true }));
      clickIn("Identity", "Save"); await flush();
      expect(write.mock.calls.map(([request]) => request.endpoint)).toEqual(["editAuthoredProfile", "edit"]);
      expect(write.mock.calls[0]![0].body).toMatchObject({ name: "Mira Vane", expectedCharacterRevision: 2 });
      expect(write.mock.calls[1]![0].body).toMatchObject({ pointOfViewEligible: true, expectedCharacterRevision: 3 });
      expect(root.textContent).toContain("Saved Name and Available as point of view.");
    });
  });

  describe("Learned aliases", () => {
    const learned = [{ alias: "your mother", learnedFromTurn: 2 }, { alias: "the captain", learnedFromTurn: 5 }];
    const taught = (aliases: { alias: string; learnedFromTurn: number }[] = learned, revision = 2, value = detail({ kind: "discovered" }, "Mara")) =>
      ({ ...value, character: { ...value.character, revision, ...(aliases.length ? { learnedAliases: aliases } : {}) } }) as CastDetail;
    const rowsOf = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>('[data-section="Identity"] [data-learned-alias]'));
    const removeOf = (root: HTMLElement, index = 0) => rowsOf(root)[index]!.querySelector("button")!;
    function aliases(extra: Partial<CharacterPageOptions> = {}) {
      const forget = vi.fn(async (_alias: string) => ({ subject: campaignSubject(taught([learned[1]!], 3)) }));
      const view = setup({ subject: campaignSubject(taught()), learnedAliases: { forget }, ...extra });
      const focused: Element[] = []; view.HTMLElement.prototype.focus = function () { focused.push(this); };
      return { ...view, forget, focused };
    }

    it("Identity lists each one with its turn and Remove, on every origin with a cast record", () => {
      const world = detail({ kind: "world", entityId: "mara", worldVersionId: id }, "Mara");
      for (const subject of [campaignSubject(taught()), campaignSubject(taught(learned, 2, world)), startingSubject(profile(), taught(learned, 2, detail()))]) {
        const { root } = aliases({ subject });
        expect(rowsOf(root).map(row => Array.from(row.querySelectorAll("span")).map(item => item.textContent))).toEqual([["your mother", "Learned from turn 2"], ["the captain", "Learned from turn 5"]]);
        expect(rowsOf(root).map(row => row.querySelector("button")?.textContent)).toEqual(["Remove", "Remove"]); expect(removeOf(root).disabled).toBe(false);
      }
    });

    it("shows nothing without any", () => {
      for (const subject of [campaignSubject(taught([])), startingSubject(profile(), null)]) {
        const { root } = aliases({ subject });
        expect(rowsOf(root)).toHaveLength(0); expect(root.textContent).not.toContain("Learned");
      }
    });

    it("Remove checks the lock, forgets the alias, updates the page and focuses the next Remove", async () => {
      const { root, forget, options, click, focused } = aliases();
      click(removeOf(root)); expect(removeOf(root).disabled).toBe(true); await flush();
      expect(options.checkLock).toHaveBeenCalledTimes(1); expect(forget).toHaveBeenCalledWith("your mother");
      expect(rowsOf(root)).toHaveLength(1);
      expect(root.querySelector('[data-section="Identity"] [role="status"]')?.textContent).toBe("“your mother” was removed. It affects future turns only.");
      expect(focused.at(-1)).toBe(removeOf(root));
    });

    it("focuses the Identity heading after the last one", async () => {
      const { root, click, focused, sectionNode } = aliases({ learnedAliases: { forget: async () => ({ subject: campaignSubject(taught([])) }) } });
      click(removeOf(root)); await flush();
      expect(rowsOf(root)).toHaveLength(0); expect(focused.at(-1)).toBe(sectionNode("Identity").querySelector("h2"));
    });

    it("Remove is disabled while the page is locked, editing is off or the character is removed or merged", () => {
      const shown = taught(), withState = (state: object) => campaignSubject({ ...shown, character: { ...shown.character, ...state } });
      for (const extra of [{ context: context({ generationActive: true }) }, { context: context({ editing: false }) }, { subject: withState({ removed: true }) }, { subject: withState({ mergedIntoCharacterId: id }) }]) {
        const { root, click, forget } = aliases(extra); expect(removeOf(root).disabled).toBe(true); click(removeOf(root)); expect(forget).not.toHaveBeenCalled();
      }
    });

    it("Remove follows unsaved edits as they are typed", async () => {
      const { root, clickIn, type, click, forget } = aliases();
      clickIn("Story", "Edit"); expect(removeOf(root).disabled).toBe(false);
      type("story.personality", "Stern"); expect(removeOf(root).disabled).toBe(true);
      click(removeOf(root)); await flush(); expect(forget).not.toHaveBeenCalled();
      type("story.personality", ""); expect(removeOf(root).disabled).toBe(false);
    });

    it("a generation that started stops Remove before it is sent", async () => {
      const { root, click, forget, focused } = aliases({ checkLock: async () => true });
      click(removeOf(root)); await flush();
      expect(forget).not.toHaveBeenCalled(); expect(root.querySelector(".character-page-lock")).toBeTruthy(); expect(removeOf(root).disabled).toBe(true); expect(focused.at(-1)?.textContent).toBe("Check again");
    });

    it.each([[409, "The story or characters changed, so “your mother” was not removed. Check the name and try again."], [503, "“your mother” could not be removed. Try again."]])("a %s shows why and reads the character again", async (statusCode, text) => {
      const forget = vi.fn().mockRejectedValue({ statusCode, message: "Refused." }), reload = vi.fn(async () => ({ subject: campaignSubject(taught([{ alias: "the boss", learnedFromTurn: 1 }, ...learned], 7)) }));
      const { root, click } = aliases({ learnedAliases: { forget }, reload });
      click(removeOf(root)); await flush();
      expect(root.textContent).toContain(text); expect(forget).toHaveBeenCalledTimes(1); expect(reload).toHaveBeenCalledTimes(1); expect(rowsOf(root)).toHaveLength(3); expect(removeOf(root).disabled).toBe(false);
    });

    it("a removal whose answer was lost is reported once the page is read again", async () => {
      const { root, click } = aliases({ learnedAliases: { forget: async () => { throw new Error("offline"); } }, reload: async () => ({ subject: campaignSubject(taught([learned[1]!], 3)) }) });
      click(removeOf(root)); await flush();
      expect(rowsOf(root)).toHaveLength(1); expect(root.textContent).toContain("“your mother” was removed. It affects future turns only.");
    });
  });

  it("names the first two requests saved and the third not saved", () => {
    expect(saveOutcomeMessage([["Personality"], ["Role"], ["Goals"]], 2, "Server unavailable.")).toBe("Saved Personality and Role. Goals were not saved: Server unavailable.");
    expect(saveOutcomeMessage([["Personality"], ["Role"], ["Goals"]], 3, "")).toBe("Saved Personality, Role and Goals.");
    expect(saveOutcomeMessage([["Personality"], ["Role", "Pronouns"], ["Goals"]], 1, "busy")).toBe("Saved Personality. Role, Pronouns and Goals were not saved: busy");
  });
});
