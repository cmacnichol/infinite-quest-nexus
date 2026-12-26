import type { StoryTurnInputMode } from "@infinite-quest/client-core";
import type { StoryLengthProfile } from "@infinite-quest/contracts";
import { createButton } from "../../ui/controls.js";
import { make, setText, statusLine } from "../dom.js";
import { mountStartFailure, type StartFailure } from "../failure-parts.js";
import type { DraftConflict } from "../saved-draft.js";
import { mountChoices, type ChoicesState } from "./choices.js";
import { mountDraftField, type DraftFieldState } from "./draft-field.js";
import { mountInputMode, type InputModeState } from "./input-mode.js";
import { mountTurnLength, type TurnLengthState } from "./turn-length.js";
import "./composer.css";
import "./draft-field.css";
import "./input-mode.css";

export interface ComposerState {
  readonly draft: DraftFieldState;
  readonly input: InputModeState;
  readonly choices: ChoicesState;
  readonly length: TurnLengthState;
  /** The shared point-of-view control, or null when the campaign has none. */
  readonly pointOfView?: HTMLElement | null;
  readonly conflict?: DraftConflict | null;
  readonly canContinue: boolean;
  readonly canRetry: boolean;
  readonly status: string | null;
  /** Why the last text was not sent. */
  readonly failure?: StartFailure | null;
}

export type DraftDecision = "restore" | "discard" | "keep";

export interface ComposerActions {
  draft(text: string): void;
  clearDraft(): void;
  mode(mode: StoryTurnInputMode): void;
  choose(index: number): void;
  length(profile: StoryLengthProfile | null): void;
  continueStory(): void;
  retryTurn(opener: HTMLElement): void;
  resolveDraft(decision: DraftDecision): void;
}

export interface Composer {
  readonly element: HTMLElement;
  update(state: ComposerState): void;
  focusDraft(): void;
  dispose(): void;
}

function mountConflict(document: Document, onDecide: (decision: DraftDecision) => void) {
  const element = make(document, "section", "story-draft-conflict");
  element.dataset.draftConflict = "";
  element.setAttribute("aria-label", "Saved action draft");
  const explanation = statusLine(document, "story-draft-conflict-text");
  const text = make(document, "blockquote", "story-draft-conflict-draft");
  const restore = createButton(document, "Restore", { onClick: () => onDecide("restore") });
  const discard = createButton(document, "Discard", { kind: "quiet", onClick: () => onDecide("discard") });
  const keep = createButton(document, "Keep mine", { kind: "quiet", onClick: () => onDecide("keep") });
  const buttons = make(document, "div", "story-draft-conflict-actions");
  element.append(explanation, text, buttons);
  element.hidden = true;
  return {
    element,
    update(conflict: DraftConflict | null) {
      element.hidden = conflict === null;
      if (!conflict) { setText(explanation, ""); return; }
      const fromTab = conflict.kind === "tab";
      setText(text, conflict.text);
      setText(explanation, fromTab ? "This action draft changed in another tab. Choose which version to keep."
        : "The story has moved on since this action draft was saved. Restore it or discard it.");
      const other = fromTab ? keep : discard;
      if (other.parentElement !== buttons) buttons.replaceChildren(restore, other);
    }
  };
}

export function mountComposer(document: Document, actions: ComposerActions): Composer {
  const element = make(document, "section", "story-composer");
  element.dataset.storyComposer = "";
  const input = mountInputMode(document, actions.mode);
  const choices = mountChoices(document, actions.choose);
  const conflict = mountConflict(document, (decision) => { if (!disposed) actions.resolveDraft(decision); });
  const send = () => { if (!disposed && !continueStory.disabled) actions.continueStory(); };
  const draft = mountDraftField(document, { input: actions.draft, clear: actions.clearDraft, submit: send });
  const length = mountTurnLength(document, actions.length);
  const retry = createButton(document, "Retry Turn", { kind: "quiet", onClick: () => { if (!disposed && !retry.disabled) actions.retryTurn(retry); } });
  retry.dataset.retryTurn = "";
  const continueStory = createButton(document, "Continue Story", { kind: "primary", onClick: send });
  continueStory.dataset.continueStory = "";
  const status = statusLine(document, "story-composer-status");
  status.dataset.composerStatus = "";
  const foot = make(document, "footer", "story-composer-actions");
  foot.append(length.element, retry, continueStory);
  const failure = mountStartFailure(document);
  element.append(choices.element, conflict.element, input.element, draft.element, failure.element, foot, status);

  let disposed = false;
  let pointOfView: HTMLElement | null = null;

  return {
    element,
    update(state) {
      if (disposed) return;
      if (state.input.style === "flexible_scene") input.element.remove();
      else if (!input.element.parentElement) element.insertBefore(input.element, draft.element);
      const nextPointOfView = state.pointOfView ?? null;
      if (nextPointOfView !== pointOfView) {
        pointOfView?.remove();
        pointOfView = nextPointOfView;
        if (pointOfView) element.insertBefore(pointOfView, draft.element);
      }
      input.update(state.input);
      choices.update(state.choices);
      conflict.update(state.conflict ?? null);
      draft.update(state.draft);
      length.update(state.length);
      retry.disabled = !state.canRetry;
      continueStory.disabled = !state.canContinue;
      setText(status, state.status ?? "");
      failure.update(state.failure ?? null);
    },
    focusDraft() { if (!disposed) draft.focus(); },
    dispose() {
      if (disposed) return;
      disposed = true;
      input.dispose();
      choices.dispose();
      draft.dispose();
      length.dispose();
      element.remove();
    }
  };
}
