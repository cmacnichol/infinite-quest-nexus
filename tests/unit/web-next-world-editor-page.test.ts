import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import type { EditableWorldDraft, WorldAggregate } from "../../apps/web-next/src/world-editor-model.js";
import type {
  CharacterWorkspaceResult,
  CharacterWorkspaceSession,
  CharacterWorkspaceSessionStore,
  CreateCharacterWorkspaceSession
} from "../../apps/web-next/src/character-workspace-session.js";
import {
  WorldEditorApiError,
  type WorldDraftSaveResponse
} from "../../apps/web-next/src/world-editor-api.js";
import { applyWorldEditorCharacterResult } from "../../apps/web-next/src/world-editor-character-workspace.js";
import { mountWorldEditorPage } from "../../apps/web-next/src/world-editor-page.js";
import { fieldError } from "../../apps/web-next/src/ui/controls.js";
import { worldApi } from "../../apps/web-next/src/worlds/world-api.js";
import { installDialogs } from "../helpers/dialogs.js";
import { convertInfiniteWorldsWorld } from "../../packages/domain/src/infinite-worlds.js";

const worldId = "22222222-2222-4222-8222-222222222222";
const draft: EditableWorldDraft = {
  schemaVersion: 5,
  world: {
    title: "The Glass Observatory",
    genre: "Science fantasy",
    tone: "Numinous",
    premise: "A glass observatory watches impossible stars.",
    backgroundStory: "Its astronomers vanished.",
    firstAction: "Open the western dome.",
    rules: "Reflections remember."
  },
  playableCharacters: [],
  entities: [],
  relationships: [],
  rpgStats: [],
  defaultTriggers: [],
  eventTriggers: [],
  assets: [],
  defaults: {}
};
const world: WorldAggregate = {
  id: worldId,
  title: draft.world.title,
  status: "draft",
  imageUrl: "",
  forkedFromWorldId: null,
  forkedFromWorldVersionId: null,
  createdAt: "2026-08-11T12:00:00.000Z",
  updatedAt: "2026-08-11T12:30:00.000Z",
  draftRevision: 8,
  draftContent: draft,
  draftBasedOnWorldVersionId: null,
  draftUpdatedAt: "2026-08-11T12:30:00.000Z",
  versions: [],
  campaigns: []
};

function reviewedCharacter(id: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name,
    characterText: `${name} protects the observatory.`,
    rpgStats: [],
    defaultTriggers: [],
    source: {},
    ...extra
  };
}

function addCharacter(document: Document, list = "canStartAs", option = "blank") {
  const { CustomEvent } = document.defaultView as unknown as { CustomEvent: typeof globalThis.CustomEvent };
  document.querySelector(`[data-roster-add="${list}"]`)?.dispatchEvent(new CustomEvent("wa-select", { bubbles: true, detail: { item: { value: option } } }));
}

function handoffStore() {
  let sequence = 0;
  let expired = false;
  const sessions = new Map<string, CharacterWorkspaceSession>();
  const results = new Map<string, CharacterWorkspaceResult>();
  const invalidResults = new Set<string>();
  const store: CharacterWorkspaceSessionStore = {
    create: vi.fn((input: CreateCharacterWorkspaceSession) => {
      sequence += 1;
      const session: CharacterWorkspaceSession = {
        ...structuredClone(input),
        version: 1,
        key: `editor-handoff-${sequence}`,
        expiresAt: Date.now() + 30 * 60 * 1000
      };
      sessions.set(session.key, session);
      return structuredClone(session);
    }),
    load: vi.fn((key: string) => expired ? null : structuredClone(sessions.get(key) ?? null)),
    returnPath: vi.fn((key: string) => sessions.get(key)?.parentRoute ?? null),
    complete: vi.fn((key: string, workflowId: string, result: CharacterWorkspaceResult) => {
      const session = sessions.get(key);
      if (expired || !session || session.workflowId !== workflowId || results.has(key) || invalidResults.has(key)) return false;
      results.set(key, structuredClone(result));
      return true;
    }),
    peek: vi.fn((key: string, origin: "world-creation" | "world-editor", workflowId: string) => {
      const session = sessions.get(key);
      const result = results.get(key);
      if (expired || !session || session.origin !== origin || session.workflowId !== workflowId) return null;
      if (invalidResults.has(key)) return { status: "invalid", session: structuredClone(session) };
      if (!result) return null;
      return { status: "ready", session: structuredClone(session), result: structuredClone(result) };
    }),
    resetInvalidResult: vi.fn((key: string, origin: "world-creation" | "world-editor", workflowId: string) => {
      const session = sessions.get(key);
      if (expired || !session || session.origin !== origin || session.workflowId !== workflowId ||
          !invalidResults.has(key) || results.has(key)) return false;
      invalidResults.delete(key);
      return true;
    }),
    consume: vi.fn((key: string, origin: "world-creation" | "world-editor", workflowId: string) => {
      const session = sessions.get(key);
      const result = results.get(key);
      if (expired || !session || !result || session.origin !== origin || session.workflowId !== workflowId) return null;
      sessions.delete(key);
      results.delete(key);
      return { session: structuredClone(session), result: structuredClone(result) };
    })
  };
  return {
    store,
    sessions,
    results,
    invalidateResult: (key: string) => { invalidResults.add(key); },
    expire: () => { expired = true; }
  };
}

function handoffPointerStore() {
  const pointers = new Map<string, { key: string; workflowId: string }>();
  return {
    pointers,
    store: {
      read: vi.fn((id: string) => structuredClone(pointers.get(id) ?? null)),
      write: vi.fn((id: string, pointer: { key: string; workflowId: string }) => {
        pointers.set(id, structuredClone(pointer));
        return true;
      }),
      clear: vi.fn((id: string, pointer?: { key: string; workflowId: string }) => {
        const current = pointers.get(id);
        if (pointer && (current?.key !== pointer.key || current.workflowId !== pointer.workflowId)) return false;
        pointers.delete(id);
        return true;
      })
    }
  };
}

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

