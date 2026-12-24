import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { renderMechanicsTable } from "../../apps/web-next/src/character-mechanics-table";
import { normalizeCampaignTrackers } from "../../packages/domain/src/campaign-trackers.js";

const label = (field: Element | null | undefined) => field?.getAttribute("label");

describe("character mechanics table", () => {
  it.each([["stat", ["Name", "Value", "Note"]], ["tracker", ["Name", "Starting value", "When it changes"]]] as const)("labels %s controls and safely labels unnamed rows", (kind, labels) => {
    const { document } = parseHTML("<div></div>"); const host = document.querySelector("div")!;
    renderMechanicsTable(host, { kind, items: [{}], max: 2, onChange: vi.fn() });
    expect([...host.querySelectorAll("wa-input, wa-textarea")].map(label)).toEqual(labels.map((name) => `${name} for row 1`));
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
  it("writes a tracker the way a campaign reads it, and keeps a number a number", () => {
    const { document, window } = parseHTML("<div></div>"), [trackers, stats] = [document.createElement("div"), document.createElement("div")]; const change = vi.fn();
    const type = (host: Element, name: string, value: string) => { const field = host.querySelector<HTMLInputElement>(`[label="${name} for row 1"]`)!; field.value = value; field.dispatchEvent(new window.Event("input")); };
    renderMechanicsTable(trackers!, { kind: "tracker", items: [{ id: "debt", name: "Debt", value: "Unpaid", rules: "When she pays" }], max: 2, onChange: change });
    expect([...trackers!.querySelectorAll<HTMLInputElement>("wa-input, wa-textarea")].map((field) => field.value)).toEqual(["Debt", "Unpaid", "When she pays"]);
    type(trackers!, "Starting value", "Half paid");
    type(trackers!, "When it changes", "When the guild calls");
    const items = change.mock.lastCall![0];
    expect(items).toEqual([{ id: "debt", name: "Debt", value: "Half paid", rules: "When the guild calls" }]);
    expect(normalizeCampaignTrackers(items)).toEqual(items);

    renderMechanicsTable(stats!, { kind: "stat", items: [{ name: "Piloting", value: 5 }], max: 2, onChange: change });
    for (const [text, stored] of [["", ""], ["7", 7], ["high", "high"]] as const) {
      type(stats!, "Value", text);
      expect(change.mock.lastCall![0]).toEqual([{ name: "Piloting", value: stored }]);
    }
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
    button("Previous rows").click();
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
