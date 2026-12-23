import type { PlayableCharacter } from "@infinite-quest/contracts";
import { characterAvatar } from "./character-avatar.js";
import {
  addPreset,
  filterWorldCharacters,
  groupWorldRoster,
  initialsOf,
  characterExpansionNote,
  isThinWorldCharacter,
  profileHasGuidance,
  worldCharacterSummary,
  type WorldRosterItem,
  type WorldRosterList
} from "@infinite-quest/client-core";

export type WorldRosterAddOption = "blank" | "concept" | "suggest";
export type WorldRosterAddRequest = { list: WorldRosterList; option: WorldRosterAddOption; preset: ReturnType<typeof addPreset> };

const LISTS: WorldRosterList[] = ["canStartAs", "startsInStory", "availableToStory"];

export type WorldRosterListsOptions = {
  characters: PlayableCharacter[];
  query: string;
  /** Collapse Available to the story, as when a world is opened. */
  collapse?: boolean;
  edit(characterId: string): void;
  duplicate(index: number): void;
  reorder(next: PlayableCharacter[]): void;
};

function cardText(character: PlayableCharacter) {
  const stats = Array.isArray(character.rpgStats) ? character.rpgStats.length : 0;
  const trackers = Array.isArray(character.defaultTriggers) ? character.defaultTriggers.length : 0;
  const use = character.campaignUse || "playable";
  const complete = Boolean(character.characterText || profileHasGuidance(character.profile || {}));
  const detail = `${character.profile?.story?.role || "No role"} · ${complete ? "Story details added · " : ""}${stats} RPG stat${stats === 1 ? "" : "s"} · ${trackers} starting tracker${trackers === 1 ? "" : "s"}`;
  const description = worldCharacterSummary(character) || (complete ? "Story details added." : use === "supporting" ? "Optional details can be added." : "No story details added.");
  return { detail, description };
}

/**
 * Move an entry past its neighbour in one list. The entry is taken out of the roster and put back
 * just before (up) or just after (down) the neighbour, so every other entry keeps its relative order
 * and the other lists are unchanged. Swapping the two slots would reorder another list whenever the
 * neighbour sits at a non-adjacent roster index.
 */
function moveWithinList(characters: PlayableCharacter[], items: WorldRosterItem[], position: number, offset: -1 | 1) {
  const from = items[position]!.index, neighbour = items[position + offset]!.index;
  const next = characters.map((entry) => structuredClone(entry));
  const [moved] = next.splice(from, 1);
  const target = neighbour > from ? neighbour - 1 : neighbour;
  next.splice(offset < 0 ? target : target + 1, 0, moved!);
  return next;
}

function renderRow(document: Document, list: WorldRosterList, item: WorldRosterItem, position: number, items: WorldRosterItem[], options: WorldRosterListsOptions, searching: boolean) {
  const { entry: character } = item;
  const label = String(character.name || "");
  const wrapper = document.createElement("div"); wrapper.className = "character-roster-row"; wrapper.dataset.characterId = character.id;
  const card = document.createElement("button"); card.type = "button"; card.className = "character-roster-card";
  card.setAttribute("aria-label", `Edit ${label || "unnamed character"}`);
  const name = document.createElement("strong"); name.textContent = label || "Unnamed character";
  const { detail, description } = cardText(character);
  const detailNode = document.createElement("span"); detailNode.textContent = detail;
  const descriptionNode = document.createElement("span"); descriptionNode.textContent = description;
  if (character.photoAssetId) { card.classList.add("has-photo"); card.append(characterAvatar(document, "character-roster-photo", { initials: initialsOf(label), photoAssetId: character.photoAssetId }).element); }
  card.append(name);
  if (item.both) { const badge = document.createElement("span"); badge.className = "world-roster-badge"; badge.textContent = "Both"; card.append(badge); }
  const thin = list === "canStartAs" && isThinWorldCharacter(character);
  if (thin) {
    const flag = document.createElement("span"); flag.className = "world-roster-flag"; flag.textContent = "Only a name so far"; card.append(flag);
  }
  card.append(detailNode, descriptionNode);
  const expansion = thin ? "" : characterExpansionNote(character);
  if (expansion) {
    const note = document.createElement("span"); note.className = "world-roster-note"; note.id = `rosterNote-${list}-${item.index}`; note.textContent = expansion;
    card.append(note);
    card.setAttribute("aria-describedby", note.id);
  }
  card.addEventListener("click", () => options.edit(character.id));
  wrapper.append(card);
  const actions: [string, () => void, boolean][] = [
    ["Duplicate", () => options.duplicate(item.index), false],
    ["Move up", () => options.reorder(moveWithinList(options.characters, items, position, -1)), searching || position === 0],
    ["Move down", () => options.reorder(moveWithinList(options.characters, items, position, 1)), searching || position === items.length - 1]
  ];
  for (const [text, action, disabled] of actions) {
    const button = document.createElement("button"); button.type = "button"; button.className = "button secondary"; button.textContent = text; button.disabled = disabled;
    button.setAttribute("aria-label", `${text} ${label || "character"}`);
    button.addEventListener("click", action);
    wrapper.append(button);
  }
  return wrapper;
}