function editorFixture() {
  const { document, window } = parseHTML('<html><body><div id="app"></div></body></html>');
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    value: new MemoryStorage()
  });
  const root = document.querySelector<HTMLElement>("#app");
  if (!root) throw new Error("Editor fixture is missing.");
  window.HTMLElement.prototype.focus = function focus() {
    Object.defineProperty(document, "activeElement", { configurable: true, value: this });
  };
  return { document, root, window };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function savedResponse(content = draft, revision = 9): WorldDraftSaveResponse {
  return {
    worldId,
    title: content.world.title,
    revision,
    content,
    updatedAt: "2026-08-11T12:35:00.000Z"
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("World Editor Overview page", () => {
  it("renders the routed shell and loading state before the aggregate arrives", () => {
    const { document, root } = editorFixture();
    const loadWorld = vi.fn(() => new Promise<WorldAggregate>(() => undefined));

    mountWorldEditorPage(root, worldId, { loadWorld });

    expect(document.querySelector('[data-page="world-editor"]')).not.toBeNull();
    expect(document.querySelector('[data-page="world-editor"] a[href="/app/worlds"]')?.textContent).toContain("World Library");
    expect(document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.disabled).toBe(true);
    expect(document.querySelector('[data-editor-section="overview"]')).not.toBeNull();
    expect(document.querySelector('[data-draft-ledger]')).not.toBeNull();
    expect(document.querySelector(".theme-toggle")).not.toBeNull();
    expect(document.querySelector(".editor-command-row [data-editor-state]")).toBeNull();
    expect(document.querySelector('[data-draft-ledger] [data-editor-state]')?.textContent).toContain("Loading world");
  });

  it.each([
    ["?creation=created&cover=none", "World created. You can continue editing its draft."],
    ["?creation=created&cover=pending", "World created. Cover generation is continuing in the background."],
    ["?creation=created&cover=completed", "World created. Its cover is ready."],
    ["?creation=created&cover=recovery", "World created. Its cover still needs attention. Try again in Assets."]
  ])("announces the safe creation handoff %s after the destination loads", async (creationStatusSearch, message) => {
    const { document, root } = editorFixture();
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue(world),
      creationStatusSearch
    });

    await settle();

    expect(document.querySelector('[data-save-announcement]')?.textContent).toBe(message);
  });

  it("ignores unrecognized creation handoff values instead of rendering query content", async () => {
    const { document, root } = editorFixture();
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue(world),
      creationStatusSearch: "?creation=<script>&cover=secret-token"
    });

    await settle();

    expect(document.querySelector('[data-save-announcement]')?.textContent).toBe("");
    expect(root.textContent).not.toContain("secret-token");
  });

  it("populates every Overview field and exposes one current section", async () => {
    const { document, root } = editorFixture();
    mountWorldEditorPage(root, worldId, { loadWorld: vi.fn().mockResolvedValue(world) });

    await settle();

    expect(document.querySelector<HTMLInputElement>('[name="world.title"]')?.value).toBe(draft.world.title);
    expect(document.querySelector<HTMLInputElement>('[name="world.genre"]')?.value).toBe(draft.world.genre);
    for (const field of ["tone", "premise", "backgroundStory", "firstAction", "rules"] as const) {
      expect(document.querySelector<HTMLTextAreaElement>(`[name="world.${field}"]`)?.value).toBe(draft.world[field]);
    }
    expect([...document.querySelectorAll(".overview-form [label]")].map((field) => field.getAttribute("label"))).toEqual([
      "Title",
      "Genre",
      "Tone",
      "Premise",
      "Background story",
      "First action",
      "Rules"
    ]);
    expect(document.querySelector(".editor-command-row [data-action]")).toBeNull();
    expect(document.querySelector(".draft-ledger-summary > :last-child")?.textContent).toBe("Save draft");
    expect(document.querySelectorAll('[data-section-index] [aria-current="page"]')).toHaveLength(1);
    expect(document.querySelector('[data-draft-ledger]')?.textContent).toContain("Revision 8");
    expect(document.querySelector('[data-draft-ledger]')?.textContent).toContain("Ready");
  });

  it("shows a rule's stored action as its effect and names a rule that campaigns cannot use", async () => {
    const { document, root } = editorFixture();
    const eventTriggers = [
      { id: "event-1", name: "Arrival", condition: "The gate opens.", action: "The keeper waves.", cooldownTurns: 3 },
      { id: "event-2", name: "Alarm", condition: "The bell rings." }
    ];
    mountWorldEditorPage(root, worldId, { loadWorld: async () => ({ ...world, draftContent: { ...draft, eventTriggers } }) });
    await vi.waitFor(() => expect(document.querySelector("[data-ledger-readiness]")?.textContent).toBe("Readiness 4 of 5"));

    expect([...document.querySelectorAll("[data-campaign-issue]")].map((row) => row.textContent))
      .toEqual(["Event rule 2 needs a valid effect. A campaign cannot start until this is fixed."]);
    document.querySelector<HTMLButtonElement>('[data-section-target="mechanics"]')?.click();
    document.querySelector<HTMLButtonElement>('[data-collection-target="eventTriggers"]')?.click();
    expect(document.querySelector<HTMLTextAreaElement>('[data-structured-field="effect"]')?.value).toBe("The keeper waves.");
  });

  it("shows the loaded title and immutable version and campaign context with management links", async () => {
    const { document, root } = editorFixture();
    const contextualWorld: WorldAggregate = {
      ...world,
      title: "Loaded aggregate title",
      versions: [{
        id: "version-2",
        versionNumber: 2,
        sourceHash: null,
        releaseNotes: "Second edition",
        createdFromRevision: 7,
        publishedAt: "2026-08-10T12:00:00.000Z",
        createdAt: "2026-08-10T12:00:00.000Z",
        deletable: false,
        deletionBlockers: {
          currentCampaigns: 1,
          campaignMigrations: 0,
          campaignTransfers: 0,
          chronicleMemories: 0,
          modelChains: 0
        },
        detachments: { drafts: 1, forks: 0, imports: 0 }
      }],
      campaigns: [{
        id: "campaign-1",
        title: "The Western Dome",
        status: "active",
        activeTurnNumber: 12,
        worldVersionId: "version-2",
        worldVersionNumber: 2,
        selectedCharacterId: null,
        selectedCharacterName: null,
        turnControlStyle: "action_only",
        updatedAt: "2026-08-11T12:00:00.000Z"
      }]
    };
    mountWorldEditorPage(root, worldId, { loadWorld: vi.fn().mockResolvedValue(contextualWorld) });

    await settle();

    expect(document.querySelector("#editor-title")?.textContent).toBe("Loaded aggregate title");
    expect(document.querySelector("[data-version-context]")?.textContent).toContain("1 published version · Latest v2");
    expect(document.querySelector("[data-campaign-context]")?.textContent).toContain("1 active campaign · Turn 12");
    expect(document.querySelector("[data-version-context] a")).toBeNull();
    expect(document.querySelector<HTMLAnchorElement>('[data-campaign-context] a')?.href).toContain("/app/campaigns");
    document.querySelector<HTMLElement>('[data-version-context] [data-section-target="publish"]')?.click();
    expect(document.querySelector("[data-section-heading]")?.textContent).toBe("Publish & versions");
    expect(document.querySelector("[data-world-version]")?.textContent).toContain("Version 2");
    expect(document.querySelectorAll('[aria-current="page"][data-section-target]')).toHaveLength(1);
  });

  it("renders retryable load failures without replacing the shared shell", async () => {
    const { document, root } = editorFixture();
    const loadWorld = vi.fn()
      .mockRejectedValueOnce(new WorldEditorApiError("network", "offline", null))
      .mockResolvedValueOnce(world);
    mountWorldEditorPage(root, worldId, { loadWorld });
    await settle();

    expect(document.querySelector('[data-editor-state]')?.textContent).toContain("could not be loaded");
    const retry = document.querySelector<HTMLButtonElement>('[data-action="retry-load"]');
    expect(retry).not.toBeNull();
    retry?.click();
    await settle();

    expect(loadWorld).toHaveBeenCalledTimes(2);
    expect(document.querySelector<HTMLInputElement>('[name="world.title"]')?.value).toBe(draft.world.title);
    expect(document.querySelector(".theme-toggle")).not.toBeNull();
  });

  it("renders an owner-scoped not-found state without offering a misleading retry", async () => {
    const { document, root } = editorFixture();
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockRejectedValue(new WorldEditorApiError("not_found", "World not found.", 404))
    });

    await settle();

    expect(document.querySelector('[data-editor-state]')?.textContent).toContain("World not found");
    expect(document.querySelector('[data-action="retry-load"]')).toBeNull();
    expect(document.querySelector('a[href="/app/"]')).not.toBeNull();
  });

  it("blocks editing when the aggregate has no editable draft", async () => {
    const { document, root } = editorFixture();
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftRevision: null, draftContent: null, draftUpdatedAt: null })
    });

    await settle();

    expect(document.querySelector('[data-no-editable-draft]')?.textContent).toContain("No editable draft is available");
    expect(document.querySelector('[data-no-editable-draft]')?.textContent).toContain("has no draft to edit");
    expect([...document.querySelectorAll<HTMLInputElement>(".overview-form [label]")].map((field) => field.disabled)).toEqual(Array(7).fill(true));
    expect(document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.disabled).toBe(true);
    expect(document.querySelector('[data-draft-ledger]')?.textContent).toContain("Not created");
    expect(document.querySelector('[data-editor-state]')?.textContent).toContain("No editable draft");
  });

  it("makes archived worlds read-only while preserving their Overview", async () => {
    const { document, root } = editorFixture();
    mountWorldEditorPage(root, worldId, { loadWorld: vi.fn().mockResolvedValue({ ...world, status: "archived" }) });

    await settle();

    // Every field, with the two fields for unknown properties.
    expect([...document.querySelectorAll<HTMLElement & { readonly: boolean }>('[data-editor-section="overview"] [label]')].map((field) => field.readonly)).toEqual(Array(9).fill(true));
    expect(document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.disabled).toBe(true);
    expect(document.querySelector('[data-editor-state]')?.textContent).toContain("Archived worlds are read-only");
  });

  it("tracks input immutably without fetching and guards navigation only while dirty", async () => {
    const { document, root, window } = editorFixture();
    const loadWorld = vi.fn().mockResolvedValue(world);
    mountWorldEditorPage(root, worldId, { loadWorld });
    await settle();
    const premise = document.querySelector<HTMLTextAreaElement>('[name="world.premise"]');
    if (!premise) throw new Error("Premise field missing.");

    premise.value = "A changed local premise.";
    premise.dispatchEvent(new window.Event("input", { bubbles: true }));
    const dirtyUnload = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirtyUnload);

    expect(loadWorld).toHaveBeenCalledTimes(1);
    expect(document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.disabled).toBe(false);
    expect(document.querySelector('[data-editor-state]')?.textContent).toContain("Unsaved changes");
    expect(dirtyUnload.defaultPrevented).toBe(true);
  });

  it("focuses the first invalid field and does not call save", async () => {
    const { document, root, window } = editorFixture();
    const saveWorldDraft = vi.fn();
    mountWorldEditorPage(root, worldId, { loadWorld: vi.fn().mockResolvedValue(world), saveWorldDraft });
    await settle();
    const title = document.querySelector<HTMLInputElement>('[name="world.title"]');
    if (!title) throw new Error("Title field missing.");
    title.value = " ";
    title.dispatchEvent(new window.Event("input", { bubbles: true }));

    document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    await settle();

    expect(saveWorldDraft).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(title);
    expect(title.getAttribute("aria-invalid")).toBe("true");
    expect(fieldError(title)).toContain("World title is required");
    expect(document.querySelector('[data-save-announcement]')?.textContent).toContain("World title is required");
    expect(document.querySelectorAll('.overview-form [aria-invalid="true"]')).toHaveLength(1);
  });

  it("keeps dirty protection and editing locks active until a pending save is adopted", async () => {
    const { document, root, window } = editorFixture();
    const pendingSave = deferred<WorldDraftSaveResponse>();
    const saveWorldDraft = vi.fn().mockReturnValue(pendingSave.promise);
    mountWorldEditorPage(root, worldId, { loadWorld: vi.fn().mockResolvedValue(world), saveWorldDraft });
    await settle();
    const title = document.querySelector<HTMLInputElement>('[name="world.title"]');
    if (!title) throw new Error("Title field missing.");
    title.value = "Locked local title";
    title.dispatchEvent(new window.Event("input", { bubbles: true }));

    document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();

    const pendingUnload = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(pendingUnload);
    expect(pendingUnload.defaultPrevented).toBe(true);
    expect(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(".overview-form input, .overview-form textarea")
      .every((field) => field.disabled)).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.disabled).toBe(true);

    pendingSave.resolve(savedResponse({ ...structuredClone(draft), world: { ...draft.world, title: "Adopted title" } }));
    await settle();

    expect(title.value).toBe("Adopted title");
    expect(title.disabled).toBe(false);
    const cleanUnload = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);
  });

  it("saves exactly once and adopts the returned revision and content", async () => {
    const { document, root, window } = editorFixture();
    const savedDraft = { ...structuredClone(draft), world: { ...draft.world, title: "Server-normalized title" } };
    const saveWorldDraft = vi.fn().mockResolvedValue(savedResponse(savedDraft));
    mountWorldEditorPage(root, worldId, { loadWorld: vi.fn().mockResolvedValue(world), saveWorldDraft });
    await settle();
    const title = document.querySelector<HTMLInputElement>('[name="world.title"]');
    if (!title) throw new Error("Title field missing.");
    title.value = "Edited title";
    title.dispatchEvent(new window.Event("input", { bubbles: true }));

    document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    expect(document.querySelector('[data-save-announcement]')?.textContent).toContain("Saving");
    await settle();

    expect(saveWorldDraft).toHaveBeenCalledTimes(1);
    expect(saveWorldDraft).toHaveBeenCalledWith(worldId, 8, expect.objectContaining({
      world: expect.objectContaining({ title: "Edited title" })
    }), expect.any(AbortSignal));
    expect(title.value).toBe("Server-normalized title");
    expect(document.querySelector('[data-draft-ledger]')?.textContent).toContain("Revision 9");
    expect(document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.disabled).toBe(true);
    const cleanUnload = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);
  });

  it("keeps local fields and the save action available after a retryable save failure", async () => {
    const { document, root, window } = editorFixture();
    const saveWorldDraft = vi.fn().mockRejectedValue(new WorldEditorApiError("network", "offline", null));
    mountWorldEditorPage(root, worldId, { loadWorld: vi.fn().mockResolvedValue(world), saveWorldDraft });
    await settle();
    const premise = document.querySelector<HTMLTextAreaElement>('[name="world.premise"]');
    if (!premise) throw new Error("Premise field missing.");
    premise.value = "Local work survives.";
    premise.dispatchEvent(new window.Event("input", { bubbles: true }));

    document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    await settle();

    expect(premise.value).toBe("Local work survives.");
    expect(premise.disabled).toBe(false);
    expect(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(".overview-form input, .overview-form textarea")
      .every((field) => !field.disabled)).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.disabled).toBe(false);
    const dirtyUnload = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);
    expect(document.querySelector('[data-save-announcement]')?.textContent).toContain("try again");
  });

  it("recovers from conflict in-page while preserving and exporting the local draft", async () => {
    const { document, root, window } = editorFixture();
    const authoritative = {
      ...world,
      draftRevision: 9,
      draftContent: { ...structuredClone(draft), world: { ...draft.world, title: "Authoritative title" } }
    };
    const loadWorld = vi.fn().mockResolvedValueOnce(world).mockResolvedValueOnce(authoritative);
    const saveWorldDraft = vi.fn().mockRejectedValue(
      new WorldEditorApiError("conflict", "The draft changed elsewhere.", 409)
    );
    const copyUnsavedDraft = vi.fn().mockResolvedValue(undefined);
    const downloadUnsavedDraft = vi.fn();
    const confirmReload = vi.fn().mockReturnValue(true);
    mountWorldEditorPage(root, worldId, {
      loadWorld,
      saveWorldDraft,
      copyUnsavedDraft,
      downloadUnsavedDraft,
      confirmReload
    });
    await settle();
    const title = document.querySelector<HTMLInputElement>('[name="world.title"]');
    if (!title) throw new Error("Title field missing.");
    title.value = "Unsaved local title";
    title.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    await settle();

    const conflict = document.querySelector<HTMLElement>('[data-save-conflict]');
    expect(conflict).not.toBeNull();
    expect(conflict?.contains(document.activeElement)).toBe(true);
    expect(title.value).toBe("Unsaved local title");
    expect(document.querySelector('[data-editor-state]')?.textContent).toContain("Conflict");
    expect(document.querySelector('[data-ledger-state]')?.textContent).toContain("Conflict");
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    document.querySelector<HTMLButtonElement>('[data-action="copy-unsaved-draft"]')?.click();
    document.querySelector<HTMLButtonElement>('[data-action="download-unsaved-draft"]')?.click();
    await settle();
    expect(copyUnsavedDraft).toHaveBeenCalledWith(expect.stringContaining('"Unsaved local title"'));
    expect(downloadUnsavedDraft).toHaveBeenCalledWith(
      expect.stringContaining('"Unsaved local title"'),
      expect.stringMatching(/\.json$/)
    );

    document.querySelector<HTMLButtonElement>('[data-action="reload-authoritative-draft"]')?.click();
    await settle();
    expect(confirmReload).toHaveBeenCalledTimes(1);
    expect(loadWorld).toHaveBeenCalledTimes(2);
    expect(title.value).toBe("Authoritative title");
    expect(document.querySelector('[data-save-conflict]')).toBeNull();
  });

  it("ignores a stale load response even when the dependency ignores abort", async () => {
    const { document, root, window } = editorFixture();
    const firstReload = deferred<WorldAggregate>();
    const secondReload = deferred<WorldAggregate>();
    const loadWorld = vi.fn()
      .mockResolvedValueOnce(world)
      .mockReturnValueOnce(firstReload.promise)
      .mockReturnValueOnce(secondReload.promise);
    const saveWorldDraft = vi.fn().mockRejectedValue(
      new WorldEditorApiError("conflict", "The draft changed elsewhere.", 409)
    );
    mountWorldEditorPage(root, worldId, {
      loadWorld,
      saveWorldDraft,
      confirmReload: () => true
    });
    await settle();
    const title = document.querySelector<HTMLInputElement>('[name="world.title"]');
    if (!title) throw new Error("Title field missing.");
    title.value = "Unsaved title";
    title.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    await settle();

    const reload = document.querySelector<HTMLButtonElement>('[data-action="reload-authoritative-draft"]');
    reload?.click();
    reload?.click();
    const newestWorld = {
      ...world,
      draftRevision: 10,
      draftContent: { ...structuredClone(draft), world: { ...draft.world, title: "Newest title" } }
    };
    secondReload.resolve(newestWorld);
    await settle();
    expect(title.value).toBe("Newest title");

    firstReload.resolve({
      ...world,
      draftRevision: 9,
      draftContent: { ...structuredClone(draft), world: { ...draft.world, title: "Stale title" } }
    });
    await settle();

    expect(loadWorld).toHaveBeenCalledTimes(3);
    expect(title.value).toBe("Newest title");
    expect(document.querySelector('[data-draft-ledger]')?.textContent).toContain("Revision 10");
  });

  it("switches all five sections and edits character structure through one master-detail editor", async () => {
    const { document, root, window } = editorFixture();
    const authoredDraft: EditableWorldDraft = {
      ...structuredClone(draft),
      playableCharacters: [{
        id: "mara",
        name: "Mara",
        characterText: "A patient observer.",
        profile: { identity: { pronouns: "she/her" } },
        rpgStats: [{ id: "resolve", value: 7 }],
        defaultTriggers: [{ id: "torch", value: "lit" }],
        importedExtension: { keep: true }
      }]
    };
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft })
    });
    await settle();

    const sections = ["overview", "characters", "canon", "mechanics", "assets"];
    for (const section of sections) {
      document.querySelector<HTMLButtonElement>(`[data-section-target="${section}"]`)?.click();
      expect(document.querySelector(`[data-editor-section="${section}"]`)?.hasAttribute("hidden")).toBe(false);
      expect(document.querySelector(`[data-section-target="${section}"]`)?.getAttribute("aria-current")).toBe("page");
    }

    document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')?.click();
    expect(document.querySelectorAll("[data-collection-editor]")).toHaveLength(1);
    expect(document.querySelector<HTMLInputElement>('[name="structured.name"]')?.value).toBe("Mara");
    expect(document.querySelector<HTMLTextAreaElement>('[name="structured.characterText"]')?.value)
      .toBe("A patient observer.");
    // JSON is left in the advanced field only.
    expect([...document.querySelectorAll("[data-structured-field]")].map((field) => field.getAttribute("name"))).toEqual(["structured.name", "structured.characterText"]);

    const guidance = document.querySelector<HTMLTextAreaElement>('[name="structured.characterText"]');
    if (!guidance) throw new Error("Character guidance field missing.");
    guidance.value = "A decisive observer.";
    guidance.dispatchEvent(new window.Event("input", { bubbles: true }));
    expect(document.querySelector('[data-editor-state]')?.textContent).toContain("Unsaved changes");
  });

  describe("character details", () => {
    const imported = {
      id: "mara", name: "Mara", characterText: "", campaignUse: "playable",
      profile: {
        identity: { aliases: ["The Pilot", "Red"], pronouns: "" }, story: { role: "", background: "She knows every lock.\nAnd every debt." },
        appearance: { hair: "", distinguishingFeatures: [] }, unclassifiedNotes: ""
      },
      rpgStats: [{ name: "Piloting", value: 5, covers: "Boats" }],
      defaultTriggers: [{ id: "debt", name: "Debt", value: "Unpaid", rules: "When she pays" }],
      source: { type: "infinite-worlds-json" }
    };
    async function openCharacter(character: Record<string, unknown>, overrides: Partial<WorldAggregate> = {}) {
      const fixture = editorFixture(), { document, root, window } = fixture;
      const authoredDraft = { ...structuredClone(draft), playableCharacters: [structuredClone(character)] } as EditableWorldDraft;
      const saveWorldDraft = vi.fn().mockResolvedValue(savedResponse(authoredDraft));
      mountWorldEditorPage(root, worldId, { loadWorld: vi.fn().mockResolvedValue({ ...world, ...overrides, draftContent: authoredDraft }), saveWorldDraft });
      await settle();
      document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')!.click();
      const row = (collection: string, field: string) => document.querySelector<HTMLInputElement>(`[data-mechanics-table="${collection}"] [data-row-field="${field}:0"]`);
      const type = (field: HTMLInputElement, value: string) => { field.value = value; field.dispatchEvent(new window.Event("input", { bubbles: true })); };
      return { ...fixture, saveWorldDraft, row, type };
    }

    it("shows an imported profile as text, and its statistics and trackers as rows that save", async () => {
      const { document, saveWorldDraft, row, type } = await openCharacter(imported);
      const summary = document.querySelector("[data-profile-summary]")!;
      expect([...summary.querySelectorAll("dt")].map((term) => [term.textContent, term.nextElementSibling!.textContent])).toEqual([
        ["Aliases", "The Pilot\nRed"], ["Background", "She knows every lock.\nAnd every debt."]
      ]);
      expect([...summary.querySelectorAll("summary")].map((line) => line.textContent)).toEqual(["Identity (1 of 2 filled in)", "Story (1 of 10 filled in)"]);
      expect(summary.querySelector("p")!.textContent).toBe("Without appearance or notes.");
      expect(["name", "value", "note"].map((field) => row("rpgStats", field)!.value)).toEqual(["Piloting", "5", "Boats"]);
      expect(["name", "value", "rules"].map((field) => row("defaultTriggers", field)!.value)).toEqual(["Debt", "Unpaid", "When she pays"]);

      type(row("rpgStats", "value")!, "6");
      type(row("defaultTriggers", "value")!, "Half paid");
      expect(document.querySelector("[data-editor-state]")!.textContent).toContain("Unsaved changes");
      const changed = { ...imported, rpgStats: [{ name: "Piloting", value: 6, covers: "Boats" }], defaultTriggers: [{ id: "debt", name: "Debt", value: "Half paid", rules: "When she pays" }] };
      expect(JSON.parse(document.querySelector<HTMLTextAreaElement>("[data-advanced-json]")!.value)).toEqual(changed);
      document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')!.click();
      await settle();
      expect(saveWorldDraft).toHaveBeenCalledWith(worldId, 8, expect.objectContaining({ playableCharacters: [changed] }), expect.any(AbortSignal));
    });

    it("says when nothing is filled in, and leaves mechanics out for a supporting character without any", async () => {
      const { document } = await openCharacter({ id: "mara", name: "Mara", characterText: "", campaignUse: "supporting", rpgStats: [], defaultTriggers: [] });
      expect(document.querySelector("[data-profile-summary]")!.textContent).toContain("Nothing is filled in yet.");
      expect(document.querySelector("[data-mechanics-table]")).toBeNull();
    });

    it("lets a reader of an archived world turn the rows but not change them", async () => {
      const { document, row } = await openCharacter({ ...imported, rpgStats: Array.from({ length: 51 }, (_, index) => ({ name: `Stat ${index + 1}` })) }, { status: "archived" });
      const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[data-mechanics-table="rpgStats"] wa-button')].find((entry) => entry.textContent === label)!;
      expect(button("Add statistic").disabled).toBe(true);
      expect(button("Previous rows").disabled).toBe(true);
      expect(button("Next rows").disabled).toBe(false);
      button("Next rows").click();
      const last = document.querySelector<HTMLInputElement & { readonly: boolean }>('[data-row-field="name:50"]')!;
      expect(last.value).toBe("Stat 51");
      expect(last.readonly).toBe(true);
      expect(button("Remove").disabled).toBe(true);
      expect(row("defaultTriggers", "value")).toMatchObject({ readonly: true });
    });
  });

  it("switches Canon and Mechanics collections and supports add, reversible remove, and advanced JSON errors", async () => {
    const { document, root } = editorFixture();
    const authoredDraft: EditableWorldDraft = {
      ...structuredClone(draft),
      entities: [{ id: "dome", title: "Western Dome", kind: "location", imported: { keep: true } }],
      relationships: [{ from: "dome", to: "star", kind: "observes" }],
      rpgStats: [{ skill: "Resolve", score: 7 }],
      defaultTriggers: [{ label: "Torch", currentValue: "lit", updateRules: "Reveal path" }],
      eventTriggers: [{ label: "Dusk", when: "sunset", rules: "Open dome" }]
    };
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft })
    });
    await settle();

    document.querySelector<HTMLButtonElement>('[data-section-target="canon"]')?.click();
    expect(document.querySelector('[data-collection-name]')?.textContent).toContain("Entities");
    document.querySelector<HTMLButtonElement>('[data-collection-target="relationships"]')?.click();
    expect(document.querySelector('[data-collection-name]')?.textContent).toContain("Relationships");
    expect(document.querySelector('[data-collection-list]')?.textContent).toContain("dome → star");

    document.querySelector<HTMLButtonElement>('[data-action="add-item"]')?.click();
    expect(document.querySelector('[data-result-count]')?.textContent).toContain("2 of 2");
    document.querySelector<HTMLButtonElement>('[data-action="remove-item"]')?.click();
    expect(document.querySelector('[data-pending-removals]')?.textContent).toContain("removed");
    document.querySelector<HTMLButtonElement>('[data-action="undo-removal"]')?.click();
    expect(document.querySelector('[data-result-count]')?.textContent).toContain("2 of 2");

    const advanced = document.querySelector<HTMLTextAreaElement>('[data-advanced-json]');
    if (!advanced) throw new Error("Advanced JSON field missing.");
    advanced.value = "{";
    document.querySelector<HTMLButtonElement>('[data-action="apply-advanced-json"]')?.click();
    expect(document.getElementById(advanced.getAttribute("aria-describedby") ?? "")?.textContent).toContain("valid JSON");
    expect(document.querySelector('[data-editor-state]')?.textContent).toContain("Invalid input");

    document.querySelector<HTMLButtonElement>('[data-section-target="mechanics"]')?.click();
    for (const collection of ["rpgStats", "defaultTriggers", "eventTriggers"]) {
      document.querySelector<HTMLButtonElement>(`[data-collection-target="${collection}"]`)?.click();
      expect(document.querySelector(`[data-active-collection="${collection}"]`)).not.toBeNull();
    }
  });

  it("preserves numeric stat primitives when structured values are edited", async () => {
    const { document, root, window } = editorFixture();
    const authoredDraft = { ...structuredClone(draft), rpgStats: [{ skill: "Resolve", score: 7, imported: { keep: true } }] };
    const saveWorldDraft = vi.fn().mockResolvedValue(savedResponse(authoredDraft));
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft }),
      saveWorldDraft
    });
    await settle();
    document.querySelector<HTMLButtonElement>('[data-section-target="mechanics"]')?.click();
    const value = document.querySelector<HTMLInputElement>('[name="structured.value"]');
    if (!value) throw new Error("Structured stat value is missing.");

    value.value = "8.5";
    value.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    await settle();

    expect(saveWorldDraft).toHaveBeenCalledWith(worldId, 8, expect.objectContaining({
      rpgStats: [{ skill: "Resolve", score: 8.5, imported: { keep: true } }]
    }), expect.any(AbortSignal));
  });

  it("rejects a non-numeric structured edit for an existing numeric stat", async () => {
    const { document, root, window } = editorFixture();
    const authoredDraft = { ...structuredClone(draft), rpgStats: [{ name: "Resolve", value: 7 }] };
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft })
    });
    await settle();
    document.querySelector<HTMLButtonElement>('[data-section-target="mechanics"]')?.click();
    const value = document.querySelector<HTMLInputElement>('[name="structured.value"]');
    if (!value) throw new Error("Structured stat value is missing.");

    value.value = "many";
    value.dispatchEvent(new window.Event("input", { bubbles: true }));

    const describedError = document.getElementById(value.getAttribute("aria-describedby") ?? "");
    expect(describedError?.textContent).toContain("number");
    expect(value.getAttribute("aria-invalid")).toBe("true");
    expect(document.querySelector('[data-editor-state]')?.textContent).toContain("Invalid input");
    expect(document.querySelector('[data-ledger-state]')?.textContent).toContain("Invalid");
    expect(document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.disabled).toBe(false);
  });

  it("keeps Save actionable and recovers a pending structured error after the user navigates away", async () => {
    const { document, root, window } = editorFixture();
    const authoredDraft = { ...structuredClone(draft), rpgStats: [{ name: "Resolve", value: 7 }] };
    const saveWorldDraft = vi.fn().mockResolvedValue(savedResponse(authoredDraft));
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft }),
      saveWorldDraft
    });
    await settle();
    document.querySelector<HTMLButtonElement>('[data-section-target="mechanics"]')?.click();
    const value = document.querySelector<HTMLInputElement>('[name="structured.value"]');
    const name = document.querySelector<HTMLInputElement>('[name="structured.name"]');
    const save = document.querySelector<HTMLButtonElement>('[data-action="save-draft"]');
    if (!value || !name || !save) throw new Error("Structured stat fixture is incomplete.");

    name.value = "Determination";
    name.dispatchEvent(new window.Event("input", { bubbles: true }));
    value.value = "many";
    value.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-section-target="canon"]')?.click();

    expect(save.disabled).toBe(false);
    save.click();
    await settle();

    expect(saveWorldDraft).not.toHaveBeenCalled();
    expect(document.querySelector('[data-section-target="mechanics"]')?.getAttribute("aria-current")).toBe("page");
    const recoveredValue = document.querySelector<HTMLInputElement>('[name="structured.value"]');
    if (!recoveredValue) throw new Error("Structured stat value was not recovered.");
    expect(recoveredValue.value).toBe("many");
    expect(recoveredValue.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(recoveredValue);
    expect(document.querySelector('[data-save-announcement]')?.textContent).toContain("valid number");

    recoveredValue.value = "8";
    recoveredValue.dispatchEvent(new window.Event("input", { bubbles: true }));
    expect(recoveredValue.hasAttribute("aria-invalid")).toBe(false);
    expect(save.disabled).toBe(false);
  });

  it("clears a pending structured error when its invalid record is removed", async () => {
    const { document, root, window } = editorFixture();
    const authoredDraft = { ...structuredClone(draft), rpgStats: [{ name: "Resolve", value: 7 }, { name: "Focus", value: 4 }] };
    const saveWorldDraft = vi.fn().mockResolvedValue(savedResponse(authoredDraft));
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft }),
      saveWorldDraft
    });
    await settle();
    document.querySelector<HTMLButtonElement>('[data-section-target="mechanics"]')?.click();
    const value = document.querySelector<HTMLInputElement>('[name="structured.value"]');
    if (!value) throw new Error("Structured stat value is missing.");
    value.value = "many";
    value.dispatchEvent(new window.Event("input", { bubbles: true }));

    document.querySelector<HTMLButtonElement>('[data-action="remove-item"]')?.click();
    const save = document.querySelector<HTMLButtonElement>('[data-action="save-draft"]');
    if (!save) throw new Error("Save action is missing.");
    expect(save.disabled).toBe(false);
    save.click();
    await settle();

    expect(saveWorldDraft).toHaveBeenCalledTimes(1);
    expect(saveWorldDraft.mock.calls[0]?.[2].rpgStats).toEqual([{ name: "Focus", value: 4 }]);
  });

  it("keeps a pending error attached to its record when an earlier record is removed", async () => {
    const { document, root, window } = editorFixture();
    const authoredDraft = { ...structuredClone(draft), rpgStats: [{ name: "Resolve", value: 7 }, { name: "Focus", value: 4 }] };
    const saveWorldDraft = vi.fn();
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft }),
      saveWorldDraft
    });
    await settle();
    document.querySelector<HTMLButtonElement>('[data-section-target="mechanics"]')?.click();
    document.querySelector<HTMLButtonElement>('[data-action="select-item"][data-item-index="1"]')?.click();
    const invalidValue = document.querySelector<HTMLInputElement>('[name="structured.value"]');
    if (!invalidValue) throw new Error("Second structured stat value is missing.");
    invalidValue.value = "many";
    invalidValue.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-action="select-item"][data-item-index="0"]')?.click();
    document.querySelector<HTMLButtonElement>('[data-action="remove-item"]')?.click();

    const save = document.querySelector<HTMLButtonElement>('[data-action="save-draft"]');
    if (!save) throw new Error("Save action is missing.");
    expect(save.disabled).toBe(false);
    save.click();
    await settle();

    expect(saveWorldDraft).not.toHaveBeenCalled();
    const recoveredValue = document.querySelector<HTMLInputElement>('[name="structured.value"]');
    expect(recoveredValue?.value).toBe("many");
    expect(document.querySelector('[data-record-detail]')?.textContent).toContain("Focus");
    expect(document.activeElement).toBe(recoveredValue);
  });

  it("does not restore a rejected structured value when an invalid record is removed and undone", async () => {
    const { document, root, window } = editorFixture();
    const authoredDraft = { ...structuredClone(draft), rpgStats: [{ name: "Resolve", value: 7 }] };
    const saveWorldDraft = vi.fn().mockResolvedValue(savedResponse(authoredDraft));
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft }),
      saveWorldDraft
    });
    await settle();
    document.querySelector<HTMLButtonElement>('[data-section-target="mechanics"]')?.click();
    const value = document.querySelector<HTMLInputElement>('[name="structured.value"]');
    if (!value) throw new Error("Structured stat value is missing.");
    value.value = "many";
    value.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-action="remove-item"]')?.click();
    document.querySelector<HTMLButtonElement>('[data-action="undo-removal"]')?.click();

    expect(document.querySelector<HTMLInputElement>('[name="structured.value"]')?.value).toBe("7");
    expect(document.querySelector('[name="structured.value"]')?.hasAttribute("aria-invalid")).toBe(false);
    const save = document.querySelector<HTMLButtonElement>('[data-action="save-draft"]');
    if (!save) throw new Error("Save action is missing.");
    save.click();
    await settle();
    expect(saveWorldDraft).toHaveBeenCalledTimes(1);
  });

  it("keeps a pending structured error attached to its record when another record is added", async () => {
    const { document, root, window } = editorFixture();
    const authoredDraft = { ...structuredClone(draft), rpgStats: [{ name: "Resolve", value: 7 }] };
    const saveWorldDraft = vi.fn();
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft }),
      saveWorldDraft
    });
    await settle();
    document.querySelector<HTMLButtonElement>('[data-section-target="mechanics"]')?.click();
    const value = document.querySelector<HTMLInputElement>('[name="structured.value"]');
    if (!value) throw new Error("Structured stat value is missing.");
    value.value = "many";
    value.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-action="add-item"]')?.click();

    const save = document.querySelector<HTMLButtonElement>('[data-action="save-draft"]');
    if (!save) throw new Error("Save action is missing.");
    expect(save.disabled).toBe(false);
    save.click();
    await settle();

    expect(saveWorldDraft).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLInputElement>('[name="structured.value"]')?.value).toBe("many");
    expect(document.querySelector('[data-record-detail]')?.textContent).toContain("Resolve");
  });

  it("preserves unrelated pending recovery when the assets collection is replaced through advanced JSON", async () => {
    const { document, root, window } = editorFixture();
    const authoredDraft = {
      ...structuredClone(draft),
      rpgStats: [{ name: "Resolve", value: 7 }],
      assets: [{ id: "old-asset", filename: "old.webp" }]
    };
    const saveWorldDraft = vi.fn();
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft }),
      saveWorldDraft
    });
    await settle();
    document.querySelector<HTMLButtonElement>('[data-section-target="mechanics"]')?.click();
    const value = document.querySelector<HTMLInputElement>('[name="structured.value"]');
    if (!value) throw new Error("Structured stat value is missing.");
    value.value = "many";
    value.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-section-target="assets"]')?.click();
    const assetsJson = document.querySelector<HTMLTextAreaElement>('[data-collection-json]');
    if (!assetsJson) throw new Error("Assets collection JSON is missing.");
    assetsJson.value = '[{"id":"new-asset","filename":"new.webp"}]';
    document.querySelector<HTMLButtonElement>('[data-action="apply-collection-json"]')?.click();

    const save = document.querySelector<HTMLButtonElement>('[data-action="save-draft"]');
    if (!save) throw new Error("Save action is missing.");
    expect(save.disabled).toBe(false);
    save.click();
    await settle();

    expect(saveWorldDraft).not.toHaveBeenCalled();
    expect(document.querySelector('[data-section-target="mechanics"]')?.getAttribute("aria-current")).toBe("page");
    expect(document.querySelector<HTMLInputElement>('[name="structured.value"]')?.value).toBe("many");
  });

  it("updates only collection results during sequential search input while retaining focus and unapplied detail DOM", async () => {
    const { document, root, window } = editorFixture();
    const entities = Array.from({ length: 150 }, (_, index) => ({
      id: `entity-${index}`,
      name: index === 149 ? "Needle Observatory" : `Atlas Entity ${index}`,
      type: "location"
    }));
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: { ...structuredClone(draft), entities } })
    });
    await settle();
    document.querySelector<HTMLButtonElement>('[data-section-target="canon"]')?.click();

    expect(document.querySelectorAll("[data-collection-row]")).toHaveLength(100);
    expect(document.querySelector('[data-result-count]')?.textContent).toContain("100 of 150");
    const search = document.querySelector<HTMLInputElement>('[data-collection-search]');
    const detail = document.querySelector<HTMLElement>('[data-record-detail]');
    const advanced = document.querySelector<HTMLTextAreaElement>('[data-advanced-json]');
    if (!search || !detail || !advanced) throw new Error("Collection search fixture is incomplete.");
    advanced.value = '{"unapplied":true}';
    search.focus();

    for (const query of ["N", "Needle"]) {
      search.value = query;
      search.dispatchEvent(new window.Event("input", { bubbles: true }));
      expect(document.querySelector('[data-collection-search]')).toBe(search);
      expect(document.activeElement).toBe(search);
      expect(document.querySelector('[data-record-detail]')).toBe(detail);
      expect(document.querySelector<HTMLTextAreaElement>('[data-advanced-json]')).toBe(advanced);
      expect(advanced.value).toBe('{"unapplied":true}');
    }

    expect(document.querySelectorAll("[data-collection-row]")).toHaveLength(1);
    expect(document.querySelector('[data-result-count]')?.textContent).toContain("1 of 150");
    expect(document.querySelector('[data-collection-list]')?.textContent).toContain("Needle Observatory");
  });

  it("preserves invalid selected-record JSON and its error while collection search changes", async () => {
    const { document, root, window } = editorFixture();
    const entities = [{ name: "Western Dome" }, { name: "Eastern Dome" }];
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: { ...structuredClone(draft), entities } })
    });
    await settle();
    document.querySelector<HTMLButtonElement>('[data-section-target="canon"]')?.click();
    const detail = document.querySelector<HTMLElement>('[data-record-detail]');
    const advanced = document.querySelector<HTMLTextAreaElement>('[data-advanced-json]');
    const search = document.querySelector<HTMLInputElement>('[data-collection-search]');
    if (!detail || !advanced || !search) throw new Error("Collection detail fixture is incomplete.");
    advanced.value = "{";
    document.querySelector<HTMLButtonElement>('[data-action="apply-advanced-json"]')?.click();
    const errorId = advanced.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(errorId)?.textContent).toContain("valid JSON");

    search.value = "Eastern";
    search.dispatchEvent(new window.Event("input", { bubbles: true }));

    expect(document.querySelector('[data-record-detail]')).toBe(detail);
    expect(advanced.value).toBe("{");
    expect(document.getElementById(errorId)?.textContent).toContain("valid JSON");
  });

  it("saves defaults and assets JSON together", async () => {
    const { document, root, window } = editorFixture();
    const authoredDraft: EditableWorldDraft = {
      ...structuredClone(draft),
      assets: [{ id: "asset-1", filename: "observatory.webp", retained: true }],
      defaults: { startingLocation: "dome", imported: { keep: true } }
    };
    const saveWorldDraft = vi.fn().mockResolvedValue(savedResponse(authoredDraft));
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, imageUrl: "/api/v1/assets/current", draftContent: authoredDraft }),
      saveWorldDraft
    });
    await settle();

    document.querySelector<HTMLButtonElement>('[data-section-target="mechanics"]')?.click();
    const defaults = document.querySelector<HTMLTextAreaElement>('[data-defaults-json]');
    if (!defaults) throw new Error("Defaults JSON field missing.");
    expect(defaults.value).toContain('"imported"');
    defaults.value = '{"startingLocation":"western-dome","imported":{"keep":true}}';
    document.querySelector<HTMLButtonElement>('[data-action="apply-defaults-json"]')?.click();

    document.querySelector<HTMLButtonElement>('[data-section-target="assets"]')?.click();
    expect(document.querySelector<HTMLImageElement>('[data-cover-art]')?.src).toContain("/api/v1/assets/current");
    expect(document.querySelector('[data-collection-list]')?.textContent).toContain("observatory.webp");
    const assetsJson = document.querySelector<HTMLTextAreaElement>('[data-collection-json]');
    if (!assetsJson) throw new Error("Assets JSON field missing.");
    assetsJson.value = '[{"id":"asset-1","filename":"observatory.webp","retained":true},{"legacy":"preserved"}]';
    document.querySelector<HTMLButtonElement>('[data-action="apply-collection-json"]')?.click();
    expect(document.querySelector('[data-result-count]')?.textContent).toContain("2 of 2");
    document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    await settle();

    expect(saveWorldDraft).toHaveBeenCalledTimes(1);
    expect(saveWorldDraft).toHaveBeenCalledWith(worldId, 8, expect.objectContaining({
      assets: [
        { id: "asset-1", filename: "observatory.webp", retained: true },
        { legacy: "preserved" }
      ],
      defaults: { startingLocation: "western-dome", imported: { keep: true } }
    }), expect.any(AbortSignal));
    expect(document.querySelector('[data-editor-state]')?.textContent).toContain("Draft saved");
  });

  it("publishes only the saved draft and shows the new version", async () => {
    const { document, root, window } = editorFixture();
    const playable = { ...structuredClone(draft), playableCharacters: [reviewedCharacter("hero", "Mara", { campaignUse: "playable" })] };
    const version = { id: "v1", versionNumber: 1, sourceHash: null, releaseNotes: "", createdFromRevision: 8, publishedAt: "2026-08-12T12:00:00.000Z", createdAt: "2026-08-12T12:00:00.000Z", deletable: true, deletionBlockers: null, detachments: null } as unknown as WorldAggregate["versions"][number];
    const loadWorld = vi.fn().mockResolvedValueOnce({ ...world, draftContent: playable }).mockResolvedValue({ ...world, draftContent: playable, status: "active", versions: [version] });
    const api = { ...worldApi, publish: vi.fn().mockResolvedValue({ versionNumber: 1 }), shares: vi.fn().mockResolvedValue([]), coverJob: vi.fn().mockResolvedValue(null), removeVersion: vi.fn().mockResolvedValue({}) };
    const mounted = mountWorldEditorPage(root, worldId, { loadWorld, worldApi: api });
    await settle();
    document.querySelector<HTMLElement>('[data-section-index] [data-section-target="publish"]')!.click();
    const publish = document.querySelector<HTMLButtonElement>('[data-action="publish-world"]')!, title = document.querySelector<HTMLInputElement>('[name="world.title"]')!;

    title.value = "Typed but not saved";
    title.dispatchEvent(new window.Event("input", { bubbles: true }));
    expect(publish.disabled).toBe(true);
    expect(document.querySelector(".world-publish-note")!.textContent).toBe("Save the draft first. Only the saved draft is published.");
    title.value = draft.world.title;
    title.dispatchEvent(new window.Event("input", { bubbles: true }));
    mounted.dispose();

    const again = editorFixture();
    loadWorld.mockReset().mockResolvedValueOnce({ ...world, draftContent: playable }).mockResolvedValue({ ...world, draftContent: playable, status: "active", versions: [version] });
    mountWorldEditorPage(again.root, worldId, { loadWorld, worldApi: api });
    await settle();
    again.document.querySelector<HTMLElement>('[data-section-index] [data-section-target="publish"]')!.click();
    again.document.querySelector<HTMLElement>('[data-action="publish-world"]')!.click();
    await vi.waitFor(() => expect(again.document.querySelector("[data-save-announcement]")!.textContent).toBe("Version 1 is published. Campaigns stay on the version they use until you move them."));
    expect(api.publish).toHaveBeenCalledWith(worldId, 8, "");
    expect(again.document.querySelector("[data-version-context]")!.textContent).toContain("1 published version · Latest v1");
    expect(again.document.querySelector("[data-world-version]")!.textContent).toContain("Version 1");
    expect(again.document.querySelector("[data-section-heading]")!.textContent).toBe("Publish & versions");
  });

  it("puts suggested characters into the draft without saving it", async () => {
    const { document, root } = editorFixture();
    installDialogs(document);
    const saveWorldDraft = vi.fn(), character = reviewedCharacter("generated", "Ines", { campaignUse: "supporting" });
    const castApi = {
      suggestCastPreview: vi.fn().mockResolvedValue({ seeds: [{ seedId: "one", name: "Ines", role: "Keeper", concept: "Keeps the lamps." }] }),
      generateCharacterPreview: vi.fn().mockResolvedValue({ character })
    };
    mountWorldEditorPage(root, worldId, { loadWorld: vi.fn().mockResolvedValue(world), saveWorldDraft, castApi: castApi as never });
    await settle();
    document.querySelector<HTMLElement>('[data-section-target="characters"]')!.click();
    document.querySelector<HTMLElement>('[data-action="suggest-cast"]')!.click();
    const press = (label: string) => [...document.querySelectorAll<HTMLElement>(".suggest-cast wa-button")].find((button) => button.textContent === label)!.click();
    press("Suggest characters");
    await vi.waitFor(() => expect(document.querySelector(".suggest-cast-row")).not.toBeNull());
    expect(castApi.suggestCastPreview).toHaveBeenCalledWith({ content: draft, count: 5 }, expect.any(AbortSignal));
    press("Write the selected characters");
    await vi.waitFor(() => expect(document.querySelector(".suggest-cast-status")!.textContent).toContain("The characters are ready"));
    press("Add to the draft");

    expect(document.querySelector(".suggest-cast")).toBeNull();
    expect(document.querySelector('[data-roster-list="startsInStory"]')!.textContent).toContain("Ines");
    expect(document.querySelector("[data-save-announcement]")!.textContent).toBe("1 character added to the draft. Save the draft to keep them.");
    expect(document.querySelector("[data-editor-state]")!.textContent).toBe("Unsaved changes · 1 character");
    expect(saveWorldDraft).not.toHaveBeenCalled();
    await settle();
    expect((document.activeElement as HTMLElement).dataset.itemIndex).toBe(String(draft.playableCharacters.length));
  });

  it("can delete a world that was just renamed, and leaves without a question about unsaved changes", async () => {
    const { document, root, window } = editorFixture(), navigate = vi.fn(), remove = vi.fn().mockResolvedValue(null);
    installDialogs(document);
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue(world), navigate, worldApi: { ...worldApi, remove, shares: vi.fn().mockResolvedValue([]), coverJob: vi.fn().mockResolvedValue(null) },
      saveWorldDraft: vi.fn(async (_id: string, _revision: number, content: EditableWorldDraft) => savedResponse(content))
    });
    await settle();
    const title = document.querySelector<HTMLInputElement>('[name="world.title"]')!, rename = (value: string) => { title.value = value; title.dispatchEvent(new window.Event("input", { bubbles: true })); };
    rename("The Quiet Observatory");
    document.querySelector<HTMLElement>('[data-action="save-draft"]')!.click();
    await settle();
    expect(document.querySelector("h1")!.textContent).toBe("The Quiet Observatory");
    rename("Not saved");
    document.querySelector<HTMLElement>('[data-section-index] [data-section-target="publish"]')!.click();
    document.querySelector<HTMLElement>('[data-action="delete-world"]')!.click();
    const question = document.querySelector<HTMLElement>("dialog[open]")!, typed = question.querySelector<HTMLInputElement>("wa-input")!;
    typed.value = "The Quiet Observatory";
    typed.dispatchEvent(new window.Event("input", { bubbles: true }));
    [...question.querySelectorAll<HTMLElement>("wa-button")].find((button) => button.textContent === "Delete world")!.click();
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith("/app/worlds"));
    expect(remove).toHaveBeenCalledWith(worldId, "The Quiet Observatory");
    const leaving = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(false);
  });

  it("edits root and world extras without exposing or mutating known schema fields", async () => {
    const { document, root } = editorFixture();
    const authoredDraft: EditableWorldDraft = {
      ...structuredClone(draft),
      importedRoot: { source: "archive" },
      world: { ...draft.world, importedWorld: { constellation: "glass" } }
    };
    const saveWorldDraft = vi.fn().mockImplementation(async (_id, _revision, content) => savedResponse(content));
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft }),
      saveWorldDraft
    });
    await settle();

    const rootJson = document.querySelector<HTMLTextAreaElement>("[data-root-extras-json]");
    const worldJson = document.querySelector<HTMLTextAreaElement>("[data-world-extras-json]");
    if (!rootJson || !worldJson) throw new Error("Unknown-property editors are missing.");
    expect(rootJson.value).toContain('"importedRoot"');
    expect(rootJson.value).not.toContain('"schemaVersion"');
    expect(rootJson.value).not.toContain('"world"');
    expect(worldJson.value).toContain('"importedWorld"');
    expect(worldJson.value).not.toContain('"title"');

    rootJson.value = '{"schemaVersion":99,"world":{"title":"Injected"},"importedRoot":{"source":"edited"},"newRoot":true}';
    document.querySelector<HTMLButtonElement>('[data-action="apply-root-extras-json"]')?.click();
    worldJson.value = '{"title":"Injected","importedWorld":{"constellation":"edited"},"newWorld":["kept"]}';
    document.querySelector<HTMLButtonElement>('[data-action="apply-world-extras-json"]')?.click();
    document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    await settle();

    expect(saveWorldDraft).toHaveBeenCalledWith(worldId, 8, expect.objectContaining({
      schemaVersion: 5,
      importedRoot: { source: "edited" },
      newRoot: true,
      world: expect.objectContaining({
        title: "The Glass Observatory",
        importedWorld: { constellation: "edited" },
        newWorld: ["kept"]
      })
    }), expect.any(AbortSignal));
  });

  it("associates structured and every advanced JSON error with its invalid control", async () => {
    const { document, root, window } = editorFixture();
    const authoredDraft: EditableWorldDraft = {
      ...structuredClone(draft),
      entities: [{ name: "Western Dome" }],
      rpgStats: [{ name: "Resolve", value: 7 }],
      assets: [{ id: "asset-1" }]
    };
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft })
    });
    await settle();

    const assertInvalidAssociation = (control: HTMLTextAreaElement | HTMLInputElement) => {
      expect(control.getAttribute("aria-invalid")).toBe("true");
      expect(fieldError(control)).not.toBe("");
    };

    for (const selector of ["[data-root-extras-json]", "[data-world-extras-json]"]) {
      const control = document.querySelector<HTMLTextAreaElement>(selector);
      if (!control) throw new Error(`Missing JSON control ${selector}.`);
      control.value = "{";
      control.dispatchEvent(new window.Event("input", { bubbles: true }));
      assertInvalidAssociation(control);
    }

    document.querySelector<HTMLButtonElement>('[data-section-target="mechanics"]')?.click();
    const statValue = document.querySelector<HTMLInputElement>('[name="structured.value"]');
    if (!statValue) throw new Error("Structured stat value is missing.");
    statValue.value = "seven";
    statValue.dispatchEvent(new window.Event("input", { bubbles: true }));
    assertInvalidAssociation(statValue);

    document.querySelector<HTMLButtonElement>('[data-section-target="canon"]')?.click();
    const recordJson = document.querySelector<HTMLTextAreaElement>("[data-advanced-json]");
    if (!recordJson) throw new Error("Record JSON field missing.");
    recordJson.value = "{";
    recordJson.dispatchEvent(new window.Event("input", { bubbles: true }));
    assertInvalidAssociation(recordJson);

    document.querySelector<HTMLButtonElement>('[data-section-target="mechanics"]')?.click();
    const defaultsJson = document.querySelector<HTMLTextAreaElement>("[data-defaults-json]");
    if (!defaultsJson) throw new Error("Defaults JSON field missing.");
    defaultsJson.value = "{";
    defaultsJson.dispatchEvent(new window.Event("input", { bubbles: true }));
    assertInvalidAssociation(defaultsJson);

    document.querySelector<HTMLButtonElement>('[data-section-target="assets"]')?.click();
    const assetsJson = document.querySelector<HTMLTextAreaElement>("[data-collection-json]");
    if (!assetsJson) throw new Error("Assets JSON field missing.");
    assetsJson.value = "{";
    assetsJson.dispatchEvent(new window.Event("input", { bubbles: true }));
    assertInvalidAssociation(assetsJson);
  });

  it("returns to and focuses the first invalid advanced JSON control", async () => {
    const { document, root, window } = editorFixture();
    const authoredDraft = { ...structuredClone(draft), entities: [{ name: "Western Dome" }] };
    const saveWorldDraft = vi.fn();
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft }),
      saveWorldDraft
    });
    await settle();
    document.querySelector<HTMLButtonElement>('[data-section-target="canon"]')?.click();
    const advanced = document.querySelector<HTMLTextAreaElement>("[data-advanced-json]");
    if (!advanced) throw new Error("Advanced JSON field missing.");
    advanced.value = "{";
    advanced.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-section-target="overview"]')?.click();

    document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    await settle();

    const recovered = document.querySelector<HTMLTextAreaElement>("[data-advanced-json]");
    expect(saveWorldDraft).not.toHaveBeenCalled();
    expect(document.querySelector('[data-section-target="canon"]')?.getAttribute("aria-current")).toBe("page");
    expect(recovered?.value).toBe("{");
    expect(recovered?.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(recovered);
  });

  it("treats raw advanced JSON as protected local work until it is applied or discarded", async () => {
    const { document, root, window } = editorFixture();
    const authoredDraft = { ...structuredClone(draft), entities: [{ name: "Western Dome" }] };
    const saveWorldDraft = vi.fn();
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft }),
      saveWorldDraft
    });
    await settle();
    document.querySelector<HTMLButtonElement>('[data-section-target="canon"]')?.click();
    const advanced = document.querySelector<HTMLTextAreaElement>("[data-advanced-json]");
    if (!advanced) throw new Error("Advanced JSON field missing.");
    advanced.value = '{"name":"Unapplied local name"}';
    advanced.dispatchEvent(new window.Event("input", { bubbles: true }));

    expect(document.querySelector('[data-editor-state]')?.textContent).toContain("Unsaved JSON");
    const dirtyUnload = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);

    document.querySelector<HTMLButtonElement>('[data-section-target="overview"]')?.click();
    document.querySelector<HTMLButtonElement>('[data-section-target="canon"]')?.click();
    const recovered = document.querySelector<HTMLTextAreaElement>("[data-advanced-json]");
    expect(recovered?.value).toBe('{"name":"Unapplied local name"}');

    document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    await settle();
    expect(saveWorldDraft).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(recovered);
    expect(recovered?.value).toBe('{"name":"Unapplied local name"}');
    expect(recovered?.getAttribute("hint")).toContain("Apply or discard");

    document.querySelector<HTMLButtonElement>('[data-record-detail] [data-action="discard-json"]')?.click();
    expect(document.querySelector<HTMLTextAreaElement>("[data-advanced-json]")?.value).toContain('"Western Dome"');
    const cleanUnload = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);
  });

  it("opens Add from the current unsaved draft and applies one accepted character only before explicit save", async () => {
    const { document, root, window } = editorFixture();
    const handoff = handoffStore();
    const navigate = vi.fn();
    const saveWorldDraft = vi.fn().mockImplementation(async (_id, _revision, content) => savedResponse(content));
    const authoredDraft = {
      ...structuredClone(draft),
      safeRootLore: { archive: "kept" },
      ownerUserId: "must-not-cross",
      world: {
        ...draft.world,
        safeWorldLore: { constellation: "kept", accessToken: "must-not-cross" }
      }
    } as EditableWorldDraft;
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft }),
      saveWorldDraft,
      characterSessionStore: handoff.store,
      characterWorkflowIdFactory: () => "editor-workflow-add",
      navigate
    });
    await settle();
    const premise = document.querySelector<HTMLTextAreaElement>('[name="world.premise"]');
    if (!premise) throw new Error("Premise field missing.");
    premise.value = "Unsaved glass remembers every visitor.";
    premise.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')?.click();

    addCharacter(document);

    const session = handoff.sessions.get("editor-handoff-1");
    expect(session).toMatchObject({
      origin: "world-editor",
      mode: "create",
      workflowId: "editor-workflow-add",
      parentRoute: `/app/worlds/${worldId}`,
      expectedWorldRevision: 8,
      candidate: null,
      rosterSummaries: []
    });
    expect(session?.parentDraft).toMatchObject({
      safeRootLore: { archive: "kept" },
      world: {
        premise: "Unsaved glass remembers every visitor.",
        safeWorldLore: { constellation: "kept" }
      }
    });
    expect(session?.worldContext).toEqual(session?.parentDraft);
    expect(session?.parentDraft).not.toBe(authoredDraft);
    expect(JSON.stringify(session)).not.toMatch(/ownerUserId|accessToken|must-not-cross/u);
    expect(navigate).toHaveBeenCalledWith("/app/characters/editor-handoff-1");
    expect(saveWorldDraft).not.toHaveBeenCalled();

    if (!session) throw new Error("Add handoff missing.");
    expect(handoff.store.complete(session.key, session.workflowId, {
      status: "accepted",
      candidate: reviewedCharacter("mara", "Mara", { safeCharacterLore: { oath: "North" } }) as never
    })).toBe(true);
    window.dispatchEvent(new window.Event("pageshow"));

    expect(document.querySelector('[data-collection-list]')?.textContent).toContain("Mara");
    expect(document.querySelector('[data-editor-state]')?.textContent).toContain("Unsaved changes");
    expect(saveWorldDraft).not.toHaveBeenCalled();
    window.dispatchEvent(new window.Event("pageshow"));
    expect(document.querySelectorAll("[data-collection-row]")).toHaveLength(1);
    expect(handoff.store.consume).toHaveBeenCalledTimes(1);

    document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    await settle();
    expect(saveWorldDraft).toHaveBeenCalledWith(worldId, 8, expect.objectContaining({
      safeRootLore: { archive: "kept" },
      playableCharacters: [expect.objectContaining({
        id: "mara",
        safeCharacterLore: { oath: "North" }
      })]
    }), expect.any(AbortSignal));
  });

  it("restores an opaque live handoff after disposal/remount and preserves revision conflict recovery", async () => {
    const fixture = editorFixture();
    const handoff = handoffStore();
    const pointer = handoffPointerStore();
    const navigate = vi.fn();
    const first = mountWorldEditorPage(fixture.root, worldId, {
      loadWorld: vi.fn().mockResolvedValue(world),
      characterSessionStore: handoff.store,
      characterHandoffPointerStore: pointer.store,
      characterWorkflowIdFactory: () => "editor-remount-workflow",
      navigate
    });
    await settle();
    const premise = fixture.document.querySelector<HTMLTextAreaElement>('[name="world.premise"]');
    if (!premise) throw new Error("Premise field missing.");
    premise.value = "Unsaved before the production navigation.";
    premise.dispatchEvent(new fixture.window.Event("input", { bubbles: true }));
    fixture.document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')?.click();
    addCharacter(fixture.document);
    const session = handoff.sessions.get("editor-handoff-1");
    if (!session) throw new Error("Remount handoff missing.");
    expect(pointer.store.write).toHaveBeenCalledWith(worldId, {
      key: session.key,
      workflowId: session.workflowId
    });
    expect(JSON.stringify(pointer.pointers.get(worldId))).not.toContain("parentDraft");
    first.dispose();

    expect(handoff.store.complete(session.key, session.workflowId, {
      status: "accepted",
      candidate: reviewedCharacter("remounted", "Remounted") as never
    })).toBe(true);
    const conflict = new WorldEditorApiError("conflict", "The draft changed elsewhere.", 409);
    const saveWorldDraft = vi.fn()
      .mockRejectedValueOnce(conflict)
      .mockImplementationOnce(async (_id, _revision, content) => savedResponse(content));
    const remounted = mountWorldEditorPage(fixture.root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({
        ...world,
        draftRevision: 11,
        draftContent: { ...structuredClone(draft), world: { ...draft.world, premise: "Newer authority" } }
      }),
      saveWorldDraft,
      characterSessionStore: handoff.store,
      characterHandoffPointerStore: pointer.store,
      navigate
    });
    await settle();

    expect(fixture.document.querySelector('[name="world.premise"]')).toHaveProperty(
      "value",
      "Unsaved before the production navigation."
    );
    fixture.document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')?.click();
    expect(fixture.document.querySelector('[data-collection-list]')?.textContent).toContain("Remounted");
    expect(handoff.store.consume).toHaveBeenCalledTimes(1);
    expect(pointer.pointers.has(worldId)).toBe(false);

    fixture.document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    await settle();
    expect(saveWorldDraft).toHaveBeenNthCalledWith(1, worldId, 8, expect.objectContaining({
      playableCharacters: [expect.objectContaining({ id: "remounted" })]
    }), expect.any(AbortSignal));
    expect(fixture.document.querySelector('[data-save-conflict]')).not.toBeNull();
    expect(fixture.document.querySelector('[data-collection-list]')?.textContent).toContain("Remounted");

    fixture.document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    await settle();
    expect(saveWorldDraft).toHaveBeenNthCalledWith(2, worldId, 8, expect.any(Object), expect.any(AbortSignal));
    expect(fixture.document.querySelector('[data-save-conflict]')).toBeNull();
    remounted.dispose();
  });

  it("restores the parent draft and clears the pointer after a remounted cancellation", async () => {
    const fixture = editorFixture();
    const handoff = handoffStore();
    const pointer = handoffPointerStore();
    const first = mountWorldEditorPage(fixture.root, worldId, {
      loadWorld: vi.fn().mockResolvedValue(world),
      characterSessionStore: handoff.store,
      characterHandoffPointerStore: pointer.store,
      characterWorkflowIdFactory: () => "editor-cancel-workflow",
      navigate: vi.fn()
    });
    await settle();
    const premise = fixture.document.querySelector<HTMLTextAreaElement>('[name="world.premise"]');
    if (!premise) throw new Error("Premise field missing.");
    premise.value = "Unsaved before cancellation.";
    premise.dispatchEvent(new fixture.window.Event("input", { bubbles: true }));
    fixture.document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')?.click();
    addCharacter(fixture.document);
    const session = handoff.sessions.get("editor-handoff-1");
    if (!session) throw new Error("Cancellation handoff missing.");
    first.dispose();
    expect(handoff.store.complete(session.key, session.workflowId, { status: "cancelled" })).toBe(true);

    const saveWorldDraft = vi.fn().mockImplementation(async (_id, _revision, content) => savedResponse(content));
    mountWorldEditorPage(fixture.root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftRevision: 11 }),
      saveWorldDraft,
      characterSessionStore: handoff.store,
      characterHandoffPointerStore: pointer.store
    });
    await settle();

    expect(fixture.document.querySelector('[name="world.premise"]')).toHaveProperty("value", "Unsaved before cancellation.");
    expect(pointer.pointers.has(worldId)).toBe(false);
    expect(handoff.store.consume).toHaveBeenCalledTimes(1);
    fixture.document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    await settle();
    expect(saveWorldDraft).toHaveBeenCalledWith(worldId, 8, expect.any(Object), expect.any(AbortSignal));
  });

  it.each([
    ["missing", "Character session unavailable", true, false],
    ["expired", "Character session unavailable", true, false],
    ["mismatch", "does not match this world editor", true, true],
    ["workflow mismatch", "does not match this world editor", true, true],
    ["pending", "has not returned a result yet", false, true]
  ] as const)("renders safe %s remount recovery without silently applying stale handoffs", async (
    outcome,
    message,
    pointerCleared,
    sessionPreserved
  ) => {
    const fixture = editorFixture();
    const handoff = handoffStore();
    const pointer = handoffPointerStore();
    const created = handoff.store.create({
      origin: "world-editor",
      mode: "create",
      workflowId: `editor-${outcome}`,
      parentRoute: `/app/worlds/${worldId}`,
      expectedWorldRevision: 8,
      parentDraft: structuredClone(draft),
      worldContext: structuredClone(draft),
      rosterSummaries: [],
      candidate: null
    });
    pointer.store.write(worldId, { key: created.key, workflowId: created.workflowId });
    if (outcome === "missing") handoff.sessions.delete(created.key);
    if (outcome === "expired") {
      handoff.expire();
      handoff.sessions.delete(created.key);
    }
    if (outcome === "mismatch") handoff.sessions.get(created.key)!.origin = "world-creation";
    if (outcome === "workflow mismatch") pointer.pointers.set(worldId, {
      key: created.key,
      workflowId: "different-workflow"
    });

    mountWorldEditorPage(fixture.root, worldId, {
      loadWorld: vi.fn().mockResolvedValue(world),
      characterSessionStore: handoff.store,
      characterHandoffPointerStore: pointer.store
    });
    await settle();

    expect(fixture.document.querySelector('[data-character-handoff-error]')?.textContent).toContain(message);
    expect(fixture.document.querySelectorAll("[data-collection-row]")).toHaveLength(0);
    expect(pointer.pointers.has(worldId)).toBe(!pointerCleared);
    expect(handoff.sessions.has(created.key)).toBe(sessionPreserved);
    expect(handoff.store.consume).not.toHaveBeenCalled();
  });

  it("opens Edit with a local candidate and replaces only that character", async () => {
    const { document, root, window } = editorFixture();
    const handoff = handoffStore();
    const saveWorldDraft = vi.fn().mockImplementation(async (_id, _revision, content) => savedResponse(content));
    const authoredDraft = {
      ...structuredClone(draft),
      playableCharacters: [
        reviewedCharacter("keeper", "Keeper", { importedExtension: { keep: true } }),
        reviewedCharacter("scout", "Scout")
      ]
    } as EditableWorldDraft;
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: authoredDraft }),
      saveWorldDraft,
      characterSessionStore: handoff.store,
      characterWorkflowIdFactory: () => "editor-workflow-edit",
      navigate: vi.fn()
    });
    await settle();
    document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')?.click();

    document.querySelector<HTMLButtonElement>('[data-action="edit-character"]')?.click();
    const session = handoff.sessions.get("editor-handoff-1");
    expect(session).toMatchObject({
      origin: "world-editor",
      mode: "edit",
      expectedWorldRevision: 8,
      candidate: expect.objectContaining({ id: "keeper", importedExtension: { keep: true } })
    });
    if (!session) throw new Error("Edit handoff missing.");
    expect(handoff.store.complete(session.key, session.workflowId, {
      status: "accepted",
      candidate: reviewedCharacter("keeper", "Keeper Prime", { importedExtension: { keep: true } }) as never
    })).toBe(true);
    window.dispatchEvent(new window.Event("pageshow"));

    expect(document.querySelector('[data-collection-list]')?.textContent).toContain("Keeper Prime");
    expect(document.querySelector('[data-collection-list]')?.textContent).toContain("Scout");
    expect(document.querySelectorAll("[data-collection-row]")).toHaveLength(2);
    document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')?.click();
    await vi.waitFor(() => expect(saveWorldDraft).toHaveBeenCalledOnce());
    expect(saveWorldDraft.mock.calls[0]?.[2].playableCharacters).toEqual([
      expect.objectContaining({ id: "keeper", name: "Keeper Prime", importedExtension: { keep: true } }), expect.objectContaining({ id: "scout" })
    ]);
  });

  it("leaves the unsaved draft unchanged for cancellation, expiry, mismatches, and disposal", async () => {
    for (const outcome of ["cancelled", "expired", "origin", "workflow", "disposed"] as const) {
      const { document, root, window } = editorFixture();
      const handoff = handoffStore();
      const mounted = mountWorldEditorPage(root, worldId, {
        loadWorld: vi.fn().mockResolvedValue(world),
        characterSessionStore: handoff.store,
        characterWorkflowIdFactory: () => "editor-workflow-safe",
        navigate: vi.fn()
      });
      await settle();
      document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')?.click();
      addCharacter(document);
      const session = handoff.sessions.get("editor-handoff-1");
      if (!session) throw new Error(`${outcome} handoff missing.`);
      if (outcome === "cancelled") {
        handoff.store.complete(session.key, session.workflowId, { status: "cancelled" });
      } else {
        handoff.store.complete(session.key, session.workflowId, {
          status: "accepted",
          candidate: reviewedCharacter(outcome, outcome) as never
        });
      }
      if (outcome === "expired") handoff.expire();
      if (outcome === "origin") session.origin = "world-creation";
      if (outcome === "workflow") session.workflowId = "different-workflow";
      if (outcome === "disposed") mounted.dispose();

      window.dispatchEvent(new window.Event("pageshow"));

      expect(document.querySelectorAll("[data-collection-row]"), outcome).toHaveLength(0);
      if (outcome === "cancelled") expect(handoff.store.consume).toHaveBeenCalledTimes(1);
      else expect(handoff.store.consume).not.toHaveBeenCalled();
      mounted.dispose();
    }
  });

  it("inspects malformed results, resets them before return, and applies one valid replacement", async () => {
    const { document, root, window } = editorFixture();
    const handoff = handoffStore();
    const navigate = vi.fn();
    mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue(world),
      characterSessionStore: handoff.store,
      characterWorkflowIdFactory: () => "editor-workflow-invalid",
      navigate
    });
    await settle();
    document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')?.click();
    addCharacter(document);
    const session = handoff.sessions.get("editor-handoff-1");
    if (!session) throw new Error("Malformed-result handoff missing.");
    handoff.invalidateResult(session.key);

    window.dispatchEvent(new window.Event("pageshow"));

    const recovery = document.querySelector<HTMLElement>('[data-character-handoff-error]');
    expect(recovery?.getAttribute("role")).toBe("alert");
    expect(recovery?.textContent).toContain("could not be recovered");
    expect(handoff.store.consume).not.toHaveBeenCalled();
    recovery?.querySelector<HTMLAnchorElement>(`a[href="/app/characters/${session.key}"]`)?.click();
    expect(handoff.store.resetInvalidResult).toHaveBeenCalledWith(
      session.key,
      "world-editor",
      session.workflowId
    );
    expect(navigate).toHaveBeenCalledWith(`/app/characters/${session.key}`);

    expect(handoff.store.complete(session.key, session.workflowId, {
      status: "accepted",
      candidate: reviewedCharacter("restored", "Restored") as never
    })).toBe(true);
    window.dispatchEvent(new window.Event("pageshow"));
    expect(document.querySelector('[data-collection-list]')?.textContent).toContain("Restored");
    window.dispatchEvent(new window.Event("pageshow"));
    expect(handoff.store.consume).toHaveBeenCalledTimes(1);
  });

  it("expands the ledger drawer and aborts active requests when disposed", async () => {
    const { document, root } = editorFixture();
    let signal: AbortSignal | undefined;
    const loadWorld = vi.fn((_id: string, requestSignal?: AbortSignal) => {
      signal = requestSignal;
      return new Promise<WorldAggregate>(() => undefined);
    });
    const mounted = mountWorldEditorPage(root, worldId, { loadWorld });
    const drawer = document.querySelector<HTMLButtonElement>('[data-action="toggle-ledger"]');

    drawer?.click();
    expect(drawer?.getAttribute("aria-expanded")).toBe("true");
    mounted.dispose();

    expect(signal?.aborted).toBe(true);
  });
});

