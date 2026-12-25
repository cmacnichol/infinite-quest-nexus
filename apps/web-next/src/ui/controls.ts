/**
 * The standard controls. Every page builds its buttons, fields and choices here, so they look and behave the same.
 * Menus are in `menu.ts`, dialogs in `dialog.ts`.
 */
export type ButtonKind = "primary" | "secondary" | "quiet" | "danger";
export type ButtonControl = HTMLElement & { disabled: boolean; loading: boolean };
export type FieldControl = HTMLElement & { value: string; disabled: boolean; readonly: boolean };
/** `value` is null while nothing is chosen. */
export type SelectControl = HTMLElement & { value: string | null; disabled: boolean };
export type CheckControl = HTMLElement & { checked: boolean; disabled: boolean };
export type ChoiceOption = Readonly<{ value: string; label: string; disabled?: boolean }>;
/** `help` explains the choice below its name. */
export type RadioOption = ChoiceOption & Readonly<{ help?: string }>;
/** `sample` shows what the choice looks like. It says nothing to a screen reader. */
export type SampleOption = ChoiceOption & Readonly<{ sample?: HTMLElement }>;
/** A slider with its value in words beside its name. */
export interface SliderField {
  readonly element: HTMLElement;
  readonly slider: HTMLElement & { value: number; disabled: boolean };
  /** Moves the slider without an event. */
  set(value: number): void;
}

/** For looking controls up in a panel, instead of the tag names. */
export const BUTTON_SELECTOR = "wa-button";
export const FIELD_SELECTOR = "wa-input, wa-textarea";
export const CONTROL_SELECTOR = "wa-button, wa-input, wa-textarea, wa-select, wa-checkbox, wa-radio-group, wa-slider";

const BUTTON_LOOKS: Readonly<Record<ButtonKind, readonly [variant: string, appearance: string]>> = {
  primary: ["brand", "accent"],
  secondary: ["neutral", "outlined"],
  quiet: ["neutral", "plain"],
  danger: ["danger", "outlined"]
};

export function setButtonKind(button: HTMLElement, kind: ButtonKind): void {
  const [variant, appearance] = BUTTON_LOOKS[kind];
  button.setAttribute("variant", variant);
  button.setAttribute("appearance", appearance);
}

export function createButton(document: Document, label: string, options: Readonly<{
  kind?: ButtonKind; submit?: boolean; disabled?: boolean; onClick?: () => void;
}> = {}): ButtonControl {
  const button = document.createElement("wa-button") as ButtonControl;
  button.textContent = label;
  setButtonKind(button, options.kind ?? "secondary");
  button.setAttribute("type", options.submit ? "submit" : "button");
  button.disabled = options.disabled ?? false;
  if (options.onClick) button.addEventListener("click", options.onClick);
  return button;
}

/** One line of text, or several with `rows`. */
export function createField(document: Document, label: string, options: Readonly<{
  value?: string; rows?: number; type?: string; min?: number; max?: number; maxLength?: number; required?: boolean; hint?: string; placeholder?: string; disabled?: boolean;
}> = {}): FieldControl {
  const field = document.createElement(options.rows === undefined ? "wa-input" : "wa-textarea") as FieldControl;
  field.setAttribute("label", label);
  if (options.rows !== undefined) { field.setAttribute("rows", String(options.rows)); field.setAttribute("resize", "auto"); }
  else if (options.type) field.setAttribute("type", options.type);
  if (options.min !== undefined) field.setAttribute("min", String(options.min));
  if (options.max !== undefined) field.setAttribute("max", String(options.max));
  if (options.maxLength !== undefined) field.setAttribute("maxlength", String(options.maxLength));
  if (options.required) field.setAttribute("required", "");
  if (options.hint) field.setAttribute("hint", options.hint);
  if (options.placeholder) field.setAttribute("placeholder", options.placeholder);
  field.value = options.value ?? "";
  field.disabled = options.disabled ?? false;
  return field;
}

function optionElement(document: Document, { value, label, disabled }: ChoiceOption): HTMLElement {
  const option = document.createElement("wa-option");
  option.setAttribute("value", value);
  option.textContent = label;
  option.toggleAttribute("disabled", disabled ?? false);
  return option;
}

/** Replaces the options, then chooses `value`. Other content, such as a hint, stays. A disabled option cannot be the value, so the select names it as its placeholder. */
export function setSelectOptions(select: SelectControl, options: readonly ChoiceOption[], value: string): void {
  const chosen = options.find((option) => option.value === value);
  for (const old of [...select.children]) if (old.localName === "wa-option") old.remove();
  select.append(...options.map((option) => optionElement(select.ownerDocument, option)));
  if (chosen?.disabled) select.setAttribute("placeholder", chosen.label); else select.removeAttribute("placeholder");
  select.value = chosen?.disabled ? null : value;
}

export function createSelect(document: Document, label: string, options: readonly ChoiceOption[], value: string, hint = ""): SelectControl {
  const select = document.createElement("wa-select") as SelectControl;
  select.setAttribute("label", label);
  if (hint) select.setAttribute("hint", hint);
  select.disabled = false;
  setSelectOptions(select, options, value);
  return select;
}

export function createCheckbox(document: Document, label: string, checked = false, hint = ""): CheckControl {
  const checkbox = document.createElement("wa-checkbox") as CheckControl;
  checkbox.textContent = label;
  if (hint) checkbox.setAttribute("hint", hint);
  checkbox.checked = checked;
  checkbox.disabled = false;
  return checkbox;
}

let helpTexts = 0;

