import { openCreateCampaign } from "../campaigns/create-campaign.js";
import { worldEditorPath, type PublishedWorldSummary, type WorldAggregate } from "../world-editor-model.js";
import { WorldEditorApiError } from "../world-editor-api.js";
import { block, downloadLink, problemText } from "../ui/blocks.js";
import { confirmAction } from "../ui/confirm-dialog.js";
import { createButton, createField, setFieldError } from "../ui/controls.js";
import { mountDialog } from "../ui/dialog.js";
import { mountMenu, type MenuHandle } from "../ui/menu.js";
import { worldApi, type WorldApi, type WorldShare } from "./world-api.js";
import "./world-publishing.css";

export interface WorldPublishingView {
  readonly world: WorldAggregate;
  /** The saved revision of the draft, or null when the world has none. */
  readonly revision: number | null;
  /** Whether the draft on the page is the saved one. */
  readonly saved: boolean;
  /** What stops a version from being published. */
  readonly blockers: readonly string[];
}

export interface WorldPublishingPorts {
  readonly api: WorldApi;
  readonly createCampaign: typeof openCreateCampaign;
  /** Loads the world again and then says what was done. */
  refresh(message: string): Promise<void>;
  say(message: string): void;
  go(path: string): void;
  /** Leaves the editor. The world and everything on the page no longer exist. */
  deleted(): void;
}

export interface WorldPublishing {
  readonly element: HTMLElement;
  update(view: WorldPublishingView): void;
}

const DEPENDENCIES: Readonly<Record<string, readonly [one: string, many: string]>> = {
  campaigns: ["campaign", "campaigns"], currentCampaigns: ["campaign", "campaigns"], campaignMigrations: ["record of a campaign that moved", "records of campaigns that moved"],
  campaignTransfers: ["record of a copied campaign", "records of copied campaigns"], chronicleMemories: ["Chronicle memory", "Chronicle memories"],
  modelChains: ["model conversation", "model conversations"], castSeedEvidence: ["record of a starting cast", "records of starting casts"], activeCoverJobs: ["cover that is being generated", "covers that are being generated"], drafts: ["draft", "drafts"], forks: ["copy of this world", "copies of this world"], imports: ["import record", "import records"]
};

/** For example "2 campaigns, 1 draft". */
export function dependencyText(counts: object | null | undefined): string {
  return Object.entries(counts ?? {}).flatMap(([key, value]) => {
    const amount = Array.isArray(value) ? value.length : Number(value), [one, many] = DEPENDENCIES[key] ?? [key, key];
    return amount > 0 ? [`${amount} ${amount === 1 ? one : many}`] : [];
  }).join(", ");
}

/** A refused deletion names what is in the way, for example `["current_campaigns:1"]`. */
function deletionProblem(error: unknown, name: string): unknown {
  const blockers = error instanceof WorldEditorApiError ? (error.details as { blockers?: unknown } | undefined)?.blockers : undefined;
  if (!Array.isArray(blockers)) return error;
  const used = dependencyText(Object.fromEntries(blockers.map((blocker) => {
    const [key, amount] = String(blocker).split(":");
    return [key!.replace(/_(\w)/gu, (_match, letter: string) => letter.toUpperCase()), amount];
  })));
  return used ? new Error(`${name} is in use by ${used} and cannot be deleted.`) : error;
}

const day = (value: string) => { const date = new Date(value); return Number.isNaN(date.valueOf()) ? "an unknown date" : date.toLocaleDateString(undefined, { dateStyle: "medium" }); };

