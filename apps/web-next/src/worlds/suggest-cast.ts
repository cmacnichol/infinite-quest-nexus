import { MAX_PLAYABLE_CHARACTERS, worldCharacterNames, type CastSuggestionPreviewResponse, type PlayableCharacter, type WorldContent } from "@infinite-quest/contracts";
import { problemText } from "../ui/blocks.js";
import { confirmAction } from "../ui/confirm-dialog.js";
import { createButton, createCheckbox, createField, setFieldError, type FieldControl } from "../ui/controls.js";
import { mountDialog } from "../ui/dialog.js";
import "./world-cast.css";

type Seed = CastSuggestionPreviewResponse["seeds"][number];
type Row = { seed: Seed; selected: boolean; character?: PlayableCharacter; status: string; failed: boolean };

export interface CastSuggestionPorts {
  /** The draft on the page, with what is not saved yet. */
  content(): WorldContent;
  suggest(content: WorldContent, count: number, direction: string, signal: AbortSignal): Promise<CastSuggestionPreviewResponse>;
  expand(content: WorldContent, seed: Omit<Seed, "seedId">, signal: AbortSignal): Promise<{ character: PlayableCharacter }>;
  add(characters: PlayableCharacter[]): void;
  /** `added` says whether any character went into the draft. */
  closed?(added: boolean): void;
}

/** Two names are the same when only capitals, spaces or letter forms differ. */
export const nameKey = (name: string) => name.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

const FIELDS = [["name", "Name", 200], ["role", "Role", 2000], ["concept", "Idea", 1000]] as const;
const ABOUT = [["role", "Role"], ["background", "Background"], ["personality", "Personality"], ["motivations", "Motivations"], ["keyRelationships", "Relationships"]] as const;

