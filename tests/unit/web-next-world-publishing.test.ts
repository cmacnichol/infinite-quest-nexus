import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { fieldError, type FieldControl } from "../../apps/web-next/src/ui/controls.js";
import { WorldEditorApiError } from "../../apps/web-next/src/world-editor-api.js";
import type { PublishedWorldSummary, WorldAggregate } from "../../apps/web-next/src/world-editor-model.js";
import { worldApi, type CoverJob, type WorldApi } from "../../apps/web-next/src/worlds/world-api.js";
import { mountWorldCover } from "../../apps/web-next/src/worlds/world-cover.js";
import { dependencyText, mountWorldPublishing, type WorldPublishingView } from "../../apps/web-next/src/worlds/world-publishing.js";
import { installDialogs } from "../helpers/dialogs.js";

const version = (versionNumber: number, extra: Partial<PublishedWorldSummary> = {}): PublishedWorldSummary => ({
  id: `v${versionNumber}`, versionNumber, sourceHash: null, releaseNotes: versionNumber === 2 ? "Adds the harbor" : "", createdFromRevision: 1,
  publishedAt: "2026-08-12T12:00:00.000Z", createdAt: "2026-08-12T12:00:00.000Z", deletable: true, deletionBlockers: null, detachments: null, ...extra
}) as PublishedWorldSummary;
const world = (extra: Partial<WorldAggregate> = {}): WorldAggregate => ({
  id: "world", title: "Glass Observatory", status: "active", imageUrl: "", versions: [version(1), version(2)], campaigns: [], draftRevision: 4, ...extra
}) as WorldAggregate;

function page() {
  const { document, window } = parseHTML("<html><body></body></html>");
  const browser = { navigator: {} as { clipboard?: { writeText(text: string): Promise<void> } } };
  Object.defineProperty(document, "defaultView", { configurable: true, value: new Proxy(window, {
    get: (target, name) => name === "navigator" ? browser.navigator : name === "location" ? { origin: "http://quest.test" } : Reflect.get(target, name, target) as unknown
  }) });
  window.HTMLElement.prototype.focus = function focus() { Object.defineProperty(document, "activeElement", { configurable: true, value: this }); };
  installDialogs(document as unknown as Document);
  return { document: document as unknown as Document, window, browser };
}

function publishing(view: Partial<WorldPublishingView> = {}, api: Partial<WorldApi> = {}) {
  const { document, window, browser } = page();
  const ports = {
    api: { ...worldApi, shares: vi.fn().mockResolvedValue([]), ...api }, createCampaign: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined), say: vi.fn(), go: vi.fn(), deleted: vi.fn()
  };
  const section = mountWorldPublishing(document, ports);
  document.body.append(section.element);
  const show = (next: Partial<WorldPublishingView> = {}) => section.update({ world: world(), revision: 4, saved: true, blockers: [], ...view, ...next });
  show();
  const button = (label: string, root: ParentNode = document) => {
    const found = [...root.querySelectorAll<HTMLElement & { disabled: boolean }>("wa-button")].filter((item) => item.textContent === label && item.closest("dialog")?.hasAttribute("open") !== false);
    expect(found, label).not.toHaveLength(0);
    return found[0]!;
  };
  const row = (number: number) => document.querySelector<HTMLElement>(`[data-world-version="${number}"]`)!;
  const pick = (number: number, value: string) => row(number).querySelector("wa-dropdown")!.dispatchEvent(new window.CustomEvent("wa-select", { detail: { item: { value } } }) as never);
  const confirm = (label: string, typed?: string) => {
    const dialog = document.querySelector<HTMLElement>("dialog[open]")!, field = dialog.querySelector<FieldControl>("wa-input");
    if (typed !== undefined) { field!.value = typed; field!.dispatchEvent(new window.Event("input", { bubbles: true }) as never); }
    button(label, dialog).click();
  };
  return { document, window, browser, ports, show, button, row, pick, confirm };
}

