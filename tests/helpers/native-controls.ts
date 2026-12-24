/**
 * Stands in for Web-Next's `ui/controls.ts` and `ui/menu.ts` with plain HTML controls, so that the tests written for the Nexus character panels
 * can run against Web-Next's copies of those panels. It has the same functions with the same arguments. It must not import
 * `ui/controls.ts` itself: a mock that waits for the module it replaces never loads.
 */
import type { ButtonControl, ButtonKind, CheckControl, ChoiceOption, FieldControl, RadioOption, SelectControl } from "../../apps/web-next/src/ui/controls.js";

// The same shapes as in `ui/menu.ts`, whose stylesheet import the repository's type check cannot follow.
type MenuItem = Readonly<{ id: string; label: string; disabled?: boolean; title?: string }>;
type MenuHandle = { readonly element: HTMLElement; close(): void; update(items: readonly MenuItem[]): void; dispose(): void };

export const BUTTON_SELECTOR = "button";
export const FIELD_SELECTOR = "input, textarea";
export const CONTROL_SELECTOR = "button, input, textarea, select";

export function setButtonKind(button: HTMLElement, kind: ButtonKind): void { button.className = kind; }

export function createButton(document: Document, label: string, options: Readonly<{ kind?: ButtonKind; submit?: boolean; disabled?: boolean; onClick?: () => void }> = {}): ButtonControl {
  const button = document.createElement("button") as unknown as ButtonControl;
  button.textContent = label;
  button.setAttribute("type", options.submit ? "submit" : "button");
  button.disabled = options.disabled ?? false;
  if (options.onClick) button.addEventListener("click", options.onClick);
  return button;
}

const properties = (from: HTMLElement, to: HTMLElement, names: Readonly<Record<string, string>>) => {
  for (const [name, target] of Object.entries(names)) {
    Object.defineProperty(from, name, { configurable: true, get: () => (to as unknown as Record<string, unknown>)[target],
      set: (value: unknown) => { (to as unknown as Record<string, unknown>)[target] = value; } });
  }
};

/** The control in the label that names it, as the Nexus panels build it. What a panel does with the element goes to the control. */
function labelled<T extends HTMLElement>(document: Document, text: string, control: HTMLElement, hint = "", checkbox = false): T {
  const element = document.createElement("span"), label = document.createElement("label"), name = document.createElement("span"), help = document.createElement("small");
  name.textContent = text; help.textContent = hint;
  label.append(...(checkbox ? [control, name] : [name, control])); element.append(label, help);
  control.setAttribute("aria-label", text);
  properties(element, control, { id: "id", value: "value", checked: "checked", disabled: "disabled", readonly: "readOnly", maxLength: "maxLength", dataset: "dataset" });
  element.addEventListener = control.addEventListener.bind(control);
  element.focus = () => control.focus();
  // Selectors read attributes with this too, so they must not find the element where they look for the control.
  const own = element.getAttribute.bind(element);
  element.getAttribute = (key: string) => key === "hint" ? help.textContent : own(key);
  element.setAttribute = (key: string, value: string) => { if (key === "hint") help.textContent = value; else control.setAttribute(key, value); };
  element.removeAttribute = control.removeAttribute.bind(control);
  element.toggleAttribute = control.toggleAttribute.bind(control);
  return element as unknown as T;
}

export function createField(document: Document, label: string, options: Readonly<{
  value?: string; rows?: number; type?: string; maxLength?: number; required?: boolean; hint?: string; placeholder?: string; disabled?: boolean;
}> = {}): FieldControl {
  const field = document.createElement(options.rows === undefined ? "input" : "textarea") as HTMLInputElement;
  if (options.rows !== undefined) field.setAttribute("rows", String(options.rows)); else if (options.type) field.type = options.type;
  if (options.maxLength !== undefined) field.maxLength = options.maxLength;
  if (options.required) field.required = true;
  if (options.placeholder) field.placeholder = options.placeholder;
  field.value = options.value ?? "";
  field.disabled = options.disabled ?? false;
  return labelled(document, label, field, options.hint);
}

