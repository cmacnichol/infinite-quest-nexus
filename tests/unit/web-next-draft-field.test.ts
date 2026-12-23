import { parseHTML } from "linkedom";
import { expect, it, vi } from "vitest";
import { mountDraftField } from "../../apps/web-next/src/story/ui/draft-field.js";

type DraftInput = HTMLElement & { value: string; disabled: boolean };

function fixture() {
  const { document, window } = parseHTML("<body></body>");
  const actions = { input: vi.fn(), clear: vi.fn(), submit: vi.fn() };
  const field = mountDraftField(document, actions);
  document.body.append(field.element);
  /** Presses Enter. Returns whether the browser would still begin a new line. */
  const enter = (keys: Partial<KeyboardEvent> = {}): boolean => {
    const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter", ...keys });
    return inputOf(document).dispatchEvent(event);
  };
  return { document, window, actions, changed: actions.input, field, enter };
}

function inputOf(root: ParentNode): DraftInput {
  const input = root.querySelector<DraftInput>("wa-textarea");
  if (!input) throw new Error("Draft field is missing its textarea.");
  return input;
}

it("retains its field across input and unrelated updates", () => {
  const { document, window, changed, field } = fixture();
  field.update({ ownerKey: "campaign:turn", value: "", disabled: false });
  const input = inputOf(document);

  input.value = "New typing";
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  field.update({ ownerKey: "campaign:turn", value: "New typing", disabled: true });

  expect(document.querySelector("wa-textarea")).toBe(input);
  expect(input.value).toBe("New typing");
  expect(input.disabled).toBe(true);
  expect(changed).toHaveBeenCalledExactlyOnceWith("New typing");
  field.dispose();
});

it("uses the current owner draft when the active turn changes", () => {
  const { document, field } = fixture();
  field.update({ ownerKey: "campaign:one", value: "First draft", disabled: false });
  const input = inputOf(document);

  field.update({ ownerKey: "campaign:two", value: "Second draft", disabled: false });

  expect(document.querySelector("wa-textarea")).toBe(input);
  expect(input.value).toBe("Second draft");
  field.dispose();
});

it("keeps help and count descriptions distinct for simultaneous fields", () => {
  const { document, field } = fixture();
  const second = mountDraftField(document, { input: vi.fn(), clear: vi.fn(), submit: vi.fn() });
  document.body.append(second.element);

  const firstInput = inputOf(field.element);
  const secondInput = inputOf(second.element);
  const firstDescriptions = firstInput.getAttribute("aria-describedby")?.split(" ") ?? [];
  const secondDescriptions = secondInput.getAttribute("aria-describedby")?.split(" ") ?? [];

  expect(firstDescriptions).toHaveLength(2);
  expect(secondDescriptions).toHaveLength(2);
  expect(firstDescriptions).not.toEqual(secondDescriptions);
  expect(firstDescriptions.every((id) => document.getElementById(id)?.parentElement === field.element)).toBe(true);
  expect(secondDescriptions.every((id) => document.getElementById(id)?.parentElement === second.element)).toBe(true);
  second.dispose();
  field.dispose();
});

it("clears the text and goes back to the field", () => {
  const { document, actions, field } = fixture();
  field.update({ ownerKey: "campaign:turn", value: "Keep no text", disabled: false });
  const input = inputOf(document);
  const clear = document.querySelector<HTMLElement & { disabled: boolean }>(".story-clear-draft")!;
  const focused = vi.spyOn(input, "focus");
  expect(clear.disabled).toBe(false);

  clear.click();

  expect(input.value).toBe("");
  expect(clear.disabled).toBe(true);
  expect(actions.clear).toHaveBeenCalledExactlyOnceWith();
  expect(focused).toHaveBeenCalled();
  field.dispose();
});

it("sends with Enter and leaves every other combination to the field", () => {
  const { actions, field, enter } = fixture();
  field.update({ ownerKey: "campaign:turn", value: "Open the gate", disabled: false });

  expect(enter()).toBe(false);
  expect(actions.submit).toHaveBeenCalledOnce();
  for (const keys of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }, { key: "a" }]) expect(enter(keys)).toBe(true);
  expect(actions.submit).toHaveBeenCalledOnce();

  field.update({ ownerKey: "campaign:turn", value: "Open the gate", disabled: true });
  enter();
  expect(actions.submit).toHaveBeenCalledOnce();
  field.dispose();
});

it("does not send while an input method is choosing characters", () => {
  const { document, window, actions, field, enter } = fixture();
  field.update({ ownerKey: "campaign:turn", value: "", disabled: false });

  inputOf(document).dispatchEvent(new window.Event("compositionstart", { bubbles: true }));
  expect(enter()).toBe(true);
  inputOf(document).dispatchEvent(new window.Event("compositionend", { bubbles: true }));
  expect(enter({ isComposing: true })).toBe(true);
  expect(enter({ keyCode: 229 })).toBe(true);
  expect(actions.submit).not.toHaveBeenCalled();
  enter();
  expect(actions.submit).toHaveBeenCalledOnce();
  field.dispose();
});

it("says whether the text is kept on this device", () => {
  const { document, field } = fixture();
  field.update({ ownerKey: "campaign:turn", value: "Wait", disabled: false, saved: "Draft saved on this device" });
  expect(document.querySelector(".story-draft-saved[role='status']")?.textContent).toBe("Draft saved on this device");
  field.update({ ownerKey: "campaign:turn", value: "", disabled: false });
  expect(document.querySelector(".story-draft-saved")?.textContent).toBe("");
  field.dispose();
});

it("uses ordinary input events for pasted draft changes and ignores change events", () => {
  const { document, window, changed, field } = fixture();
  field.update({ ownerKey: "campaign:turn", value: "", disabled: false });
  const input = inputOf(document);

  input.value = "Pasted action";
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  input.dispatchEvent(new window.Event("change", { bubbles: true }));

  expect(changed).toHaveBeenCalledExactlyOnceWith("Pasted action");
  field.dispose();
});

it("keeps an active composition when an older same-owner snapshot arrives", () => {
  const { document, window, changed, field } = fixture();
  field.update({ ownerKey: "campaign:turn", value: "Before composing", disabled: false });
  const input = inputOf(document);

  input.dispatchEvent(new window.Event("compositionstart", { bubbles: true }));
  input.value = "Composing a new action";
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  field.update({ ownerKey: "campaign:turn", value: "Before composing", disabled: false });
  input.dispatchEvent(new window.Event("compositionend", { bubbles: true }));

  expect(input.value).toBe("Composing a new action");
  expect(changed).toHaveBeenLastCalledWith("Composing a new action");
  field.dispose();
});

it("stops notifying its owner after disposal", () => {
  const { document, window, changed, field } = fixture();
  field.update({ ownerKey: "campaign:turn", value: "", disabled: false });
  const input = inputOf(document);
  field.dispose();

  input.value = "Detached";
  input.dispatchEvent(new window.Event("input", { bubbles: true }));

  expect(changed).not.toHaveBeenCalled();
});