describe("publishing a world", () => {
  it("publishes the saved revision with the notes, once", async () => {
    const publish = vi.fn().mockResolvedValue({ versionNumber: 3 }), { document, ports, button } = publishing({}, { publish });
    const notes = document.querySelector<FieldControl>("[data-publish-notes]")!;
    notes.value = "  Adds the lamps ";
    button("Publish a new version").click();
    button("Publish a new version").click();
    await vi.waitFor(() => expect(ports.refresh).toHaveBeenCalledWith("Version 3 is published. Campaigns stay on the version they use until you move them."));
    expect(publish).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledWith("world", 4, "Adds the lamps");
    expect(notes.value).toBe("");
  });

  it("says why nothing can be published", () => {
    const { document, show, button } = publishing();
    const note = () => document.querySelector(".world-publish-note")!.textContent;
    expect([button("Publish a new version").disabled, note()]).toEqual([false, ""]);
    show({ saved: false, blockers: ["Add a character to Can start as before publishing"] });
    expect([button("Publish a new version").disabled, note()]).toEqual([true, "Add a character to Can start as before publishing. Save the draft first. Only the saved draft is published."]);
    show({ revision: null });
    expect(note()).toBe("This world has no draft to publish.");
    show({ world: world({ status: "archived" }) });
    expect(note()).toBe("Restore the world to publish it.");
  });

  it("explains a draft that has not changed, and shows any other refusal as it is", async () => {
    const publish = vi.fn()
      .mockRejectedValueOnce(new WorldEditorApiError("request_failed", "The world or campaign operation could not be completed.", 409, { code: "invalid_transition" }))
      .mockRejectedValueOnce(new WorldEditorApiError("conflict", "The world draft changed. Reload it before saving.", 409, { code: "draft_revision_changed" }));
    const { document, ports, button } = publishing({}, { publish }), notes = document.querySelector<FieldControl>("[data-publish-notes]")!;
    notes.value = "Kept";
    button("Publish a new version").click();
    await vi.waitFor(() => expect(ports.say).toHaveBeenLastCalledWith("Nothing was published. A new version needs a change to the draft since the last one."));
    button("Publish a new version").click();
    await vi.waitFor(() => expect(ports.say).toHaveBeenLastCalledWith("The world draft changed. Reload it before saving."));
    expect(notes.value).toBe("Kept");
    expect(ports.refresh).not.toHaveBeenCalled();
  });
});