describe("a character that comes back from the workspace", () => {
  const thinHero = () => reviewedCharacter("hero", "Hero", { campaignUse: "playable", startingCastDefault: true, alwaysInContext: false, characterText: "", profile: {
    identity: { pronouns: "", aliases: [] }, story: { background: "A pilot." }, appearance: { eyes: "grey" }, unclassifiedNotes: ""
  } });
  const fullHero = (extra: Record<string, unknown> = {}) => ({ ...thinHero(), profile: {
    identity: { pronouns: "", aliases: [] }, story: { background: "A pilot.", personality: "Patient", motivations: "Find the crew" }, appearance: { eyes: "grey" }, unclassifiedNotes: ""
  }, ...extra });
  const draftWith = (...characters: unknown[]) => ({ ...structuredClone(draft), playableCharacters: characters }) as EditableWorldDraft;
  /** The same draft as the database returns it: with the keys of every object in another order. */
  const reordered = <T,>(value: T): T => Array.isArray(value) ? value.map(reordered) as T
    : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, reordered(child)])) as T : value;
  const serverWorld = (content: EditableWorldDraft, draftRevision = 8): WorldAggregate => ({ ...world, draftRevision, draftContent: content });
  const proposal = (reviewed: unknown, requested: EditableWorldDraft, extra: Record<string, unknown> = {}) => ({
    id: "character-job", revision: 3, kind: "character", status: "awaiting_review",
    target: { kind: "world_draft", worldId, expectedRevision: 8, characterId: "hero" },
    stages: [{ id: "stage", key: "character:hero", generation: 1, status: "validated", attemptCount: 1 }],
    expiresAt: "2026-09-13T00:00:00.000Z", incomplete: false, canApply: true, reviewedStageIds: ["stage"],
    request: { kind: "character", idempotencyKey: "request", prompt: "Guide", target: { kind: "world_draft", worldId, expectedRevision: 8, characterId: "hero" }, content: requested, characterId: "hero" },
    result: reviewed, reviewedContent: reviewed, ...extra
  });
  const text = (document: Document, selector: string) => document.querySelector(selector)?.textContent ?? "";
  /** The advice next to the character's name in the list. */
  function heroNote(document: Document): string | undefined {
    const row = [...document.querySelectorAll("[data-collection-row]")].find((entry) => entry.querySelector("wa-button")?.textContent?.includes("Hero"));
    if (!row) throw new Error("The character is not in the list.");
    return row.querySelector(".world-roster-note")?.textContent ?? undefined;
  }

  const waits = (name: string) => `${name} is in the draft but not saved yet. You can edit more characters first. Save draft saves them all as one revision.`;
  /** The names that the lists mark as not saved. */
  const unsaved = (document: Document) => [...document.querySelectorAll(".world-roster-unsaved")].map((mark) => mark.closest("wa-button")!.firstChild!.textContent);

  /** Opens the workspace from the editor and leaves the page, as a browser does. */
  async function leaveFor(options: Readonly<{ loaded: EditableWorldDraft; characterId?: string; before?: (fixture: ReturnType<typeof editorFixture>) => Promise<void> | void; saveWorldDraft?: ReturnType<typeof vi.fn> }>) {
    const fixture = editorFixture(), handoff = handoffStore(), pointer = handoffPointerStore();
    const first = mountWorldEditorPage(fixture.root, worldId, {
      loadWorld: vi.fn().mockResolvedValue(serverWorld(options.loaded)), saveWorldDraft: options.saveWorldDraft as never,
      characterSessionStore: handoff.store, characterHandoffPointerStore: pointer.store, characterWorkflowIdFactory: () => "return-workflow", navigate: vi.fn()
    });
    await settle();
    await options.before?.(fixture);
    fixture.document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')?.click();
    if (options.characterId) fixture.document.querySelector<HTMLButtonElement>('[data-action="edit-character"]')?.click();
    else addCharacter(fixture.document);
    const session = [...handoff.sessions.values()][0];
    if (!session) throw new Error("The character session is missing.");
    first.dispose();
    return { ...fixture, handoff, pointer, session };
  }

  it("puts a character that was written by hand into the draft, marks it, and leaves the save to the author", async () => {
    const left = await leaveFor({ loaded: draftWith(thinHero()), characterId: "hero" });
    left.handoff.store.complete(left.session.key, left.session.workflowId, { status: "accepted", candidate: fullHero() as never });
    const save = vi.fn().mockImplementation(async (_id, _revision, content) => savedResponse(content));
    const mounted = mountWorldEditorPage(left.root, worldId, {
      loadWorld: vi.fn().mockResolvedValue(serverWorld(reordered(draftWith(thinHero())))), saveWorldDraft: save,
      characterSessionStore: left.handoff.store, characterHandoffPointerStore: left.pointer.store
    });
    await vi.waitFor(() => expect(text(left.document, "[data-save-announcement]")).toBe(waits("Hero")));
    expect(heroNote(left.document)).toBeUndefined();
    expect(unsaved(left.document)).toEqual(["Hero"]);
    expect(text(left.document, "[data-editor-state]")).toBe("Unsaved changes · 1 character");
    expect(text(left.document, "[data-ledger-revision]")).toBe("Revision 8");
    expect(save).not.toHaveBeenCalled();
    left.document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')!.click();
    await vi.waitFor(() => expect(text(left.document, "[data-save-announcement]")).toBe("Draft saved."));
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]?.[1]).toBe(8);
    expect(unsaved(left.document)).toEqual([]);
    expect(text(left.document, "[data-editor-state]")).toBe("Draft saved");
    mounted.dispose();
  });

  it("collects characters on the way through the workspace and saves them as one revision", async () => {
    const start = { ...draftWith(thinHero(), reviewedCharacter("ally", "Ally")), entities: [{ id: "dome", name: "Western Dome", secret: "The keeper sold it." }] } as unknown as EditableWorldDraft;
    const fixture = editorFixture(), handoff = handoffStore(), pointer = handoffPointerStore();
    const save = vi.fn().mockImplementation(async (_id, revision, content) => savedResponse(content, revision + 1)), discard = vi.fn().mockResolvedValue(undefined);
    let workflow = 0;
    // Leaving for the workspace must not ask about the unsaved changes: they go along.
    const asked: boolean[] = [];
    /** The page as the browser opens it when the author comes back. */
    const open = (search = "") => mountWorldEditorPage(fixture.root, worldId, {
      loadWorld: vi.fn().mockResolvedValue(serverWorld(start)), saveWorldDraft: save, creationStatusSearch: search, characterSessionStore: handoff.store, characterHandoffPointerStore: pointer.store,
      characterWorkflowIdFactory: () => `workflow-${workflow += 1}`,
      navigate: () => { const leaving = new fixture.window.Event("beforeunload", { cancelable: true }); fixture.window.dispatchEvent(leaving); asked.push(leaving.defaultPrevented); },
      authoringJobsApi: { loadAuthoringJob: vi.fn().mockResolvedValue(proposal(fullHero(), start)), discardAuthoringJob: discard } as never
    });
    const edit = (index: number) => {
      fixture.document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')!.click();
      fixture.document.querySelector<HTMLButtonElement>(`[data-action="select-item"][data-item-index="${index}"]`)!.click();
      fixture.document.querySelector<HTMLButtonElement>('[data-action="edit-character"]')!.click();
      return [...handoff.sessions.values()].at(-1)!;
    };
    let mounted = open();
    await settle();
    const title = fixture.document.querySelector<HTMLInputElement>('[name="world.title"]')!;
    title.value = "Renamed first"; title.dispatchEvent(new fixture.window.Event("input", { bubbles: true }));
    edit(0);
    mounted.dispose();

    // The first one comes back as an AI proposal.
    mounted = open("?authoringCharacter=character-job");
    await vi.waitFor(() => expect(text(fixture.document, "[data-save-announcement]")).toBe(waits("Hero")));
    expect(unsaved(fixture.document)).toEqual(["Hero"]);
    const second = edit(1);
    expect(second.keptProposals).toEqual([{ jobId: "character-job", expectedRevision: 3 }]);
    expect(JSON.stringify(second)).not.toContain("The keeper sold it.");
    // The new session holds all unsaved changes, so the earlier one is gone.
    expect([...handoff.sessions.keys()]).toEqual([second.key]);
    mounted.dispose();

    // The second one was written by hand.
    handoff.store.complete(second.key, second.workflowId, { status: "accepted", candidate: reviewedCharacter("ally", "Ally", { characterText: "Knows the tunnels." }) as never });
    mounted = open();
    await vi.waitFor(() => expect(text(fixture.document, "[data-save-announcement]")).toBe(waits("Ally")));
    expect(unsaved(fixture.document)).toEqual(["Hero", "Ally"]);
    expect(text(fixture.document, "[data-editor-state]")).toBe("Unsaved changes · 2 characters");
    expect(save).not.toHaveBeenCalled(); expect(discard).not.toHaveBeenCalled();
    fixture.document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')!.click();
    await vi.waitFor(() => expect(text(fixture.document, "[data-save-announcement]")).toBe("Draft saved with 2 characters as one revision."));
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]?.slice(1, 3)).toEqual([8, expect.objectContaining({
      world: expect.objectContaining({ title: "Renamed first" }),
      playableCharacters: [expect.objectContaining({ id: "hero", profile: expect.objectContaining({ story: expect.objectContaining({ personality: "Patient" }) }) }), expect.objectContaining({ id: "ally", characterText: "Knows the tunnels." })],
      // What may not go through the browser's storage is still there.
      entities: [{ id: "dome", name: "Western Dome", secret: "The keeper sold it." }]
    })]);
    expect(discard).toHaveBeenCalledExactlyOnceWith("character-job", { expectedRevision: 3 });
    expect(unsaved(fixture.document)).toEqual([]);
    expect([handoff.sessions.size, pointer.pointers.size, asked]).toEqual([0, 0, [false, false]]);
    mounted.dispose();
  });

  it.each([
    { typed: "JSON", section: "canon", field: "[data-advanced-json]", raw: '{"name":"Eastern Dome"}', valid: "" },
    { typed: "an invalid value", section: "mechanics", field: '[data-structured-field="value"]', raw: "four", valid: "4" }
  ])("does not open the workspace while $typed on the page is not in the draft", async ({ section, field, raw, valid }) => {
    const { document, window, root } = editorFixture(), handoff = handoffStore(), navigate = vi.fn();
    const mounted = mountWorldEditorPage(root, worldId, {
      loadWorld: vi.fn().mockResolvedValue(serverWorld({ ...withDome(thinHero(), reviewedCharacter("bare", "Bare", { campaignUse: "playable", characterText: "" })), rpgStats: [{ name: "Resolve", value: 3 }] } as EditableWorldDraft)),
      characterSessionStore: handoff.store, characterHandoffPointerStore: handoffPointerStore().store, navigate
    });
    await settle();
    const show = (name: string) => document.querySelector<HTMLButtonElement>(`[data-section-target="${name}"]`)!.click();
    const control = () => document.querySelector<HTMLInputElement>(field)!;
    const type = (value: string) => { control().value = value; control().dispatchEvent(new window.Event("input", { bubbles: true })); };
    show(section); type(raw);
    for (const open of [
      () => document.querySelector<HTMLButtonElement>('[data-action="edit-character"]')!.click(),
      () => document.querySelector<HTMLButtonElement>('[data-action="refine-character"]')!.click(),
      () => addCharacter(document as unknown as Document)
    ]) {
      show("characters"); open();
      // The author is led to the text, and the browser still asks before the tab closes.
      expect(text(document, "[data-save-announcement]")).toContain("Apply, correct or discard this change first.");
      expect([control().value, document.activeElement === control()]).toEqual([raw, true]);
      const leaving = new window.Event("beforeunload", { cancelable: true });
      window.dispatchEvent(leaving);
      expect(leaving.defaultPrevented).toBe(true);
    }
    expect(handoff.sessions.size).toBe(0); expect(navigate).not.toHaveBeenCalled();
    if (valid) type(valid); else document.querySelector<HTMLButtonElement>('[data-editor-section="canon"] [data-action="discard-json"]')!.click();
    show("characters");
    document.querySelector<HTMLButtonElement>('[data-action="edit-character"]')!.click();
    expect(handoff.sessions.size).toBe(1); expect(navigate).toHaveBeenCalledOnce();
    mounted.dispose();
  });

  it("leaves a saved draft saved when a character comes back unchanged", async () => {
    const left = await leaveFor({ loaded: draftWith(thinHero()), characterId: "hero" });
    left.handoff.store.complete(left.session.key, left.session.workflowId, { status: "accepted", candidate: left.session.candidate as never });
    const mounted = mountWorldEditorPage(left.root, worldId, {
      loadWorld: vi.fn().mockResolvedValue(serverWorld(reordered(draftWith(thinHero())))), characterSessionStore: left.handoff.store, characterHandoffPointerStore: left.pointer.store
    });
    await vi.waitFor(() => expect(text(left.document, "[data-save-announcement]")).toBe("Hero is saved in the world draft."));
    expect(text(left.document, "[data-editor-state]")).toBe("Draft saved");
    expect(unsaved(left.document)).toEqual([]);
    mounted.dispose();
  });

  /** Opens the editor on the address that the workspace returns to, without anything kept in the browser. */
  function returnTo(options: Readonly<{ loaded: WorldAggregate; job: unknown; load?: ReturnType<typeof vi.fn>; save?: ReturnType<typeof vi.fn>; fixture?: ReturnType<typeof editorFixture>; handoff?: ReturnType<typeof handoffStore>; pointer?: ReturnType<typeof handoffPointerStore> }>) {
    const fixture = options.fixture ?? editorFixture();
    const save = options.save ?? vi.fn().mockImplementation(async (_id, revision, content) => savedResponse(content, revision + 1));
    const discard = vi.fn().mockResolvedValue(undefined);
    const load = options.load ?? vi.fn().mockResolvedValue(options.loaded);
    const mounted = mountWorldEditorPage(fixture.root, worldId, {
      loadWorld: load, saveWorldDraft: save, creationStatusSearch: "?authoringCharacter=character-job",
      characterSessionStore: (options.handoff ?? handoffStore()).store, characterHandoffPointerStore: (options.pointer ?? handoffPointerStore()).store,
      authoringJobsApi: { loadAuthoringJob: vi.fn().mockResolvedValue(options.job), discardAuthoringJob: discard } as never
    });
    const said = () => text(fixture.document, "[data-save-announcement]");
    const button = () => fixture.document.querySelector<HTMLButtonElement>('[data-action="apply-authoring-character"]');
    const saveDraft = () => fixture.document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')!;
    return { ...fixture, save, discard, load, mounted, said, button, saveDraft };
  }

  it("puts the character on top of a draft that has moved on since, and closes its proposal with the save", async () => {
    // Another character was added and this one got a photo while the workspace was open.
    const page = returnTo({ loaded: serverWorld(draftWith({ ...thinHero(), photoAssetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, reviewedCharacter("ally", "Ally")), 11), job: proposal(fullHero(), draftWith(thinHero())) });
    await vi.waitFor(() => expect(page.said()).toBe(waits("Hero")));
    expect(page.discard).not.toHaveBeenCalled();
    page.saveDraft().click();
    await vi.waitFor(() => expect(page.said()).toBe("Draft saved."));
    expect(page.save).toHaveBeenCalledOnce();
    expect(page.save.mock.calls[0]?.slice(1, 3)).toEqual([11, expect.objectContaining({ playableCharacters: [
      expect.objectContaining({ id: "hero", photoAssetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", profile: expect.objectContaining({ story: expect.objectContaining({ personality: "Patient" }) }) }),
      expect.objectContaining({ id: "ally" })
    ] })]);
    expect(page.discard).toHaveBeenCalledExactlyOnceWith("character-job", { expectedRevision: 3 });
    expect(heroNote(page.document)).toBeUndefined();
    page.mounted.dispose();
  });

  it("asks before it replaces a character that was changed in the draft since", async () => {
    const changed = { ...thinHero(), characterText: "Written on another page." };
    const page = returnTo({ loaded: serverWorld(draftWith(changed), 11), job: proposal(fullHero(), draftWith(thinHero())) });
    await vi.waitFor(() => expect(page.button()?.textContent).toBe("Use the reviewed character"));
    expect(page.said()).toContain("Hero changed in this draft after you opened the character workspace.");
    page.button()!.click();
    expect(page.said()).toBe(waits("Hero"));
    page.saveDraft().click();
    await vi.waitFor(() => expect(page.said()).toBe("Draft saved."));
    expect(page.save.mock.calls[0]?.[2].playableCharacters[0]).toMatchObject({ characterText: "", profile: { story: { personality: "Patient" } } });
    expect(page.button()).toBeNull();
    page.mounted.dispose();
  });

  it("puts the character with the author's other unsaved changes and leaves the save to them", async () => {
    const left = await leaveFor({ loaded: draftWith(thinHero()), characterId: "hero", before: ({ document, window }) => {
      const title = document.querySelector<HTMLInputElement>('[name="world.title"]')!;
      title.value = "Renamed before the workspace"; title.dispatchEvent(new window.Event("input", { bubbles: true }));
    } });
    const page = returnTo({ loaded: serverWorld(reordered(draftWith(thinHero()))), job: proposal(fullHero(), left.session.worldContext), fixture: left, handoff: left.handoff, pointer: left.pointer });
    await vi.waitFor(() => expect(page.said()).toBe(waits("Hero")));
    expect(text(page.document, "[data-editor-state]")).toBe("Unsaved changes · 1 character");
    expect(heroNote(page.document)).toBeUndefined();
    expect(page.save).not.toHaveBeenCalled(); expect(page.discard).not.toHaveBeenCalled();
    expect(left.pointer.pointers.has(worldId)).toBe(true);
    page.saveDraft().click();
    await vi.waitFor(() => expect(page.said()).toBe("Draft saved."));
    expect(page.save.mock.calls[0]?.slice(1, 3)).toEqual([8, expect.objectContaining({ world: expect.objectContaining({ title: "Renamed before the workspace" }), playableCharacters: [expect.objectContaining({ profile: expect.objectContaining({ story: expect.objectContaining({ motivations: "Find the crew" }) }) })] })]);
    expect(page.discard).toHaveBeenCalledOnce();
    expect(left.pointer.pointers.has(worldId)).toBe(false);
    expect(left.handoff.sessions.size).toBe(0);
    page.mounted.dispose();
  });

  /** Types into the JSON of the first entry in Canon and leaves it there, not applied. */
  function typeCanonJson({ document, window }: Pick<ReturnType<typeof editorFixture>, "document" | "window">, raw: string) {
    document.querySelector<HTMLButtonElement>('[data-section-target="canon"]')!.click();
    const field = document.querySelector<HTMLTextAreaElement>("[data-advanced-json]")!;
    field.value = raw; field.dispatchEvent(new window.Event("input", { bubbles: true }));
  }
  const canonJson = (document: Document) => {
    document.querySelector<HTMLButtonElement>('[data-section-target="canon"]')!.click();
    return document.querySelector<HTMLTextAreaElement>("[data-advanced-json]")!.value;
  };
  const withDome = (...characters: unknown[]) => ({ ...draftWith(...characters), entities: [{ name: "Western Dome" }] }) as EditableWorldDraft;

  it("waits with the character while JSON that was typed meanwhile is not applied", async () => {
    const job = deferred<unknown>(), raw = '{"name":"Eastern Dome"}';
    const page = returnTo({ loaded: serverWorld(withDome(thinHero())), job: job.promise });
    await settle();
    typeCanonJson(page, raw);
    job.resolve(proposal(fullHero(), withDome(thinHero())));
    await vi.waitFor(() => expect(page.button()?.textContent).toBe("Use the reviewed character"));
    expect(page.said()).toContain("Hero is not in the draft yet.");
    expect(page.save).not.toHaveBeenCalled(); expect(page.load).toHaveBeenCalledOnce();
    expect(canonJson(page.document)).toBe(raw);
    // The button leads to the text for as long as it is not applied.
    page.document.querySelector<HTMLButtonElement>('[data-section-target="overview"]')!.click();
    page.button()!.click();
    expect(page.document.activeElement?.hasAttribute("data-advanced-json")).toBe(true);
    expect(page.said()).toBe("Apply or discard JSON changes before saving.");
    page.document.querySelector<HTMLButtonElement>('[data-action="apply-advanced-json"]')!.click();
    page.button()!.click();
    expect(page.said()).toBe(waits("Hero"));
    page.saveDraft().click();
    await vi.waitFor(() => expect(page.said()).toBe("Draft saved."));
    expect(page.save.mock.calls[0]?.[2]).toMatchObject({ entities: [{ name: "Eastern Dome" }], playableCharacters: [{ id: "hero", profile: { story: { personality: "Patient" } } }] });
    page.mounted.dispose();
  });

  it("waits with the character while a value that was typed meanwhile is not valid", async () => {
    const job = deferred<unknown>(), content = { ...draftWith(thinHero()), rpgStats: [{ name: "Resolve", value: 3 }] } as EditableWorldDraft;
    const page = returnTo({ loaded: serverWorld(content), job: job.promise });
    await settle();
    page.document.querySelector<HTMLButtonElement>('[data-section-target="mechanics"]')!.click();
    const value = () => page.document.querySelector<HTMLInputElement>('[data-structured-field="value"]')!;
    value().value = "four"; value().dispatchEvent(new page.window.Event("input", { bubbles: true }));
    job.resolve(proposal(fullHero(), content));
    await vi.waitFor(() => expect(page.button()?.textContent).toBe("Use the reviewed character"));
    page.button()!.click();
    expect(page.said()).toBe("Enter a valid number.");
    expect(value().value).toBe("four");
    expect(page.save).not.toHaveBeenCalled(); expect(page.load).toHaveBeenCalledOnce();
    page.mounted.dispose();
  });

  it("puts the character in after the JSON was discarded", async () => {
    const job = deferred<unknown>();
    const page = returnTo({ loaded: serverWorld(withDome(thinHero())), job: job.promise });
    await settle();
    typeCanonJson(page, "{");
    job.resolve(proposal(fullHero(), withDome(thinHero())));
    await vi.waitFor(() => expect(page.button()).not.toBeNull());
    page.document.querySelector<HTMLButtonElement>('[data-editor-section="canon"] [data-action="discard-json"]')!.click();
    page.button()!.click();
    expect(page.said()).toBe(waits("Hero"));
    page.mounted.dispose();
  });

  it("waits with a character from the workspace while JSON on the restored page is not applied", async () => {
    const fixture = editorFixture(), handoff = handoffStore(), raw = '{"name":"Eastern Dome"}';
    const save = vi.fn().mockImplementation(async (_id, revision, content) => savedResponse(content, revision + 1));
    const mounted = mountWorldEditorPage(fixture.root, worldId, {
      loadWorld: vi.fn().mockResolvedValue(serverWorld(withDome(thinHero()))), saveWorldDraft: save, navigate: vi.fn(),
      characterSessionStore: handoff.store, characterHandoffPointerStore: handoffPointerStore().store, characterWorkflowIdFactory: () => "return-workflow"
    });
    await settle();
    fixture.document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')!.click();
    fixture.document.querySelector<HTMLButtonElement>('[data-action="edit-character"]')!.click();
    const session = [...handoff.sessions.values()][0]!;
    // Back in the browser shows this page again, and the author types before the workspace is finished.
    typeCanonJson(fixture, raw);
    handoff.store.complete(session.key, session.workflowId, { status: "accepted", candidate: fullHero() as never });
    fixture.window.dispatchEvent(new fixture.window.Event("pageshow"));
    expect(text(fixture.document, "[data-character-handoff-error]")).toContain("Hero is not in the draft yet.");
    expect(handoff.store.consume).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
    expect(canonJson(fixture.document)).toBe(raw);
    fixture.document.querySelector<HTMLButtonElement>('[data-action="apply-advanced-json"]')!.click();
    fixture.document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')!.click();
    fixture.document.querySelector<HTMLButtonElement>('[data-action="retry-character-result"]')!.click();
    expect(text(fixture.document, "[data-save-announcement]")).toBe(waits("Hero"));
    fixture.document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')!.click();
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]?.[2]).toMatchObject({ entities: [{ name: "Eastern Dome" }], playableCharacters: [{ profile: { story: { personality: "Patient" } } }] });
    mounted.dispose();
  });

  it("keeps what was changed here when a stored result is tried again", async () => {
    const left = await leaveFor({ loaded: draftWith(thinHero(), reviewedCharacter("twin", "Hero Prime")), characterId: "hero", before: ({ document, window }) => {
      const title = document.querySelector<HTMLInputElement>('[name="world.title"]')!;
      title.value = "Renamed before the workspace"; title.dispatchEvent(new window.Event("input", { bubbles: true }));
    } });
    left.handoff.store.complete(left.session.key, left.session.workflowId, { status: "accepted", candidate: fullHero({ name: "Hero Prime" }) as never });
    const mounted = mountWorldEditorPage(left.root, worldId, {
      loadWorld: vi.fn().mockResolvedValue(serverWorld(draftWith(thinHero(), reviewedCharacter("twin", "Hero Prime")))), saveWorldDraft: vi.fn(),
      characterSessionStore: left.handoff.store, characterHandoffPointerStore: left.pointer.store
    });
    await settle();
    expect(text(left.document, "[data-character-handoff-error]")).toContain("already called");
    const row = [...left.document.querySelectorAll("[data-collection-row]")].find((entry) => entry.textContent?.includes("Hero Prime"))!;
    row.querySelector<HTMLElement>('[data-action="select-item"]')!.click();
    const name = left.document.querySelector<HTMLInputElement>('[data-structured-field="name"]')!;
    name.value = "Twin"; name.dispatchEvent(new left.window.Event("input", { bubbles: true }));
    left.document.querySelector<HTMLButtonElement>('[data-action="retry-character-result"]')!.click();
    const names = [...left.document.querySelectorAll("[data-collection-row]")].map((entry) => entry.textContent);
    expect(names.some((entry) => entry?.includes("Twin"))).toBe(true);
    expect(names.some((entry) => entry?.includes("Hero Prime"))).toBe(true);
    expect(left.document.querySelector("[data-character-handoff-error]")).toBeNull();
    mounted.dispose();
  });

  it("offers another try when the name is taken, for after one of the two is renamed", async () => {
    const page = returnTo({ loaded: serverWorld(draftWith(thinHero(), reviewedCharacter("twin", "Hero Prime"))), job: proposal(fullHero({ name: "Hero Prime" }), draftWith(thinHero())) });
    await vi.waitFor(() => expect(page.button()?.textContent).toBe("Try again"));
    expect(page.said()).toContain("Another character is already called");
    expect(page.save).not.toHaveBeenCalled();
    page.mounted.dispose();
  });

  it("adds a new character and shows it", async () => {
    const page = returnTo({ loaded: serverWorld(draftWith(reviewedCharacter("ally", "Ally")), 11), job: proposal(fullHero({ campaignUse: "supporting", startingCastDefault: false }), draftWith(reviewedCharacter("ally", "Ally")), {
      target: { kind: "world_draft", worldId, expectedRevision: 8 }
    }) });
    await vi.waitFor(() => expect(page.said()).toBe(waits("Hero")));
    expect(page.document.querySelector('[data-roster-list="availableToStory"]')?.hasAttribute("open")).toBe(true);
    expect(page.document.querySelector('[data-roster-list="availableToStory"] [aria-current="true"]')?.textContent).toContain("Hero");
    page.mounted.dispose();
  });

  it.each([
    ["another world", { target: { kind: "world_draft", worldId: "33333333-3333-4333-8333-333333333333", expectedRevision: 8 } }, "belongs to a different world"],
    ["an expired proposal", { status: "expired" }, "unavailable or expired"]
  ])("changes nothing for %s", async (_case, extra, message) => {
    const page = returnTo({ loaded: serverWorld(draftWith(thinHero())), job: proposal(fullHero(), draftWith(thinHero()), extra) });
    await vi.waitFor(() => expect(page.said()).toContain(message));
    expect(page.save).not.toHaveBeenCalled(); expect(page.discard).not.toHaveBeenCalled();
    page.document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')?.click();
    expect(heroNote(page.document)).toBe("Needs expansion: personality, motivation");
    page.mounted.dispose();
  });

  it("takes the proposal out of the address once its character is saved", async () => {
    const fixture = editorFixture(), replaceState = vi.fn();
    Object.defineProperty(fixture.window, "location", { configurable: true, value: { href: `https://quest.example/app/worlds/${worldId}?tab=characters&authoringCharacter=character-job`, search: "" } });
    Object.defineProperty(fixture.window, "history", { configurable: true, value: { state: null, replaceState } });
    const page = returnTo({ fixture, loaded: serverWorld(draftWith(thinHero())), job: proposal(fullHero(), draftWith(thinHero())) });
    await vi.waitFor(() => expect(page.said()).toBe(waits("Hero")));
    expect(replaceState).not.toHaveBeenCalled();
    page.saveDraft().click();
    await vi.waitFor(() => expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", `/app/worlds/${worldId}?tab=characters`));
    page.mounted.dispose();
  });

  it("puts a character that was written by hand on top of a draft that has moved on, and says when both changed it", async () => {
    for (const changed of [false, true]) {
      const left = await leaveFor({ loaded: draftWith(thinHero()), characterId: "hero" });
      left.handoff.store.complete(left.session.key, left.session.workflowId, { status: "accepted", candidate: fullHero() as never });
      const save = vi.fn().mockImplementation(async (_id, revision, content) => savedResponse(content, revision + 1));
      const current = changed ? { ...thinHero(), characterText: "Written on another page." } : thinHero();
      const mounted = mountWorldEditorPage(left.root, worldId, {
        loadWorld: vi.fn().mockResolvedValue(serverWorld(draftWith(current, reviewedCharacter("ally", "Ally")), 11)), saveWorldDraft: save,
        characterSessionStore: left.handoff.store, characterHandoffPointerStore: left.pointer.store
      });
      await vi.waitFor(() => expect(text(left.document, "[data-save-announcement]")).toContain(changed ? "Hero changed in this draft while the character workspace was open." : waits("Hero")));
      expect(save).not.toHaveBeenCalled();
      left.document.querySelector<HTMLButtonElement>('[data-action="save-draft"]')!.click();
      await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
      expect(save.mock.calls[0]?.slice(1, 3)).toEqual([11, expect.objectContaining({ playableCharacters: [expect.objectContaining({ id: "hero" }), expect.objectContaining({ id: "ally" })] })]);
      mounted.dispose();
    }
  });
});