/** Render the world roster into its three lists. List membership comes from `groupWorldRoster`. */
export function renderWorldRosterLists(host: HTMLElement, options: WorldRosterListsOptions) {
  const document = host.ownerDocument;
  const characters = Array.isArray(options.characters) ? options.characters : [];
  const searching = Boolean(options.query.trim());
  const matches = new Set(filterWorldCharacters(characters, { query: options.query, use: "all" }));
  const groups = groupWorldRoster(characters);
  for (const list of LISTS) {
    const section = host.querySelector<HTMLElement>(`[data-roster-list="${list}"]`);
    if (!section) continue;
    const items = groups[list];
    const visible = items.map((item, position) => ({ item, position })).filter(({ item }) => matches.has(item.entry));
    section.querySelector("[data-roster-count]")!.textContent = String(items.length);
    const cards = section.querySelector<HTMLElement>("[data-roster-cards]")!;
    cards.replaceChildren();
    if (searching && visible.length) {
      const hint = document.createElement("p"); hint.className = "muted"; hint.textContent = "Clear the search to reorder characters."; cards.append(hint);
    }
    if (!visible.length) {
      const empty = document.createElement("span"); empty.className = "muted";
      empty.textContent = searching && items.length ? "No characters match this search." : characters.length ? "No characters in this list yet." : "No characters yet.";
      cards.append(empty);
    }
    for (const { item, position } of visible) cards.append(renderRow(document, list, item, position, items, options, searching));
    // Available to the story stays collapsed unless it holds a search match. A search reopens
    // it only for as long as the match lasts; a disclosure the author opened stays open.
    if (section.tagName === "DETAILS") {
      if (options.collapse) { section.removeAttribute("open"); delete section.dataset.searchOpened; }
      if (searching && visible.length) {
        if (!section.hasAttribute("open")) section.dataset.searchOpened = "true";
        section.setAttribute("open", "");
      } else if (section.dataset.searchOpened) {
        section.removeAttribute("open");
        delete section.dataset.searchOpened;
      }
    }
  }
}

/** Bind each list's Add menu once. The menu reports the list's preset with the chosen option. */
export function bindWorldRosterAdd(host: HTMLElement, onAdd: (request: WorldRosterAddRequest) => void) {
  const document = host.ownerDocument;
  const menus = [...host.querySelectorAll<HTMLElement>("[data-roster-list]")].map((section) => {
    const list = section.dataset.rosterList as WorldRosterList;
    const trigger = section.querySelector<HTMLButtonElement>("[data-roster-add-trigger]")!;
    const menu = section.querySelector<HTMLElement>("[role=menu]")!;
    return { list, trigger, menu };
  });
  const close = (entry: (typeof menus)[number], focus = false) => {
    entry.menu.hidden = true; entry.trigger.setAttribute("aria-expanded", "false");
    if (focus) entry.trigger.focus();
  };
  for (const entry of menus) {
    entry.trigger.addEventListener("click", () => {
      const opening = entry.menu.hidden;
      for (const other of menus) close(other);
      if (!opening) return;
      entry.menu.hidden = false; entry.trigger.setAttribute("aria-expanded", "true");
      entry.menu.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus();
    });
    entry.menu.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault(); event.stopPropagation(); close(entry, true);
    });
    for (const item of entry.menu.querySelectorAll<HTMLButtonElement>("[data-add-option]")) {
      item.addEventListener("click", () => {
        close(entry, true); // The editor returns focus to the Add button, not the hidden menu item.
        onAdd({ list: entry.list, option: item.dataset.addOption as WorldRosterAddOption, preset: addPreset(entry.list) });
      });
    }
  }
  document.addEventListener("click", (event) => {
    const target = event.target as Node | null;
    for (const entry of menus) if (!entry.menu.hidden && target && !entry.menu.contains(target) && !entry.trigger.contains(target)) close(entry);
  });
}