describe("published versions", () => {
  it("lists the newest first, with who uses a version and why it cannot be deleted", () => {
    const blocked = version(1, { deletable: false, deletionBlockers: { currentCampaigns: 2, campaignMigrations: 0, campaignTransfers: 0, chronicleMemories: 0, modelChains: 1 } });
    const { document, row } = publishing({ world: world({ versions: [blocked, version(2)], campaigns: [{ worldVersionId: "v1" }, { worldVersionId: "v1" }] as never }) });
    expect([...document.querySelectorAll("[data-world-version] h4")].map((heading) => heading.textContent)).toEqual(["Version 2 Latest", "Version 1"]);
    expect(row(2).textContent).toContain("Adds the harbor");
    expect(row(1).textContent).toContain("· 2 campaigns");
    expect(row(1).textContent).toContain("Cannot be deleted: in use by 2 campaigns, 1 model conversation.");
    expect(row(1).querySelector('wa-dropdown-item[value="delete"]')!.hasAttribute("disabled")).toBe(true);
    expect(row(2).querySelector('wa-dropdown-item[value="delete"]')!.hasAttribute("disabled")).toBe(false);
    expect(dependencyText({ drafts: 1, forks: 0, imports: 3 })).toBe("1 draft, 3 import records");
  });

  it("starts a campaign from exactly the chosen version, but not in an archived world", () => {
    const { ports, row, button, show } = publishing();
    button("New campaign", row(1)).click();
    expect(ports.createCampaign.mock.calls[0]![1]).toEqual([{ worldId: "world", worldTitle: "Glass Observatory", worldVersionId: "v1", versionNumber: 1 }]);
    show({ world: world({ status: "archived" }) });
    expect(row(1).textContent).not.toContain("New campaign");
  });

  it("copies a version into a new world and opens it", async () => {
    const fork = vi.fn().mockRejectedValueOnce(new Error("Offline.")).mockResolvedValue({ worldId: "copy" }), { document, ports, pick, button } = publishing({}, { fork });
    pick(1, "copy");
    const title = document.querySelector<FieldControl>("dialog[open] wa-input")!;
    expect(title.value).toBe("Glass Observatory — copy");
    title.value = " ";
    button("Make a copy").click();
    expect(fieldError(title)).toBe("Give the copy a title.");
    title.value = "Second Observatory";
    button("Make a copy").click();
    await vi.waitFor(() => expect(document.querySelector("dialog[open] [role=status]")!.textContent).toBe("Offline."));
    button("Make a copy").click();
    await vi.waitFor(() => expect(ports.go).toHaveBeenCalledWith("/app/worlds/copy"));
    expect(fork).toHaveBeenLastCalledWith("world", "Second Observatory", "v1");
  });

  it("deletes a version only after its name is typed and says what lost its reference", async () => {
    const removeVersion = vi.fn().mockResolvedValue({}), detachments = { drafts: 1, forks: 2, imports: 0 };
    const { document, ports, pick, confirm } = publishing({ world: world({ versions: [version(1), version(2, { detachments })] }) }, { removeVersion });
    pick(2, "delete");
    expect(document.querySelector("dialog[open]")!.textContent).toContain("no longer refer to it: 1 draft, 2 copies of this world.");
    confirm("Delete version");
    expect(removeVersion).not.toHaveBeenCalled();
    confirm("Delete version", "Version 2");
    await vi.waitFor(() => expect(ports.refresh).toHaveBeenCalledWith("Version 2 is deleted."));
    expect(removeVersion).toHaveBeenCalledWith("world", "v2", 2);
  });

  it("names what keeps a version when the server refuses to delete it", async () => {
    const removeVersion = vi.fn().mockRejectedValue(new WorldEditorApiError("conflict", "The resource cannot be deleted while dependent records remain.", 409, { code: "deletion_blocked", blockers: ["current_campaigns:1", "cast_seed_evidence:2"] }));
    const { ports, pick, confirm } = publishing({}, { removeVersion });
    pick(1, "delete");
    confirm("Delete version", "Version 1");
    await vi.waitFor(() => expect(ports.say).toHaveBeenCalledWith("Version 1 is in use by 1 campaign, 2 records of starting casts and cannot be deleted."));
  });

  it("exports a version as a download", () => {
    const { document, pick } = publishing(), clicked: string[] = [];
    document.addEventListener("click", (event) => { const link = event.target as HTMLAnchorElement; clicked.push(`${link.getAttribute("href")} ${link.hasAttribute("download")}`); });
    pick(2, "export");
    expect(clicked).toEqual(["/api/v1/worlds/world/export?worldVersionId=v2 true"]);
    expect(document.querySelector("a[download]")).toBeNull();
  });
});