/** Publishing a draft, everything about the published versions, and setting aside or deleting the world. */
export function mountWorldPublishing(document: Document, ports: Partial<Pick<WorldPublishingPorts, "api" | "createCampaign">> & Omit<WorldPublishingPorts, "api" | "createCampaign">): WorldPublishing {
  const { api, createCampaign, refresh, say, go, deleted } = { api: worldApi, createCampaign: openCreateCampaign, ...ports };
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => { const node = document.createElement(tag); if (className) node.className = className; node.textContent = text; return node; };
  let view: WorldPublishingView | null = null, busy = false, shares: readonly WorldShare[] = [], sharesRead = 0, newShare = "", drawn = "", menus: MenuHandle[] = [];
  const element = el("div", "world-publishing");

  /**
   * One thing at a time, so that a second click does not start it twice.
   * The buttons cannot be used meanwhile and lose the focus, so it returns to `origin` unless the action moved it.
   */
  async function run(action: () => Promise<void>, origin?: HTMLElement | null): Promise<void> {
    if (busy) return;
    busy = true;
    refreshControls();
    try { await action(); } catch (error) { say(problemText(error)); }
    finally { busy = false; refreshControls(); }
    if (!origin?.isConnected || (document.activeElement && document.activeElement !== document.body)) return;
    await (origin as { updateComplete?: Promise<unknown> }).updateComplete;
    origin.focus();
  }

  const notes = createField(document, "What changed (optional)", { rows: 3, maxLength: 10_000, hint: "Shown with the version, for example when a campaign moves to it." });
  notes.dataset.publishNotes = "";
  const publish = createButton(document, "Publish a new version", { kind: "primary", onClick: () => void run(async () => {
    if (!view || view.revision === null) return;
    try {
      const { versionNumber } = await api.publish(view.world.id, view.revision, notes.value.trim());
      notes.value = "";
      await refresh(`Version ${versionNumber} is published. Campaigns stay on the version they use until you move them.`);
    } catch (error) {
      const details = error instanceof WorldEditorApiError ? error.details as { code?: string; issues?: unknown[] } | undefined : undefined;
      throw details?.code === "invalid_transition" && !details.issues?.length && view.world.versions.length
        ? new Error("Nothing was published. A new version needs a change to the draft since the last one.") : error;
    }
  }, publish) });
  publish.dataset.action = "publish-world";
  const publishNote = el("p", "world-publish-note");
  publishNote.setAttribute("role", "status");
  const publishBlock = block(document, "Publish", "A published version is a fixed copy of the saved draft. Campaigns start from a version, and later edits to the draft do not change them.", publish);
  publishBlock.querySelector("p")!.after(notes, publishNote);

  const versions = el("section", "action-block world-versions"), versionsHeading = el("h3", "", "Published versions"), versionList = el("ol", "world-version-list");
  versionsHeading.tabIndex = -1;
  versions.append(versionsHeading, versionList);

  const sharing = el("section", "action-block world-shares"), sharingHeading = el("h3", "", "Share links"), sharingCopy = el("p", "", "Anyone with a link can download that version until the link expires or you revoke it. Campaigns are never shared.");
  const newLink = createField(document, "New share link", { hint: "Copy it now. It is shown only once." }), copyLink = createButton(document, "Copy link", { onClick: () => void copyShare() });
  const newLinkRow = el("div", "world-share-new"), shareList = el("ul", "world-share-list");
  newLink.setAttribute("readonly", "");
  newLinkRow.hidden = true;
  newLinkRow.append(newLink, copyLink);
  sharingHeading.tabIndex = -1;
  sharing.append(sharingHeading, sharingCopy, newLinkRow, shareList);

  const archive = createButton(document, "", { onClick: async () => {
    if (!view || busy) return;
    const { world } = view, archived = world.status === "archived";
    if (!archived && !await confirmAction(document, { title: "Archive this world?", message: `“${world.title}” becomes read-only and cannot start new campaigns. Existing campaigns go on, and you can restore the world here.`, confirm: "Archive world" }, archive)) return;
    await run(async () => {
      await api.setStatus(world.id, archived ? world.versions.length ? "active" : "draft" : "archived");
      await refresh(archived ? "World restored." : "World archived. Existing campaigns can still be played.");
    }, archive);
  } });
  archive.dataset.action = "archive-world";
  const archiveBlock = block(document, "", "", archive);
  const remove = createButton(document, "Delete world", { kind: "danger", onClick: async () => {
    if (!view || busy) return;
    const { world } = view;
    if (!await confirmAction(document, {
      title: "Delete this world?", message: "This cannot be undone.", details: ["The draft and every published version are deleted.", "Export a version first if you may need it again."], confirm: "Delete world", kind: "danger", typed: world.title
    }, remove)) return;
    await run(async () => {
      try { await api.remove(world.id, world.title); } catch (error) { throw deletionProblem(error, "This world"); }
      deleted();
    }, remove);
  } });
  remove.dataset.action = "delete-world";
  const removeBlock = block(document, "Delete", "", remove);
  element.append(publishBlock, versions, sharing, archiveBlock, removeBlock);

  async function copyShare(): Promise<void> {
    try {
      await document.defaultView!.navigator.clipboard.writeText(newLink.value);
      say("Share link copied.");
    } catch {
      // Browsers allow the clipboard only on a secure address.
      newLink.focus();
      (newLink as unknown as { select?(): void }).select?.();
      say("The link could not be copied. Copy it from the field.");
    }
  }

  async function share(version: PublishedWorldSummary): Promise<void> {
    if (!view) return;
    const created = await api.share(view.world.id, version.id);
    newLink.value = `${document.defaultView!.location.origin}/api/v1/world-shares/${created.token}`;
    newShare = created.id;
    newLinkRow.hidden = false;
    newLinkRow.scrollIntoView?.({ block: "nearest" });
    copyLink.focus();
    say(`Version ${version.versionNumber} is shared until ${day(created.expiresAt)}.`);
    await loadShares(view.world.id);
  }

  async function loadShares(worldId: string): Promise<void> {
    const read = ++sharesRead;
    try {
      const found = await api.shares(worldId);
      // An answer from before the last change would show what is no longer so.
      if (read !== sharesRead) return;
      shares = found;
    } catch (error) { if (read === sharesRead) shareList.replaceChildren(el("li", "", `The share links could not be loaded. ${problemText(error)}`)); return; }
    drawShares();
  }

  function drawShares(): void {
    const active = shares.filter((item) => !item.revokedAt && new Date(item.expiresAt) > new Date());
    // The address of a new link stays as long as the link can be used.
    if (newShare && !active.some((item) => item.id === newShare)) { newShare = newLink.value = ""; newLinkRow.hidden = true; }
    if (!active.length) { shareList.replaceChildren(el("li", "world-share-none", "There are no active share links.")); return; }
    shareList.replaceChildren(...active.map((item) => {
      const number = view?.world.versions.find((version) => version.id === item.worldVersionId)?.versionNumber, row = el("li"), name = number ? `Version ${number}` : "A deleted version";
      const revoke = createButton(document, "Revoke", { onClick: () => void run(async () => {
        if (!view) return;
        await api.revokeShare(view.world.id, item.id);
        await loadShares(view.world.id);
        sharingHeading.focus();
        say("Share link revoked.");
      }, revoke) });
      revoke.setAttribute("aria-label", `Revoke the link to ${name}, expires ${day(item.expiresAt)}`);
      row.append(el("span", "", `${name} · expires ${day(item.expiresAt)} · opened ${item.redeemedCount} ${item.redeemedCount === 1 ? "time" : "times"}`), revoke);
      return row;
    }));
  }

  /** An independent world that starts as a copy of this version. */
  function copyWorld(version: PublishedWorldSummary, opener: HTMLElement | null): void {
    const { world } = view!, dialog = mountDialog(document, { label: "Make a copy of this world", onClose: () => dialog.dispose() }), form = el("form", "world-copy-form"), status = el("p");
    const title = createField(document, "Title of the copy", { value: `${world.title} — copy`.slice(0, 200), maxLength: 200, required: true });
    status.setAttribute("role", "status");
    const make = createButton(document, "Make a copy", { kind: "primary", onClick: () => void submit() });
    async function submit(): Promise<void> {
      setFieldError(title, title.value.trim() ? "" : "Give the copy a title.");
      if (!title.value.trim()) { title.focus(); return; }
      if (make.disabled) return;
      make.disabled = true;
      status.textContent = "Copying…";
      try {
        const { worldId } = await api.fork(world.id, title.value.trim(), version.id);
        dialog.close();
        go(worldEditorPath(worldId));
      } catch (error) { status.textContent = problemText(error); make.disabled = false; }
    }
    form.noValidate = true;
    form.addEventListener("submit", (event) => { event.preventDefault(); void submit(); });
    form.append(el("p", "", `The copy starts from version ${version.versionNumber} as an unpublished draft. The two worlds do not affect each other.`), title, status);
    dialog.body.append(form);
    dialog.footer.append(createButton(document, "Cancel", { onClick: () => dialog.close() }), make);
    document.body.append(dialog.element);
    dialog.open(opener);
    title.focus();
  }

  async function removeVersion(version: PublishedWorldSummary, opener: HTMLElement | null): Promise<void> {
    if (!view || busy) return;
    const { world } = view, name = `Version ${version.versionNumber}`, detached = dependencyText(version.detachments);
    if (!await confirmAction(document, {
      title: `Delete version ${version.versionNumber}?`, message: "This cannot be undone.",
      details: [`Published ${day(version.publishedAt)}. ${version.releaseNotes || "No notes."}`, "The other versions keep their numbers.", ...(detached ? [`These stay, but no longer refer to it: ${detached}.`] : [])],
      confirm: "Delete version", kind: "danger", typed: name
    }, opener)) return;
    await run(async () => {
      try { await api.removeVersion(world.id, version.id, version.versionNumber); } catch (error) { throw deletionProblem(error, name); }
      await refresh(`${name} is deleted.`);
      versionsHeading.focus();
    }, opener);
  }

  function versionRow(world: WorldAggregate, version: PublishedWorldSummary, latest: boolean): HTMLElement {
    const row = el("li"), heading = el("h4", "", `Version ${version.versionNumber}`), actions = el("div", "action-block-actions");
    row.dataset.worldVersion = String(version.versionNumber);
    if (latest) heading.append(" ", el("span", "world-version-latest", "Latest"));
    const campaigns = world.campaigns.filter((campaign) => campaign.worldVersionId === version.id).length, blockers = version.deletable ? "" : dependencyText(version.deletionBlockers);
    row.append(heading, el("p", "", `Published ${day(version.publishedAt)}${campaigns ? ` · ${campaigns} ${campaigns === 1 ? "campaign" : "campaigns"}` : ""}`));
    if (version.releaseNotes) row.append(el("p", "world-version-notes", version.releaseNotes));
    if (world.status !== "archived") {
      const start = createButton(document, "New campaign", { onClick: () => createCampaign(document, [{ worldId: world.id, worldTitle: world.title, worldVersionId: version.id, versionNumber: version.versionNumber }], start) });
      start.setAttribute("aria-label", `New campaign from version ${version.versionNumber}`);
      actions.append(start);
    }
    const menu = mountMenu(document, "More", [
      { id: "share", label: "Create a share link" }, { id: "copy", label: "Make a copy of this world" }, { id: "export", label: "Export world file" },
      { id: "delete", label: "Delete version", disabled: !version.deletable }
    ], (id) => {
      const trigger = menu.element.querySelector<HTMLElement>("wa-button");
      if (id === "copy") { copyWorld(version, trigger); return; }
      if (id === "export") { const link = downloadLink(document, "", api.exportUrl(world.id, version.id)); document.body.append(link); link.click(); link.remove(); return; }
      if (id === "share") void run(() => share(version), trigger); else void removeVersion(version, trigger);
    });
    menu.element.querySelector("wa-button")!.setAttribute("aria-label", `More for version ${version.versionNumber}`);
    menus.push(menu);
    actions.append(menu.element);
    row.append(actions);
    if (!version.deletable) row.append(el("p", "world-version-used", `Cannot be deleted${blockers ? `: in use by ${blockers}` : ""}.`));
    return row;
  }

  function refreshControls(): void {
    if (!view) return;
    const { world, revision, saved, blockers } = view, archived = world.status === "archived";
    const reasons = archived ? ["Restore the world to publish it."] : revision === null ? ["This world has no draft to publish."] : [...blockers.map((text) => `${text}.`), ...(saved ? [] : ["Save the draft first. Only the saved draft is published."])];
    publish.disabled = busy || reasons.length > 0;
    notes.disabled = archived || revision === null;
    publishNote.textContent = reasons.join(" ");
    archive.disabled = busy || (!archived && !saved);
    remove.disabled = busy || world.campaigns.length > 0;
  }

  return {
    element,
    update(next) {
      view = next;
      const { world, saved } = next, archived = world.status === "archived";
      refreshControls();
      archive.textContent = archived ? "Restore world" : "Archive world";
      archiveBlock.querySelector("h3")!.textContent = archived ? "Restore" : "Archive";
      archiveBlock.querySelector("p")!.textContent = archived ? "This world is archived and read-only. Restore it to edit it and start campaigns again."
        : `Sets the world aside without deleting anything.${saved ? "" : " Save the draft first."}`;
      removeBlock.querySelector("p")!.textContent = world.campaigns.length
        ? `${world.campaigns.length} ${world.campaigns.length === 1 ? "campaign plays" : "campaigns play"} in this world. Delete ${world.campaigns.length === 1 ? "it" : "them"} before you delete the world.`
        : "Deletes the draft and every published version.";
      // Drawn again only when something in it changed, so that a menu or the focus in it survives a save.
      const state = JSON.stringify([world.id, world.status, world.versions, world.campaigns.map((campaign) => campaign.worldVersionId)]);
      if (state !== drawn) {
        drawn = state;
        for (const menu of menus) menu.dispose();
        menus = [];
        const newest = [...world.versions].sort((left, right) => right.versionNumber - left.versionNumber);
        versionList.replaceChildren(...newest.map((version, index) => versionRow(world, version, index === 0)));
        versionList.hidden = !newest.length;
        versionsHeading.textContent = newest.length ? "Published versions" : "No published version yet";
        sharing.hidden = !newest.length;
        // The links of a deleted version are deleted with it.
        if (newest.length) void loadShares(world.id);
      }
    }
  };
}
