import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { mountTurnLength, parseTurnLength } from "../../apps/web-next/src/story/ui/turn-length.js";

function fixture() {
  const { document, window } = parseHTML("<body></body>");
  const onChange = vi.fn();
  const control = mountTurnLength(document, onChange);
  document.body.append(control.element);
  control.update({ campaignDefault: "standard", override: null, disabled: false });
  return { document, window, onChange, control };
}

function setValue(element: HTMLElement, value: string, Event: typeof globalThis.Event) {
  (element as unknown as { value: string }).value = value;
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("Story turn-length control", () => {
  it("accepts only the existing length profiles", () => {
    expect(parseTurnLength("")).toBeNull();
    expect(parseTurnLength("brief")).toBe("brief");
    expect(parseTurnLength("standard")).toBe("standard");
    expect(parseTurnLength("long")).toBe("long");
    expect(parseTurnLength("extended")).toBe("extended");
    expect(parseTurnLength("1 turn")).toBeUndefined();
    expect(parseTurnLength({ value: "brief" })).toBeUndefined();
  });

  it("labels the campaign default and emits validated inline selections, including its null reset", () => {
    const { document, window, onChange, control } = fixture();
    const select = document.querySelector<HTMLElement>("[data-turn-length-select]");
    if (!select) throw new Error("Turn length selector is missing.");

    expect([...select.querySelectorAll("wa-option")].map((option) => [option.getAttribute("value"), option.textContent]))
      .toEqual([["", "Campaign default — Standard"], ["brief", "Brief"], ["standard", "Standard"], ["long", "Long"], ["extended", "Extended"]]);

    setValue(select, "extended", window.Event);
    setValue(select, "", window.Event);
    setValue(select, "invalid", window.Event);

    expect(onChange).toHaveBeenNthCalledWith(1, "extended");
    expect(onChange).toHaveBeenNthCalledWith(2, null);
    expect(onChange).toHaveBeenCalledTimes(2);
    control.dispose();
  });

  it("says that a chosen length is for the next turn only", () => {
    const { control } = fixture();
    expect(control.element.getAttribute("hint") ?? "").toBe("");
    control.update({ campaignDefault: "standard", override: "long", disabled: false });
    expect(control.element.getAttribute("hint")).toBe("For the next turn only");
    control.dispose();
  });

  it("keeps its options when only the campaign's default changes", () => {
    const { document, control } = fixture();
    const options = [...document.querySelectorAll("wa-option")];
    control.update({ campaignDefault: "long", override: null, disabled: false });
    expect([...document.querySelectorAll("wa-option")]).toEqual(options);
    expect(options[0]?.textContent).toBe("Campaign default — Long");
    control.dispose();
  });

  it("honors disabled state and parent-controlled resets after attachment", () => {
    const { document, window, onChange, control } = fixture();
    const select = document.querySelector<HTMLElement>("[data-turn-length-select]");
    if (!select) throw new Error("Turn length selector is missing.");

    control.update({ campaignDefault: "long", override: "brief", disabled: false });
    expect((select as unknown as { value: string }).value).toBe("brief");
    control.update({ campaignDefault: "long", override: null, disabled: false });
    expect((select as unknown as { value: string }).value).toBe("");

    control.update({ campaignDefault: "long", override: null, disabled: true });
    setValue(select, "extended", window.Event);
    expect(onChange).not.toHaveBeenCalled();
    expect((select as unknown as { disabled: boolean }).disabled).toBe(true);
    control.dispose();
  });
});