describe("share links", () => {
  const share = { id: "s1", worldVersionId: "v2", expiresAt: "2099-01-01T00:00:00.000Z", revokedAt: null, redeemedCount: 1 };

  it("shows a new link once, offers to copy it and lists what is active", async () => {
    const shares = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([share, { ...share, id: "old", expiresAt: "2020-01-01T00:00:00.000Z" }, { ...share, id: "gone", revokedAt: "2026-01-01T00:00:00.000Z" }]);
    const { document, browser, ports, pick, button } = publishing({}, { shares, share: vi.fn().mockResolvedValue({ id: "s1", token: "secret", expiresAt: share.expiresAt }), revokeShare: vi.fn().mockResolvedValue(null) });
    await vi.waitFor(() => expect(document.querySelector(".world-share-list")!.textContent).toBe("There are no active share links."));
    expect(document.querySelector<HTMLElement>(".world-share-new")!.hidden).toBe(true);
    pick(2, "share");
    await vi.waitFor(() => expect(document.querySelector(".world-share-list")!.textContent).toContain("opened 1 time"));
    expect(document.querySelectorAll(".world-share-list li")).toHaveLength(1);
    const link = document.querySelector<FieldControl>(".world-share-new wa-input")!;
    expect(link.value).toBe("http://quest.test/api/v1/world-shares/secret");

    const writeText = vi.fn().mockResolvedValue(undefined);
    button("Copy link").click();
    await vi.waitFor(() => expect(ports.say).toHaveBeenLastCalledWith("The link could not be copied. Copy it from the field."));
    expect(document.activeElement).toBe(link);
    browser.navigator.clipboard = { writeText };
    button("Copy link").click();
    await vi.waitFor(() => expect(ports.say).toHaveBeenLastCalledWith("Share link copied."));
    expect(writeText).toHaveBeenCalledWith(link.value);

    // Only the end of its own link takes the address away.
    shares.mockResolvedValue([share, { ...share, id: "s2" }]);
    pick(2, "share");
    await vi.waitFor(() => expect(document.querySelectorAll(".world-share-list li")).toHaveLength(2));
    shares.mockResolvedValue([share]);
    button("Revoke", document.querySelectorAll(".world-share-list li")[1]!).click();
    await vi.waitFor(() => expect(ports.say).toHaveBeenLastCalledWith("Share link revoked."));
    expect(ports.api.revokeShare).toHaveBeenLastCalledWith("world", "s2");
    expect(document.querySelector<HTMLElement>(".world-share-new")!.hidden).toBe(false);
    shares.mockResolvedValue([]);
    button("Revoke").click();
    await vi.waitFor(() => expect(ports.api.revokeShare).toHaveBeenLastCalledWith("world", "s1"));
    await vi.waitFor(() => expect(document.querySelector<HTMLElement>(".world-share-new")!.hidden).toBe(true));
    expect(link.value).toBe("");
  });

  it("reads the links again when a version is gone", async () => {
    const shares = vi.fn().mockResolvedValueOnce([share]).mockResolvedValue([]), { document, show } = publishing({}, { shares });
    await vi.waitFor(() => expect(document.querySelector(".world-share-list")!.textContent).toContain("Version 2"));
    show({ world: world({ versions: [version(1)] }) });
    await vi.waitFor(() => expect(document.querySelector(".world-share-list")!.textContent).toBe("There are no active share links."));
  });

  it("shows the server's reason when sharing is switched off", async () => {
    const off = new WorldEditorApiError("not_found", "World sharing is disabled.", 404), { ports, pick } = publishing({}, { share: vi.fn().mockRejectedValue(off) });
    pick(1, "share");
    await vi.waitFor(() => expect(ports.say).toHaveBeenCalledWith("World sharing is disabled."));
  });
});

