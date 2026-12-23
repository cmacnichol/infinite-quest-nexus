import { NexusApiError, validateStoryHistoryJumpTarget } from "@infinite-quest/client-core";
import type { ReaderHistoryItem, ReaderHistoryResponse } from "@infinite-quest/contracts";
import { createButton, createField, type ButtonControl } from "../../ui/controls.js";
import { make, setText } from "../dom.js";
import { mountToolDialog } from "./tool-dialog.js";

const SEARCH_DELAY_MS = 250;
const PAGE_SIZE = 50;

export interface HistoryDialogOptions {
  readonly search: (query: string, before: string | undefined, signal: AbortSignal) => Promise<ReaderHistoryResponse>;
  readonly selected: () => number | null;
  readonly latest: () => number;
  /** A turn is being written, so the story cannot be rewound. */
  readonly locked: () => boolean;
  /** Shows a turn behind the dialog. */
  readonly choose: (turnNumber: number) => Promise<boolean>;
  /** Closes the dialog's subject: go and read the chosen turn. */
  readonly read: (turnNumber: number) => void;
  readonly inspect: (turnNumber: number, opener: HTMLElement) => void;
  readonly restart: (turnNumber: number, opener: HTMLElement) => void;
}

export interface HistoryDialog {
  open(opener: HTMLElement | null): void;
  close(): void;
  /** The page shows another turn, or a turn began or ended. */
  update(): void;
  isOpen(): boolean;
  dispose(): void;
}

