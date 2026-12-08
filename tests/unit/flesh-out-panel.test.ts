import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import type { FleshOutProposal } from "../../packages/contracts/src/index.js";
import { createFleshOutPanel, type FleshOutJobProposals } from "../../apps/web/src/character-editor/flesh-out-panel.js";

const span = { evidenceId: "e", characterId: "c", turnId: "t", turnNumber: 3, narrationRevision: 0, sourceHash: "h", paragraphId: "p1", start: 0, end: 5, quote: "Mara rows the ferry." };
const story: FleshOutProposal = { path: "story.role", value: "Ferryman", tag: "story", evidence: [span] };
const suggested: FleshOutProposal = { path: "story.personality", value: "Patient", tag: "suggested", evidence: [] };
function setup(proposals: FleshOutProposal[] = [story, suggested], overrides: Record<string, unknown> = {}) {
  const { document, window } = parseHTML("<html><body></body></html>"), values: Record<string, string> = {};
  const save = vi.fn(async (): Promise<string | null> => null), dismiss = vi.fn(async (): Promise<string | null> => null), suggest = vi.fn(async (_direction: string) => proposals), openTurn = vi.fn(), run: { job: FleshOutJobProposals | null } = { job: null };
  const panel = createFleshOutPanel(document as never, { value: path => values[path] ?? "", label: path => path, limit: () => ({ maxLength: 2000 }), locked: () => false, lockedNote: "Locked", suggest, save, dismiss, openTurn, job: () => run.job,
    explain: error => (error as Error).message, ...overrides });
  document.body.append(panel.action as never, panel.region as never);
  const find = (text: string) => [...panel.region.querySelectorAll("button")].find(item => item.textContent === text);
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const click = async (text: string) => { find(text)!.click(); await tick(); };
  const row = (path: string) => panel.region.querySelector<HTMLElement>(`[data-path="${path}"]`)!;
  const check = (path: string) => row(path).querySelector<HTMLInputElement>("input[type=checkbox]")!;
  const input = (path: string) => row(path).querySelector<HTMLTextAreaElement>("textarea, input:not([type=checkbox])")!;
  const change = (target: HTMLElement, name: string) => target.dispatchEvent(new window.Event(name));
  return { panel, run, values, save, dismiss, suggest, openTurn, find, click, tick, row, check, input, change, text: () => panel.region.textContent };
}

describe("the Flesh out panel", () => {
  it("ticks story values and not suggested ones, and shows the quote", async () => {
    const view = setup(); view.panel.action.click(); await view.click("Suggest details");
    expect([view.check("story.role").checked, view.check("story.personality").checked]).toEqual([true, false]);
    expect(view.row("story.role").textContent).toContain("From the story"); expect(view.row("story.role").querySelector("blockquote")!.textContent).toBe(span.quote);
    expect(view.row("story.personality").textContent).toContain("Suggested"); expect(view.row("story.personality").querySelector("blockquote")).toBeNull();
    await view.click("Turn 3"); expect(view.openTurn).toHaveBeenCalledWith(3);
  });
  it("saves the ticked values together, with the evidence of an unchanged story value", async () => {
    const view = setup(); view.panel.show(); await view.click("Suggest details");
    view.check("story.personality").checked = true; view.change(view.check("story.personality"), "change"); await view.click("Save selected");
    expect(view.save).toHaveBeenCalledWith([{ path: "story.role", value: "Ferryman", fence: { path: "story.role", value: "Ferryman", evidence: [span] } }, { path: "story.personality", value: "Patient", fence: null }], null);
    expect(view.panel.region.hidden).toBe(true); expect(view.panel.dirty()).toBe(false);
  });
  it("sends a story value the player changed as the player's own text", async () => {
    const view = setup(); view.panel.show(); await view.click("Suggest details");
    view.input("story.role").value = "Smuggler"; view.change(view.input("story.role"), "input"); await view.click("Save selected");
    expect(view.save).toHaveBeenCalledWith([{ path: "story.role", value: "Smuggler", fence: null }], null);
  });
  it("keeps the choices and shows why when a save is refused", async () => {
    const view = setup(undefined, { save: async () => "This character changed." }); view.panel.show(); await view.click("Suggest details"); await view.click("Save selected");
    expect(view.text()).toContain("This character changed."); expect(view.check("story.role").checked).toBe(true);
  });
  it("cannot tick a field that has been filled in", async () => {
    const view = setup(); view.panel.show(); await view.click("Suggest details");
    view.values["story.role"] = "Captain"; view.panel.refresh();
    expect(view.row("story.role").textContent).toContain("You have filled this in."); expect(view.check("story.role").disabled).toBe(true); expect(view.find("Save selected")!.disabled).toBe(true);
  });
  it("shows markup in a value and a quote as text", async () => {
    const markup = '<img src=x onerror="alert(1)">';
    const view = setup([{ ...story, value: markup, evidence: [{ ...span, quote: markup }] }]); view.panel.show(); await view.click("Suggest details");
    expect(view.panel.region.querySelector("img")).toBeNull(); expect(view.input("story.role").value).toBe(markup); expect(view.row("story.role").querySelector("blockquote")!.textContent).toBe(markup);
  });
  it("asks before it closes with edits, and closes at once without", async () => {
    const view = setup(); view.panel.show(); await view.click("Suggest details"); await view.click("Close"); expect(view.panel.region.hidden).toBe(true);
    view.panel.show(); view.check("story.role").checked = false; view.change(view.check("story.role"), "change");
    await view.click("Close"); expect(view.text()).toContain("Discard your choices in Flesh out?"); expect(view.panel.region.hidden).toBe(false);
    await view.click("Keep editing"); expect(view.check("story.role").checked).toBe(false); expect(view.panel.dirty()).toBe(true);
    await view.click("Close"); await view.click("Discard"); expect(view.panel.region.hidden).toBe(true); expect(view.panel.dirty()).toBe(false);
  });
  it("offers a retry after a failure and says when there is nothing to suggest", async () => {
    const view = setup([]); view.suggest.mockRejectedValueOnce(new Error("Suggestions are unavailable.")); view.panel.show();
    await view.click("Suggest details"); expect(view.text()).toContain("Suggestions are unavailable."); await view.click("Try again"); expect(view.text()).toContain("There is nothing to suggest.");
  });
  it("reviews the suggestions of an automatic run without a new call", async () => {
    const view = setup(); view.run.job = { jobId: "job", proposals: [story] }; view.panel.refresh(); expect(view.panel.action.textContent).toBe("Review suggestions"); view.panel.action.click();
    expect(view.find("Suggest details")).toBeUndefined(); await view.click("Save selected"); expect(view.save).toHaveBeenCalledWith(expect.anything(), "job"); expect(view.suggest).not.toHaveBeenCalled();
    view.run.job = { jobId: "second", proposals: [story] }; view.panel.show(); view.run.job = null; await view.click("Dismiss suggestions"); expect(view.dismiss).toHaveBeenCalledWith("second"); expect(view.text()).toContain("The suggestions were dismissed."); expect(view.panel.action.textContent).toBe("Flesh out"); expect(view.find("Suggest details")).toBeDefined();
  });
});