describe("archiving and deleting a world", () => {
  it("archives after a question and restores to the state the world had", async () => {
    const setStatus = vi.fn().mockResolvedValue({}), { ports, show, button, confirm } = publishing({}, { setStatus });
    show({ saved: false });
    expect(button("Archive world").disabled).toBe(true);
    show();
    button("Archive world").click();
    confirm("Archive world");
    await vi.waitFor(() => expect(setStatus).toHaveBeenLastCalledWith("world", "archived"));
    await vi.waitFor(() => expect(button("Archive world").disabled).toBe(false));
    await vi.waitFor(() => expect(ports.refresh).toHaveBeenCalled());
    show({ world: world({ status: "archived", versions: [] }) });
    button("Restore world").click();
    await vi.waitFor(() => expect(setStatus).toHaveBeenLastCalledWith("world", "draft"));
    await vi.waitFor(() => expect(ports.refresh).toHaveBeenCalledTimes(2));
    show({ world: world({ status: "archived" }) });
    await vi.waitFor(() => expect(button("Restore world").disabled).toBe(false));
    button("Restore world").click();
    await vi.waitFor(() => expect(setStatus).toHaveBeenLastCalledWith("world", "active"));
  });

  it("deletes a world after its title is typed, and never one that has campaigns", async () => {
    const refusal = new WorldEditorApiError("conflict", "The resource cannot be deleted while dependent records remain.", 409, { code: "deletion_blocked", blockers: ["active_cover_jobs:1"] });
    const remove = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValue(null), { document, ports, show, button, confirm } = publishing({ world: world({ campaigns: [{ worldVersionId: "v1" }] as never }) }, { remove });
    expect(button("Delete world").disabled).toBe(true);
    expect(document.body.textContent).toContain("1 campaign plays in this world. Delete it before you delete the world.");
    show({ world: world() });
    button("Delete world").click();
    // The question gives the focus back, so the button has to be usable while it is open.
    expect(button("Delete world").disabled).toBe(false);
    confirm("Delete world", "Glass Observatory");
    await vi.waitFor(() => expect(ports.say).toHaveBeenCalledWith("This world is in use by 1 cover that is being generated and cannot be deleted."));
    expect(ports.deleted).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(button("Delete world").disabled).toBe(false));
    button("Delete world").click();
    confirm("Delete world", "Glass Observatory");
    await vi.waitFor(() => expect(ports.deleted).toHaveBeenCalled());
    expect(remove).toHaveBeenCalledWith("world", "Glass Observatory");
  });
});

describe("the cover of a world", () => {
  const job = (status: CoverJob["status"], extra: Partial<CoverJob> = {}): CoverJob => ({ id: "job", status, ...extra });
  function cover(api: Partial<WorldApi> = {}, url = "") {
    const { document, window } = page(), library = vi.fn(), pause = vi.fn().mockResolvedValue(undefined);
    const ports = { setCover: vi.fn(), generateCover: vi.fn(), coverJob: vi.fn().mockResolvedValue(null), imageJob: vi.fn(), ...api };
    const mounted = mountWorldCover(document, "world", { api: ports, library, pause });
    document.body.append(mounted.element);
    mounted.update(url, false);
    const button = (action: string) => document.querySelector<HTMLElement & { disabled: boolean }>(`[data-action="${action}"]`)!;
    const submit = () => document.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }) as never);
    return { document, ports, library, mounted, button, submit, status: () => document.querySelector("[data-cover-status]")!.textContent };
  }

  it("takes a picture from the image library at once and can remove it again", async () => {
    const { document, ports, library, button, status } = cover({ setCover: vi.fn().mockImplementation(async (_world, asset) => asset ? `/api/v1/assets/${asset}` : "") });
    expect(button("remove-cover").hidden).toBe(true);
    button("choose-cover").click();
    await library.mock.calls[0]![1]("asset-1");
    expect(ports.setCover).toHaveBeenCalledWith("world", "asset-1");
    expect(document.querySelector("[data-cover-art]")!.getAttribute("src")).toBe("/api/v1/assets/asset-1");
    button("remove-cover").click();
    [...document.querySelectorAll<HTMLElement>("dialog wa-button")].find((item) => item.textContent === "Remove cover")!.click();
    await vi.waitFor(() => expect(status()).toBe("The cover is removed."));
    expect(document.querySelector("[data-cover-art]")).toBeNull();
  });

  it("follows a generated cover until it is ready", async () => {
    const imageJob = vi.fn().mockResolvedValueOnce(job("generating", { providerProgress: 40 })).mockResolvedValue(job("completed", { assetUrl: "/new" }));
    const { document, ports, button, submit, status } = cover({ generateCover: vi.fn().mockResolvedValue(job("queued")), imageJob }, "/old");
    button("describe-cover").click();
    document.querySelector<FieldControl>("[data-cover-prompt]")!.value = " A glass dome ";
    submit();
    expect(button("choose-cover").disabled).toBe(true);
    await vi.waitFor(() => expect(status()).toBe("The new cover is ready. It is also in the image library."));
    expect(ports.generateCover).toHaveBeenCalledWith("world", "A glass dome");
    expect(document.querySelector("[data-cover-art]")!.getAttribute("src")).toBe("/new");
    expect(button("choose-cover").disabled).toBe(false);
  });

  it("keeps the old cover when a new one fails and says where to look", async () => {
    const { document, submit, status, button } = cover({ generateCover: vi.fn().mockResolvedValue(job("failed", { errorMessage: "The provider refused." })) }, "/old");
    submit();
    await vi.waitFor(() => expect(status()).toBe("The provider refused. Check the image provider"));
    expect(document.querySelector("[data-cover-status] a")!.getAttribute("href")).toBe("/app/settings?section=providers");
    expect(document.querySelector("[data-cover-art]")!.getAttribute("src")).toBe("/old");
    expect(button("describe-cover").disabled).toBe(false);
  });

  it("goes on with a cover that was started with the world, and stops when the page closes", async () => {
    let signal: AbortSignal | undefined;
    const imageJob = vi.fn((_id: string, given?: AbortSignal) => { signal = given; return new Promise<CoverJob>(() => undefined); });
    const { mounted, status, button } = cover({ coverJob: vi.fn().mockResolvedValue(job("provider_pending", { providerQueuePosition: 2 })), imageJob });
    await vi.waitFor(() => expect(imageJob).toHaveBeenCalled());
    expect(status()).toBe("Generating the cover · number 2 in the queue. You can go on editing.");
    expect(button("choose-cover").disabled).toBe(true);
    mounted.dispose();
    expect(signal!.aborted).toBe(true);
  });

  it("cannot be changed in an archived world", () => {
    const { mounted, button } = cover({}, "/old");
    mounted.update("/old", true);
    expect(["choose-cover", "describe-cover", "remove-cover"].map((action) => button(action).disabled)).toEqual([true, true, true]);
  });
});

