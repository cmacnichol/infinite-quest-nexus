import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { mountChoices } from "../../apps/web-next/src/story/ui/choices.js";
import type { StoryControl } from "../helpers/web-next-story.js";

function fixture() {
  const { document, window } = parseHTML("<body></body>");
  const choose = vi.fn();
  const control = mountChoices(document, choose);
  document.body.append(control.element);
  return { document, window, choose, control };
}

describe("indexed Story choices", () => {
  it("does not collapse choices with duplicate text", () => {
    const { window, choose, control } = fixture();
    control.update({ choices: ["Open the door", "Open the door"], selected: [0], disabled: false, sendsAtOnce: false });

    const buttons = control.element.querySelectorAll<HTMLElement>("[data-inline-choice]");
    expect(buttons).toHaveLength(2);
    buttons[1]!.dispatchEvent(new window.Event("click", { bubbles: true }));
    expect(choose).toHaveBeenCalledExactlyOnceWith(1);
    control.dispose();
  });

  it("is not there without choices", () => {
    const { control } = fixture();
    control.update({ choices: ["Scout ahead"], selected: [], disabled: false, sendsAtOnce: false });
    expect(control.element.hidden).toBe(false);
    control.update({ choices: [], selected: [], disabled: false, sendsAtOnce: false });

    expect(control.element.querySelector("[data-inline-choice]")).toBeNull();
    expect(control.element.hidden).toBe(true);
    control.dispose();
  });

  it("says what choosing a suggestion does", () => {
    const { document, control } = fixture();
    const group = control.element.querySelector("[role='group']")!;
    const hint = document.getElementById(group.getAttribute("aria-describedby")!);
    control.update({ choices: ["Scout ahead"], selected: [], disabled: false, sendsAtOnce: false });
    expect(hint?.textContent).toContain("add them to your text");
    control.update({ choices: ["Scout ahead"], selected: [], disabled: false, sendsAtOnce: true });
    expect(hint?.textContent).toContain("Choose a suggestion to continue with it");
    control.dispose();
  });

  it("retains indexed buttons while projection state changes for the same collection", () => {
    const { control } = fixture();
    control.update({ choices: ["Scout ahead", "Hold position"], selected: [], disabled: false, sendsAtOnce: false });
    const inline = control.element.querySelectorAll<HTMLElement>("[data-inline-choice]");

    control.update({ choices: ["Scout ahead", "Hold position"], selected: [1], disabled: true, sendsAtOnce: false });

    const nextInline = control.element.querySelectorAll<HTMLElement>("[data-inline-choice]");
    expect(nextInline[0]).toBe(inline[0]);
    expect(nextInline[1]?.getAttribute("aria-pressed")).toBe("true");
    expect((nextInline[0] as StoryControl).disabled).toBe(true);
    control.dispose();
  });

  it("keeps long unsafe choices as text and suppresses disabled selection", () => {
    const { window, choose, control } = fixture();
    const unsafe = '<img src=x onerror="alert(1)"> ' + "A long direction ".repeat(30);
    control.update({ choices: [unsafe, "Wait"], selected: [1], disabled: true, sendsAtOnce: false });

    const buttons = control.element.querySelectorAll<HTMLElement>("[data-inline-choice]");
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.textContent).toBe(unsafe);
    expect(buttons[0]?.querySelector("img")).toBeNull();
    expect(buttons[1]?.getAttribute("aria-pressed")).toBe("true");
    expect((buttons[0] as StoryControl).disabled).toBe(true);
    buttons[0]?.dispatchEvent(new window.Event("click", { bubbles: true }));
    expect(choose).not.toHaveBeenCalled();
    control.dispose();
  });

  it("does not keep stale buttons or listeners", () => {
    const { window, choose, control } = fixture();
    control.update({ choices: ["First", "Second", "Third"], selected: [], disabled: false, sendsAtOnce: false });
    const first = control.element.querySelectorAll<HTMLElement>("[data-inline-choice]")[1]!;
    control.update({ choices: ["Replacement"], selected: [], disabled: false, sendsAtOnce: false });
    const current = control.element.querySelector<HTMLElement>("[data-inline-choice]");
    expect(control.element.querySelectorAll("[data-inline-choice]")).toHaveLength(1);

    first.dispatchEvent(new window.Event("click", { bubbles: true }));
    current?.dispatchEvent(new window.Event("click", { bubbles: true }));
    expect(choose).toHaveBeenLastCalledWith(0);
    choose.mockClear();
    control.dispose();
    expect(control.element.isConnected).toBe(false);
    current?.dispatchEvent(new window.Event("click", { bubbles: true }));
    expect(choose).not.toHaveBeenCalled();
  });
});