describe("world editor roster lists", () => {
  const rosterDraft = () => ({
    ...structuredClone(draft),
    playableCharacters: [
      reviewedCharacter("hero", "Hero", { campaignUse: "playable" }),
      reviewedCharacter("ally", "Ally", { campaignUse: "both", startingCastDefault: true }),
      reviewedCharacter("seer", "Seer", { campaignUse: "both", startingCastDefault: false }),
      reviewedCharacter("guard", "Guard", { campaignUse: "supporting", startingCastDefault: true }),
      reviewedCharacter("cook", "Cook", { campaignUse: "supporting", startingCastDefault: false }),
      { id: "bare", name: "Bare", campaignUse: "playable", rpgStats: [], defaultTriggers: [], source: {}, characterText: "" }
    ]
  }) as EditableWorldDraft;

  async function mountRoster(content: EditableWorldDraft = rosterDraft()) {
    const fixture = editorFixture();
    const handoff = handoffStore();
    const navigate = vi.fn();
    mountWorldEditorPage(fixture.root, worldId, {
      loadWorld: vi.fn().mockResolvedValue({ ...world, draftContent: content }),
      characterSessionStore: handoff.store,
      characterWorkflowIdFactory: () => "roster-workflow",
      navigate
    });
    await settle();
    fixture.document.querySelector<HTMLButtonElement>('[data-section-target="characters"]')?.click();
    return { ...fixture, handoff, navigate };
  }

  const names = (document: Document, list: string) =>
    [...document.querySelectorAll(`[data-roster-list="${list}"] [data-collection-row] wa-button`)].map((node) => node.textContent?.trim());

  it("says what a character still needs next to its name, and nothing more for a name alone", async () => {
    const content = rosterDraft();
    content.playableCharacters = [
      reviewedCharacter("part", "Mira", { campaignUse: "playable", characterText: "", profile: { identity: { aliases: [] }, story: { background: "A pilot." }, appearance: { eyes: "grey" } } }),
      { id: "bare", name: "Bare", campaignUse: "playable", rpgStats: [], defaultTriggers: [], source: {}, characterText: "" }
    ] as EditableWorldDraft["playableCharacters"];
    const { document } = await mountRoster(content);
    const rows = [...document.querySelectorAll('[data-roster-list="canStartAs"] [data-collection-row]')];
    const notes = rows.map((row) => row.querySelector(".world-roster-note")?.textContent);
    expect(notes).toEqual(["Needs expansion: personality, motivation", undefined]);
    expect(rows[0]!.querySelector("wa-button")!.getAttribute("aria-describedby")).toBe(rows[0]!.querySelector(".world-roster-note")!.id);
    expect(names(document, "canStartAs")).toEqual(["Mira", "Bare Only a name so far"]);
  });

  it("follows an edit on this page with the name, the advice and the publish checks", async () => {
    const content = rosterDraft();
    content.playableCharacters = [{ id: "bare", name: "Bare", campaignUse: "playable", rpgStats: [], defaultTriggers: [], source: {}, characterText: "" }] as EditableWorldDraft["playableCharacters"];
    const { document, window } = await mountRoster(content);
    const row = () => document.querySelector('[data-roster-list="canStartAs"] [data-collection-row]')!;
    const type = (field: string, value: string) => {
      const control = document.querySelector<HTMLInputElement>(`[data-structured-field="${field}"]`)!;
      control.value = value; control.dispatchEvent(new window.Event("input", { bubbles: true }));
      return control;
    };
    expect(row().textContent).toContain("Only a name so far");
    expect(document.querySelector('[data-publish-warning]')).not.toBeNull();
    const field = type("characterText", "Keeps the lamps of the observatory.");
    expect(row().textContent).not.toContain("Only a name so far");
    expect(row().querySelector(".world-roster-note")?.textContent).toContain("Needs expansion");
    expect(document.querySelector('[data-publish-warning]')).toBeNull();
    type("name", "Lamp Keeper");
    expect(row().textContent).toContain("Lamp Keeper");
    // The field that the author types in stays where it is.
    expect(document.querySelector('[data-structured-field="characterText"]') === field).toBe(true);
  });

  it.each([["?tab=characters", "Characters"], ["?tab=canon", "Canon"], ["?tab=constructor", "Overview"], ["", "Overview"]])("opens the section that the address names (%s)", async (creationStatusSearch, section) => {
    const { document, root } = editorFixture();
    mountWorldEditorPage(root, worldId, { loadWorld: vi.fn().mockResolvedValue(world), creationStatusSearch });
    await vi.waitFor(() => expect(document.querySelector('[data-section-target][aria-current="page"]')?.textContent).toBe(section));
  });

  it("shows the original Infinite Worlds file only for a world that has one", async () => {
    const plain = await mountRoster();
    expect(plain.document.querySelector<HTMLElement>("[data-original-file]")!.hidden).toBe(true);
    const imported = convertInfiniteWorldsWorld(JSON.parse(readFileSync("tests/fixtures/infinite-worlds-export.json", "utf8"))).content;
    const { document } = await mountRoster(imported as unknown as EditableWorldDraft);
    const section = document.querySelector<HTMLElement>("[data-original-file]")!;
    expect(section.hidden).toBe(false);
    expect(section.querySelector("h4")!.textContent).toBe("Design notes");
  });

  it("renders the three character lists from the roster", async () => {
    const { document } = await mountRoster();
    const headings = [...document.querySelectorAll("[data-roster-heading]")].map((node) => node.textContent);
    expect(headings).toEqual(["Can start as (4)", "Starts in the story (2)", "Available to the story (2)"]);
    expect(names(document, "canStartAs")).toEqual(["Hero", "Ally Both", "Seer Both", "Bare Only a name so far"]);
    expect(names(document, "startsInStory")).toEqual(["Ally Both", "Guard"]);
    expect(names(document, "availableToStory")).toEqual(["Seer Both", "Cook"]);
    expect(document.querySelector('details[data-roster-list="availableToStory"]')?.hasAttribute("open")).toBe(false);
    expect(document.querySelector("[data-collection-list]")?.textContent).not.toMatch(/main character/iu);
  });

  it("hands off each Add with its list preset and method", async () => {
    const cases = [
      ["canStartAs", "blank", { campaignUse: "playable", startingCastDefault: true }, "manual"],
      ["startsInStory", "concept", { campaignUse: "supporting", startingCastDefault: true }, "ai"],
      ["availableToStory", "blank", { campaignUse: "supporting", startingCastDefault: false }, "manual"]
    ] as const;
    for (const [list, option, preset, method] of cases) {
      const { document, handoff, navigate } = await mountRoster();
      const offered = [...document.querySelectorAll(`[data-roster-add="${list}"] wa-dropdown-item`)].map((node) => node.textContent);
      expect(offered).toEqual(["Blank character", "From a concept"]);
      addCharacter(document, list, option);
      expect(handoff.sessions.get("editor-handoff-1"), list).toMatchObject({ mode: "create", candidate: null, preset, method });
      expect(navigate).toHaveBeenCalledWith("/app/characters/editor-handoff-1");
    }
  });

  it("keeps edit and remove on every listed character", async () => {
    const { document, handoff } = await mountRoster();
    document.querySelector<HTMLButtonElement>('[data-roster-list="startsInStory"] [data-action="select-item"][data-item-index="3"]')?.click();
    expect(document.querySelector('[data-action="remove-item"]')?.textContent).toBe("Remove character");
    document.querySelector<HTMLButtonElement>('[data-action="edit-character"]')?.click();
    expect(handoff.sessions.get("editor-handoff-1")).toMatchObject({ mode: "edit", candidate: { id: "guard" } });
    for (const list of ["canStartAs", "availableToStory"]) {
      const { document: other } = await mountRoster();
      other.querySelector(`[data-roster-list="${list}"]`)?.setAttribute("open", "");
      other.querySelector<HTMLButtonElement>(`[data-roster-list="${list}"] [data-action="select-item"]`)?.click();
      expect(other.querySelector('[data-action="edit-character"]'), list).not.toBeNull();
      expect(other.querySelector('[data-action="remove-item"]'), list).not.toBeNull();
    }
  });

  const isOpen = (document: Document) => document.querySelector('details[data-roster-list="availableToStory"]')?.hasAttribute("open");
  it("opens the collapsed Available list when a search matches in it", async () => {
    const { document, window } = await mountRoster();
    expect(isOpen(document)).toBe(false);
    const search = document.querySelector<HTMLInputElement>("[data-collection-search]")!;
    search.value = "cook";
    search.dispatchEvent(new window.Event("input", { bubbles: true }));
    expect(isOpen(document)).toBe(true);
    expect(names(document, "availableToStory")).toEqual(["Cook"]);
  });

  it("opens the Available list after an accepted add lands only there", async () => {
    const { document, window, handoff } = await mountRoster();
    addCharacter(document, "availableToStory", "blank");
    const session = handoff.sessions.get("editor-handoff-1")!;
    expect(handoff.store.complete(session.key, session.workflowId, {
      status: "accepted",
      candidate: reviewedCharacter("newcomer", "Newcomer", { campaignUse: "supporting", startingCastDefault: false }) as never
    })).toBe(true);
    window.dispatchEvent(new window.Event("pageshow"));
    expect(isOpen(document)).toBe(true);
    expect(names(document, "availableToStory")).toContain("Newcomer Not saved");
  });

  it("edits a Both character from either of its lists", async () => {
    const { document, handoff } = await mountRoster();
    document.querySelector<HTMLButtonElement>('[data-roster-list="startsInStory"] [data-action="select-item"][data-item-index="1"]')?.click();
    document.querySelector<HTMLButtonElement>('[data-action="edit-character"]')?.click();
    expect(handoff.sessions.get("editor-handoff-1")).toMatchObject({ mode: "edit", candidate: { id: "ally" } });
    const second = await mountRoster();
    second.document.querySelector('[data-roster-list="availableToStory"]')?.setAttribute("open", "");
    second.document.querySelector<HTMLButtonElement>('[data-roster-list="availableToStory"] [data-action="select-item"][data-item-index="2"]')?.click();
    second.document.querySelector<HTMLButtonElement>('[data-action="edit-character"]')?.click();
    expect(second.handoff.sessions.get("editor-handoff-1")).toMatchObject({ mode: "edit", candidate: { id: "seer" } });
  });

  it("edits and removes the selected character in each list", async () => {
    const cases = [["canStartAs", "0", "hero"], ["startsInStory", "3", "guard"], ["availableToStory", "4", "cook"]] as const;
    for (const [list, index, id] of cases) {
      const { document, handoff } = await mountRoster();
      document.querySelector(`[data-roster-list="${list}"]`)?.setAttribute("open", "");
      document.querySelector<HTMLButtonElement>(`[data-roster-list="${list}"] [data-action="select-item"][data-item-index="${index}"]`)?.click();
      document.querySelector<HTMLButtonElement>('[data-action="edit-character"]')?.click();
      expect(handoff.sessions.get("editor-handoff-1"), list).toMatchObject({ candidate: { id } });
      document.querySelector<HTMLButtonElement>('[data-action="remove-item"]')?.click();
      expect(names(document, list).join(" "), list).not.toContain(({ hero: "Hero", guard: "Guard", cook: "Cook" })[id]);
    }
  });

  it("names every Add menu after its list and stays on the page when the handoff cannot begin", async () => {
    const { document, handoff, navigate } = await mountRoster();
    expect([...document.querySelectorAll("[data-roster-add] wa-button")].map((button) => button.getAttribute("aria-label")))
      .toEqual(["Add to Can start as", "Add to Starts in the story", "Add to Available to the story"]);
    vi.mocked(handoff.store.create).mockImplementationOnce(() => { throw new Error("quota"); });
    addCharacter(document, "canStartAs", "blank");
    expect(navigate).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("could not be opened");
  });

  it("gives the focus back to the selected character after the list is drawn again", async () => {
    const { document } = await mountRoster();
    document.querySelector<HTMLElement>('[data-roster-list="startsInStory"] [data-item-index="1"]')!.click();
    const focused = document.activeElement as HTMLElement;
    expect(focused.isConnected).toBe(true);
    expect(focused.closest<HTMLElement>("[data-roster-list]")!.dataset.rosterList).toBe("startsInStory");
    expect(focused.getAttribute("aria-current")).toBe("true");
  });

  it("says No characters yet. only when the whole roster is empty", async () => {
    const empty = await mountRoster({ ...rosterDraft(), playableCharacters: [] });
    expect([...empty.document.querySelectorAll(".roster-empty")].map((node) => node.textContent)).toEqual(["No characters yet.", "No characters yet.", "No characters yet."]);
    const full = await mountRoster();
    expect(full.document.querySelector('[data-roster-list="startsInStory"] .roster-empty')).toBeNull();
    const sparse = await mountRoster({ ...rosterDraft(), playableCharacters: [reviewedCharacter("hero", "Hero", { campaignUse: "playable" })] } as EditableWorldDraft);
    expect(sparse.document.querySelector('[data-roster-list="startsInStory"] .roster-empty')?.textContent).toBe("No characters in this list yet.");
  });

  it("refuses applying a character whose name duplicates another, ignoring case and surrounding spaces", async () => {
    const { document, window, handoff } = await mountRoster();
    addCharacter(document, "canStartAs", "blank");
    const session = handoff.sessions.get("editor-handoff-1")!;
    const duplicate = reviewedCharacter("copy", "  hERO ", { campaignUse: "playable" }) as never;
    expect(handoff.store.complete(session.key, session.workflowId, { status: "accepted", candidate: duplicate })).toBe(true);
    window.dispatchEvent(new window.Event("pageshow"));
    expect(document.querySelector("[data-character-handoff-error]")?.textContent).toContain("Another character is already called Hero.");
    expect(names(document, "canStartAs")).toEqual(["Hero", "Ally Both", "Seer Both", "Bare Only a name so far"]);
    expect(document.querySelector('[data-editor-state]')?.textContent).not.toContain("Unsaved changes");
    expect(() => applyWorldEditorCharacterResult({ draft: rosterDraft(), session: { ...session, mode: "create" }, result: { status: "accepted", candidate: duplicate } }))
      .toThrow("Another character is already called Hero");
    // An edit may keep its own name, but not take another character's.
    const own = reviewedCharacter("hero", "HERO", { campaignUse: "playable" }) as never;
    expect(applyWorldEditorCharacterResult({ draft: rosterDraft(), session: { ...session, mode: "edit", candidate: own }, result: { status: "accepted", candidate: own } }).playableCharacters).toHaveLength(6);
    const clash = reviewedCharacter("hero", "ally", { campaignUse: "playable" }) as never;
    expect(() => applyWorldEditorCharacterResult({ draft: rosterDraft(), session: { ...session, mode: "edit", candidate: clash }, result: { status: "accepted", candidate: clash } }))
      .toThrow("Another character is already called Ally");
  });

  it("reports the publish blocker and warns, with Refine, on a name-only starter", async () => {
    const full = await mountRoster();
    const warnings = [...full.document.querySelectorAll("[data-publish-warning]")];
    expect(full.document.querySelector("[data-publish-blocker]")).toBeNull();
    expect(warnings.map((node) => node.textContent)).toEqual(["Bare: Only a name so far. Publishing is still allowed. Refine with AI"]);
    full.document.querySelector<HTMLButtonElement>('[data-action="refine-character"]')?.click();
    expect(full.handoff.sessions.get("editor-handoff-1")).toMatchObject({ mode: "edit", candidate: { id: "bare" } });
    // A name-only Can start as character warns, never blocks.
    const onlyThin = await mountRoster({ ...rosterDraft(), playableCharacters: [rosterDraft().playableCharacters[5]!] } as EditableWorldDraft);
    expect(onlyThin.document.querySelector("[data-publish-blocker]")).toBeNull();
    expect(onlyThin.document.querySelectorAll("[data-publish-warning]")).toHaveLength(1);
    const storyOnly = await mountRoster({ ...rosterDraft(), playableCharacters: [rosterDraft().playableCharacters[3]!, rosterDraft().playableCharacters[4]!] } as EditableWorldDraft);
    expect(storyOnly.document.querySelector("[data-publish-blocker]")?.textContent).toBe("Add a character to Can start as before publishing. The world cannot be published until then. Add to Can start as");
    const opened = vi.fn();
    storyOnly.document.querySelector('[data-roster-add="canStartAs"] wa-button')!.addEventListener("click", opened);
    storyOnly.document.querySelector<HTMLButtonElement>('[data-action="add-can-start-as"]')?.click();
    expect(opened).toHaveBeenCalledOnce();
    expect(storyOnly.document.querySelector("[data-publish-warning]")).toBeNull();
    const empty = await mountRoster({ ...rosterDraft(), playableCharacters: [] });
    expect(empty.document.querySelector("[data-publish-blocker]")?.textContent).toContain("Add a character to Can start as before publishing");
  });
});
