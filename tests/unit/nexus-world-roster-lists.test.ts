import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import type { PlayableCharacter } from "@infinite-quest/contracts";
import { groupWorldRoster, worldPublishIssues } from "../../packages/client-core/src/characters/world-roster.js";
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

/** The Nexus Add handler, extracted from nexus.js with the editor entry point stubbed. */
function nexusAdd(_document: Document) {
  const start = script.indexOf("function addWorldRosterCharacter(");
  if (start < 0) throw new Error("Missing addWorldRosterCharacter");
  const next = /\n(?:async )?function /u.exec(script.slice(start + 1));
  const source = script.slice(start, start + 1 + next!.index);
  const openWorldCharacterEditor = vi.fn();
  const openWorldCastSuggestions = vi.fn();
  const bindings = { openWorldCharacterEditor, openWorldCastSuggestions };
  const add = Function(...Object.keys(bindings), `${source}; return addWorldRosterCharacter;`)(...Object.values(bindings));
  return { add, openWorldCharacterEditor, openWorldCastSuggestions };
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
    expect(list("canStartAs").querySelector('[data-character-id="p"] .character-roster-card')?.textContent).toContain("Guide · Story details added");
    expect(host.textContent).not.toMatch(/main character/iu);
  });

  it("says quietly what a character still needs, and leaves complete and name-only characters alone", () => {
    const profile = (story: object, appearance: object = {}) => ({ identity: { aliases: [] }, story, appearance }) as unknown as PlayableCharacter["profile"];
    const { list } = setup([
      person("part", "Mira", { campaignUse: "both", startingCastDefault: true, profile: profile({ background: "A pilot." }, { eyes: "grey" }) }),
      person("done", "Tobin", { profile: profile({ role: "Ferryman", personality: "Dry", goals: "Rest" }, { hair: "white" }) }),
      person("name", "Ansel", { profile: profile({}) }),
      person("long", "Orla", { profile: { ...profile({}), unclassifiedNotes: "A very long description." } as PlayableCharacter["profile"] })
    ]);
    const card = (name: string, id: string) => list(name).querySelector(`[data-character-id="${id}"] .character-roster-card`)!;
    const note = (name: string, id: string) => card(name, id).querySelector(".world-roster-note")?.textContent;
    expect(note("canStartAs", "part")).toBe("Needs expansion: personality, motivation");
    expect(note("startsInStory", "part")).toBe("Needs expansion: personality, motivation");
    expect(card("canStartAs", "part").getAttribute("aria-describedby")).toBe(card("canStartAs", "part").querySelector(".world-roster-note")!.id);
    expect(card("canStartAs", "part").querySelector(".world-roster-note")!.id).not.toBe(card("startsInStory", "part").querySelector(".world-roster-note")!.id);
    expect(note("canStartAs", "done")).toBeUndefined();
    expect(note("canStartAs", "name")).toBeUndefined();
    expect(card("canStartAs", "name").querySelector(".world-roster-flag")?.textContent).toBe("Only a name so far");
    // Unsorted notes reach the story, so this is more than a name.
    expect(card("canStartAs", "long").querySelector(".world-roster-flag")).toBeNull();
    expect(note("canStartAs", "long")).toBe("Needs expansion: background, personality, motivation, appearance");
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
    expect(nexus.openWorldCharacterEditor.mock.calls).toEqual([
      [null, { preset: { campaignUse: "playable", startingCastDefault: true }, concept: false }],
      [null, { preset: { campaignUse: "supporting", startingCastDefault: true }, concept: false }],
      [null, { preset: { campaignUse: "supporting", startingCastDefault: false }, concept: false }]
    ]);
    choose("availableToStory", "concept");
    expect(nexus.openWorldCharacterEditor).toHaveBeenLastCalledWith(null, { preset: { campaignUse: "supporting", startingCastDefault: false }, concept: true });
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
    expect(nexus.openWorldCharacterEditor).not.toHaveBeenCalled();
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

  describe("publish checks", () => {
    const fn = (name: string) => {
      let start = script.indexOf(`function ${name}(`);
      if (start < 0) throw new Error(`Missing ${name}`);
      if (script.startsWith("async ", start - 6)) start -= 6;
      const next = /\n(?:async )?function |\n\/\*\*|\n\/\/ /u.exec(script.slice(start + 1));
      return script.slice(start, start + 1 + next!.index);
    };
    const playableFromContent = (content: { playableCharacters?: PlayableCharacter[] } = {}) => content.playableCharacters ?? [];
    const thinProfile = { identity: { aliases: [] }, story: {} } as unknown as PlayableCharacter["profile"];
    const thin = person("thin", "Nameonly", { campaignUse: "playable", profile: thinProfile });
    const thinSupporting = person("t2", "Thinsup", { campaignUse: "supporting", startingCastDefault: true, profile: thinProfile });
    const starter = person("p", "Pia", { campaignUse: "playable", characterText: "A guide." });
    const supporting = person("s", "Sela", { campaignUse: "supporting", startingCastDefault: true });

    function publish(characters: PlayableCharacter[], archived = false) {
      const { document } = parseHTML(html);
      const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((node) => [node.id, node])) as Record<string, any>;
      const api = vi.fn(async () => ({ versionNumber: 2 }));
      const worldMessage = vi.fn();
      const openWorldCharacterEditor = vi.fn();
      const state = {
        selectedWorld: { id: "w", status: archived ? "archived" : "active", draftRevision: 1, draftContent: { playableCharacters: characters } },
        worldAuthorWorkingContent: { playableCharacters: characters }
      };
      const bindings = {
        document, elements, api, worldMessage, worldPublishIssues, playableCharactersFromContent: playableFromContent, openWorldCharacterEditor,
        setWorldAuthorStep: vi.fn(), worldAuthorBusy: false, worldAuthorMode: "edit", worldSelectionIntentEpoch: 0,
        invalidateDashboardWorldDetails: vi.fn(), loadWorlds: vi.fn(), loadCampaigns: vi.fn()
      };
      const source = ["worldPublishBlockers", "syncPublishWorldControl", "publishSelectedWorld", "renderWorldAuthorPublishChecks"].map(fn).join("\n")
        .replace(/\bselectedWorld\b/gu, "state.selectedWorld").replace(/\bworldAuthorWorkingContent\b/gu, "state.worldAuthorWorkingContent");
      const make = Function(...Object.keys(bindings), "state", `let worldPublishInFlight = false;
${source}\nreturn { sync: syncPublishWorldControl, publish: publishSelectedWorld, renderChecks: renderWorldAuthorPublishChecks };`);
      return { elements, api, worldMessage, state, openWorldCharacterEditor, setWorldAuthorStep: bindings.setWorldAuthorStep, ...make(...Object.values(bindings), state) };
    }

    it("disables Publish with its reason when Can start as is empty", async () => {
      const ctx = publish([supporting]);
      ctx.sync();
      expect(ctx.elements.publishWorld.disabled).toBe(true);
      expect(ctx.elements.publishWorld.title).toBe("Add a character to Can start as before publishing");
      expect(ctx.elements.worldPublishReason.textContent).toBe("Add a character to Can start as before publishing");
      expect(ctx.elements.worldPublishReason.hidden).toBe(false);
      await ctx.publish();
      expect(ctx.api).not.toHaveBeenCalled();
      expect(ctx.worldMessage).toHaveBeenCalledWith("Add a character to Can start as before publishing", "error");
      ctx.renderChecks();
      expect(ctx.elements.worldAuthorPublishChecks.textContent).toContain("Add a character to Can start as before publishing");
    });

    it("lists thin Can start as characters with a Refine shortcut without blocking Publish", async () => {
      const ctx = publish([starter, thin, thinSupporting]);
      ctx.sync();
      expect(ctx.elements.publishWorld.disabled).toBe(false);
      expect(ctx.elements.worldPublishReason.hidden).toBe(true);
      ctx.renderChecks();
      const items = [...ctx.elements.worldAuthorPublishChecks.querySelectorAll("li")];
      expect(items).toHaveLength(1);
      expect(items[0].textContent).toContain("Nameonly: Only a name so far");
      const refine = items[0].querySelector("button");
      expect(refine.textContent).toBe("Refine with AI");
      refine.click();
      expect(ctx.openWorldCharacterEditor).toHaveBeenCalledWith("thin", { refine: true });
      await ctx.publish();
      expect(ctx.api).toHaveBeenCalledTimes(1);
    });

    it("keeps Publish disabled and ignores a second click while a publish is in flight", async () => {
      const ctx = publish([starter]);
      let finish: (value: unknown) => void = () => {};
      ctx.api.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      const first = ctx.publish();
      expect(ctx.elements.publishWorld.disabled).toBe(true);
      ctx.renderChecks();
      ctx.sync();
      expect(ctx.elements.publishWorld.disabled).toBe(true);
      await ctx.publish();
      expect(ctx.api).toHaveBeenCalledTimes(1);
      finish({ versionNumber: 2 });
      await first;
      expect(ctx.elements.publishWorld.disabled).toBe(false);
    });

    it("re-enables Publish when a character is added to Can start as", () => {
      const ctx = publish([supporting]);
      ctx.sync();
      expect(ctx.elements.publishWorld.disabled).toBe(true);
      ctx.state.selectedWorld.draftContent = { playableCharacters: [supporting, starter] };
      ctx.sync();
      expect(ctx.elements.publishWorld.disabled).toBe(false);
      expect(ctx.elements.publishWorld.hasAttribute("title")).toBe(false);
      expect(ctx.elements.worldPublishReason.hidden).toBe(true);
    });

    it("asks to save the draft when the open editor has a Can start as character the saved draft lacks", () => {
      const ctx = publish([supporting]);
      ctx.elements.worldAuthorDialog.open = true;
      ctx.state.worldAuthorWorkingContent = { playableCharacters: [supporting, starter] };
      ctx.sync();
      expect(ctx.elements.publishWorld.disabled).toBe(true);
      expect(ctx.elements.worldPublishReason.textContent).toContain("Save the draft before publishing");
      ctx.state.worldAuthorWorkingContent = { playableCharacters: [supporting] };
      ctx.sync();
      expect(ctx.elements.worldPublishReason.textContent).toBe("Add a character to Can start as before publishing");
    });

    it("focuses the Can start as Add control from the blocking item", () => {
      const ctx = publish([supporting]);
      const focus = vi.spyOn(ctx.elements.addCanStartAs, "focus");
      ctx.renderChecks();
      const button = ctx.elements.worldAuthorPublishChecks.querySelector("li[data-severity=\"error\"] button");
      expect(button.textContent).toBe("Add to Can start as");
      button.click();
      expect(ctx.setWorldAuthorStep).toHaveBeenCalledWith("character");
      expect(focus).toHaveBeenCalledTimes(1);
    });

    describe("server readiness warnings", () => {
      const serverWarning = (characterId: string) => ({ code: "missing-character-text", characterId, message: "Character is missing character guidance." });
      function readiness(characters: PlayableCharacter[], warnings: unknown[]) {
        const { document } = parseHTML(html);
        const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((node) => [node.id, node])) as Record<string, any>;
        const state = { selectedWorld: { title: "W", versions: [{ id: "v1", versionNumber: 1 }] }, worldAuthorWorkingContent: { playableCharacters: characters } };
        const bindings = {
          document, elements, worldPublishIssues, playableCharactersFromContent: playableFromContent, openWorldCharacterEditor: vi.fn(),
          setWorldAuthorStep: vi.fn(), worldAuthorBusy: false, worldAuthorMode: "edit", selectedWorldVersionId: () => "v1",
          worldVersionReadinessLoading: false, worldVersionReadinessCheckedId: "v1", worldVersionReadinessError: "", loadWorldVersionPlayableCharacters: vi.fn(),
          worldSelectionEpoch: 0, worldVersionReadiness: { worldVersionId: "v1", ready: true, issues: [], warnings },
          WORLD_CHARACTER_READINESS_ISSUES: new Set(["missing-character-text"])
        };
        const source = fn("renderWorldAuthorPublishedReadiness").replace(/\bselectedWorld\b/gu, "state.selectedWorld").replace(/\bworldAuthorWorkingContent\b/gu, "state.worldAuthorWorkingContent");
        Function(...Object.keys(bindings), "state", `${source}
renderWorldAuthorPublishedReadiness();`)(...Object.values(bindings), state);
        return elements.worldAuthorPublishedReadiness;
      }

      it("lists a thin Can start as character once: the server warning is dropped for it", () => {
        const container = readiness([starter, thin], [serverWarning("thin")]);
        expect(container.querySelectorAll('li[data-severity="warning"]')).toHaveLength(0);
      });

      it("keeps the server warning for a character that is no longer thin in the draft", () => {
        const container = readiness([starter, person("thin", "Nameonly", { campaignUse: "playable", characterText: "Now described." })], [serverWarning("thin")]);
        const items = container.querySelectorAll('li[data-severity="warning"]');
        expect(items).toHaveLength(1);
        expect(items[0].textContent).toContain("Campaigns can still start.");
      });

      it("keeps server warnings for characters the editor list does not cover", () => {
        const container = readiness([starter, thin, thinSupporting], [serverWarning("thin"), serverWarning("t2")]);
        const items = [...container.querySelectorAll('li[data-severity="warning"]')];
        expect(items).toHaveLength(1);
        expect(items[0].textContent).toContain("Open character editor for Thinsup");
      });
    });

    it("keeps Publish disabled for an archived world", () => {
      const ctx = publish([starter], true);
      ctx.sync();
      expect(ctx.elements.publishWorld.disabled).toBe(true);
    });
  });
});
