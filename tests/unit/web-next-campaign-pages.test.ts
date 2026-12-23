import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CampaignSummary } from "../../apps/web-next/src/campaign-editor-api.js";
import { renderCampaignCosts } from "../../apps/web-next/src/campaigns/campaign-costs.js";
import { renderCampaignData } from "../../apps/web-next/src/campaigns/campaign-data.js";
import { campaignListMarkup, mountCampaignList, startableWorlds } from "../../apps/web-next/src/campaigns/campaign-list.js";
import { renderCampaignWorld } from "../../apps/web-next/src/campaigns/campaign-world.js";
import { installDialogs } from "../helpers/dialogs.js";

type Control = HTMLElement & { value: string | null; checked: boolean; disabled: boolean };
const campaign = { id: "campaign-1", title: "Glass Harbor", status: "active", activeTurnNumber: 4, worldId: "world-1", worldTitle: "Harbor", worldVersionId: "version-2", worldVersionNumber: 2, selectedCharacterName: "Iven" } as CampaignSummary;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

function page() {
  const { document, window } = parseHTML("<html><body><main></main></body></html>");
  installDialogs(document as unknown as Document);
  const main = document.querySelector<HTMLElement>("main")!, fetch = vi.fn(async (_url: string, _init?: RequestInit) => json({}));
  vi.stubGlobal("fetch", fetch);
  const context = { document: document as unknown as Document, campaign, message: vi.fn(), go: vi.fn() };
  const button = (label: string, root: ParentNode = document) => [...root.querySelectorAll<Control>("wa-button")].find((item) => item.textContent === label && !item.classList.contains("app-dialog__close"))!;
  const send = (element: Element, name: string) => element.dispatchEvent(new window.Event(name, { bubbles: true, cancelable: true }));
  const body = (call: number) => JSON.parse(String(fetch.mock.calls[call]![1]!.body)) as unknown;
  return { document, main, fetch, context, button, send, body, question: () => document.querySelector<HTMLElement>("dialog.confirm-action") };
}
afterEach(() => vi.unstubAllGlobals());

describe("campaign costs", () => {
  it("shows each kind of work in every reported currency", () => {
    const { document } = page();
    const costs = renderCampaignCosts(document as unknown as Document, { hasReportedCosts: true, totals: [
      { currency: "USD", amount: "12.5", byCategory: { story: "10", image: "2", memory: "0.5" }, historicalAndUnattributedOperations: "1.25" },
      { currency: "credits", amount: 3, byCategory: { story: 3 } }
    ] });
    const rows = [...costs.querySelectorAll("tr")].map((row) => [...row.children].map((cell) => cell.textContent!.replace(/[^\w., -]/gu, "").trim()));
    expect(rows).toEqual([["Work", "USD", "credits"], ["Story text", "10.00", "3.00 credits"], ["Illustrations", "2.00", "0.00 credits"], ["Chronicle search", "0.50", "0.00 credits"],
      ["Total", "12.50", "3.00 credits"], ["Of the total, not tied to a turn", "1.25", "0.00 credits"]]);
  });

  it("does not present missing prices as a cost of zero", () => {
    const costs = renderCampaignCosts(page().document as unknown as Document, { hasReportedCosts: false, totals: [] });
    expect(costs.querySelector("table")).toBeNull();
    expect(costs.textContent).toContain("No provider has reported a cost");
  });
});

