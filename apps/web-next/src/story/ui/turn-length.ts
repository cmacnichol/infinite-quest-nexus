import type { StoryLengthProfile } from "@infinite-quest/contracts";
import { createButton, createSelect, setSelectOptions, type SelectControl } from "../../ui/controls.js";
import { mountDialog } from "../../ui/dialog.js";
import "./turn-length.css";

export interface TurnLengthState {
  readonly campaignDefault: StoryLengthProfile;
  readonly override: StoryLengthProfile | null;
  readonly disabled: boolean;
}

export interface TurnLengthControl {
  readonly element: HTMLElement;
  update(state: TurnLengthState): void;
  open(): void;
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

function lengthOptions(campaignDefault: StoryLengthProfile) {
  const label = profiles.find((profile) => profile.value === campaignDefault)?.label ?? campaignDefault;
  return [{ value: "", label: `Campaign default — ${label}` }, ...profiles];
}

/** Later updates change only the default's text, so an open list keeps its place. */
function renderOptions(select: SelectControl, campaignDefault: StoryLengthProfile): void {
  const defaultOption = select.querySelector<HTMLElement>('wa-option[value=""]');
  if (defaultOption) defaultOption.textContent = lengthOptions(campaignDefault)[0]!.label;
  else setSelectOptions(select, lengthOptions(campaignDefault), "");
}

export function mountTurnLength(document: Document, onChange: (value: StoryLengthProfile | null) => void): TurnLengthControl {
  const element = document.createElement("section");
  element.className = "story-turn-length";

  const select = createSelect(document, "Turn length", [], "");
  select.classList.add("story-turn-length__select");
  select.dataset.turnLengthSelect = "";

  const details = createButton(document, "Details");
  details.dataset.turnLengthDetails = "";
  details.setAttribute("aria-label", "Turn length details");

  const dialog = mountDialog(document, { label: "Turn length details" });
  dialog.element.classList.add("story-turn-length__dialog");
  const explanation = document.createElement("p");
  explanation.className = "story-turn-length__explanation";
  explanation.textContent = "Applies to your next submission; the campaign default is unchanged.";
  const staged = createSelect(document, "Turn length for next submission", [], "");
  staged.classList.add("story-turn-length__staged");
  staged.dataset.turnLengthStaged = "";
  dialog.body.append(explanation, staged);

  const cancel = createButton(document, "Cancel");
  cancel.dataset.turnLengthCancel = "";
  const apply = createButton(document, "Apply", { kind: "primary" });
  apply.dataset.turnLengthApply = "";
  dialog.footer.append(cancel, apply);
  element.append(select, details, dialog.element);

  let state: TurnLengthState | undefined;
  let disposed = false;

  const currentValue = () => state?.override ?? "";
  const render = (resetStagedValue: boolean) => {
    if (!state) return;
    renderOptions(select, state.campaignDefault);
    renderOptions(staged, state.campaignDefault);
    select.value = currentValue();
    if (resetStagedValue) staged.value = currentValue();
    for (const control of [select, staged, details, cancel, apply]) control.disabled = state.disabled;
  };
  const handleInlineChange = () => {
    if (disposed || !state || state.disabled) return;
    const value = parseTurnLength(select.value);
    if (value === undefined) {
      select.value = currentValue();
      return;
    }
    onChange(value);
  };
  const open = () => {
    if (disposed || !state || state.disabled) return;
    staged.value = currentValue();
    dialog.open(details);
  };
  const cancelDialog = () => dialog.close();
  const applyDialog = () => {
    if (disposed || !state || state.disabled) return;
    const value = parseTurnLength(staged.value);
    if (value === undefined) {
      staged.value = currentValue();
      return;
    }
    onChange(value);
    dialog.close();
  };

  select.addEventListener("change", handleInlineChange);
  details.addEventListener("click", open);
  cancel.addEventListener("click", cancelDialog);
  apply.addEventListener("click", applyDialog);

  return {
    element,
    update(nextState) {
      if (disposed) return;
      const resetStagedValue = state === undefined || state.override !== nextState.override;
      state = nextState;
      render(resetStagedValue);
    },
    open,
    dispose() {
      if (disposed) return;
      disposed = true;
      select.removeEventListener("change", handleInlineChange);
      details.removeEventListener("click", open);
      cancel.removeEventListener("click", cancelDialog);
      apply.removeEventListener("click", applyDialog);
      dialog.dispose();
      element.remove();
    }
  };
}
