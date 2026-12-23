import { createButton, createField, readCursor, restoreCursor, type FieldControl } from "../ui/controls.js";
import { mountDialog } from "../ui/dialog.js";
import "./prompt-field.css";

export interface PromptField {
  readonly element: HTMLElement;
  value: string;
  /** Closes the larger window. Call it before the field is hidden or taken off the page. */
  close(): void;
  dispose(): void;
}

export interface PromptFieldOptions {
  /** What is described, for example "World concept". */
  readonly title: string;
  readonly help: string;
  readonly placeholder: string;
  readonly value?: string;
  readonly onInput: (value: string) => void;
  readonly read: () => Promise<string>;
  readonly write: (value: string) => Promise<void>;
}

/** The description that the story provider works from. It can be copied, pasted into, and written in a larger window. */
export function mountPromptField(document: Document, options: PromptFieldOptions): PromptField {
  const subject = options.title.toLowerCase(), announcements: HTMLElement[] = [];
  const announce = (text: string) => { for (const line of announcements) line.textContent = text; };
  let value = options.value ?? "";

  /** The field with its tools. The page and the larger window each have one, and both hold the same text. */
  function editor(size: "compact" | "expanded", rows: number): { field: FieldControl; tools: HTMLElement; status: HTMLElement } {
    const field = createField(document, "Description", { rows, value, placeholder: options.placeholder });
    field.dataset.prompt = size;
    field.addEventListener("input", (event) => { event.stopPropagation(); change(field.value); });
    const status = document.createElement("p");
    status.className = "prompt-field-status";
    status.dataset.clipboardStatus = "";
    status.setAttribute("aria-live", "polite");
    announcements.push(status);

    const copy = createButton(document, "Copy", { kind: "quiet", onClick: async () => {
      try { await options.write(value); announce(`The ${subject} is copied.`); }
      catch { announce("The browser did not allow copying. Select the text and copy it with the keyboard."); }
    } });
    const paste = createButton(document, "Paste", { kind: "quiet", onClick: async () => {
      const cursor = readCursor(field), start = cursor?.start ?? value.length, end = cursor?.end ?? start, focused = document.activeElement;
      try {
        const pasted = await options.read();
        change(`${field.value.slice(0, start)}${pasted}${field.value.slice(end)}`);
        // The player may have gone on to something else while the browser asked for permission.
        if (document.activeElement !== focused) { announce("The text is pasted."); return; }
        await (field as { updateComplete?: Promise<unknown> }).updateComplete;
        field.focus();
        restoreCursor(field, { start: start + pasted.length, end: start + pasted.length, direction: undefined, scrollTop: cursor?.scrollTop ?? 0 });
        announce("The text is pasted.");
      } catch { announce("The browser did not allow pasting. Paste into the field with the keyboard."); }
    } });
    copy.dataset.action = "copy-prompt";
    copy.setAttribute("aria-label", `Copy the ${subject}`);
    paste.dataset.action = "paste-prompt";
    paste.setAttribute("aria-label", `Paste into the ${subject}`);
    const tools = document.createElement("div");
    tools.className = "prompt-field-tools";
    tools.append(copy, paste);
    return { field, tools, status };
  }

  const compact = editor("compact", 7), expanded = editor("expanded", 14);
  function show(next: string): void {
    value = next;
    for (const { field } of [compact, expanded]) if (field.value !== next) field.value = next;
  }
  function change(next: string): void { show(next); options.onInput(next); }

  const dialog = mountDialog(document, { label: options.title });
  dialog.element.classList.add("prompt-field-dialog");
  dialog.body.append(expanded.field, expanded.status);
  dialog.footer.append(expanded.tools);
  const expand = createButton(document, "Larger window", { kind: "quiet", onClick: () => { dialog.open(expand); expanded.field.focus(); } });
  expand.dataset.action = "expand-prompt";
  compact.tools.append(expand);

  const element = document.createElement("section"), heading = document.createElement("h3"), help = document.createElement("p");
  element.className = "prompt-field";
  heading.textContent = options.title;
  help.textContent = options.help;
  element.append(heading, help, compact.field, compact.tools, compact.status, dialog.element);
  return {
    element,
    get value() { return value; },
    set value(next) { show(next); },
    close: dialog.close,
    dispose: dialog.dispose
  };
}
