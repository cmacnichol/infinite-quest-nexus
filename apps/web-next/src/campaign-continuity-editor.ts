import type { CampaignContinuityDraft } from "@infinite-quest/client-core";
import { BUTTON_SELECTOR, FIELD_SELECTOR, createButton, createField, hideLabel, type ButtonControl, type FieldControl } from "./ui/controls.js";

export interface CampaignContinuityEditor {
  readonly element: HTMLElement;
  readDraft(): CampaignContinuityDraft;
  setDisabled(disabled: boolean): void;
  dispose(): void;
}

type RowKind = "thread" | "fact";

function cloneDraft(draft: CampaignContinuityDraft): CampaignContinuityDraft {
  return {
    continuitySummary: draft.continuitySummary,
    scratchpad: draft.scratchpad,
    openThreads: draft.openThreads.map((row) => ({ ...row })),
    canonicalFacts: draft.canonicalFacts.map((row) => ({ ...row }))
  };
}

export function createCampaignContinuityEditor(
  document: Document,
  initial: CampaignContinuityDraft,
  options: Readonly<{ idPrefix: string; onChange: () => void }>
): CampaignContinuityEditor {
  let draft = cloneDraft(initial);
  let disabled = false;
  let disposed = false;
  let nextThreadKey = draft.openThreads.length;
  let nextFactKey = draft.canonicalFacts.length;
  const element = document.createElement("section");
  element.className = "campaign-continuity-editor";
  element.dataset.continuityEditor = options.idPrefix;

  const notify = () => {
    if (!disposed) options.onChange();
  };
  const controls = () => element.querySelectorAll<ButtonControl | FieldControl>(`${BUTTON_SELECTOR}, ${FIELD_SELECTOR}`);
  const syncDisabled = () => controls().forEach((control) => { control.disabled = disabled; });

  const renderRows = (kind: RowKind) => {
    const list = element.querySelector<HTMLElement>(kind === "thread" ? "[data-thread-rows]" : "[data-fact-rows]");
    if (!list) return;
    list.replaceChildren();
    const rows = kind === "thread" ? draft.openThreads : draft.canonicalFacts;
    rows.forEach((row, index) => {
      const item = document.createElement("div");
      item.className = "campaign-continuity-row";
      const field = hideLabel(createField(document, kind === "thread" ? `Open thread ${index + 1}` : `Canonical fact ${index + 1}`, { rows: 2, value: row.content }));
      if (kind === "thread") field.dataset.threadContent = "";
      else field.dataset.factContent = "";
      field.addEventListener("input", () => {
        const activeRows = kind === "thread" ? draft.openThreads : draft.canonicalFacts;
        activeRows[index]!.content = field.value;
        notify();
      });
      const remove = createButton(document, "Remove", { kind: "quiet" });
      remove.setAttribute("aria-label", kind === "thread" ? `Remove open thread ${index + 1}` : `Remove canonical fact ${index + 1}`);
      if (kind === "thread") remove.dataset.removeThread = "";
      else remove.dataset.removeFact = "";
      remove.addEventListener("click", () => {
        if (kind === "thread") draft.openThreads.splice(index, 1);
        else draft.canonicalFacts.splice(index, 1);
        renderRows(kind);
        const rowIndex = Math.min(index, (kind === "thread" ? draft.openThreads : draft.canonicalFacts).length - 1);
        const next = list.querySelectorAll<HTMLElement>(FIELD_SELECTOR).item(rowIndex);
        if (next) next.focus();
        else element.querySelector<HTMLElement>(kind === "thread" ? "[data-add-thread]" : "[data-add-fact]")?.focus();
        notify();
      });
      item.append(field, remove);
      list.append(item);
    });
    syncDisabled();
  };

  const textField = (label: string, id: string, value: string, onInput: (value: string) => void): FieldControl => {
    const field = createField(document, label, { rows: 4, value });
    field.id = `${options.idPrefix}-${id}`;
    field.addEventListener("input", () => { onInput(field.value); notify(); });
    return field;
  };
  const summary = textField("Continuity summary", "continuity-summary", draft.continuitySummary, (value) => { draft.continuitySummary = value; });
  summary.dataset.continuitySummary = "";
  const scratchpad = textField("Private continuity scratchpad", "scratchpad", draft.scratchpad, (value) => { draft.scratchpad = value; });
  scratchpad.dataset.scratchpad = "";

  const rowsSection = (title: string, kind: RowKind) => {
    const section = document.createElement("section");
    section.className = "campaign-continuity-rows";
    const heading = document.createElement("h4");
    heading.textContent = title;
    const list = document.createElement("div");
    if (kind === "thread") list.dataset.threadRows = "";
    else list.dataset.factRows = "";
    const add = createButton(document, kind === "thread" ? "Add open thread" : "Add canonical fact");
    if (kind === "thread") add.dataset.addThread = "";
    else add.dataset.addFact = "";
    add.addEventListener("click", () => {
      if (kind === "thread") draft.openThreads.push({ key: `thread:${nextThreadKey++}`, content: "" });
      else draft.canonicalFacts.push({ key: `fact:new:${nextFactKey++}`, id: null, content: "" });
      renderRows(kind);
      [...list.querySelectorAll<HTMLElement>(FIELD_SELECTOR)].at(-1)?.focus();
      notify();
    });
    section.append(heading, list, add);
    return section;
  };

  element.append(summary, rowsSection("Open threads", "thread"), rowsSection("Canonical facts", "fact"), scratchpad);
  renderRows("thread");
  renderRows("fact");

  return {
    element,
    readDraft: () => cloneDraft(draft),
    setDisabled(next) {
      disabled = next;
      syncDisabled();
    },
    dispose() {
      disposed = true;
      element.replaceChildren();
    }
  };
}
