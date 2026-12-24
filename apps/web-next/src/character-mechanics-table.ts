import { BUTTON_SELECTOR, createButton, createField, FIELD_SELECTOR, hideLabel, type ButtonControl } from "./ui/controls.js";
import { mergeStructuredFields, structuredFieldsFor } from "./world-editor-fields";

type Column = readonly [key: string, label: string, rows?: number];
const COLUMNS: Record<"stat" | "tracker", readonly Column[]> = {
  stat: [["name", "Name"], ["value", "Value"], ["note", "Note", 1]],
  tracker: [["name", "Name"], ["value", "Starting value", 1], ["rules", "When it changes", 1]]
};

/** `rendered` is called after the rows are drawn again without a change to them. */
export function renderMechanicsTable(host: HTMLElement, options: { kind: "stat" | "tracker"; items: readonly unknown[]; max: number; onChange(items: unknown[]): void; rendered?(): void }): { dispose(): void } {
  const document = host.ownerDocument;
  const columns = COLUMNS[options.kind];
  const singular = options.kind === "stat" ? "statistic" : "tracker";
  let items = [...options.items];
  let removed: { item: unknown; index: number } | null = null;
  let disposed = false;
  let page = 0;
  const pageSize = 50;
  const focusName = (index: number) => host.querySelector<HTMLElement>(`[data-row-field="name:${index}"]`)?.focus();
  function render(): void {
    host.replaceChildren();
    const table = document.createElement("table");
    const head = document.createElement("thead");
    const heading = document.createElement("tr");
    for (const [, label] of columns) { const th = document.createElement("th"); th.scope = "col"; th.textContent = label; heading.append(th); }
    const actions = document.createElement("th"); actions.scope = "col"; actions.textContent = "Actions"; heading.append(actions); head.append(heading); table.append(head);
    const body = document.createElement("tbody");
    items.slice(page * pageSize, (page + 1) * pageSize).forEach((item, offset) => {
      const index = page * pageSize + offset;
      const row = document.createElement("tr");
      const fields = structuredFieldsFor(options.kind, item);
      const remove = createButton(document, "Remove", { kind: "quiet" });
      const updateRemoveLabel = (name: unknown): void => { remove.setAttribute("aria-label", `Remove ${typeof name === "string" && name.trim() ? name.trim() : `Unnamed ${singular}`}`); };
      updateRemoveLabel(fields.name);
      for (const [key, label, rows] of columns) {
        const cell = document.createElement("td"); cell.dataset.label = label;
        const control = hideLabel(createField(document, `${label} for row ${index + 1}`, { value: String(fields[key] ?? ""), ...(rows ? { rows } : {}) })); control.dataset.rowField = `${key}:${index}`;
        control.addEventListener("input", () => {
          if (disposed) return;
          // A number stays a number when the new text is one too.
          const numeric = options.kind === "stat" && key === "value" && typeof fields.value === "number" && control.value.trim() !== "" ? Number(control.value) : Number.NaN;
          items[index] = mergeStructuredFields(options.kind, items[index], { [key]: Number.isFinite(numeric) ? numeric : control.value });
          if (key === "name") updateRemoveLabel(control.value);
          options.onChange([...items]);
        });
        cell.append(control); row.append(cell);
      }
      remove.addEventListener("click", () => { if (disposed) return; removed = { item: items[index], index }; items.splice(index, 1); page = Math.min(page, Math.max(0, Math.ceil(items.length / pageSize) - 1)); options.onChange([...items]); render(); const undo = host.querySelector<ButtonControl>("[data-undo-remove]"); (undo && !undo.disabled ? undo : host.querySelector<HTMLElement>(FIELD_SELECTOR) ?? [...host.querySelectorAll<ButtonControl>(BUTTON_SELECTOR)].find((button) => !button.disabled))?.focus(); });
      const cell = document.createElement("td"); cell.append(remove); row.append(cell); body.append(row);
    });
    table.append(body); host.append(table);
    if (items.length > pageSize) {
      const turn = (by: number) => { if (disposed || page + by < 0 || (page + by) * pageSize >= items.length) return; page += by; render(); options.rendered?.(); focusName(page * pageSize); };
      const previous = createButton(document, "Previous rows", { disabled: page === 0, onClick: () => turn(-1) });
      const next = createButton(document, "Next rows", { disabled: (page + 1) * pageSize >= items.length, onClick: () => turn(1) });
      previous.dataset.turnRows = next.dataset.turnRows = "";
      const range = document.createElement("span"); range.setAttribute("role", "status"); range.textContent = `Rows ${page * pageSize + 1}–${Math.min((page + 1) * pageSize, items.length)} of ${items.length}`;
      host.append(previous, range, next);
    }
    const commands = document.createElement("div"); commands.className = "character-table-actions";
    const add = createButton(document, `Add ${singular}`, { disabled: items.length >= options.max });
    add.addEventListener("click", () => { if (disposed || items.length >= options.max) return; items.push({}); page = Math.floor((items.length - 1) / pageSize); options.onChange([...items]); render(); focusName(items.length - 1); });
    commands.append(add);
    if (removed) {
      const undo = createButton(document, "Undo remove", { kind: "quiet", disabled: items.length >= options.max }); undo.dataset.undoRemove = "";
      undo.addEventListener("click", () => { if (disposed || !removed || items.length >= options.max) return; const index = removed.index; items.splice(index, 0, removed.item); page = Math.floor(index / pageSize); removed = null; options.onChange([...items]); render(); focusName(index); });
      commands.append(undo);
    }
    host.append(commands);
  }
  render();
  return { dispose() { disposed = true; host.replaceChildren(); } };
}
