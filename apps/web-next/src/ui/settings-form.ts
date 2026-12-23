import { problemText } from "./blocks.js";
import { createButton } from "./controls.js";
import "./settings-form.css";

type Values = Readonly<Record<string, string | boolean>>;

export interface SettingsForm<V extends Values> {
  readonly element: HTMLFormElement;
  /** Changes a value because of what the server holds. It counts as saved. */
  settle(key: keyof V, change: () => void): void;
  /** The same, unless the player already chose another value. */
  inherit(key: keyof V, change: () => void): void;
  /** Keeps Save away while something else needs the saved settings. */
  hold(held: boolean): void;
  say(text: string): void;
}

/** A `details` with fields that few players need. It opens when one of them has a mistake. */
export function moreFields(document: Document, title: string, ...fields: readonly Node[]): HTMLDetailsElement {
  const details = document.createElement("details"), summary = document.createElement("summary"), grid = document.createElement("div");
  details.className = "settings-form-more";
  summary.textContent = title;
  grid.className = "settings-form-fields";
  grid.append(...fields);
  details.append(summary, grid);
  details.addEventListener("invalid", () => { details.open = true; }, true);
  return details;
}

/** Fields that are saved together. Save is there only while something changed. */
export function createSettingsForm<V extends Values>(document: Document, options: Readonly<{
  title: string;
  copy?: string;
  submit: string;
  content: readonly Node[];
  read(): V;
  /** Resolves to what the form says afterwards. */
  save(values: V): Promise<string>;
  /** False once the page shows something else. */
  live(): boolean;
  /** The page asks before it is left while a form has unsaved changes. */
  onChange?(form: object, changed: boolean): void;
}>): SettingsForm<V> {
  const element = document.createElement("form"), heading = document.createElement("h3"), fields = document.createElement("div"), actions = document.createElement("div");
  const status = document.createElement("p"), submit = createButton(document, options.submit, { kind: "primary", submit: true });
  element.className = "settings-form";
  heading.textContent = options.title;
  fields.className = "settings-form-fields";
  fields.append(...options.content);
  actions.className = "settings-form-actions";
  status.setAttribute("role", "status");
  actions.append(submit, status);
  element.append(heading);
  if (options.copy) {
    const copy = document.createElement("p");
    copy.textContent = options.copy;
    element.append(copy);
  }
  element.append(fields, actions);

  let saved = options.read(), busy = false, held = false;
  const changed = () => JSON.stringify(options.read()) !== JSON.stringify(saved);
  const say = (text: string) => { if (status.textContent !== text) status.textContent = text; };
  const update = () => {
    const now = changed();
    submit.disabled = busy || held || !now;
    options.onChange?.(element, now);
  };
  const settle = (key: keyof V, change: () => void) => {
    change();
    saved = { ...saved, [key]: options.read()[key] };
    update();
  };
  const edited = () => { if (!busy) say(""); update(); };
  element.addEventListener("input", edited);
  element.addEventListener("change", edited);
  element.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy || held || !options.live() || !changed() || element.reportValidity?.() === false) return;
    const values = options.read();
    busy = true;
    update();
    say("Saving…");
    let result: string;
    // Whatever is changed while this is on its way is still unsaved afterwards.
    try { result = await options.save(values); saved = values; }
    catch (error) { result = problemText(error); }
    busy = false;
    if (!options.live()) return;
    say(result);
    update();
  });
  update();
  return {
    element, settle, say,
    inherit: (key, change) => { if (options.read()[key] === saved[key]) settle(key, change); },
    hold(next) { held = next; update(); }
  };
}
