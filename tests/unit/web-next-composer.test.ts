import { parseHTML } from "linkedom";
import { expect, it, vi } from "vitest";
import { mountComposer, type ComposerState } from "../../apps/web-next/src/story/ui/composer.js";

function fixture() {
  const { document, window } = parseHTML("<body></body>");
  const actions = {
    draft: vi.fn(),
    clearDraft: vi.fn(),
    mode: vi.fn(),
    choose: vi.fn(),
    length: vi.fn(),
    continueStory: vi.fn(),
    retryTurn: vi.fn(),
    resolveDraft: vi.fn()
  };
  const composer = mountComposer(document, actions);
  document.body.append(composer.element);
  return { document, window, actions, composer };
}

const state: ComposerState = {
  draft: { ownerKey: "a:1", value: "Test", disabled: false },
  input: { style: "flexible_action", value: "action", disabled: false },
  choices: { choices: [], selected: [], disabled: false, sendsAtOnce: false },
  length: { campaignDefault: "standard", override: null, disabled: false },
  canContinue: true,
  canRetry: true,
  status: null
};

it("keeps the draft field when only the status changes", () => {
  const { document, composer } = fixture();
  composer.update(state);
  const input = composer.element.querySelector("wa-textarea");
  composer.update({ ...state, status: "Connection recovered" });

  expect(composer.element.querySelector("wa-textarea")).toBe(input);
  expect(document.querySelector("[data-composer-status]")?.textContent).toBe("Connection recovered");
  composer.dispose();
});

it("continues with the button and with Enter, and hands Retry its opener", () => {
  const { document, window, actions, composer } = fixture();
  composer.update(state);
  document.querySelector<HTMLElement>("[data-continue-story]")!.click();
  document.querySelector("wa-textarea")!.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" }));
  expect(actions.continueStory).toHaveBeenCalledTimes(2);
  const retry = document.querySelector<HTMLElement>("[data-retry-turn]")!;
  retry.click();
  expect(actions.retryTurn).toHaveBeenCalledExactlyOnceWith(retry);

  composer.dispose();
  expect(document.body.contains(composer.element)).toBe(false);
  retry.click();
  expect(actions.retryTurn).toHaveBeenCalledOnce();
});

it("blocks unavailable turn controls and does not invent an idle status", () => {
  const { document, window, actions, composer } = fixture();
  composer.update({ ...state, canContinue: false, canRetry: false, status: null });
  const retry = composer.element.querySelector<HTMLButtonElement>("[data-retry-turn]");
  const continueStory = composer.element.querySelector<HTMLButtonElement>("[data-continue-story]");
  if (!retry || !continueStory) throw new Error("Composer turn controls are missing.");

  retry.dispatchEvent(new window.Event("click", { bubbles: true }));
  continueStory.dispatchEvent(new window.Event("click", { bubbles: true }));
  expect(actions.retryTurn).not.toHaveBeenCalled();
  expect(actions.continueStory).not.toHaveBeenCalled();
  expect(document.querySelector("[data-composer-status]")?.textContent).toBe("");
  expect(document.querySelector("[data-composer-status]")?.textContent).not.toContain("Ready");
  composer.dispose();
});

it("offers a draft that belongs to an earlier turn, and one that changed in another tab", () => {
  const { document, actions, composer } = fixture();
  const panel = () => document.querySelector<HTMLElement>("[data-draft-conflict]")!;
  const buttons = () => [...panel().querySelectorAll<HTMLElement>("wa-button")];
  composer.update(state);
  expect(panel().hidden).toBe(true);

  composer.update({ ...state, conflict: { kind: "story", text: "Hide the letter." } });
  expect(panel().hidden).toBe(false);
  expect(panel().querySelector("blockquote")?.textContent).toBe("Hide the letter.");
  expect(buttons().map((button) => button.textContent)).toEqual(["Restore", "Discard"]);
  buttons()[1]!.click();
  expect(actions.resolveDraft).toHaveBeenLastCalledWith("discard");

  composer.update({ ...state, conflict: { kind: "tab", text: "Burn the letter." } });
  expect(buttons().map((button) => button.textContent)).toEqual(["Restore", "Keep mine"]);
  buttons()[0]!.click();
  buttons()[1]!.click();
  expect(actions.resolveDraft.mock.calls.slice(1)).toEqual([["restore"], ["keep"]]);
  composer.dispose();
});

it("hides turn-type controls for Story Direction while retaining its composer", () => {
  const { composer } = fixture();
  composer.update({ ...state, input: { ...state.input, style: "flexible_scene", value: "scene" } });
  expect(composer.element.querySelector("wa-radio-group")).toBeNull();
  expect(composer.element.hasAttribute("data-story-composer")).toBe(true);
  composer.dispose();
});
