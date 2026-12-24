import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { renderMechanicsTable } from "../../apps/web-next/src/character-mechanics-table";

const label = (field: Element | null | undefined) => field?.getAttribute("label");

describe("character mechanics table", () => {
  it.each([["stat", ["Name", "Value", "Note"]], ["trigger", ["Name", "Condition", "Effect"]]] as const)("labels %s controls and safely labels unnamed rows", (kind, labels) => {
    const { document } = parseHTML("<div></div>"); const host = document.querySelector("div")!;
    renderMechanicsTable(host, { kind, items: [{}], max: 2, onChange: vi.fn() });
    expect([...host.querySelectorAll("wa-input")].map(label)).toEqual(labels.map((name) => `${name} for row 1`));
    expect(host.querySelector(`wa-button[aria-label="Remove Unnamed ${kind === "stat" ? "statistic" : "tracker"}"]`)).not.toBeNull();
  });
  it("merges edits, restores exact positions, replaces undo, and enforces the limit", () => {
    const { document, window } = parseHTML("<div></div>"); const host = document.querySelector("div")!; const change = vi.fn();
    renderMechanicsTable(host, { kind: "stat", items: [{ skill: "A", extra: { x: 1 } }, { name: "B" }], max: 2, onChange: change });
    expect([...host.querySelectorAll<HTMLButtonElement>("wa-button")].find(b => b.textContent === "Add statistic")?.disabled).toBe(true);
    const field = host.querySelector<HTMLInputElement>('wa-input[label="Name for row 1"]')!; field.value = "Changed"; field.dispatchEvent(new window.Event("input"));
    expect(change.mock.lastCall?.[0]).toEqual([{ skill: "Changed", extra: { x: 1 } }, { name: "B" }]);
    (host.querySelector('wa-button[aria-label="Remove Changed"]') as HTMLButtonElement).click();
    (host.querySelector('wa-button[aria-label="Remove B"]') as HTMLButtonElement).click();
    ([...host.querySelectorAll<HTMLButtonElement>("wa-button")].find(b => b.textContent === "Undo remove") as HTMLButtonElement).click();
    expect(change.mock.lastCall?.[0]).toEqual([{ name: "B" }]);
  });
  it("restores the exact removed row at its index", () => {
    const { document } = parseHTML("<div></div>"); const host = document.querySelector("div")!; const change = vi.fn(); const row = { name: "A", extra: [1] };
    renderMechanicsTable(host, { kind: "stat", items: [row, { name: "B" }], max: 3, onChange: change });
    (host.querySelector('wa-button[aria-label="Remove A"]') as HTMLButtonElement).click();
    ([...host.querySelectorAll<HTMLButtonElement>("wa-button")].find(b => b.textContent === "Undo remove") as HTMLButtonElement).click();
    expect(change.mock.lastCall?.[0]).toEqual([row, { name: "B" }]);
  });
  it("restores focus and announces the visible range after actions and pagination", () => {
    const { document, window } = parseHTML("<div></div>"); const host = document.querySelector("div")!;
    window.HTMLElement.prototype.focus = function () { Object.defineProperty(document, "activeElement", { configurable: true, value: this }); };
    renderMechanicsTable(host, { kind: "stat", items: Array.from({ length: 51 }, (_, i) => ({ name: `Stat ${i + 1}` })), max: 53, onChange: vi.fn() });
    const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("wa-button")].find(b => b.textContent === label)!;
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Rows 1–50 of 51");
    button("Next rows").click();
    expect(label(document.activeElement)).toBe("Name for row 51");
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Rows 51–51 of 51");
    button("Previous rows").click();
    expect(label(document.activeElement)).toBe("Name for row 1");
    button("Add statistic").click();
    expect(label(document.activeElement)).toBe("Name for row 52");
    (host.querySelector('wa-button[aria-label="Remove Unnamed statistic"]') as HTMLButtonElement).click();
    expect(document.activeElement?.textContent).toBe("Undo remove");
    button("Undo remove").click();
    expect(label(document.activeElement)).toBe("Name for row 52");
  });
  it("focuses an enabled row control when undo is disabled for an over-limit collection", () => {
    const { document, window } = parseHTML("<div></div>"); const host = document.querySelector("div")!;
    window.HTMLElement.prototype.focus = function () { Object.defineProperty(document, "activeElement", { configurable: true, value: this }); };
    renderMechanicsTable(host, { kind: "stat", items: [{ name: "A" }, { name: "B" }, { name: "C" }], max: 2, onChange: vi.fn() });
    (host.querySelector('wa-button[aria-label="Remove A"]') as HTMLButtonElement).click();
    expect(host.querySelector<HTMLButtonElement>('[data-undo-remove]')?.disabled).toBe(true);
    expect(label(document.activeElement)).toBe("Name for row 1");
  });
});
