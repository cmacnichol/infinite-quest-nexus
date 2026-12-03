import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import type { PlayableCharacter } from "@infinite-quest/contracts";
import { groupWorldRoster } from "../../packages/client-core/src/characters/world-roster.js";
import { bindWorldRosterAdd, renderWorldRosterLists } from "../../apps/web/src/character-editor/world-roster-lists.js";

const html = readFileSync("apps/web/public/index.html", "utf8");
const script = readFileSync("apps/web/src/nexus.js", "utf8");

const person = (id: string, name: string, fields: Partial<PlayableCharacter> = {}): PlayableCharacter => ({
  id, name, characterText: "", profile: { identity: { aliases: [] }, story: { role: "Guide" } }, rpgStats: [], defaultTriggers: [], source: {}, ...fields
} as unknown as PlayableCharacter);

const roster = [
  person("p", "Pia", { campaignUse: "playable" }),
  person("b", "Bram", { campaignUse: "both", startingCastDefault: true }),
  person("s", "Sela", { campaignUse: "supporting", startingCastDefault: true }),
  person("a", "Aron", { campaignUse: "supporting", startingCastDefault: false }),
  person("x", "Xan", { campaignUse: "both", startingCastDefault: false }),
  person("t", "Tam", { campaignUse: "supporting", startingCastDefault: true })
];

/** The Nexus Add handler and editor entry point, extracted from nexus.js with the dialog stubbed. */
function nexusAdd(document: Document) {
  const source = ["openWorldCharacterEditor", "addWorldRosterCharacter"].map((name) => {
    const start = script.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`Missing ${name}`);
    const next = /\n(?:async )?function /u.exec(script.slice(start + 1));
    return script.slice(start, start + 1 + next!.index);
  }).join("\n");
  const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element])) as Record<string, HTMLElement & { open?: boolean }>;
  // The character dialog body is rendered at runtime, so stand in for its generator controls.
  elements.characterGenerator ??= document.body.appendChild(document.createElement("details")) as unknown as HTMLElement;
  elements.characterGeneratorPrompt ??= elements.characterGenerator.appendChild(document.createElement("textarea")) as unknown as HTMLElement;
  (elements.characterDialog as HTMLElement & { open: boolean }).open = false;
  const openCharacterDialog = vi.fn(() => { (elements.characterDialog as HTMLElement & { open: boolean }).open = true; });
  const openWorldCastSuggestions = vi.fn();
  const bindings = { elements, openCharacterDialog, openWorldCastSuggestions, updateCharacterGeneratorAvailability: () => true };
  const add = Function(...Object.keys(bindings), `${source}; return addWorldRosterCharacter;`)(...Object.values(bindings));
  return { add, elements, openCharacterDialog, openWorldCastSuggestions };
}

function setup(characters = roster, query = "") {
  const { document, Event } = parseHTML(html);
  const host = document.getElementById("playableCharacterRoster") as unknown as HTMLElement;
  const handlers = { edit: vi.fn(), duplicate: vi.fn(), reorder: vi.fn() };
  const render = (next = characters, nextQuery = query, collapse = false) => renderWorldRosterLists(host, { characters: next, query: nextQuery, collapse, ...handlers });
  render();
  const list = (name: string) => host.querySelector(`[data-roster-list="${name}"]`) as HTMLElement;
  const names = (name: string) => [...list(name).querySelectorAll(".character-roster-card strong")].map((node) => node.textContent);
  return { document, Event, host, handlers, render, list, names };
}