/** Asks the text provider for supporting characters that fit the world. Nothing is saved: the chosen ones go into the draft. */
export function openCastSuggestions(document: Document, ports: CastSuggestionPorts, opener?: HTMLElement | null): void {
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => { const node = document.createElement(tag); if (className) node.className = className; node.textContent = text; return node; };
  const controller = new AbortController(), { signal } = controller;
  let rows: Row[] = [], busy = false, stopped = false, asked = false, added = false;

  const dialog = mountDialog(document, {
    label: "Suggest a cast",
    mayClose() {
      if (!busy && !rows.length) return true;
      void confirmAction(document, { title: "Discard these suggestions?", message: "Characters that you have not added to the draft will be lost.", confirm: "Discard", kind: "danger" }).then((discard) => { if (discard) dialog.close(); });
      return false;
    },
    onClose: () => { controller.abort(); dialog.dispose(); ports.closed?.(added); }
  });
  dialog.element.classList.add("suggest-cast");
  const direction = createField(document, "What are you looking for? (optional)", { rows: 3, maxLength: 10_000, placeholder: "For example: rivals at court, or people the player meets at the harbor" });
  const count = createField(document, "Number of characters (3 to 8)", { type: "number", value: "5" });
  count.setAttribute("min", "3");
  count.setAttribute("max", "8");
  const cost = el("p", "suggest-cast-cost"), status = el("p", "suggest-cast-status"), list = el("div", "suggest-cast-list");
  status.setAttribute("role", "status");
  dialog.body.append(direction, count, cost, status, list);
  const amount = () => Number(count.value);
  const amountIsRight = () => Number.isInteger(amount()) && amount() >= 3 && amount() <= 8;

  function drawCost(): void {
    const characters = rows.length ? rows.filter((row) => row.selected && !row.character).length : amountIsRight() ? amount() : 8;
    const requests = rows.length ? `One request for each selected character: ${characters} in total.` : `One request for the ideas, then one for each character: ${characters + 1} in total.`;
    cost.textContent = characters ? `${requests} Repairs and retries can raise that to four for each, or eight when the story model takes over from the Auxiliary model.` : "";
  }

  function drawFooter(): void {
    const ready = rows.filter((row) => row.selected && row.character), open = rows.filter((row) => row.selected && !row.character);
    const buttons = [createButton(document, "Close", { onClick: () => dialog.element.querySelector<HTMLElement>(".app-dialog__close")!.click() })];
    if (!rows.length) buttons.push(createButton(document, asked ? "Suggest again" : "Suggest characters", { kind: "primary", disabled: busy, onClick: () => void suggest() }));
    else {
      buttons.push(busy ? createButton(document, "Stop", { onClick: () => { stopped = true; status.textContent = "Stopping after this character…"; } })
        : createButton(document, "Write the selected characters", { kind: ready.length ? "secondary" : "primary", disabled: !open.length, onClick: () => void expand(open) }));
      buttons.push(createButton(document, "Add to the draft", { kind: ready.length ? "primary" : "secondary", disabled: busy || !ready.length, onClick: () => add(ready) }));
    }
    const focused = dialog.footer.contains(document.activeElement);
    dialog.footer.replaceChildren(...buttons);
    if (focused) buttons.at(-1)!.disabled ? buttons[0]!.focus() : buttons.at(-1)!.focus();
  }

  function drawRow(row: Row, index: number): HTMLElement {
    const group = el("fieldset", "suggest-cast-row"), actions = el("div", "action-block-actions"), note = el("p", "suggest-cast-note", row.status);
    const use = createCheckbox(document, "Use this character", row.selected);
    use.disabled = busy;
    use.setAttribute("aria-label", `Use ${row.seed.name || `suggestion ${index + 1}`}`);
    use.addEventListener("change", () => { row.selected = use.checked; drawCost(); drawFooter(); });
    group.append(el("legend", "", `Suggestion ${index + 1}`), use);
    for (const [key, label, maxLength] of FIELDS) {
      // The written character replaces the idea. Its name can still be changed, because two characters may not share one.
      if (row.character && key !== "name") continue;
      const field: FieldControl = createField(document, label, { value: row.seed[key], maxLength, disabled: busy, ...(key === "concept" ? { rows: 2 } : {}) });
      field.addEventListener("input", () => {
        row.seed[key] = field.value;
        if (row.character && key === "name") row.character = { ...row.character, name: field.value.trim() };
      });
      group.append(field);
    }
    if (row.character) {
      const about = el("dl", "suggest-cast-about"), story = row.character.profile?.story;
      for (const [key, label] of ABOUT) if (story?.[key]) about.append(el("dt", "", label), el("dd", "", story[key]));
      if (!about.childElementCount && row.character.characterText) about.append(el("dt", "", "About"), el("dd", "", row.character.characterText));
      group.append(about);
    }
    if (row.failed) note.dataset.state = "error";
    if (row.character || row.failed) actions.append(createButton(document, row.character ? "Write again" : "Try again", { disabled: busy, onClick: () => void expand([row]) }));
    const drop = createButton(document, "Leave out", { disabled: busy, onClick: () => { rows = rows.filter((item) => item !== row); draw(); (list.querySelector<HTMLElement>("wa-checkbox") ?? direction).focus(); } });
    drop.setAttribute("aria-label", `Leave out ${row.seed.name}`);
    actions.append(drop);
    group.append(note, actions);
    return group;
  }

  function draw(): void {
    direction.disabled = count.disabled = busy;
    direction.hidden = count.hidden = rows.length > 0;
    list.replaceChildren(...rows.map(drawRow));
    drawCost();
    drawFooter();
  }

  async function suggest(): Promise<void> {
    setFieldError(count, amountIsRight() ? "" : "Enter a number from 3 to 8.");
    if (busy || !amountIsRight()) { count.focus(); return; }
    busy = asked = true;
    draw();
    status.textContent = "Asking for ideas…";
    try {
      const result = await ports.suggest(ports.content(), amount(), direction.value.trim(), signal);
      rows = result.seeds.map((seed) => ({ seed: { ...seed }, selected: true, status: "", failed: false }));
      status.textContent = rows.length ? "Change or leave out what does not fit. Then have the selected characters written." : "There were no new names. Change what you are looking for and try again.";
    } catch (error) { if (!signal.aborted) status.textContent = problemText(error); }
    finally { busy = false; if (!signal.aborted) { draw(); if (rows.length) list.querySelector<HTMLElement>("wa-checkbox")?.focus(); } }
  }

  /** One after another, so that Stop keeps what is finished. */
  async function expand(chosen: Row[]): Promise<void> {
    if (busy) return;
    busy = true;
    stopped = false;
    const taken = new Set([...worldCharacterNames(ports.content()), ...rows.filter((row) => row.character && !chosen.includes(row)).map((row) => row.character!.name)].map(nameKey));
    const fail = (row: Row, text: string) => { row.status = text; row.failed = true; };
    for (const [index, row] of chosen.entries()) {
      if (stopped || signal.aborted) break;
      const { name, role, concept } = row.seed;
      if (![name, role, concept].every((value) => value.trim())) { fail(row, "Enter a name, a role and an idea first."); continue; }
      if (taken.has(nameKey(name))) { fail(row, "Another character already has this name. Change it and try again."); continue; }
      taken.add(nameKey(name));
      row.status = "Writing…";
      row.failed = false;
      draw();
      status.textContent = `Writing ${name} (${index + 1} of ${chosen.length})…`;
      try {
        const { character } = await ports.expand(ports.content(), { name, role, concept }, signal);
        row.character = { ...character, id: row.character?.id ?? crypto.randomUUID(), campaignUse: "supporting", startingCastDefault: true, alwaysInContext: false, rpgStats: [], defaultTriggers: [] };
        row.seed.name = character.name;
        row.status = "Ready to add.";
      } catch (error) { fail(row, problemText(error)); }
    }
    busy = false;
    if (signal.aborted) return;
    status.textContent = stopped ? "Stopped. The finished characters are ready." : rows.some((row) => row.failed) ? "Some characters need attention." : "The characters are ready. Read them and add the ones you want.";
    draw();
  }

  function add(ready: Row[]): void {
    if (ports.content().playableCharacters.length + ready.length > MAX_PLAYABLE_CHARACTERS) { status.textContent = `A world can have up to ${MAX_PLAYABLE_CHARACTERS} characters. Select fewer.`; return; }
    const reserved = new Set(worldCharacterNames(ports.content()).map(nameKey));
    for (const { character } of ready) {
      const key = nameKey(character!.name);
      if (!key || reserved.has(key)) { status.textContent = key ? `Another character is already called ${character!.name}. Change the name or clear its selection.` : "A character needs a name."; return; }
      reserved.add(key);
    }
    ports.add(ready.map((row) => row.character!));
    added = true;
    rows = rows.filter((row) => !ready.includes(row));
    if (!rows.length) { dialog.close(); return; }
    status.textContent = `${ready.length} ${ready.length === 1 ? "character is" : "characters are"} in the draft.`;
    draw();
  }

  count.addEventListener("input", () => { if (amountIsRight()) setFieldError(count, ""); drawCost(); });
  document.body.append(dialog.element);
  draw();
  dialog.open(opener);
  direction.focus();
}
