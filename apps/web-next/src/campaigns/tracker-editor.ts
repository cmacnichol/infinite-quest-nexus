import { GAME_TRACKERS_TITLE } from "@infinite-quest/client-core";
import type { CampaignTracker } from "@infinite-quest/contracts";
import { BUTTON_SELECTOR, FIELD_SELECTOR, createButton, createField, focusWhenReady, setFieldError, type ButtonControl, type FieldControl } from "../ui/controls.js";

const MAX_TRACKERS = 200;

export interface TrackerEditor {
  readonly element: HTMLElement;
  /** Rows without any text are left out. */
  read(): CampaignTracker[];
  /** Marks the first tracker without a name. False when there is one. */
  check(): boolean;
  setDisabled(disabled: boolean): void;
}

/** The trackers of a Game campaign: what each one counts, its value now, and when it changes. */
export function createTrackerEditor(document: Document, initial: readonly CampaignTracker[], onChange: () => void): TrackerEditor {
  let trackers = initial.map((tracker) => ({ ...tracker })), disabled = false;
  const names = new Map<string, FieldControl>();
  const element = document.createElement("section"), heading = document.createElement("h4"), rows = document.createElement("div");
  element.className = "tracker-editor";
  heading.textContent = GAME_TRACKERS_TITLE;
  rows.className = "tracker-rows";
  const add = createButton(document, "Add tracker", { onClick: () => {
    const tracker = { id: `tracker-${crypto.randomUUID()}`, name: "", value: "", rules: "" };
    trackers.push(tracker);
    draw();
    void focusWhenReady(names.get(tracker.id));
    onChange();
  } });
  add.dataset.addTracker = "";
  const enable = () => {
    for (const control of element.querySelectorAll<ButtonControl | FieldControl>(`${BUTTON_SELECTOR}, ${FIELD_SELECTOR}`)) control.disabled = disabled;
    add.disabled = disabled || trackers.length >= MAX_TRACKERS;
  };
  function draw(): void {
    names.clear();
    rows.replaceChildren(...trackers.map((tracker, index) => {
      const row = document.createElement("div");
      row.className = "tracker-row";
      row.setAttribute("role", "group");
      row.setAttribute("aria-label", `Tracker ${index + 1}`);
      const field = (key: "name" | "value" | "rules", label: string, options: Parameters<typeof createField>[2]) => {
        const control = createField(document, label, { ...options, value: tracker[key] });
        control.dataset.tracker = key;
        control.addEventListener("input", () => { tracker[key] = control.value; if (key === "name") setFieldError(control, ""); onChange(); });
        return control;
      };
      const name = field("name", "Name", { maxLength: 300 });
      names.set(tracker.id, name);
      const remove = createButton(document, "Remove", { kind: "quiet", onClick: () => {
        trackers = trackers.filter((item) => item !== tracker);
        draw();
        const next = trackers[Math.min(index, trackers.length - 1)];
        void focusWhenReady(next ? names.get(next.id) : add);
        onChange();
      } });
      remove.setAttribute("aria-label", `Remove tracker ${index + 1}`);
      row.append(name, field("value", "Value now", { rows: 1, maxLength: 10_000 }), remove, field("rules", "When it changes", { rows: 2, maxLength: 4000 }));
      return row;
    }));
    enable();
  }
  draw();
  element.append(heading, rows, add);
  const filled = () => trackers.filter((tracker) => tracker.name.trim() || tracker.value.trim() || tracker.rules.trim());
  return {
    element,
    read: () => filled().map((tracker) => ({ ...tracker })),
    check() {
      const nameless = filled().find((tracker) => !tracker.name.trim());
      if (!nameless) return true;
      const field = names.get(nameless.id)!;
      setFieldError(field, "Give this tracker a name.");
      field.focus();
      return false;
    },
    setDisabled(next) { disabled = next; enable(); }
  };
}