it("asks for a world's share links and reads the answers without a body or with another error field", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ shares: [{ id: "one" }] }), { headers: { "Content-Type": "application/json" } }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: "World sharing is disabled." }), { status: 404 }))
    .mockResolvedValueOnce(new Response("", { status: 200 }))
    // The answer to a deletion has no content, although its status is 200.
    .mockResolvedValueOnce(new Response("", { status: 200 }))
    .mockImplementation(async () => new Response(JSON.stringify({ assetUrl: "/one" })));
  vi.stubGlobal("fetch", fetch);
  try {
    expect(await worldApi.shares("a/b")).toEqual([{ id: "one" }]);
    expect(await worldApi.revokeShare("a/b", "one")).toBeNull();
    await expect(worldApi.shares("a/b")).rejects.toThrow("World sharing is disabled.");
    expect(await worldApi.coverJob("a/b")).toBeNull();
    expect(await worldApi.remove("a/b", "Glass")).toBeNull();
    // The same picture can be chosen again after another one, so every choice needs its own key.
    expect([await worldApi.setCover("a", "one"), await worldApi.setCover("a", "one")]).toEqual(["/one", "/one"]);
    const keys = fetch.mock.calls.slice(-2).map(([, init]) => init.headers["Idempotency-Key"] as string);
    expect(new Set(keys.filter(Boolean)).size).toBe(2);
    await worldApi.generateCover("a", "A dome");
    expect(JSON.parse(fetch.mock.calls.at(-1)![1].body as string)).toMatchObject({ prompt: "A dome", replace: true });
    expect(fetch.mock.calls.slice(0, 5).map(([url, init]) => `${init.method} ${url}`)).toEqual([
      "GET /api/v1/worlds/a%2Fb/share-links", "DELETE /api/v1/worlds/a%2Fb/share-links/one", "GET /api/v1/worlds/a%2Fb/share-links", "GET /api/v1/worlds/a%2Fb/cover-job", "DELETE /api/v1/worlds/a%2Fb"
    ]);
  } finally { vi.unstubAllGlobals(); }
});
