import "./file-field.css";

export interface FileField {
  readonly element: HTMLElement;
  readonly input: HTMLInputElement;
}

let fileFields = 0;

/** A field that takes one file. Only the browser's own control can open the file window, so this one is not a Web Awesome control. */
export function createFileField(document: Document, label: string, options: Readonly<{ accept: string; hint?: string; disabled?: boolean; onChoose?: (file: File) => void }>): FileField {
  const element = document.createElement("div"), name = document.createElement("label"), input = document.createElement("input");
  element.className = "file-field";
  input.type = "file";
  input.accept = options.accept;
  input.disabled = options.disabled ?? false;
  input.id = `file-field-${++fileFields}`;
  name.setAttribute("for", input.id);
  name.textContent = label;
  element.append(name, input);
  if (options.hint) {
    const hint = document.createElement("small");
    hint.id = `${input.id}-hint`;
    hint.textContent = options.hint;
    input.setAttribute("aria-describedby", hint.id);
    element.append(hint);
  }
  input.addEventListener("change", () => { const file = input.files?.[0]; if (file) options.onChoose?.(file); });
  return { element, input };
}