describe("Nexus world roster lists", () => {
  it("renders the three lists with Both characters in each of their lists", () => {
    const { host, list, names } = setup([...roster, person("thin", "Nameonly", { campaignUse: "playable", profile: { identity: { aliases: [] }, story: {} } as unknown as PlayableCharacter["profile"] })]);
    expect([...host.querySelectorAll("[data-roster-list]")].map((node) => node.getAttribute("data-roster-list"))).toEqual(["canStartAs", "startsInStory", "availableToStory"]);
    expect([...host.querySelectorAll("[data-roster-list] h4")].map((node) => node.textContent?.replace(/\s+/gu, " ").trim()))
      .toEqual(["Can start as 4", "Starts in the story 3", "Available to the story 2"]);
    expect(setup().names("canStartAs")).toEqual(["Pia", "Bram", "Xan"]);
    expect(names("startsInStory")).toEqual(["Bram", "Sela", "Tam"]);
    expect(names("availableToStory")).toEqual(["Aron", "Xan"]);
    const bothBadges = (name: string) => [...list(name).querySelectorAll(".character-roster-row")]
      .filter((row) => row.querySelector(".world-roster-badge")?.textContent === "Both").map((row) => row.getAttribute("data-character-id"));
    expect(bothBadges("canStartAs")).toEqual(["b", "x"]);
    expect(bothBadges("startsInStory")).toEqual(["b"]);
    expect(bothBadges("availableToStory")).toEqual(["x"]);
    const thin = list("canStartAs").querySelector('[data-character-id="thin"]')!;
    expect(thin.querySelector(".world-roster-flag")?.textContent).toBe("Only a name so far");
    expect(list("canStartAs").querySelector('[data-character-id="p"] .world-roster-flag')).toBeNull();
    expect(list("canStartAs").querySelector('[data-character-id="p"] .character-roster-card')?.textContent).toContain("Playable · Guide");
    expect(host.textContent).not.toMatch(/main character/iu);
  });

  it("opens the editor with each card in any of its lists", () => {
    const { list, handlers } = setup();
    (list("availableToStory").querySelector('[data-character-id="x"] .character-roster-card') as HTMLButtonElement).click();
    (list("canStartAs").querySelector('[data-character-id="x"] .character-roster-card') as HTMLButtonElement).click();
    expect(handlers.edit.mock.calls).toEqual([["x"], ["x"]]);
  });

  it("opens the editor with the list's preset from each Add", () => {
    const { host, document } = setup();
    const nexus = nexusAdd(document);
    bindWorldRosterAdd(host, nexus.add);
    const choose = (list: string, option: string) => {
      const section = host.querySelector(`[data-roster-list="${list}"]`)!;
      const trigger = section.querySelector("[data-roster-add-trigger]") as HTMLButtonElement;
      const menu = section.querySelector("[role=menu]") as HTMLElement;
      expect(menu.hidden).toBe(true);
      trigger.click();
      expect(menu.hidden).toBe(false);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      (menu.querySelector(`[data-add-option="${option}"]`) as HTMLButtonElement).click();
      expect(menu.hidden).toBe(true);
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
    };
    choose("canStartAs", "blank");
    choose("startsInStory", "blank");
    choose("availableToStory", "blank");
    expect(nexus.openCharacterDialog.mock.calls).toEqual([
      ["", null, null, { campaignUse: "playable", startingCastDefault: true }],
      ["", null, null, { campaignUse: "supporting", startingCastDefault: true }],
      ["", null, null, { campaignUse: "supporting", startingCastDefault: false }]
    ]);
    expect(nexus.elements.characterGenerator!.open).not.toBe(true);
    const focusSpy = vi.spyOn(nexus.elements.characterGeneratorPrompt!, "focus");
    choose("availableToStory", "concept");
    expect(nexus.openCharacterDialog).toHaveBeenLastCalledWith("", null, null, { campaignUse: "supporting", startingCastDefault: false });
    expect(nexus.elements.characterGenerator!.open).toBe(true);
    expect(focusSpy).toHaveBeenCalled();
    for (const list of ["canStartAs", "startsInStory", "availableToStory"]) {
      expect([...host.querySelectorAll(`[data-roster-list="${list}"] [role=menuitem]`)].slice(0, 2).map((node) => node.textContent)).toEqual(["Blank character", "From a concept"]);
    }
    expect(document.querySelector("#addPlayableCharacter")).toBeNull();
    expect(nexus.openWorldCastSuggestions).not.toHaveBeenCalled();
  });

  it("offers Suggest cast only in Starts in the story", () => {
    const { host } = setup();
    const suggest = [...host.querySelectorAll('[data-add-option="suggest"]')];
    expect(suggest).toHaveLength(1);
    expect(suggest[0]!.textContent).toBe("Suggest cast");
    expect(suggest[0]!.closest("[data-roster-list]")?.getAttribute("data-roster-list")).toBe("startsInStory");
    const nexus = nexusAdd(host.ownerDocument);
    bindWorldRosterAdd(host, nexus.add);
    (suggest[0] as HTMLButtonElement).click();
    expect(nexus.openWorldCastSuggestions).toHaveBeenCalledTimes(1);
    expect(nexus.openCharacterDialog).not.toHaveBeenCalled();
  });

  it("collapses Available to the story until it holds a search match", () => {
    const { list, render, names, host } = setup();
    const available = list("availableToStory");
    const open = () => available.hasAttribute("open");
    expect(available.tagName).toBe("DETAILS");
    expect(open()).toBe(false);
    render(roster, "sela");
    expect(open()).toBe(false);
    expect(names("startsInStory")).toEqual(["Sela"]);
    expect(list("canStartAs").textContent).toContain("No characters match this search.");
    render(roster, "aron");
    expect(open()).toBe(true);
    expect(names("availableToStory")).toEqual(["Aron"]);
    render(roster, "");
    expect(open()).toBe(false);
    available.setAttribute("open", "");
    render(roster, "");
    expect(open()).toBe(true);
    render(roster, "", true);
    expect(open()).toBe(false);
    expect(host.querySelector("select")).toBeNull();
  });

  it("reorders within a list by moving the underlying roster entries", () => {
    const { list, handlers, render } = setup();
    const button = (name: string, id: string, label: string) => list(name).querySelector(`[data-character-id="${id}"]`)!
      .querySelector(`[aria-label="${label}"]`) as HTMLButtonElement;
    expect(button("startsInStory", "b", "Move up Bram").disabled).toBe(true);
    expect(button("startsInStory", "t", "Move down Tam").disabled).toBe(true);
    const lastIds = () => (handlers.reorder.mock.lastCall![0] as PlayableCharacter[]).map((entry) => entry.id);
    const listIds = (ids: string[]) => {
      const groups = groupWorldRoster(ids.map((id) => roster.find((entry) => entry.id === id)!));
      return Object.fromEntries(Object.entries(groups).map(([name, items]) => [name, items.map((item) => item.entry.id)]));
    };
    const before = listIds(roster.map((entry) => entry.id));
    button("startsInStory", "t", "Move up Tam").click();
    expect(lastIds()).toEqual(["p", "b", "t", "s", "a", "x"]);
    expect(listIds(lastIds())).toEqual({ ...before, startsInStory: ["b", "t", "s"] });
    button("canStartAs", "b", "Move down Bram").click();
    expect(lastIds()).toEqual(["p", "s", "a", "x", "b", "t"]);
    // Available to the story keeps Aron before Xan; the move only carries Bram past Xan.
    expect(listIds(lastIds())).toMatchObject({ canStartAs: ["p", "x", "b"], availableToStory: ["a", "x"] });
    // The neighbour is the Both character Bram: every other list keeps its order.
    button("startsInStory", "s", "Move up Sela").click();
    expect(lastIds()).toEqual(["p", "s", "b", "a", "x", "t"]);
    expect(listIds(lastIds())).toEqual({ ...before, startsInStory: ["s", "b", "t"] });
    button("canStartAs", "p", "Move down Pia").click();
    expect(lastIds()).toEqual(["b", "p", "s", "a", "x", "t"]);
    expect(listIds(lastIds())).toEqual({ ...before, canStartAs: ["b", "p", "x"] });
    render(roster, "a");
    for (const node of list("canStartAs").querySelectorAll('[aria-label^="Move"]')) expect((node as HTMLButtonElement).disabled).toBe(true);
    expect(list("canStartAs").textContent).toContain("Clear the search to reorder characters.");
  });
});