describe("campaign data", () => {
  it("deletes only after the title was typed, and tells the server which campaign is meant", async () => {
    const view = page();
    view.main.append(renderCampaignData(view.context));
    view.button("Delete campaign").click();
    const confirm = view.button("Delete campaign", view.question()!), field = view.question()!.querySelector<Control>("[data-confirm-text]")!;
    expect(confirm.disabled).toBe(true);
    field.value = "Glass"; view.send(field, "input");
    expect(confirm.disabled).toBe(true);
    field.value = "Glass Harbor"; view.send(field, "input");
    confirm.click();
    await vi.waitFor(() => expect(view.context.go).toHaveBeenCalledWith("/app/campaigns"));
    expect([view.fetch.mock.calls[0]![0], view.fetch.mock.calls[0]![1]!.method, view.body(0)]).toEqual(["/api/v1/campaigns/campaign-1", "DELETE", { confirmation: "DELETE", expectedTitle: "Glass Harbor" }]);
  });

  it("sends nothing when the question is closed, and reports a refused delete", async () => {
    const view = page();
    view.main.append(renderCampaignData(view.context));
    view.button("Delete campaign").click();
    view.button("Cancel", view.question()!).click();
    await vi.waitFor(() => expect(view.question()).toBeNull());
    expect(view.fetch).not.toHaveBeenCalled();
    view.fetch.mockResolvedValueOnce(json({ message: "The title changed." }, 409));
    view.button("Delete campaign").click();
    const field = view.question()!.querySelector<Control>("[data-confirm-text]")!;
    field.value = "Glass Harbor"; view.send(field, "input");
    view.button("Delete campaign", view.question()!).click();
    await vi.waitFor(() => expect(view.context.message).toHaveBeenCalledWith("The title changed.", true));
    expect(view.button("Delete campaign").disabled).toBe(false);
  });

  it("archives after a question and restores without one", async () => {
    const view = page();
    view.main.append(renderCampaignData(view.context));
    const focus = vi.spyOn(view.button("Archive campaign"), "focus");
    view.button("Archive campaign").click();
    view.button("Archive campaign", view.question()!).click();
    await vi.waitFor(() => expect(view.button("Restore campaign")).toBeTruthy());
    // Once when the question closes, and again because the button could not be used during the request.
    await vi.waitFor(() => expect(focus).toHaveBeenCalledTimes(2));
    view.button("Restore campaign").click();
    await vi.waitFor(() => expect(view.context.message).toHaveBeenLastCalledWith("Campaign restored."));
    expect([view.body(0), view.body(1)]).toEqual([{ status: "archived" }, { status: "active" }]);
  });

  it("offers the archive and both readable forms", () => {
    const view = page();
    view.main.append(renderCampaignData(view.context));
    expect([...view.main.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["export", "readable-export?format=html", "readable-export?format=markdown"].map((path) => `/api/v1/campaigns/campaign-1/${path}`));
  });
});

describe("a campaign's world", () => {
  const versions = [1, 2, 3].map((versionNumber) => ({ id: `version-${versionNumber}`, versionNumber, releaseNotes: versionNumber === 3 ? "New harbor" : "" }));
  const targets = { worlds: [{ id: "forest", title: "Forest" }], versions: async () => [{ id: "forest-1", versionNumber: 1 }, { id: "forest-2", versionNumber: 2, releaseNotes: "A new path" }] };
  const checked = (extra: object = {}) => ({ allowed: true, findings: [], counts: { turns: 4, summaries: 0, assets: 1 }, expectedActiveTurnNumber: 4, expectedStateRevision: 7, sourceFingerprint: "f".repeat(64), ...extra });

  it("offers only newer versions and moves after a question", async () => {
    const view = page();
    view.main.append(renderCampaignWorld(view.context, versions, targets));
    const form = view.main.querySelector<HTMLFormElement>('[data-campaign-world="migrate"]')!;
    expect([...form.querySelectorAll("wa-option")].map((option) => option.textContent)).toEqual(["Version 3 · New harbor"]);
    view.send(form, "submit");
    view.button("Move campaign", view.question()!).click();
    await vi.waitFor(() => expect(view.context.go).toHaveBeenCalledWith("/app/campaigns/campaign-1/world-transfer"));
    expect([view.fetch.mock.calls[0]![0], view.body(0)]).toEqual(["/api/v1/campaigns/campaign-1/migrate-world", { worldVersionId: "version-3", note: "" }]);
  });

  it("has nothing to move to with the latest version, and says so without another world", () => {
    const view = page();
    view.main.append(renderCampaignWorld(view.context, versions.slice(0, 2), { ...targets, worlds: [] }));
    expect(view.main.querySelector('[data-campaign-world="migrate"]')).toBeNull();
    expect(view.main.textContent).toContain("There is no other published world to continue in.");
  });

  async function transfer(view: ReturnType<typeof page>, from = targets) {
    view.main.append(renderCampaignWorld(view.context, versions, from));
    const form = view.main.querySelector<HTMLFormElement>('[data-campaign-world="transfer"]')!, target = form.querySelector<Control>("wa-select")!;
    const version = form.querySelectorAll<Control>("wa-select")[1]!, check = view.button("Check the other world", form);
    target.value = "forest"; view.send(target, "change");
    await vi.waitFor(() => expect(check.disabled).toBe(false));
    return { form, target, version, accept: form.querySelector<Control>("wa-checkbox")!, commit: view.button("Create the copy", form), check };
  }

  it("needs a check and, with warnings, a confirmation before it makes the copy", async () => {
    const view = page(), { form, version, accept, commit, check } = await transfer(view);
    expect([...version.querySelectorAll("wa-option")].map((option) => option.textContent)).toEqual(["Version 2 · A new path", "Version 1"]);
    expect(version.value).toBe("forest-2");
    version.value = "forest-1"; view.send(version, "change");
    view.fetch.mockResolvedValueOnce(json(checked({ findings: [{ code: "x", severity: "warning", scope: "character", message: "Iven is not in that world." }] })));
    expect(commit.disabled).toBe(true);
    check.click();
    await vi.waitFor(() => expect(form.textContent).toContain("Iven is not in that world."));
    expect(form.textContent).toContain("Ready to copy 4 accepted turns, 1 image.");
    expect([accept.hidden, commit.disabled]).toEqual([false, true]);
    accept.checked = true; view.send(accept, "change");
    expect(commit.disabled).toBe(false);
    view.fetch.mockResolvedValueOnce(json({ targetCampaignId: "campaign-2" }));
    view.send(form, "submit");
    await vi.waitFor(() => expect(view.context.go).toHaveBeenCalledWith("/app/campaigns/campaign-2/overview"));
    expect(view.body(1)).toMatchObject({ targetWorldVersionId: "forest-1", title: "Glass Harbor — transferred", characterStrategy: "preserve_source", expectedActiveTurnNumber: 4, expectedStateRevision: 7, sourceFingerprint: "f".repeat(64) });
  });

  it("does not copy what the server refuses, and checks again after the campaign changed", async () => {
    const view = page(), { form, version, commit, check } = await transfer(view);
    view.fetch.mockResolvedValueOnce(json(checked({ allowed: false, findings: [{ code: "x", severity: "blocking", scope: "jobs", message: "Wait for the story job." }] })));
    check.click();
    await vi.waitFor(() => expect(form.textContent).toContain("Wait for the story job."));
    expect(commit.disabled).toBe(true);
    // Another choice makes the answer invalid.
    view.send(version, "change");
    expect(form.textContent).not.toContain("Wait for the story job.");
    view.fetch.mockResolvedValueOnce(json(checked()));
    check.click();
    await vi.waitFor(() => expect(commit.disabled).toBe(false));
    view.fetch.mockResolvedValueOnce(json({ message: "The campaign changed." }, 409));
    view.send(form, "submit");
    await vi.waitFor(() => expect(form.textContent).toContain("The campaign changed. Check the other world again."));
    expect(commit.disabled).toBe(true);
  });

  it("does not check anything while the versions of the world are still loading", async () => {
    const view = page();
    view.main.append(renderCampaignWorld(view.context, versions, { ...targets, versions: () => new Promise(() => undefined) }));
    const form = view.main.querySelector<HTMLFormElement>('[data-campaign-world="transfer"]')!, target = form.querySelector<Control>("wa-select")!;
    target.value = "forest"; view.send(target, "change");
    // Enter in the title sends the form although the button cannot be used yet.
    view.send(form, "submit");
    await Promise.resolve();
    expect(view.fetch).not.toHaveBeenCalled();
    expect(form.textContent).not.toContain("Checking…");
    expect(view.button("Check the other world", form).disabled).toBe(true);
  });

  it("lets the world be chosen again when its versions cannot be loaded", async () => {
    const view = page(), { form, target, version, check } = await transfer(view, { ...targets, versions: async () => { throw new Error("Connection lost."); } });
    expect([target.value, version.hidden]).toEqual([null, true]);
    check.click();
    expect(form.textContent).toContain("The versions of this world could not be loaded. Connection lost.");
    expect(view.fetch).not.toHaveBeenCalled();
  });

  it("repeats a request without an answer with the same key, so that only one copy is made", async () => {
    const view = page(), { form, commit, check } = await transfer(view);
    view.fetch.mockResolvedValueOnce(json(checked()));
    check.click();
    await vi.waitFor(() => expect(commit.disabled).toBe(false));
    view.fetch.mockRejectedValueOnce(new Error("Connection lost."));
    view.send(form, "submit");
    await vi.waitFor(() => expect(form.textContent).toContain("Connection lost."));
    view.send(form, "submit");
    await vi.waitFor(() => expect(view.fetch).toHaveBeenCalledTimes(3));
    const key = (call: number) => (view.body(call) as { idempotencyKey: string }).idempotencyKey;
    expect(key(2)).toBe(key(1));
  });
});

describe("campaign list", () => {
  const world = (id: string, status: "draft" | "active" | "archived", latestVersionNumber: number | null) => ({ id, title: id, status, latestVersionId: latestVersionNumber ? `${id}-v` : null, latestVersionNumber });

  it("starts a campaign only from published worlds that are in use", () => {
    expect(startableWorlds([world("a", "active", 2), world("b", "archived", 1), world("c", "draft", null)])).toEqual([{ worldId: "a", worldTitle: "a", worldVersionId: "a-v", versionNumber: 2 }]);
  });

  async function list(worlds: object[], campaigns: CampaignSummary[] = [campaign, { ...campaign, id: "campaign-2", title: "<b>Moss</b>", worldTitle: "Forest", activeTurnNumber: 1 }]) {
    const view = page(), create = vi.fn();
    view.main.innerHTML = campaignListMarkup;
    await mountCampaignList(view.main, new AbortController().signal, async () => campaigns, { worlds: async () => worlds as never, create });
    return { ...view, create, links: () => [...view.main.querySelectorAll("#campaign-index a")].map((link) => link.textContent) };
  }

  it("finds a campaign by title, world or character and shows titles as text", async () => {
    const view = await list([]), search = view.main.querySelector<Control>("#campaign-search")!;
    expect(view.links()).toEqual(["Glass HarborHarbor v2 · Iven4 turns · active", "<b>Moss</b>Forest v2 · Iven1 turn · active"]);
    search.value = "forest"; view.send(search, "input");
    expect(view.links()).toHaveLength(1);
    search.value = "nothing"; view.send(search, "input");
    expect(view.main.querySelector("#campaign-index")!.textContent).toBe("No campaigns match this search.");
  });

  it("shows the campaigns in play first and finds archived ones through the filter", async () => {
    const second = { ...campaign, id: "campaign-2", title: "Ash Road", updatedAt: "2026-02-02T00:00:00Z" }, old = { ...campaign, id: "campaign-3", title: "Old Harbor", status: "archived" as const };
    const view = await list([], [{ ...campaign, updatedAt: "2026-01-01T00:00:00Z" }, second, old]);
    const titles = () => [...view.main.querySelectorAll("#campaign-index h2")].map((title) => title.textContent);
    const choose = (label: string, value: string) => { const select = view.main.querySelector<Control>(`wa-select[label="${label}"]`)!; select.value = value; view.send(select, "change"); };
    expect(titles()).toEqual(["Ash Road", "Glass Harbor"]);
    choose("Sort by", "title");
    choose("Show", "all");
    expect(titles()).toEqual(["Ash Road", "Glass Harbor", "Old Harbor"]);
    choose("Show", "archived");
    expect(titles()).toEqual(["Old Harbor"]);
  });

  it("opens the dialog with the startable worlds, and explains a library without one", async () => {
    const view = await list([world("a", "active", 2)]);
    view.button("New campaign").click();
    await vi.waitFor(() => expect(view.create).toHaveBeenCalledOnce());
    expect(view.create.mock.calls[0]![1]).toHaveLength(1);
    const empty = await list([world("c", "draft", null)], []);
    empty.button("New campaign").click();
    await vi.waitFor(() => expect(empty.main.querySelector("#campaign-list-message a")!.getAttribute("href")).toBe("/app/worlds"));
    expect(empty.create).not.toHaveBeenCalled();
    expect(empty.main.textContent).toContain("There are no campaigns yet.");
  });
});
