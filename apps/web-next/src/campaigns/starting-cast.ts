import { STARTING_CAST_DEFAULT_LIMIT, castNarratorNotice, defaultStartingCastTick } from "@infinite-quest/client-core";
import type { PlayableCharacterListResponse } from "@infinite-quest/contracts";
import { createCheckbox, createField, type CheckControl } from "../ui/controls.js";

type Candidate = PlayableCharacterListResponse["startingCastCandidates"][number];
type Row = { candidate: Candidate; selected: boolean; pinned: boolean; element: HTMLElement; tick: CheckControl; pin: CheckControl };

/** From here on the list gets a search field. */
const SEARCH_FROM = 10;
/** More pinned characters than this fill the narrator's context. */
const MANY_PINS = 5;

export interface StartingCast {
  readonly element: HTMLElement;
  /** The same world version keeps the player's ticks; another one starts afresh. */
  load(worldVersionId: string, candidates: readonly Candidate[], mainCharacterId: string): void;
  setMainCharacter(characterId: string): void;
  /** Says why there is no list, and shows none. */
  setUnavailable(reason: string): void;
  /** Whether characters in the story can reach the narrator on this installation. */
  setContextAvailable(available: boolean): void;
  selection(): { characterId: string; alwaysInContext: boolean }[];
}

/** The supporting characters a new campaign starts with. */
export function mountStartingCast(document: Document, onChange: () => void = () => undefined): StartingCast {
  const element = document.createElement("section");
  element.className = "starting-cast";
  element.setAttribute("aria-label", "Starting cast");
  const heading = document.createElement("h3"), notice = document.createElement("p"), list = document.createElement("div");
  heading.textContent = "Starting cast";
  notice.className = "starting-cast-notice";
  notice.setAttribute("role", "status");
  list.className = "starting-cast-list";
  const search = createField(document, "Search characters", { type: "search" });
  search.hidden = true;
  element.append(heading, notice, search, list);

  let version = "", main = "", rows: Row[] = [], contextAvailable = true, message = "", unavailable = "";
  const eligible = () => rows.filter((row) => row.candidate.campaignUse !== "playable" && row.candidate.id !== main);

  function update(): void {
    if (unavailable) { notice.textContent = unavailable; return; }
    const available = eligible(), selected = available.filter((row) => row.selected), full = selected.length >= STARTING_CAST_DEFAULT_LIMIT;
    const query = search.hidden ? "" : search.value.trim().toLocaleLowerCase();
    for (const row of rows) {
      row.element.hidden = !available.includes(row) || !`${row.candidate.name} ${row.candidate.role}`.toLocaleLowerCase().includes(query);
      row.tick.checked = row.selected;
      row.tick.disabled = !row.selected && full;
      row.pin.checked = row.pinned;
      row.pin.disabled = !row.selected;
    }
    search.hidden = available.length <= SEARCH_FROM;
    notice.textContent = [
      available.length ? `${selected.length} of ${STARTING_CAST_DEFAULT_LIMIT} selected.` : "This world version has no supporting characters.",
      full ? "Clear a selection to choose another." : "",
      message,
      selected.filter((row) => row.pinned).length > MANY_PINS ? "Always-included characters take up narrator context in every turn." : "",
      available.length ? contextAvailable ? "Story Memory is set on the campaign after you create it." : castNarratorNotice("installation_disabled", "")?.text ?? "" : ""
    ].filter(Boolean).join(" ");
  }

  function createRow(candidate: Candidate, selected: boolean): Row {
    const line = document.createElement("div");
    line.className = "starting-cast-row";
    const tick = createCheckbox(document, candidate.role ? `${candidate.name} · ${candidate.role}` : candidate.name, selected);
    const pin = createCheckbox(document, "Always include", candidate.alwaysInContext);
    pin.setAttribute("aria-label", `Always include ${candidate.name}`);
    const row: Row = { candidate, selected, pinned: candidate.alwaysInContext, element: line, tick, pin };
    tick.addEventListener("change", () => { row.selected = tick.checked; message = ""; update(); onChange(); });
    pin.addEventListener("change", () => { row.pinned = pin.checked; update(); onChange(); });
    line.append(tick, pin);
    if (candidate.summary) {
      const details = document.createElement("details"), summary = document.createElement("summary"), text = document.createElement("p");
      summary.textContent = `About ${candidate.name}`;
      text.textContent = candidate.summary;
      details.append(summary, text);
      line.append(details);
    }
    return row;
  }

  search.addEventListener("input", update);

  return {
    element,
    load(worldVersionId, candidates, mainCharacterId) {
      const earlier = new Map(worldVersionId === version ? rows.map((row) => [row.candidate.id, row] as const) : []);
      const kept = candidates.filter((candidate) => earlier.has(candidate.id)).length;
      message = kept < earlier.size ? "Some unavailable selections were removed." : "";
      version = worldVersionId;
      unavailable = "";
      main = mainCharacterId;
      let count = [...earlier.values()].filter((row) => row.selected && candidates.some((candidate) => candidate.id === row.candidate.id)).length;
      rows = candidates.map((candidate) => {
        const before = earlier.get(candidate.id);
        if (before) return Object.assign(createRow(candidate, before.selected), { pinned: before.pinned });
        const { selected, overLimit } = defaultStartingCastTick(candidate, { mainCharacterId, selectedCount: count });
        if (selected) count += 1;
        else if (overLimit) message = `Some characters were left out at the limit of ${STARTING_CAST_DEFAULT_LIMIT}.`;
        return createRow(candidate, selected);
      });
      search.value = "";
      list.replaceChildren(...rows.map((row) => row.element));
      update();
    },
    setMainCharacter(characterId) {
      if (characterId === main) return;
      const returning = rows.find((row) => row.candidate.id === main);
      main = characterId;
      message = "";
      if (returning?.selected && eligible().filter((row) => row !== returning && row.selected).length >= STARTING_CAST_DEFAULT_LIMIT) {
        returning.selected = false;
        message = `${returning.candidate.name} was left out because ${STARTING_CAST_DEFAULT_LIMIT} characters are already selected.`;
      }
      update();
    },
    setUnavailable(reason) {
      unavailable = reason;
      search.hidden = true;
      list.replaceChildren();
      update();
    },
    setContextAvailable(available) { contextAvailable = available; },
    selection: () => !unavailable
      ? eligible().filter((row) => row.selected).map((row) => ({ characterId: row.candidate.id, alwaysInContext: row.pinned })) : []
  };
}