export function setSelectOptions(select: SelectControl, options: readonly ChoiceOption[], value: string): void {
  select.querySelector("select")!.replaceChildren(...options.map((option) => {
    const element = select.ownerDocument.createElement("option");
    element.setAttribute("value", option.value);
    element.textContent = option.label;
    element.disabled = option.disabled ?? false;
    return element;
  }));
  select.value = value;
}

export function createSelect(document: Document, label: string, options: readonly ChoiceOption[], value: string, hint = ""): SelectControl {
  const native = document.createElement("select"), select = labelled<SelectControl>(document, label, native, hint);
  // Linkedom's select does not follow its options.
  const current = { configurable: true, get: () => [...native.querySelectorAll("option")].find((option) => option.selected)?.value ?? null,
    set: (next: string | null) => {
      const options = [...native.querySelectorAll("option")], chosen = options.find((option) => option.value === next);
      for (const option of options) option.selected = false;
      if (chosen) chosen.selected = true;
    } };
  Object.defineProperty(native, "value", current); Object.defineProperty(select, "value", current);
  setSelectOptions(select, options, value);
  return select;
}

export function createCheckbox(document: Document, label: string, checked = false, hint = ""): CheckControl {
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = checked;
  return labelled(document, label, input, hint, true);
}

export function createRadioGroup(document: Document, label: string, options: readonly RadioOption[], value: string): SelectControl {
  const group = document.createElement("fieldset");
  group.append(Object.assign(document.createElement("legend"), { textContent: label }));
  const name = `choice-${++groups}`;
  const radios = options.map((option) => {
    const radio = document.createElement("input"), row = document.createElement("label");
    radio.type = "radio"; radio.name = name; radio.setAttribute("value", option.value); radio.value = option.value;
    radio.checked = option.value === value; radio.disabled = option.disabled ?? false;
    row.append(radio, Object.assign(document.createElement("span"), { textContent: option.label }));
    radio.addEventListener("change", () => {
      for (const other of radios) other.checked = other === radio;
      group.dispatchEvent(new (document.defaultView as unknown as { Event: typeof Event }).Event("change"));
    });
    if (option.help) row.append(Object.assign(document.createElement("small"), { textContent: option.help }));
    group.append(row);
    return radio;
  });
  Object.defineProperty(group, "value", { configurable: true, get: () => radios.find((radio) => radio.checked)?.value ?? null,
    set: (next: string | null) => { for (const radio of radios) radio.checked = radio.value === next; } });
  return group as unknown as SelectControl;
}
let groups = 0;

export function setRadioOption(group: SelectControl, value: string, change: Readonly<{ label?: string; disabled?: boolean }>): void {
  const radio = [...group.querySelectorAll("input")].find((item) => item.value === value);
  if (!radio) return;
  if (change.label !== undefined) radio.nextElementSibling!.textContent = change.label;
  if (change.disabled !== undefined) radio.disabled = change.disabled;
}

export function holdControls(root: ParentNode): () => void {
  const held = [...root.querySelectorAll<HTMLInputElement>(CONTROL_SELECTOR)].map((control) => ({ control, disabled: control.disabled }));
  for (const { control } of held) control.disabled = true;
  return () => { for (const { control, disabled } of held) control.disabled = disabled; };
}

/** For `ui/menu.ts`: a button that shows and hides its commands. */
export function mountMenu(document: Document, label: string, items: readonly MenuItem[], onSelect: (id: string) => void): MenuHandle {
  const element = document.createElement("span"), menu = document.createElement("div"), trigger = createButton(document, label, { onClick: () => { menu.hidden = !menu.hidden; } });
  menu.setAttribute("role", "menu"); menu.hidden = true;
  element.append(trigger, menu);
  const update = (next: readonly MenuItem[]) => {
    menu.replaceChildren(...next.map((item) => {
      const command = createButton(document, item.label, { disabled: item.disabled ?? false, onClick: () => { menu.hidden = true; onSelect(item.id); } });
      command.setAttribute("role", "menuitem");
      if (item.title) command.title = item.title;
      return command;
    }));
  };
  update(items);
  return { element, close: () => { menu.hidden = true; }, update, dispose: () => element.remove() };
}
