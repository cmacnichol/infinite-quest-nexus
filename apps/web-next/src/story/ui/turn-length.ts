import type { StoryLengthProfile } from "@infinite-quest/contracts";
import { createSelect, setSelectOptions, type SelectControl } from "../../ui/controls.js";
import "./turn-length.css";

export interface TurnLengthState {
  readonly campaignDefault: StoryLengthProfile;
  readonly override: StoryLengthProfile | null;
  readonly disabled: boolean;
}

export interface TurnLengthControl {
  readonly element: SelectControl;
  update(state: TurnLengthState): void;
  dispose(): void;
}

const profiles: readonly Readonly<{ value: StoryLengthProfile; label: string }>[] = [
  { value: "brief", label: "Brief" },
  { value: "standard", label: "Standard" },
  { value: "long", label: "Long" },
  { value: "extended", label: "Extended" }
];

export function parseTurnLength(value: unknown): StoryLengthProfile | null | undefined {
  if (value === "") return null;
  return value === "brief" || value === "standard" || value === "long" || value === "extended" ? value : undefined;
}

function defaultLabel(campaignDefault: StoryLengthProfile): string {
  return `Campaign default — ${profiles.find((profile) => profile.value === campaignDefault)?.label ?? campaignDefault}`;
}

/** Chooses the length of the next turn. The campaign's own setting stays as it is. */
export function mountTurnLength(document: Document, onChange: (value: StoryLengthProfile | null) => void): TurnLengthControl {
  const element = createSelect(document, "Turn length", [], "");
  element.classList.add("story-turn-length");
  element.dataset.turnLengthSelect = "";
  let state: TurnLengthState | undefined;

  const onSelect = () => {
    if (!state || state.disabled) return;
    const value = parseTurnLength(element.value);
    if (value === undefined) element.value = state.override ?? "";
    else onChange(value);
  };
  element.addEventListener("change", onSelect);

  return {
    element,
    update(next) {
      state = next;
      // Later updates change only the default's text, so an open list keeps its place.
      const first = element.querySelector<HTMLElement>('wa-option[value=""]');
      const label = defaultLabel(next.campaignDefault);
      if (!first) setSelectOptions(element, [{ value: "", label }, ...profiles], "");
      else if (first.textContent !== label) first.textContent = label;
      const value = next.override ?? "";
      if (element.value !== value) element.value = value;
      const hint = next.override === null ? "" : "For the next turn only";
      if ((element.getAttribute("hint") ?? "") !== hint) element.setAttribute("hint", hint);
      element.disabled = next.disabled;
    },
    dispose: () => element.removeEventListener("change", onSelect)
  };
}