/** Every accepted turn, newest first, with a search over all of them. */
export function mountHistoryDialog(slot: HTMLElement, options: HistoryDialogOptions): HistoryDialog {
  const dialog = mountToolDialog(slot, { label: "Turn History & State", className: "story-history-dialog", onClose: () => {
    request += 1;
    abort?.abort();
    // Focus is back on the button that opened the dialog. Reading a turn takes it from there.
    const turnNumber = reading;
    reading = null;
    if (turnNumber !== null) options.read(turnNumber);
  } });
  const { document } = dialog;
  dialog.element.dataset.storyHistory = "";
  const query = createField(document, "Search all turns", { type: "search", maxLength: 200 });
  query.dataset.historySearch = "";
  const number = createField(document, "Go to turn");
  number.setAttribute("inputmode", "numeric");
  number.dataset.historyJump = "";
  const go = createButton(document, "Go", { submit: true });
  const jump = make(document, "form", "story-history-jump");
  jump.append(number, go);
  const tools = make(document, "div", "story-history-tools");
  tools.append(query, jump);
  const list = make(document, "ul", "story-history-list");
  list.setAttribute("aria-label", "Turns");
  const more = createButton(document, "Show older turns");
  more.dataset.historyMore = "";
  const retry = createButton(document, "Retry");
  retry.dataset.historyRetry = "";
  dialog.body.append(tools, list, more, retry);

  const inspect = createButton(document, "Inspect State", { kind: "quiet" }), restart = createButton(document, "Restart or Branch…", { kind: "quiet" });
  const read = createButton(document, "Read This Turn", { kind: "primary" });
  inspect.dataset.historyInspect = restart.dataset.historyRestart = read.dataset.historyRead = "";
  dialog.footer.append(inspect, restart, read);

  let items: readonly ReaderHistoryItem[] = [];
  let next: string | null = null;
  let request = 0;
  let abort: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let loading = false, failed = false;
  /** The turn to read once the dialog has closed. */
  let reading: number | null = null;
  const rows = new Map<number, ButtonControl>();

  const update = () => {
    const selected = options.selected();
    for (const [turnNumber, row] of rows) row.setAttribute("aria-pressed", String(turnNumber === selected));
    setText(read, selected === null ? "Read This Turn" : `Read Turn ${selected}`);
    inspect.disabled = read.disabled = selected === null || selected < 1;
    restart.disabled = inspect.disabled || options.locked();
    more.hidden = next === null || failed;
    more.disabled = loading;
    retry.hidden = !failed;
  };
  const drawRows = () => {
    rows.clear();
    list.replaceChildren(...items.map((item) => {
      const row = createButton(document, "", { kind: "quiet", onClick: () => { void choose(item.turnNumber); } });
      row.classList.add("story-history-turn");
      row.dataset.turnNumber = String(item.turnNumber);
      row.append(make(document, "strong", "", `Turn ${item.turnNumber}`), make(document, "span", "", item.excerpt));
      rows.set(item.turnNumber, row);
      const entry = make(document, "li");
      entry.append(row);
      return entry;
    }));
  };
  const load = async (older: boolean): Promise<void> => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const current = ++request;
    abort?.abort();
    const controller = abort = new AbortController();
    const text = query.value.trim();
    loading = true;
    failed = false;
    dialog.say(text ? "Searching accepted history…" : "Loading turns…");
    update();
    try {
      const page = await options.search(text, older && next !== null ? next : undefined, controller.signal);
      if (current !== request) return;
      const known = new Set(older ? items.map((item) => item.id) : []);
      items = [...(older ? items : []), ...page.items.filter((item) => !known.has(item.id))];
      next = page.nextCursor;
      loading = false;
      drawRows();
      dialog.say(!items.length ? text ? "No matching turns." : "No turns yet."
        : text ? `Showing ${items.length} matching ${items.length === 1 ? "turn" : "turns"}.` : `Showing ${items.length} of ${Math.max(options.latest(), items.length)} turns.`);
    } catch (error) {
      if (current !== request) return;
      loading = false;
      failed = true;
      const changed = error instanceof NexusApiError && (error.statusCode === 409 || error.statusCode === 400);
      dialog.say(changed ? "History changed while searching. Retry from the newest turn." : "The turns could not be loaded. Please retry.");
    }
    update();
  };
  const choose = async (turnNumber: number): Promise<void> => {
    dialog.say(`Loading Turn ${turnNumber}…`);
    const opened = await options.choose(turnNumber);
    if (!dialog.isOpen()) return;
    dialog.say(opened ? `Turn ${turnNumber} is chosen.` : "Could not open that turn. Your current scene is unchanged.");
    update();
  };
  const jumpToTurn = async (event: Event): Promise<void> => {
    event.preventDefault();
    const target = validateStoryHistoryJumpTarget(number.value, options.latest());
    if (!target.valid) {
      dialog.say(target.reason === "invalid" ? "Enter a positive whole turn number." : `Enter a turn from 1 to ${options.latest()}.`);
      return;
    }
    dialog.say(`Loading Turn ${target.turnNumber}…`);
    const opened = await options.choose(target.turnNumber);
    if (!dialog.isOpen()) return;
    if (opened) readTurn(target.turnNumber);
    else dialog.say("Could not open that turn. Your current scene is unchanged.");
  };
  const readTurn = (turnNumber: number): void => { reading = turnNumber; dialog.close(); };
  const withSelected = (action: (turnNumber: number) => void) => () => { const selected = options.selected(); if (selected !== null) action(selected); };

  query.addEventListener("input", () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => { void load(false); }, SEARCH_DELAY_MS);
  });
  jump.addEventListener("submit", (event) => { void jumpToTurn(event); });
  more.addEventListener("click", () => { void load(true); });
  retry.addEventListener("click", () => { void load(false); });
  inspect.addEventListener("click", withSelected((turnNumber) => options.inspect(turnNumber, inspect)));
  restart.addEventListener("click", withSelected((turnNumber) => options.restart(turnNumber, restart)));
  read.addEventListener("click", withSelected(readTurn));

  return {
    open(opener) {
      query.value = number.value = "";
      items = [];
      next = null;
      drawRows();
      dialog.open(opener);
      query.focus();
      void load(false);
    },
    update: () => { if (dialog.isOpen()) update(); },
    close: dialog.close,
    isOpen: dialog.isOpen,
    dispose() {
      if (timer !== null) clearTimeout(timer);
      dialog.dispose();
    }
  };
}