export function createRadioGroup(document: Document, label: string, options: readonly RadioOption[], value: string): SelectControl {
  const group = document.createElement("wa-radio-group") as SelectControl;
  group.setAttribute("label", label);
  for (const option of options) {
    const radio = document.createElement("wa-radio");
    radio.setAttribute("value", option.value);
    radio.textContent = option.label;
    radio.toggleAttribute("disabled", option.disabled ?? false);
    if (option.help) {
      const help = document.createElement("small");
      help.id = `radio-help-${++helpTexts}`;
      help.textContent = option.help;
      // A screen reader says the name first and then the explanation, not both as one long name.
      radio.setAttribute("aria-label", option.label);
      radio.setAttribute("aria-describedby", help.id);
      radio.append(help);
    }
    group.append(radio);
  }
  group.value = value;
  group.disabled = false;
  return group;
}

/** Choices as a row of buttons, for a few short ones that a sample explains better than words. */
export function createSampleChoices(document: Document, label: string, options: readonly SampleOption[], value: string): SelectControl {
  const group = createRadioGroup(document, label, options, value);
  group.classList.add("sample-choices");
  group.setAttribute("orientation", "horizontal");
  [...group.querySelectorAll("wa-radio")].forEach((radio, index) => {
    radio.setAttribute("appearance", "button");
    const sample = options[index]?.sample;
    if (!sample) return;
    sample.setAttribute("aria-hidden", "true");
    radio.prepend(sample);
  });
  return group;
}

/**
 * `min` and `max` must be multiples of `step`: Web Awesome 3.14 counts the steps from 0 instead of from `min`.
 * `format` says a value in words, both beside the name and to a screen reader.
 */
export function createSlider(document: Document, label: string, options: Readonly<{
  min: number; max: number; step: number; value: number; format(value: number): string; onInput(value: number): void;
}>): SliderField {
  const element = document.createElement("div");
  element.className = "slider-field";
  const slider = document.createElement("wa-slider") as SliderField["slider"] & { valueFormatter: (value: number) => string };
  slider.setAttribute("label", label);
  for (const name of ["min", "max", "step"] as const) slider.setAttribute(name, String(options[name]));
  slider.valueFormatter = options.format;
  slider.disabled = false;
  const words = document.createElement("span");
  words.className = "slider-value";
  words.setAttribute("aria-hidden", "true");
  element.append(slider, words);
  const say = (): void => { words.textContent = options.format(Number(slider.value)); };
  const set = (value: number): void => { if (slider.value !== value) slider.value = value; say(); };
  set(options.value);
  slider.addEventListener("input", () => { say(); options.onInput(Number(slider.value)); });
  return { element, slider, set };
}

/** Shows what is wrong with a field in the place of its hint. An empty message brings the hint back. */
export function setFieldError(field: HTMLElement, message: string): void {
  let error = field.querySelector<HTMLElement>(":scope > [data-field-error]");
  if (!message) { error?.remove(); field.removeAttribute("aria-invalid"); return; }
  if (!error) {
    error = field.ownerDocument.createElement("span");
    error.dataset.fieldError = "";
    error.setAttribute("slot", "hint");
    field.append(error);
  }
  if (error.textContent !== message) error.textContent = message;
  field.setAttribute("aria-invalid", "true");
}

export const fieldError = (field: HTMLElement): string => field.querySelector(":scope > [data-field-error]")?.textContent ?? "";

/** Renames or disables one choice of a radio group. Only a choice without `help` can be renamed. */
export function setRadioOption(group: SelectControl, value: string, change: Readonly<{ label?: string; disabled?: boolean }>): void {
  const radio = [...group.querySelectorAll("wa-radio")].find((item) => item.getAttribute("value") === value);
  if (!radio) return;
  if (change.label !== undefined && radio.textContent !== change.label) radio.textContent = change.label;
  if (change.disabled !== undefined) radio.toggleAttribute("disabled", change.disabled);
}

/** Disables every control in `root`. The returned function gives each one its earlier state back. */
export function holdControls(root: ParentNode): () => void {
  const held = [...root.querySelectorAll<HTMLElement & { disabled: boolean }>(CONTROL_SELECTOR)].map((control) => ({ control, disabled: control.disabled }));
  for (const { control } of held) control.disabled = true;
  return () => { for (const { control, disabled } of held) control.disabled = disabled; };
}

export type FieldCursor = Readonly<{ start: number; end: number; direction: "forward" | "backward" | "none" | undefined; scrollTop: number }>;

/** The element that holds the text of a field. */
const textElement = (field: HTMLElement) => (field as HTMLElement & { input?: HTMLInputElement }).input ?? field as HTMLInputElement;

/** Where the cursor is, so that a field that is drawn again can put it back. Null for a control without text. */
export function readCursor(field: HTMLElement): FieldCursor | null {
  const { selectionStart: start, selectionEnd: end, selectionDirection, scrollTop } = textElement(field);
  return typeof start === "number" && typeof end === "number" ? { start, end, direction: selectionDirection ?? undefined, scrollTop } : null;
}

/** Wait for it when what was changed in a control has to be on the page. */
export function drawn(control: HTMLElement | null | undefined): Promise<unknown> | undefined {
  return (control as { updateComplete?: Promise<unknown> } | null | undefined)?.updateComplete;
}

/** A control that was just created or enabled takes the focus only after it was drawn. */
export async function focusWhenReady(control: HTMLElement | null | undefined): Promise<void> {
  await drawn(control);
  control?.focus();
}

/** Call it after `focus()`, which draws the field. */
export function restoreCursor(field: HTMLElement, cursor: FieldCursor | null): void {
  if (!cursor) return;
  const text = textElement(field);
  text.setSelectionRange?.(cursor.start, cursor.end, cursor.direction);
  text.scrollTop = cursor.scrollTop;
}

/** Keeps the name for screen readers when the field's place already says what it is. */
export function hideLabel<T extends HTMLElement>(control: T): T {
  control.classList.add("label-hidden");
  return control;
}
