import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { MAX_PLAYABLE_CHARACTERS } from "../../packages/contracts/src/world-library.js";
import { authoringIssueMessage } from "../../packages/contracts/src/authoring-error-projection.js";
import { WorldCreationApiError } from "../../apps/web-next/src/world-creation-api.js";
import {
  appendCreationCharacter,
  createWorldCreationState,
  editCreationDraft,
  selectCreationMethod,
  setCreationCoverIntent,
  setCreationStage,
  type WorldCreationState
} from "../../apps/web-next/src/world-creation-model.js";
import type {
  CharacterWorkspaceResult,
  CharacterWorkspaceSession,
  CharacterWorkspaceSessionStore,
  CreateCharacterWorkspaceSession
} from "../../apps/web-next/src/character-workspace-session.js";
import { mountWorldCreationPage } from "../../apps/web-next/src/world-creation-page.js";
import type {
  WorldCreationCharacterHandoffPointer,
  WorldCreationCharacterHandoffPointerStore
} from "../../apps/web-next/src/world-creation-character-roster.js";
import { installDialogs, pressEscape } from "../helpers/dialogs.js";

const createdWorld = {
  id: "22222222-2222-4222-8222-222222222222",
  title: "Glass Atlas",
  status: "draft" as const,
  imageUrl: "",
  draftRevision: 1,
  draftContent: {
    schemaVersion: 5,
    world: {
      title: "Glass Atlas",
      genre: "",
      tone: "",
      premise: "",
      backgroundStory: "",
      firstAction: "",
      rules: ""
    },
    playableCharacters: [],
    entities: [],
    relationships: [],
    rpgStats: [],
    defaultTriggers: [],
    eventTriggers: [],
    assets: [],
    defaults: {}
  },
  draftBasedOnWorldVersionId: null,
  createdAt: "2026-08-11T12:00:00.000Z",
  updatedAt: "2026-08-11T12:00:00.000Z"
};

const generatedPreview = {
  title: "Glass Atlas",
  content: {
    schemaVersion: 5,
    world: {
      title: "Glass Atlas",
      genre: "Science fantasy",
      tone: "Numinous",
      premise: "A glass city follows a migrating star.",
      backgroundStory: "The city remembers every prior orbit.",
      firstAction: "Open the observatory.",
      rules: "Reflections retain promises."
    },
    playableCharacters: [],
    entities: [],
    relationships: [],
    rpgStats: [],
    defaultTriggers: [],
    eventTriggers: [],
    assets: [],
    defaults: {}
  }
};

function reviewedCharacter(id: string, name: string) {
  return {
    id,
    name,
    characterText: `${name} protects the atlas.`,
    campaignUse: "playable" as const, startingCastDefault: true, alwaysInContext: false,
    rpgStats: [],
    defaultTriggers: [],
    source: {},
    preservedLore: { oath: "North" }
  };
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
        key: `handoff-${sequence}`,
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
          !invalidResults.has(key) || results.has(key)) {
        return false;
      }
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

function creationHandoffPointerStore() {
  let pointer: WorldCreationCharacterHandoffPointer | null = null;
  const store: WorldCreationCharacterHandoffPointerStore = {
    read: vi.fn(() => pointer ? structuredClone(pointer) : null),
    write: vi.fn((next) => { pointer = structuredClone(next); return true; }),
    clear: vi.fn((expected) => {
      if (expected && (!pointer || pointer.key !== expected.key || pointer.workflowId !== expected.workflowId)) return false;
      pointer = null;
      return true;
    })
  };
  return { store, current: () => pointer };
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

function creationFixture() {
  const { document, window } = parseHTML('<html><body><div id="app"></div></body></html>');
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    value: new MemoryStorage()
  });
  const root = document.querySelector<HTMLElement>("#app");
  if (!root) throw new Error("Creation fixture is missing.");
  installDialogs(document as unknown as Document);
  window.HTMLElement.prototype.focus = function focus() {
    Object.defineProperty(document, "activeElement", { configurable: true, value: this });
  };
  return { document, root, window };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/** Picks a radio button. */
function choose(document: Document, window: Window, name: string, value: string): void {
  const group = document.querySelector<HTMLInputElement>(`wa-radio-group[name="${name}"]`);
  if (!group?.querySelector(`wa-radio[value="${value}"]`)) throw new Error(`The choice ${name} = ${value} is missing.`);
  group.value = value;
  group.dispatchEvent(new window.Event("change", { bubbles: true }));
}

function chooseMethod(document: Document, window: Window, method: "manual" | "ai" | "source"): void {
  choose(document, window, "creationMethod", method);
}

function enterConcept(document: Document, window: Window, concept: string): void {
  inputValue(document, window, '[data-prompt="compact"]', concept);
}

/** The words of an element, without those that only a screen reader reads out. */
const labelOf = (element: Element | null) => element?.getAttribute("aria-label") ?? element?.textContent?.trim();

function inputValue(document: Document, window: Window, selector: string, value: string): void {
  const control = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  if (!control) throw new Error(`The input ${selector} is missing.`);
  control.value = value;
  control.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function advanceManualWizardToCover(document: Document, window: Window): void {
  chooseMethod(document, window, "manual");
  document.querySelector<HTMLButtonElement>('[data-action="continue-manual"]')?.click();
  inputValue(document, window, '[name="world.title"]', "Glass Atlas");
  document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')?.click();
  document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')?.click();
  document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')?.click();
  expect(document.querySelector('[data-creation-stage="cover"]')).not.toBeNull();
}

function advanceCoverToReview(document: Document): void {
  document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')?.click();
  expect(document.querySelector('[data-creation-stage="characters"]')).not.toBeNull();
  document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')?.click();
  expect(document.querySelector('[data-creation-stage="review"]')).not.toBeNull();
}

function createdDestination(cover: "none" | "pending" | "completed" | "recovery"): string {
  return `/app/worlds/${encodeURIComponent(createdWorld.id)}?creation=created&cover=${cover}`;
}

function reviewedState(method: "manual" | "ai" = "manual"): WorldCreationState {
  let state = selectCreationMethod(createWorldCreationState(), method);
  state = editCreationDraft(state, ["world", "title"], "Glass Atlas");
  for (const stage of ["foundation", "canon", "mechanics", "cover", "characters", "review"] as const) {
    state = setCreationStage(state, stage);
  }
  return state;
}

describe("World Creation Method stage", () => {
  it("renders the shared shell, theme control, stage context, and three creation methods", () => {
    const { document, root } = creationFixture();

    mountWorldCreationPage(root, { generateWorldPreview: vi.fn().mockResolvedValue(generatedPreview) });

    expect(document.querySelector('[data-page="world-creation"]')).not.toBeNull();
    expect(document.querySelector('[data-page="world-creation"] a[href="/app/worlds"]')?.textContent).toContain("World Library");
    expect(document.querySelector(".theme-toggle")).not.toBeNull();
    expect(document.querySelector('[data-creation-stage="method"]')).not.toBeNull();
    const methods = document.querySelector('wa-radio-group[name="creationMethod"]');
    expect(methods?.getAttribute("label")).toBe("Creation method");
    expect([...methods?.querySelectorAll("wa-radio") ?? []].map(labelOf)).toEqual(["Manual", "AI-assisted", "From story or chapter"]);
  });

  it("shows AI prompt authoring only for AI and lets Manual continue to Foundation without generation", () => {
    const { document, root, window } = creationFixture();
    const generateWorldPreview = vi.fn().mockResolvedValue(generatedPreview);
    mountWorldCreationPage(root, { generateWorldPreview });

    expect(document.querySelector('[data-ai-prompt]')?.hasAttribute("hidden")).toBe(true);

    chooseMethod(document, window as unknown as Window, "ai");
    expect(document.querySelector('[data-ai-prompt]')?.hasAttribute("hidden")).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.disabled).toBe(true);

    chooseMethod(document, window as unknown as Window, "manual");
    expect(document.querySelector('[data-ai-prompt]')?.hasAttribute("hidden")).toBe(true);
    const continueManual = document.querySelector<HTMLButtonElement>('[data-action="continue-manual"]');
    expect(continueManual?.disabled).toBe(false);

    continueManual?.click();

    expect(document.querySelector('[data-creation-stage="foundation"]')).not.toBeNull();
    expect(document.querySelector<HTMLElement>('[data-foundation-stage]')?.hidden).toBe(false);
    expect(document.querySelector('[data-foundation-stage] h2')?.textContent).toBe("Foundation");
    expect(document.querySelector('[data-stage="foundation"]')?.getAttribute("aria-current")).toBe("step");
    expect(document.querySelector<HTMLButtonElement>('[data-stage="foundation"]')?.disabled).toBe(false);
    expect(document.querySelector('[data-stage="method"]')?.hasAttribute("aria-current")).toBe(false);
    expect(generateWorldPreview).not.toHaveBeenCalled();
  });

  it("uses neutral prompt instruction without runtime illustrative world content", () => {
    const { document, root } = creationFixture();
    mountWorldCreationPage(root);

    const prompt = document.querySelector<HTMLTextAreaElement>('[data-prompt="compact"]');
    expect(prompt?.getAttribute("placeholder")).toBe("Describe your world concept");
    expect(root.textContent).not.toContain("A glass city follows a migrating star");
  });

  it("keeps compact and expanded prompt editors synchronized without network calls from typing", () => {
    const { document, root, window } = creationFixture();
    const generateWorldPreview = vi.fn().mockResolvedValue(generatedPreview);
    mountWorldCreationPage(root, { generateWorldPreview });
    chooseMethod(document, window as unknown as Window, "ai");
    const compact = document.querySelector<HTMLTextAreaElement>('[data-prompt="compact"]');
    if (!compact) throw new Error("Compact prompt missing.");

    compact.value = "A glass city follows a migrating star.";
    compact.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-action="expand-prompt"]')?.click();
    const expanded = document.querySelector<HTMLTextAreaElement>('[data-prompt="expanded"]');
    if (!expanded) throw new Error("Expanded prompt missing.");
    expect(expanded.value).toBe(compact.value);

    expanded.value = "A glass city orbits a sleeping star.";
    expanded.dispatchEvent(new window.Event("input", { bubbles: true }));
    expect(compact.value).toBe(expanded.value);
    expect(document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.disabled).toBe(false);
    expect(generateWorldPreview).not.toHaveBeenCalled();
  });

  it("closes the larger prompt window on Escape and when the generated draft opens the next step", async () => {
    const { document, root, window } = creationFixture();
    const preview = deferred<typeof generatedPreview>();
    mountWorldCreationPage(root, { generateWorldPreview: () => preview.promise, loadWorldGenerationProgress: vi.fn() });
    chooseMethod(document, window as unknown as Window, "ai");
    enterConcept(document, window as unknown as Window, "A glass city");
    const expand = document.querySelector<HTMLButtonElement>('[data-action="expand-prompt"]');
    const expanded = document.querySelector<HTMLTextAreaElement>('[data-prompt="expanded"]');
    const dialog = expanded?.closest("dialog");
    if (!expand || !expanded || !dialog) throw new Error("Dialog fixture incomplete.");

    expand.click();
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe(expanded);
    pressEscape(dialog);
    expect(dialog.open).toBe(false);

    document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();
    expand.click();
    preview.resolve(generatedPreview);
    await settle();
    expect(document.querySelector('[data-creation-stage="foundation"]')).not.toBeNull();
    expect(dialog.open).toBe(false);
  });

  it("copies the single prompt value, reports success or failure, and preserves typing focus", async () => {
    const { document, root, window } = creationFixture();
    const writeClipboardText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
    mountWorldCreationPage(root, {
      generateWorldPreview: vi.fn().mockResolvedValue(generatedPreview),
      writeClipboardText
    });
    const compact = document.querySelector<HTMLTextAreaElement>('[data-prompt="compact"]');
    if (!compact) throw new Error("Compact prompt missing.");
    compact.value = "A city of glass.";
    compact.dispatchEvent(new window.Event("input", { bubbles: true }));
    compact.focus();

    document.querySelector<HTMLButtonElement>('[data-action="copy-prompt"]')?.click();
    await settle();
    expect(writeClipboardText).toHaveBeenLastCalledWith("A city of glass.");
    expect(document.querySelector('[data-clipboard-status]')?.textContent).toContain("copied");
    expect(document.activeElement).toBe(compact);

    document.querySelector<HTMLButtonElement>('[data-action="copy-prompt"]')?.click();
    await settle();
    expect(document.querySelector('[data-clipboard-status]')?.textContent).toContain("did not allow copying");
    expect(document.activeElement).toBe(compact);
  });

  it.each(["success", "failure"] as const)("never moves focus from the Copy button after %s", async (outcome) => {
    const { document, root, window } = creationFixture();
    const pendingCopy = deferred<void>();
    mountWorldCreationPage(root, {
      writeClipboardText: () => pendingCopy.promise
    });
    chooseMethod(document, window as unknown as Window, "ai");
    enterConcept(document, window as unknown as Window, "Authored concept");
    const copy = document.querySelector<HTMLButtonElement>('[data-action="copy-prompt"]');
    if (!copy) throw new Error("Copy action missing.");
    copy.focus();
    copy.click();

    if (outcome === "success") pendingCopy.resolve();
    else pendingCopy.reject(new Error("denied"));
    await settle();

    expect(document.activeElement).toBe(copy);
  });

  it("does not steal focus after delayed successful clipboard work when focus moved elsewhere", async () => {
    const { document, root, window } = creationFixture();
    const pendingCopy = deferred<void>();
    const pendingPaste = deferred<string>();
    mountWorldCreationPage(root, {
      generateWorldPreview: vi.fn().mockResolvedValue(generatedPreview),
      writeClipboardText: () => pendingCopy.promise,
      readClipboardText: () => pendingPaste.promise
    });
    const compact = document.querySelector<HTMLTextAreaElement>('[data-prompt="compact"]');
    const backgroundControl = document.querySelector<HTMLButtonElement>(".theme-toggle");
    if (!compact || !backgroundControl) throw new Error("Clipboard focus fixture incomplete.");
    compact.value = "A glass city";
    compact.dispatchEvent(new window.Event("input", { bubbles: true }));
    compact.focus();

    document.querySelector<HTMLButtonElement>('[data-action="copy-prompt"]')?.click();
    backgroundControl.focus();
    pendingCopy.resolve();
    await settle();
    expect(document.activeElement).toBe(backgroundControl);

    compact.focus();
    compact.selectionStart = 2;
    compact.selectionEnd = 7;
    document.querySelector<HTMLButtonElement>('[data-action="paste-prompt"]')?.click();
    backgroundControl.focus();
    pendingPaste.resolve("bright");
    await settle();
    expect(compact.value).toBe("A bright city");
    expect(document.activeElement).toBe(backgroundControl);
  });

  it("does not steal focus after delayed failed clipboard work when focus moved elsewhere", async () => {
    const { document, root } = creationFixture();
    const pendingCopy = deferred<void>();
    const pendingPaste = deferred<string>();
    mountWorldCreationPage(root, {
      generateWorldPreview: vi.fn().mockResolvedValue(generatedPreview),
      writeClipboardText: () => pendingCopy.promise,
      readClipboardText: () => pendingPaste.promise
    });
    const compact = document.querySelector<HTMLTextAreaElement>('[data-prompt="compact"]');
    const backgroundControl = document.querySelector<HTMLButtonElement>(".theme-toggle");
    if (!compact || !backgroundControl) throw new Error("Clipboard focus fixture incomplete.");
    compact.focus();

    document.querySelector<HTMLButtonElement>('[data-action="copy-prompt"]')?.click();
    backgroundControl.focus();
    pendingCopy.reject(new Error("denied"));
    await settle();
    expect(document.activeElement).toBe(backgroundControl);

    compact.focus();
    document.querySelector<HTMLButtonElement>('[data-action="paste-prompt"]')?.click();
    backgroundControl.focus();
    pendingPaste.reject(new Error("denied"));
    await settle();
    expect(document.activeElement).toBe(backgroundControl);
  });

  it("pastes at the current selection and recovers when clipboard permission is denied", async () => {
    const { document, root, window } = creationFixture();
    const readClipboardText = vi.fn().mockResolvedValueOnce("bright ").mockRejectedValueOnce(new Error("denied"));
    mountWorldCreationPage(root, {
      generateWorldPreview: vi.fn().mockResolvedValue(generatedPreview),
      readClipboardText
    });
    const compact = document.querySelector<HTMLTextAreaElement>('[data-prompt="compact"]');
    if (!compact) throw new Error("Compact prompt missing.");
    compact.value = "A glass city";
    compact.selectionStart = 2;
    compact.selectionEnd = 8;
    const setSelectionRange = vi.fn();
    Object.assign(compact, { setSelectionRange });
    compact.focus();

    document.querySelector<HTMLButtonElement>('[data-action="paste-prompt"]')?.click();
    await settle();
    expect(compact.value).toBe("A bright city");
    expect(document.activeElement).toBe(compact);
    // The caret stands after the pasted text, so that writing goes on there.
    expect(setSelectionRange).toHaveBeenCalledWith(9, 9, undefined);
    expect(document.querySelector('[data-clipboard-status]')?.textContent).toContain("pasted");

    document.querySelector<HTMLButtonElement>('[data-action="paste-prompt"]')?.click();
    await settle();
    expect(compact.value).toBe("A bright city");
    expect(document.querySelector('[data-clipboard-status]')?.textContent).toContain("did not allow pasting");
    expect(document.activeElement).toBe(compact);
  });

  it("generates only on explicit action and offers Provider Setup recovery when unavailable", async () => {
    const { document, root, window } = creationFixture();
    const generateWorldPreview = vi.fn().mockRejectedValue(
      new WorldCreationApiError("unavailable", "Text provider unavailable.", 503)
    );
    mountWorldCreationPage(root, { generateWorldPreview });
    chooseMethod(document, window as unknown as Window, "ai");
    enterConcept(document, window as unknown as Window, "A glass city");
    expect(generateWorldPreview).not.toHaveBeenCalled();

    document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();
    await settle();

    expect(generateWorldPreview).toHaveBeenCalledTimes(1);
    expect(generateWorldPreview).toHaveBeenCalledWith(expect.objectContaining({
      title: "",
      prompt: "A glass city",
      progressKey: expect.stringMatching(/^world-gen:/)
    }), expect.any(AbortSignal));
    expect(document.querySelector('[data-generation-status]')?.textContent).toContain("unavailable");
    expect(document.querySelector<HTMLAnchorElement>('[data-generation-status] a[href="/app/settings?section=providers"]')?.textContent)
      .toContain("Provider settings");
  });
});

describe("World Creation Characters stage", () => {
  function characterStageState(...characters: ReturnType<typeof reviewedCharacter>[]): WorldCreationState {
    let state = selectCreationMethod(createWorldCreationState(), "manual");
    state = editCreationDraft(state, ["world", "title"], "Glass Atlas");
    for (const stage of ["foundation", "canon", "mechanics", "cover", "characters"] as const) {
      state = setCreationStage(state, stage);
    }
    for (const candidate of characters) state = appendCreationCharacter(state, candidate);
    return state;
  }

  function pageshow(window: Window): void {
    const event = new window.Event("pageshow");
    Object.defineProperty(event, "persisted", { value: true });
    window.dispatchEvent(event);
  }

  it("places an optional Characters stage before Review and teaches the empty state", () => {
    const { document, root } = creationFixture();
    mountWorldCreationPage(root, { initialState: characterStageState() });

    const stages = [...document.querySelectorAll<HTMLElement>("[data-stage]")].map((stage) => stage.dataset.stage);
    expect(stages).toEqual(["method", "foundation", "canon", "mechanics", "cover", "characters", "review"]);
    expect(document.querySelector('[data-creation-stage="characters"]')).not.toBeNull();
    expect(document.querySelector("[data-character-roster-empty]")?.textContent).toContain("optional");
    expect(document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.textContent).toBe("Add character");
    expect(document.querySelector('[data-action="continue-stage"]')).not.toBeNull();
  });

  it("prevents another handoff at the roster limit and explains the disabled action", () => {
    const { document, root } = creationFixture();
    const handoff = handoffStore();
    const initial = characterStageState();
    initial.draft.playableCharacters = Array.from({ length: MAX_PLAYABLE_CHARACTERS }, (_, index) =>
      reviewedCharacter(`character-${index}`, `Character ${index}`)
    );
    mountWorldCreationPage(root, {
      initialState: initial,
      characterSessionStore: handoff.store,
      navigate: vi.fn()
    });

    const add = document.querySelector<HTMLButtonElement>('[data-action="add-character"]');
    const explanation = document.querySelector<HTMLElement>("#character-roster-limit");
    expect(add?.disabled).toBe(true);
    expect(add?.getAttribute("aria-describedby")).toBe("character-roster-limit");
    expect(explanation?.textContent).toContain(`${MAX_PLAYABLE_CHARACTERS}`);
    add?.click();
    expect(handoff.store.create).not.toHaveBeenCalled();
  });

  it("creates exact Add and Edit handoffs without mutating the parent draft", () => {
    const addFixture = creationFixture();
    const addHandoff = handoffStore();
    const addNavigate = vi.fn();
    const initial = characterStageState(reviewedCharacter("keeper", "Keeper"));
    mountWorldCreationPage(addFixture.root, {
      initialState: initial,
      characterSessionStore: addHandoff.store,
      characterWorkflowIdFactory: () => "workflow-add",
      navigate: addNavigate
    });

    addFixture.document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.click();
    const addSession = addHandoff.sessions.get("handoff-1");
    expect(addSession).toMatchObject({
      origin: "world-creation",
      mode: "create",
      workflowId: "workflow-add",
      parentRoute: "/app/worlds/new",
      expectedWorldRevision: null,
      candidate: null,
      rosterSummaries: [{ id: "keeper", name: "Keeper" }]
    });
    expect(addSession?.parentDraft).toEqual(initial.draft);
    expect(addSession?.worldContext).toEqual(initial.draft);
    expect(addNavigate).toHaveBeenCalledWith("/app/characters/handoff-1");

    const editFixture = creationFixture();
    const editHandoff = handoffStore();
    mountWorldCreationPage(editFixture.root, {
      initialState: initial,
      characterSessionStore: editHandoff.store,
      characterWorkflowIdFactory: () => "workflow-edit",
      navigate: vi.fn()
    });
    editFixture.document.querySelector<HTMLButtonElement>('[data-action="edit-character"]')?.click();
    expect(editHandoff.sessions.get("handoff-1")).toMatchObject({
      mode: "edit",
      workflowId: "workflow-edit",
      candidate: expect.objectContaining({ id: "keeper", name: "Keeper" })
    });
    expect(initial.draft.playableCharacters).toHaveLength(1);
  });

  it("keeps the wizard and draft available when the character handoff pointer store is unavailable", () => {
    const fixture = creationFixture();
    const handoff = handoffStore();
    const navigate = vi.fn();
    mountWorldCreationPage(fixture.root, {
      initialState: characterStageState(reviewedCharacter("keeper", "Keeper")),
      characterSessionStore: handoff.store,
      characterHandoffPointerStore: null,
      characterWorkflowIdFactory: () => "workflow-no-pointer-store",
      navigate
    });

    fixture.document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.click();

    expect(navigate).not.toHaveBeenCalled();
    expect(handoff.sessions.size).toBe(1);
    const error = fixture.document.querySelector<HTMLElement>("[data-character-roster-status]");
    expect(error?.getAttribute("role")).toBe("alert");
    expect(error?.textContent).toContain("safe return pointer");
    expect(error?.textContent).toContain("try again");
    fixture.document.querySelector<HTMLButtonElement>('[data-stage="foundation"]')?.click();
    expect(fixture.document.querySelector<HTMLInputElement>('[name="world.title"]')?.value).toBe("Glass Atlas");
  });

  it.each(["false", "throw"] as const)(
    "keeps the wizard and draft available when the character handoff pointer write returns %s",
    (outcome) => {
      const fixture = creationFixture();
      const handoff = handoffStore();
      const pointer = creationHandoffPointerStore();
      const navigate = vi.fn();
      vi.mocked(pointer.store.write).mockImplementation(() => {
        if (outcome === "throw") throw new Error("storage unavailable");
        return false;
      });
      mountWorldCreationPage(fixture.root, {
        initialState: characterStageState(reviewedCharacter("keeper", "Keeper")),
        characterSessionStore: handoff.store,
        characterHandoffPointerStore: pointer.store,
        characterWorkflowIdFactory: () => `workflow-pointer-${outcome}`,
        navigate
      });

      fixture.document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.click();

      expect(navigate).not.toHaveBeenCalled();
      expect(handoff.sessions.size).toBe(1);
      const error = fixture.document.querySelector<HTMLElement>("[data-character-roster-status]");
      expect(error?.getAttribute("role")).toBe("alert");
      expect(error?.textContent).toContain("try again");
      fixture.document.querySelector<HTMLButtonElement>('[data-stage="foundation"]')?.click();
      expect(fixture.document.querySelector<HTMLInputElement>('[name="world.title"]')?.value).toBe("Glass Atlas");
    }
  );

  it("restores an opaque handoff after disposal/remount and clears terminal accepted and cancelled pointers", () => {
    const fixture = creationFixture();
    const handoff = handoffStore();
    const pointer = creationHandoffPointerStore();
    const first = mountWorldCreationPage(fixture.root, {
      initialState: characterStageState(reviewedCharacter("keeper", "Keeper")),
      characterSessionStore: handoff.store,
      characterHandoffPointerStore: pointer.store,
      characterWorkflowIdFactory: () => "creation-remount",
      navigate: vi.fn()
    });
    fixture.document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.click();
    const acceptedSession = handoff.sessions.get("handoff-1");
    if (!acceptedSession) throw new Error("Accepted remount session missing.");
    expect(pointer.current()).toEqual({ key: acceptedSession.key, workflowId: acceptedSession.workflowId });
    expect(JSON.stringify(pointer.current())).not.toContain("parentDraft");
    first.dispose();
    handoff.store.complete(acceptedSession.key, acceptedSession.workflowId, {
      status: "accepted", candidate: reviewedCharacter("scout", "Scout") as never
    });

    const remounted = mountWorldCreationPage(fixture.root, {
      characterSessionStore: handoff.store,
      characterHandoffPointerStore: pointer.store
    });
    expect(fixture.document.querySelector('[data-creation-stage="characters"]')).not.toBeNull();
    expect(fixture.root.textContent).toContain("Keeper");
    expect(fixture.root.textContent).toContain("Scout");
    expect(fixture.document.querySelector('[data-stage="characters"]')?.getAttribute("aria-current")).toBe("step");
    fixture.document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')?.click();
    expect(fixture.document.querySelector('[data-creation-stage="review"]')).not.toBeNull();
    const dirtyUnload = new fixture.window.Event("beforeunload", { cancelable: true });
    fixture.window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);
    expect(pointer.current()).toBeNull();
    expect(handoff.store.consume).toHaveBeenCalledTimes(1);
    remounted.dispose();

    const cancelled = handoff.store.create({
      origin: "world-creation", mode: "create", workflowId: "cancelled-remount", parentRoute: "/app/worlds/new",
      expectedWorldRevision: null, parentDraft: characterStageState().draft, worldContext: characterStageState().draft,
      rosterSummaries: [], candidate: null
    });
    pointer.store.write({ key: cancelled.key, workflowId: cancelled.workflowId });
    handoff.store.complete(cancelled.key, cancelled.workflowId, { status: "cancelled" });
    mountWorldCreationPage(fixture.root, {
      characterSessionStore: handoff.store,
      characterHandoffPointerStore: pointer.store
    });
    expect(pointer.current()).toBeNull();
    fixture.document.querySelector<HTMLButtonElement>('[data-stage="foundation"]')?.click();
    expect(fixture.document.querySelector<HTMLInputElement>('[name="world.title"]')?.value).toBe("Glass Atlas");
  });

  it.each(["missing", "expired", "origin", "workflow"] as const)(
    "clears a terminal %s remount pointer without changing the current new-world draft",
    (outcome) => {
      const fixture = creationFixture();
      const handoff = handoffStore();
      const pointer = creationHandoffPointerStore();
      const parent = characterStageState(reviewedCharacter("preserved", "Preserved"));
      const created = handoff.store.create({
        origin: "world-creation", mode: "create", workflowId: "creation-safe", parentRoute: "/app/worlds/new",
        expectedWorldRevision: null, parentDraft: parent.draft, worldContext: parent.draft, rosterSummaries: [], candidate: null
      });
      pointer.store.write({ key: created.key, workflowId: created.workflowId });
      if (outcome === "missing") handoff.sessions.delete(created.key);
      if (outcome === "expired") handoff.expire();
      if (outcome === "origin") handoff.sessions.get(created.key)!.origin = "world-editor";
      if (outcome === "workflow") handoff.sessions.get(created.key)!.workflowId = "other-workflow";
      const current = characterStageState(reviewedCharacter("current", "Current"));
      current.draft.world.title = "Current unsaved world";

      mountWorldCreationPage(fixture.root, {
        initialState: current,
        characterSessionStore: handoff.store,
        characterHandoffPointerStore: pointer.store
      });

      expect(pointer.current()).toBeNull();
      fixture.document.querySelector<HTMLButtonElement>('[data-stage="foundation"]')?.click();
      expect(fixture.document.querySelector<HTMLInputElement>('[name="world.title"]')?.value).toBe("Current unsaved world");
      expect(handoff.store.consume).not.toHaveBeenCalled();
    }
  );

  it("restores the parent draft and consumes accepted append and replace results exactly once after BFCache return", () => {
    const { document, root, window } = creationFixture();
    const handoff = handoffStore();
    const initial = characterStageState(reviewedCharacter("keeper", "Keeper"));
    mountWorldCreationPage(root, {
      initialState: initial,
      characterSessionStore: handoff.store,
      characterWorkflowIdFactory: () => "workflow-append",
      navigate: vi.fn()
    });

    document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.click();
    const addSession = handoff.sessions.get("handoff-1");
    if (!addSession) throw new Error("Add handoff missing.");
    document.querySelector<HTMLButtonElement>('[data-stage="foundation"]')?.click();
    inputValue(document, window as unknown as Window, '[name="world.title"]', "Stale mutation");
    expect(handoff.store.complete(addSession.key, addSession.workflowId, {
      status: "accepted",
      candidate: reviewedCharacter("scout", "Scout") as never
    })).toBe(true);
    pageshow(window as unknown as Window);
    document.querySelector<HTMLButtonElement>('[data-stage="characters"]')?.click();

    expect(document.querySelectorAll("[data-character-roster-item]")).toHaveLength(2);
    expect(document.querySelector("[data-character-roster]")?.textContent).toContain("Scout");
    pageshow(window as unknown as Window);
    expect(document.querySelectorAll("[data-character-roster-item]")).toHaveLength(2);
    expect(handoff.store.consume).toHaveBeenCalledTimes(1);
    document.querySelector<HTMLButtonElement>('[data-stage="foundation"]')?.click();
    expect(document.querySelector<HTMLInputElement>('[name="world.title"]')?.value).toBe("Glass Atlas");

    document.querySelector<HTMLButtonElement>('[data-stage="characters"]')?.click();
    document.querySelectorAll<HTMLButtonElement>('[data-action="edit-character"]').item(0).click();
    const editSession = handoff.sessions.get("handoff-2");
    if (!editSession) throw new Error("Edit handoff missing.");
    expect(handoff.store.complete(editSession.key, editSession.workflowId, {
      status: "accepted",
      candidate: reviewedCharacter("keeper", "Keeper Prime") as never
    })).toBe(true);
    pageshow(window as unknown as Window);
    expect(document.querySelector("[data-character-roster]")?.textContent).toContain("Keeper Prime");
    expect(document.querySelector("[data-character-roster]")?.textContent).not.toContain("KeeperEdit");
    expect(handoff.store.consume).toHaveBeenCalledTimes(2);
  });

  it("preserves a rejected duplicate result and offers retry and return without throwing", () => {
    const { document, root, window } = creationFixture();
    const handoff = handoffStore();
    mountWorldCreationPage(root, {
      initialState: characterStageState(reviewedCharacter("keeper", "Keeper")),
      characterSessionStore: handoff.store,
      characterWorkflowIdFactory: () => "workflow-duplicate",
      navigate: vi.fn()
    });

    document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.click();
    const session = handoff.sessions.get("handoff-1");
    if (!session) throw new Error("Duplicate handoff missing.");
    expect(handoff.store.complete(session.key, session.workflowId, {
      status: "accepted",
      candidate: reviewedCharacter("keeper", "Keeper Again") as never
    })).toBe(true);

    expect(() => pageshow(window as unknown as Window)).not.toThrow();
    expect(document.querySelectorAll("[data-character-roster-item]")).toHaveLength(1);
    expect(handoff.sessions.has(session.key)).toBe(true);
    expect(handoff.results.has(session.key)).toBe(true);
    expect(handoff.store.consume).not.toHaveBeenCalled();
    const error = document.querySelector<HTMLElement>('[data-character-handoff-error]');
    expect(error?.getAttribute("role")).toBe("alert");
    expect(error?.textContent).toContain("could not be added");
    expect(error?.querySelector<HTMLButtonElement>('[data-action="retry-character-result"]')).not.toBeNull();
    expect(error?.querySelector<HTMLAnchorElement>(`a[href="/app/characters/${session.key}"]`)).not.toBeNull();

    error?.querySelector<HTMLButtonElement>('[data-action="retry-character-result"]')?.click();
    expect(handoff.sessions.has(session.key)).toBe(true);
    expect(handoff.results.has(session.key)).toBe(true);
    expect(handoff.store.consume).not.toHaveBeenCalled();
  });

  it.each([
    ["origin", (session: CharacterWorkspaceSession) => { session.origin = "world-editor"; }],
    ["workflow", (session: CharacterWorkspaceSession) => { session.workflowId = "wrong-workflow"; }]
  ])("leaves a %s-mismatched BFCache result and roster unchanged", (_kind, mismatch) => {
    const { document, root, window } = creationFixture();
    const handoff = handoffStore();
    mountWorldCreationPage(root, {
      initialState: characterStageState(reviewedCharacter("keeper", "Keeper")),
      characterSessionStore: handoff.store,
      characterWorkflowIdFactory: () => "workflow-safe",
      navigate: vi.fn()
    });
    document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.click();
    const session = handoff.sessions.get("handoff-1");
    if (!session) throw new Error("Mismatch handoff missing.");
    expect(handoff.store.complete(session.key, session.workflowId, {
      status: "accepted",
      candidate: reviewedCharacter("scout", "Scout") as never
    })).toBe(true);
    mismatch(session);

    pageshow(window as unknown as Window);

    expect(document.querySelectorAll("[data-character-roster-item]")).toHaveLength(1);
    expect(handoff.results.has(session.key)).toBe(true);
    expect(handoff.store.consume).not.toHaveBeenCalled();
  });

  it("resets a malformed result, returns to Character Workspace, and applies one valid replacement", () => {
    const { document, root, window } = creationFixture();
    const handoff = handoffStore();
    const navigate = vi.fn();
    mountWorldCreationPage(root, {
      initialState: characterStageState(reviewedCharacter("keeper", "Keeper")),
      characterSessionStore: handoff.store,
      characterWorkflowIdFactory: () => "workflow-invalid-result",
      navigate
    });
    document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.click();
    const session = handoff.sessions.get("handoff-1");
    if (!session) throw new Error("Malformed-result handoff missing.");
    handoff.invalidateResult(session.key);

    pageshow(window as unknown as Window);

    expect(document.querySelectorAll("[data-character-roster-item]")).toHaveLength(1);
    const error = document.querySelector<HTMLElement>('[data-character-handoff-error]');
    expect(error?.getAttribute("role")).toBe("alert");
    expect(error?.textContent).toContain("could not be recovered");
    expect(error?.querySelector<HTMLAnchorElement>(`a[href="/app/characters/${session.key}"]`)).not.toBeNull();
    expect(handoff.sessions.has(session.key)).toBe(true);
    expect(handoff.store.consume).not.toHaveBeenCalled();

    error?.querySelector<HTMLButtonElement>('[data-action="retry-character-result"]')?.click();
    expect(handoff.store.resetInvalidResult).toHaveBeenCalledWith(
      session.key,
      "world-creation",
      session.workflowId
    );
    expect(navigate).toHaveBeenCalledWith(`/app/characters/${session.key}`);
    expect(handoff.store.complete(session.key, session.workflowId, {
      status: "accepted",
      candidate: reviewedCharacter("scout", "Scout") as never
    })).toBe(true);

    pageshow(window as unknown as Window);
    expect(document.querySelectorAll("[data-character-roster-item]")).toHaveLength(2);
    expect(document.querySelector("[data-character-roster]")?.textContent).toContain("Scout");
    expect(handoff.store.consume).toHaveBeenCalledTimes(1);
    pageshow(window as unknown as Window);
    expect(handoff.store.consume).toHaveBeenCalledTimes(1);
  });

  it("resets a malformed result before the Return to character workspace link navigates", () => {
    const { document, root, window } = creationFixture();
    const handoff = handoffStore();
    const navigate = vi.fn();
    mountWorldCreationPage(root, {
      initialState: characterStageState(),
      characterSessionStore: handoff.store,
      characterWorkflowIdFactory: () => "workflow-invalid-return",
      navigate
    });
    document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.click();
    const session = handoff.sessions.get("handoff-1");
    if (!session) throw new Error("Malformed return handoff missing.");
    handoff.invalidateResult(session.key);
    pageshow(window as unknown as Window);

    document.querySelector<HTMLAnchorElement>(`[data-character-handoff-error] a[href="/app/characters/${session.key}"]`)?.click();

    expect(handoff.store.resetInvalidResult).toHaveBeenCalledWith(
      session.key,
      "world-creation",
      session.workflowId
    );
    expect(navigate).toHaveBeenCalledWith(`/app/characters/${session.key}`);
    expect(handoff.sessions.has(session.key)).toBe(true);
  });

  it("does not navigate when malformed-result removal fails", () => {
    const { document, root, window } = creationFixture();
    const handoff = handoffStore();
    const navigate = vi.fn();
    mountWorldCreationPage(root, {
      initialState: characterStageState(),
      characterSessionStore: handoff.store,
      characterWorkflowIdFactory: () => "workflow-reset-failure",
      navigate
    });
    document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.click();
    const session = handoff.sessions.get("handoff-1");
    if (!session) throw new Error("Reset-failure handoff missing.");
    handoff.invalidateResult(session.key);
    pageshow(window as unknown as Window);
    navigate.mockClear();
    vi.mocked(handoff.store.resetInvalidResult).mockReturnValueOnce(false);

    document.querySelector<HTMLButtonElement>('[data-action="retry-character-result"]')?.click();

    expect(navigate).not.toHaveBeenCalled();
    expect(document.querySelector("[data-character-handoff-error]")?.textContent).toContain("could not be safely removed");
    expect(handoff.sessions.has(session.key)).toBe(true);
  });

  it.each([
    ["invalid", (_session: CharacterWorkspaceSession) => {
      return { id: "invalid-only" } as never;
    }],
    ["overflow", (session: CharacterWorkspaceSession) => {
      session.parentDraft.playableCharacters = Array.from({ length: MAX_PLAYABLE_CHARACTERS }, (_, index) =>
        reviewedCharacter(`existing-${index}`, `Existing ${index}`)
      );
      return reviewedCharacter("overflow", "Overflow") as never;
    }]
  ])("preserves an %s accepted create result when validation rejects it", (_kind, rejectedCandidate) => {
    const { document, root, window } = creationFixture();
    const handoff = handoffStore();
    mountWorldCreationPage(root, {
      initialState: characterStageState(),
      characterSessionStore: handoff.store,
      characterWorkflowIdFactory: () => "workflow-rejected",
      navigate: vi.fn()
    });
    document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.click();
    const session = handoff.sessions.get("handoff-1");
    if (!session) throw new Error("Rejected create handoff missing.");
    const candidate = rejectedCandidate(session);
    expect(handoff.store.complete(session.key, session.workflowId, {
      status: "accepted",
      candidate
    })).toBe(true);

    expect(() => pageshow(window as unknown as Window)).not.toThrow();
    expect(document.querySelectorAll("[data-character-roster-item]")).toHaveLength(0);
    expect(document.querySelector("[data-character-handoff-error]")?.textContent).toContain("could not be added");
    expect(handoff.sessions.has(session.key)).toBe(true);
    expect(handoff.results.has(session.key)).toBe(true);
    expect(handoff.store.consume).not.toHaveBeenCalled();
  });

  it("preserves a missing-edit-target result instead of throwing or losing it", () => {
    const { document, root, window } = creationFixture();
    const handoff = handoffStore();
    mountWorldCreationPage(root, {
      initialState: characterStageState(reviewedCharacter("keeper", "Keeper")),
      characterSessionStore: handoff.store,
      characterWorkflowIdFactory: () => "workflow-edit",
      navigate: vi.fn()
    });
    document.querySelector<HTMLButtonElement>('[data-action="edit-character"]')?.click();
    const session = handoff.sessions.get("handoff-1");
    if (!session) throw new Error("Edit handoff missing.");
    session.parentDraft.playableCharacters = [];
    expect(handoff.store.complete(session.key, session.workflowId, {
      status: "accepted",
      candidate: reviewedCharacter("keeper", "Keeper Prime") as never
    })).toBe(true);

    expect(() => pageshow(window as unknown as Window)).not.toThrow();
    expect(document.querySelector("[data-character-handoff-error]")?.textContent).toContain("could not be updated");
    expect(handoff.sessions.has(session.key)).toBe(true);
    expect(handoff.results.has(session.key)).toBe(true);
    expect(handoff.store.consume).not.toHaveBeenCalled();

    document.querySelector<HTMLButtonElement>('[data-action="retry-character-result"]')?.click();
    expect(document.querySelector("[data-character-roster]")?.textContent).toContain("Keeper Prime");
    expect(handoff.sessions.has(session.key)).toBe(false);
    expect(handoff.results.has(session.key)).toBe(false);
    expect(handoff.store.consume).toHaveBeenCalledTimes(1);
  });

  it("leaves the reviewed roster unchanged for cancellation, expiry, or unmatched workflow results", () => {
    const { document, root, window } = creationFixture();
    const handoff = handoffStore();
    mountWorldCreationPage(root, {
      initialState: characterStageState(reviewedCharacter("keeper", "Keeper")),
      characterSessionStore: handoff.store,
      characterWorkflowIdFactory: () => "workflow-safe",
      navigate: vi.fn()
    });

    document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.click();
    const cancelled = handoff.sessions.get("handoff-1");
    if (!cancelled) throw new Error("Cancelled handoff missing.");
    handoff.store.complete(cancelled.key, cancelled.workflowId, { status: "cancelled" });
    pageshow(window as unknown as Window);
    expect(document.querySelectorAll("[data-character-roster-item]")).toHaveLength(1);
    expect(handoff.store.consume).toHaveBeenCalledTimes(1);
    pageshow(window as unknown as Window);
    expect(handoff.store.consume).toHaveBeenCalledTimes(1);

    document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.click();
    const expired = handoff.sessions.get("handoff-2");
    if (!expired) throw new Error("Expired handoff missing.");
    handoff.store.complete(expired.key, expired.workflowId, {
      status: "accepted",
      candidate: reviewedCharacter("expired", "Expired") as never
    });
    handoff.expire();
    pageshow(window as unknown as Window);
    expect(document.querySelectorAll("[data-character-roster-item]")).toHaveLength(1);
    expect(handoff.store.peek).toHaveBeenCalledWith("handoff-2", "world-creation", "workflow-safe");
    expect(handoff.store.consume).not.toHaveBeenCalledWith("handoff-2", "world-creation", "workflow-safe");
  });

  it("removes and undoes roster entries and offers Add another for a reviewed roster", () => {
    const { document, root } = creationFixture();
    mountWorldCreationPage(root, {
      initialState: characterStageState(
        reviewedCharacter("keeper", "Keeper"),
        reviewedCharacter("scout", "Scout")
      )
    });

    expect(document.querySelector<HTMLButtonElement>('[data-action="add-character"]')?.textContent).toBe("Add another");
    document.querySelector<HTMLButtonElement>('[data-action="remove-character"]')?.click();
    expect(document.querySelectorAll("[data-character-roster-item]")).toHaveLength(1);
    expect(document.querySelector("[data-character-removals]")?.textContent).toContain("Keeper removed");
    document.querySelector<HTMLButtonElement>('[data-action="undo-character-removal"]')?.click();
    expect(document.querySelectorAll("[data-character-roster-item]")).toHaveLength(2);
    expect(document.querySelector("[data-character-roster]")?.textContent).toContain("Keeper");
  });

  it("submits exactly the reviewed roster shown before final creation", async () => {
    const { document, root } = creationFixture();
    let state = characterStageState(
      reviewedCharacter("keeper", "Keeper"),
      reviewedCharacter("scout", "Scout")
    );
    state = setCreationStage(state, "review");
    const createWorld = vi.fn().mockResolvedValue(createdWorld);
    mountWorldCreationPage(root, { initialState: state, createWorld, navigate: vi.fn() });

    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')?.click();
    await settle();

    expect(createWorld).toHaveBeenCalledTimes(1);
    expect(createWorld.mock.calls[0]?.[0].playableCharacters).toEqual([
      expect.objectContaining({ id: "keeper", name: "Keeper", preservedLore: { oath: "North" } }),
      expect.objectContaining({ id: "scout", name: "Scout", preservedLore: { oath: "North" } })
    ]);
  });
});

describe("World Creation Cover and Review stages", () => {
  it("defaults to no cover and validates only the selected retained or generated input", () => {
    const { document, root, window } = creationFixture();
    mountWorldCreationPage(root);
    advanceManualWizardToCover(document, window as unknown as Window);

    expect(document.querySelector<HTMLInputElement>('[name="coverMode"]')?.value).toBe("none");
    expect(document.querySelector('[data-cover-guidance]')?.textContent).toContain("optional");

    choose(document, window as unknown as Window, "coverMode", "retained_asset");
    document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')?.click();
    expect(document.querySelector('[data-creation-stage="cover"]')).not.toBeNull();
    expect(document.querySelector("[data-cover-problem]")?.textContent).toContain("Choose");
    expect(document.activeElement).toBe(document.querySelector('[data-action="choose-cover"]'));

    choose(document, window as unknown as Window, "coverMode", "generated");
    document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')?.click();
    const prompt = document.querySelector<HTMLTextAreaElement>('[name="cover.prompt"]');
    expect(prompt?.getAttribute("aria-invalid")).toBe("true");
    expect(prompt?.querySelector("[data-field-error]")?.textContent).toContain("Describe");
    expect(document.activeElement).toBe(prompt);
    expect(prompt?.getAttribute("hint")).toContain("the world is still created");
  });

  it.each(["manual", "ai"] as const)("edits %s assets in Cover while preserving generated and unknown properties", (method) => {
    const { document, root, window } = creationFixture();
    let state = reviewedState(method);
    state = setCreationStage(state, "cover");
    state = editCreationDraft(state, ["assets"], [{
      id: "generated-cover",
      filename: "cover.webp",
      generated: true,
      providerMetadata: { keep: "unknown" }
    }]);
    const createWorld = vi.fn(() => new Promise<never>(() => undefined));
    mountWorldCreationPage(root, { initialState: state, createWorld });

    const assets = document.querySelector<HTMLTextAreaElement>("[data-assets-json]");
    if (!assets) throw new Error("Cover assets editor missing.");
    assets.value = JSON.stringify([
      {
        id: "generated-cover",
        filename: "renamed.webp",
        generated: true,
        providerMetadata: { keep: "unknown" }
      },
      { id: "authored-map", custom: "preserved" }
    ]);
    document.querySelector<HTMLButtonElement>('[data-action="apply-assets-json"]')?.click();
    advanceCoverToReview(document);

    expect([...document.querySelectorAll(".draft-summary li")].map((item) => item.textContent)).toEqual(["renamed.webp", "authored-map"]);
    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')?.click();
    expect(createWorld).toHaveBeenCalledWith(expect.objectContaining({ assets: [
      {
        id: "generated-cover",
        filename: "renamed.webp",
        generated: true,
        providerMetadata: { keep: "unknown" }
      },
      { id: "authored-map", custom: "preserved" }
    ] }), expect.any(AbortSignal));
    expect(window).toBeTruthy();
  });

  it("keeps pending invalid Cover assets JSON intact when the forward Review stage is chosen", () => {
    const { document, root, window } = creationFixture();
    mountWorldCreationPage(root, { initialState: reviewedState() });
    document.querySelector<HTMLButtonElement>('[data-stage="cover"]')?.click();
    const assets = document.querySelector<HTMLTextAreaElement>("[data-assets-json]");
    const reviewStage = document.querySelector<HTMLButtonElement>('[data-stage="review"]');
    if (!assets || !reviewStage) throw new Error("Cover forward-navigation fixture incomplete.");
    const pendingText = '{\n  "unfinished": true';
    assets.value = pendingText;
    assets.dispatchEvent(new window.Event("input", { bubbles: true }));

    reviewStage.click();

    const retainedAssets = document.querySelector<HTMLTextAreaElement>("[data-assets-json]");
    expect(document.querySelector('[data-creation-stage="cover"]')).not.toBeNull();
    expect(retainedAssets?.value).toBe(pendingText);
    expect(retainedAssets?.getAttribute("aria-invalid")).toBe("true");
    expect(retainedAssets?.querySelector('[data-field-error][slot="hint"]')?.textContent).toContain("valid JSON");
    expect(document.activeElement).toBe(retainedAssets);
  });

  it("associates invalid Cover assets JSON with recovery copy without changing assets", () => {
    const { document, root } = creationFixture();
    let state = reviewedState();
    state = setCreationStage(state, "cover");
    state = editCreationDraft(state, ["assets"], [{ id: "keep" }]);
    mountWorldCreationPage(root, { initialState: state });
    const assets = document.querySelector<HTMLTextAreaElement>("[data-assets-json]");
    if (!assets) throw new Error("Cover assets editor missing.");
    assets.value = "{}";

    document.querySelector<HTMLButtonElement>('[data-action="apply-assets-json"]')?.click();

    expect(assets.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(assets);
    expect(assets.querySelector("[data-field-error]")?.textContent).toContain("JSON array");
    document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')?.click();
    expect(document.querySelector('[data-creation-stage="cover"]')).not.toBeNull();
    expect(document.activeElement).toBe(assets);
  });

  it("says what will be created, and what it is without", () => {
    const { document, root, window } = creationFixture();
    mountWorldCreationPage(root);
    advanceManualWizardToCover(document, window as unknown as Window);
    advanceCoverToReview(document);

    expect(document.querySelector('[data-creation-stage="review"]')).not.toBeNull();
    expect(document.querySelector("[data-review-readiness]")?.textContent).toBe("Written by you. This world can be created now. You can go on changing it in the World Editor.");
    expect([...document.querySelectorAll(".draft-summary dt, .draft-summary dd")].map((part) => part.textContent).slice(-2)).toEqual(["Cover", "None"]);
    // Collections without entries are only named.
    expect(document.querySelector(".draft-summary details")).toBeNull();
    expect(document.querySelector(".draft-summary > p")?.textContent).toBe("Without characters, entities, relationships, stats, default trackers, event triggers, assets, or defaults.");
  });

  it("preserves every cover field when moving back from Review", () => {
    const { document, root, window } = creationFixture();
    mountWorldCreationPage(root);
    advanceManualWizardToCover(document, window as unknown as Window);
    choose(document, window as unknown as Window, "coverMode", "generated");
    inputValue(document, window as unknown as Window, '[name="cover.prompt"]', "Moonlit glass towers");
    advanceCoverToReview(document);
    expect([...document.querySelectorAll(".draft-summary dd")].at(-1)?.textContent).toBe("Generated from “Moonlit glass towers”");
    document.querySelector<HTMLButtonElement>('[data-stage="cover"]')?.click();

    expect(document.querySelector<HTMLInputElement>('[name="coverMode"]')?.value).toBe("generated");
    expect(document.querySelector<HTMLTextAreaElement>('[name="cover.prompt"]')?.value).toBe("Moonlit glass towers");
  });

  it("keeps invalid Review creation actionable, makes no request, and focuses the complete error summary", () => {
    const { document, root } = creationFixture();
    let state = setCreationCoverIntent(reviewedState(), { mode: "generated", prompt: "" });
    state = editCreationDraft(state, ["world", "title"], "");
    const createWorld = vi.fn();
    mountWorldCreationPage(root, { initialState: state, createWorld });

    const create = document.querySelector<HTMLButtonElement>('[data-action="create-world"]');
    expect(create?.disabled).toBe(false);
    create?.click();

    const summary = document.querySelector<HTMLElement>("[data-review-errors]");
    expect(createWorld).not.toHaveBeenCalled();
    expect(summary?.querySelectorAll("a")).toHaveLength(2);
    expect(summary?.textContent).toContain("World title is required");
    expect(summary?.textContent).toContain("Describe the cover to generate");
    expect(document.activeElement).toBe(summary);
  });

  it.each([
    ["world.title", "foundation", '[name="world.title"]'],
    ["cover.prompt", "cover", '[name="cover.prompt"]']
  ])("moves Review issue %s to its exact %s control", (path, stage, selector) => {
    const { document, root } = creationFixture();
    let state = setCreationCoverIntent(reviewedState(), { mode: "generated", prompt: "" });
    state = editCreationDraft(state, ["world", "title"], "");
    mountWorldCreationPage(root, { initialState: state, createWorld: vi.fn() });

    document.querySelector<HTMLAnchorElement>(`[data-review-issue-path="${path}"]`)?.click();

    const control = document.querySelector<HTMLElement>(selector);
    expect(document.querySelector(`[data-creation-stage="${stage}"]`)).not.toBeNull();
    expect(document.activeElement).toBe(control);
  });
});

describe("World Creation authoritative creation", () => {
  it("always encodes the created world route segment", async () => {
    const { document, root } = creationFixture();
    const navigate = vi.fn();
    mountWorldCreationPage(root, {
      initialState: reviewedState(),
      createWorld: vi.fn().mockResolvedValue({ ...createdWorld, id: "world / injected" }),
      navigate
    });

    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')?.click();
    await settle();

    expect(navigate).toHaveBeenCalledWith("/app/worlds/world%20%2F%20injected?creation=created&cover=none");
  });

  it("creates from one snapshot exactly once, disables duplicate activation, and navigates only after success", async () => {
    const { document, root, window } = creationFixture();
    const pending = deferred<typeof createdWorld>();
    const createWorld = vi.fn(() => pending.promise);
    const navigate = vi.fn();
    mountWorldCreationPage(root, { createWorld, navigate });
    advanceManualWizardToCover(document, window as unknown as Window);
    advanceCoverToReview(document);
    const create = document.querySelector<HTMLButtonElement>('[data-action="create-world"]');

    create?.click();
    create?.click();

    expect(createWorld).toHaveBeenCalledTimes(1);
    expect(createWorld).toHaveBeenCalledWith(expect.objectContaining({
      world: expect.objectContaining({ title: "Glass Atlas" }),
      playableCharacters: []
    }), expect.any(AbortSignal));
    expect(document.querySelector<HTMLButtonElement>('[data-action="create-world"]')?.disabled).toBe(true);
    expect(navigate).not.toHaveBeenCalled();

    pending.resolve(createdWorld);
    await settle();
    expect(navigate).toHaveBeenCalledWith(createdDestination("none"));
  });

  it("preserves provenance, cover intent, collections, defaults, and overview when creation fails", async () => {
    const { document, root } = creationFixture();
    let state = reviewedState("ai");
    state = setCreationCoverIntent(state, { mode: "generated", prompt: "Moonlit glass towers" });
    state = editCreationDraft(state, ["world", "genre"], "Science fantasy");
    state = editCreationDraft(state, ["world", "premise"], "A city follows a migrating star.");
    state = editCreationDraft(state, ["entities"], [{ id: "city", name: "Glass City", type: "place", description: "It follows the star." }]);
    state = editCreationDraft(state, ["relationships"], [{ source: "city", target: "star" }]);
    state = editCreationDraft(state, ["rpgStats"], [{ name: "Resolve", value: 3 }]);
    state = editCreationDraft(state, ["defaultTriggers"], [{ name: "Dusk", value: "4" }]);
    state = editCreationDraft(state, ["eventTriggers"], [{ name: "Alarm", condition: "The star sets.", effect: "The gates close." }]);
    state = editCreationDraft(state, ["assets"], [{ id: "atlas-map" }]);
    state = editCreationDraft(state, ["defaults"], { difficulty: "heroic" });
    const expectedDraft = structuredClone(state.draft);
    const createWorld = vi.fn().mockRejectedValue(new WorldCreationApiError("network", "offline", null));
    const navigate = vi.fn();
    mountWorldCreationPage(root, { initialState: state, createWorld, navigate });

    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')?.click();
    await settle();

    expect(createWorld).toHaveBeenCalledWith(expectedDraft, expect.any(AbortSignal));
    expect(navigate).not.toHaveBeenCalled();
    const error = document.querySelector<HTMLElement>('[data-creation-error]');
    expect(error?.textContent).toContain("not created");
    expect(document.activeElement).toBe(error);
    expect(document.querySelector("[data-review-readiness]")?.textContent).toContain("Written with AI.");
    expect([...document.querySelectorAll(".draft-summary dt, .draft-summary dd")].map((part) => part.textContent)).toEqual(["Title", "Glass Atlas", "Genre", "Science fantasy", "Premise", "A city follows a migrating star.", "Cover", "Generated from “Moonlit glass towers”"]);
    expect([...document.querySelectorAll(".draft-summary details")].map((part) => [...part.children].map((child) => child.textContent))).toEqual([
      ["Entities (1)", "Glass City (place) — It follows the star."], ["Relationships (1)", "Glass City → star"], ["Stats (1)", "Resolve (3)"], ["Default trackers (1)", "Dusk (4)"],
      ["Event triggers (1)", "Alarm — The star sets. → The gates close."], ["Assets (1)", "atlas-map"], ["Defaults (1)", "difficulty: heroic"]
    ]);
    expect(document.querySelector<HTMLButtonElement>('[data-action="create-world"]')?.disabled).toBe(false);
    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')?.click();
    await settle();
    expect(createWorld).toHaveBeenNthCalledWith(2, expectedDraft, expect.any(AbortSignal));

    document.querySelector<HTMLButtonElement>('[data-stage="cover"]')?.click();
    expect(document.querySelector<HTMLInputElement>('[name="coverMode"]')?.value).toBe("generated");
    expect(document.querySelector<HTMLTextAreaElement>('[name="cover.prompt"]')?.value).toBe("Moonlit glass towers");
  });

  it("creates once before attaching a retained cover and navigates after both succeed", async () => {
    const { document, root, window } = creationFixture();
    const createWorld = vi.fn().mockResolvedValue(createdWorld);
    const attachCreatedWorldCover = vi.fn().mockResolvedValue({ assetUrl: "/covers/asset-1" });
    const navigate = vi.fn();
    const chooseImage = vi.fn(async (_document: Document, onSelect: (assetId: string) => Promise<void>) => onSelect("asset-1"));
    mountWorldCreationPage(root, { createWorld, attachCreatedWorldCover, navigate, chooseImage });
    advanceManualWizardToCover(document, window as unknown as Window);
    choose(document, window as unknown as Window, "coverMode", "retained_asset");
    document.querySelector<HTMLButtonElement>('[data-action="choose-cover"]')?.click();
    await settle();
    expect(document.querySelector('img[alt="Chosen world cover"]')?.getAttribute("src")).toBe("/api/v1/assets/asset-1");
    expect(document.querySelector('[data-action="choose-cover"]')?.textContent).toBe("Choose another picture");
    advanceCoverToReview(document);

    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')?.click();
    await settle();

    expect(createWorld).toHaveBeenCalledTimes(1);
    expect(attachCreatedWorldCover).toHaveBeenCalledWith(createdWorld.id, "asset-1", expect.any(AbortSignal));
    expect(attachCreatedWorldCover.mock.invocationCallOrder[0]).toBeGreaterThan(createWorld.mock.invocationCallOrder[0]!);
    expect(navigate).toHaveBeenCalledWith(createdDestination("completed"));
  });

  it.each([
    ["queued", true, "queued"],
    ["generating", true, "in progress"],
    ["provider_pending", true, "in progress"],
    ["downloading", true, "in progress"],
    ["completed", true, "completed"],
    ["recoverable", false, "could not be completed"],
    ["failed", false, "could not be completed"],
    ["cancelled", false, "could not be completed"],
    ["expired", false, "could not be completed"]
  ] as const)("classifies resolved generated-cover status %s", async (status, navigates, message) => {
    const { document, root, window } = creationFixture();
    const createWorld = vi.fn().mockResolvedValue(createdWorld);
    const generateCreatedWorldCover = vi.fn().mockResolvedValue({
      id: "cover-job", worldId: createdWorld.id, targetType: "world_cover", status, duplicate: false
    });
    const navigate = vi.fn();
    mountWorldCreationPage(root, { createWorld, generateCreatedWorldCover, navigate });
    advanceManualWizardToCover(document, window as unknown as Window);
    choose(document, window as unknown as Window, "coverMode", "generated");
    inputValue(document, window as unknown as Window, '[name="cover.prompt"]', "Moonlit glass towers");
    advanceCoverToReview(document);

    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')?.click();
    await settle();

    expect(createWorld).toHaveBeenCalledTimes(1);
    expect(generateCreatedWorldCover).toHaveBeenCalledTimes(1);
    expect(document.querySelector("[data-cover-status], [data-cover-error]")?.textContent).toContain(message);
    if (navigates) {
      expect(navigate).toHaveBeenCalledWith(createdDestination(status === "completed" ? "completed" : "pending"));
    } else {
      expect(navigate).not.toHaveBeenCalled();
      expect(document.querySelector<HTMLButtonElement>('[data-action="open-created-world"]')).not.toBeNull();
      expect(document.querySelector<HTMLButtonElement>('[data-action="retry-cover"]')).not.toBeNull();
    }
  });

  it("does not repeat or roll back creation when cover fails, and retry calls only the cover endpoint", async () => {
    const { document, root, window } = creationFixture();
    const createWorld = vi.fn().mockResolvedValue(createdWorld);
    const generateCreatedWorldCover = vi.fn()
      .mockRejectedValueOnce(new WorldCreationApiError("unavailable", "Image provider unavailable", 503))
      .mockResolvedValueOnce({
        id: "cover-job", worldId: createdWorld.id, targetType: "world_cover", status: "queued", duplicate: false
      });
    const navigate = vi.fn();
    mountWorldCreationPage(root, { createWorld, generateCreatedWorldCover, navigate });
    advanceManualWizardToCover(document, window as unknown as Window);
    choose(document, window as unknown as Window, "coverMode", "generated");
    inputValue(document, window as unknown as Window, '[name="cover.prompt"]', "Moonlit glass towers");
    advanceCoverToReview(document);

    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')?.click();
    await settle();

    expect(createWorld).toHaveBeenCalledTimes(1);
    expect(generateCreatedWorldCover).toHaveBeenCalledTimes(1);
    expect(generateCreatedWorldCover.mock.invocationCallOrder[0]).toBeGreaterThan(createWorld.mock.invocationCallOrder[0]!);
    expect(navigate).not.toHaveBeenCalled();
    expect(document.querySelector('[data-cover-error]')?.textContent).toContain("Provider settings");
    const openWorld = document.querySelector<HTMLButtonElement>('[data-action="open-created-world"]');
    expect(openWorld?.textContent).toBe("Open world");
    openWorld?.click();
    expect(navigate).toHaveBeenCalledWith(createdDestination("recovery"));
    navigate.mockClear();

    document.querySelector<HTMLButtonElement>('[data-action="retry-cover"]')?.click();
    await settle();

    expect(createWorld).toHaveBeenCalledTimes(1);
    expect(generateCreatedWorldCover).toHaveBeenCalledTimes(2);
    expect(generateCreatedWorldCover).toHaveBeenLastCalledWith(
      createdWorld.id, "Moonlit glass towers", expect.any(AbortSignal)
    );
  });

  it("guards navigation only while local work exists and keeps listeners across persisted pagehide", () => {
    const { document, root, window } = creationFixture();
    const mounted = mountWorldCreationPage(root);
    const clean = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);

    chooseMethod(document, window as unknown as Window, "manual");
    const dirty = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);

    const persistedHide = new window.Event("pagehide");
    Object.defineProperty(persistedHide, "persisted", { value: true });
    window.dispatchEvent(persistedHide);
    const stillDirty = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(stillDirty);
    expect(stillDirty.defaultPrevented).toBe(true);
    mounted.dispose();
  });

  it("aborts creation on disposal and ignores stale completion without navigating", async () => {
    const { document, root, window } = creationFixture();
    const pending = deferred<typeof createdWorld>();
    const createWorld = vi.fn(() => pending.promise);
    const navigate = vi.fn();
    const mounted = mountWorldCreationPage(root, { createWorld, navigate });
    advanceManualWizardToCover(document, window as unknown as Window);
    advanceCoverToReview(document);
    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')?.click();
    const signal = createWorld.mock.calls[0]?.[1] as AbortSignal;

    mounted.dispose();
    expect(signal.aborted).toBe(true);
    pending.resolve(createdWorld);
    await settle();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("ignores stale initial-cover completion after disposal without navigation or cover messaging", async () => {
    const { document, root, window } = creationFixture();
    const pendingCover = deferred<{ id: string; worldId: string; targetType: "world_cover"; status: "completed"; duplicate: false }>();
    const generateCreatedWorldCover = vi.fn(() => pendingCover.promise);
    const navigate = vi.fn();
    const mounted = mountWorldCreationPage(root, {
      createWorld: vi.fn().mockResolvedValue(createdWorld),
      generateCreatedWorldCover,
      navigate
    });
    advanceManualWizardToCover(document, window as unknown as Window);
    choose(document, window as unknown as Window, "coverMode", "generated");
    inputValue(document, window as unknown as Window, '[name="cover.prompt"]', "Moonlit glass towers");
    advanceCoverToReview(document);
    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')?.click();
    await settle();
    const signal = generateCreatedWorldCover.mock.calls[0]?.[2] as AbortSignal;

    mounted.dispose();
    expect(signal.aborted).toBe(true);
    pendingCover.resolve({
      id: "cover-job", worldId: createdWorld.id, targetType: "world_cover", status: "completed", duplicate: false
    });
    await settle();

    expect(navigate).not.toHaveBeenCalled();
    expect(document.querySelector("[data-cover-status], [data-cover-error]")).toBeNull();
  });

  it("ignores stale cover-only retry completion after disposal without navigation or cover messaging", async () => {
    const { document, root, window } = creationFixture();
    const pendingRetry = deferred<{ id: string; worldId: string; targetType: "world_cover"; status: "completed"; duplicate: false }>();
    const generateCreatedWorldCover = vi.fn()
      .mockRejectedValueOnce(new Error("cover failed"))
      .mockImplementationOnce(() => pendingRetry.promise);
    const navigate = vi.fn();
    const mounted = mountWorldCreationPage(root, {
      createWorld: vi.fn().mockResolvedValue(createdWorld),
      generateCreatedWorldCover,
      navigate
    });
    advanceManualWizardToCover(document, window as unknown as Window);
    choose(document, window as unknown as Window, "coverMode", "generated");
    inputValue(document, window as unknown as Window, '[name="cover.prompt"]', "Moonlit glass towers");
    advanceCoverToReview(document);
    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')?.click();
    await settle();
    document.querySelector<HTMLButtonElement>('[data-action="retry-cover"]')?.click();
    const signal = generateCreatedWorldCover.mock.calls[1]?.[2] as AbortSignal;

    mounted.dispose();
    expect(signal.aborted).toBe(true);
    pendingRetry.resolve({
      id: "cover-job", worldId: createdWorld.id, targetType: "world_cover", status: "completed", duplicate: false
    });
    await settle();

    expect(navigate).not.toHaveBeenCalled();
    expect(document.querySelector("[data-cover-status], [data-cover-error]")).toBeNull();
  });
});

describe("World Creation generation and convergent editing", () => {
  it("polls semantic progress with unique keys, cancels, and ignores stale completion", async () => {
    vi.useFakeTimers();
    try {
      const { document, root, window } = creationFixture();
      const first = deferred<typeof generatedPreview>();
      const second = deferred<typeof generatedPreview>();
      const generateWorldPreview = vi.fn().mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
      const loadWorldGenerationProgress = vi.fn().mockResolvedValue({
        status: "processing", phase: "world_structure", progressPercent: 42, message: "Organizing canon"
      });
      mountWorldCreationPage(root, { generateWorldPreview, loadWorldGenerationProgress, generationPollIntervalMs: 100 });
      chooseMethod(document, window as unknown as Window, "ai");
      enterConcept(document, window as unknown as Window, "A glass city");

      document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();
      await vi.advanceTimersByTimeAsync(100);
      const firstKey = generateWorldPreview.mock.calls[0]?.[0].progressKey;
      expect(loadWorldGenerationProgress).toHaveBeenCalledWith(firstKey, expect.any(AbortSignal));
      expect(document.querySelector<HTMLProgressElement>("[data-generation-progress]")?.value).toBe(42);
      expect(document.querySelector("[data-generation-status]")?.textContent).toContain("Organizing canon");

      document.querySelector<HTMLButtonElement>('[data-action="cancel-generation"]')?.click();
      expect((generateWorldPreview.mock.calls[0]?.[1] as AbortSignal).aborted).toBe(true);
      document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();
      expect(generateWorldPreview.mock.calls[1]?.[0].progressKey).not.toBe(firstKey);
      first.resolve({ ...generatedPreview, title: "Stale Atlas" });
      await Promise.resolve();
      expect(document.querySelector('[data-creation-stage="method"]')).not.toBeNull();

      second.resolve({
        ...generatedPreview,
        content: { ...generatedPreview.content, playableCharacters: [{ name: "Generated Character" }] }
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(document.querySelector('[data-creation-stage="foundation"]')).not.toBeNull();
      expect(document.querySelector<HTMLInputElement>('[name="world.title"]')?.value).toBe("Glass Atlas");
      expect(document.body.textContent).not.toContain("Generated Character");
      expect(document.querySelector("[data-generation-status]")?.textContent).toContain("review every field");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops progress polling after success, terminal progress, cancellation, and disposal", async () => {
    vi.useFakeTimers();
    try {
      const successFixture = creationFixture();
      const successProgress = vi.fn().mockResolvedValue({
        status: "processing", phase: "world_structure", progressPercent: 20, message: "Working"
      });
      mountWorldCreationPage(successFixture.root, {
        generateWorldPreview: vi.fn().mockResolvedValue(generatedPreview),
        loadWorldGenerationProgress: successProgress,
        generationPollIntervalMs: 100
      });
      chooseMethod(successFixture.document, successFixture.window as unknown as Window, "ai");
      enterConcept(successFixture.document, successFixture.window as unknown as Window, "Success");
      successFixture.document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();
      await settle();
      await vi.advanceTimersByTimeAsync(500);
      expect(successProgress).not.toHaveBeenCalled();

      const terminalFixture = creationFixture();
      const terminalGeneration = deferred<typeof generatedPreview>();
      const terminalProgress = vi.fn().mockResolvedValue({
        status: "completed", phase: "complete", progressPercent: 100, message: "Complete"
      });
      mountWorldCreationPage(terminalFixture.root, {
        generateWorldPreview: () => terminalGeneration.promise,
        loadWorldGenerationProgress: terminalProgress,
        generationPollIntervalMs: 100
      });
      chooseMethod(terminalFixture.document, terminalFixture.window as unknown as Window, "ai");
      enterConcept(terminalFixture.document, terminalFixture.window as unknown as Window, "Terminal");
      terminalFixture.document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();
      await vi.advanceTimersByTimeAsync(500);
      expect(terminalProgress).toHaveBeenCalledTimes(1);
      expect(terminalFixture.document.querySelector<HTMLProgressElement>("[data-generation-progress]")?.value).toBe(100);

      const cancelFixture = creationFixture();
      const cancelProgress = vi.fn().mockResolvedValue({
        status: "processing", phase: "world_structure", progressPercent: 20, message: "Working"
      });
      mountWorldCreationPage(cancelFixture.root, {
        generateWorldPreview: () => deferred<typeof generatedPreview>().promise,
        loadWorldGenerationProgress: cancelProgress,
        generationPollIntervalMs: 100
      });
      chooseMethod(cancelFixture.document, cancelFixture.window as unknown as Window, "ai");
      enterConcept(cancelFixture.document, cancelFixture.window as unknown as Window, "Cancel");
      cancelFixture.document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();
      await vi.advanceTimersByTimeAsync(100);
      cancelFixture.document.querySelector<HTMLButtonElement>('[data-action="cancel-generation"]')?.click();
      const cancelCalls = cancelProgress.mock.calls.length;
      await vi.advanceTimersByTimeAsync(500);
      expect(cancelProgress).toHaveBeenCalledTimes(cancelCalls);

      const disposeFixture = creationFixture();
      const disposeProgress = vi.fn().mockResolvedValue({
        status: "processing", phase: "world_structure", progressPercent: 20, message: "Working"
      });
      const mounted = mountWorldCreationPage(disposeFixture.root, {
        generateWorldPreview: () => deferred<typeof generatedPreview>().promise,
        loadWorldGenerationProgress: disposeProgress,
        generationPollIntervalMs: 100
      });
      chooseMethod(disposeFixture.document, disposeFixture.window as unknown as Window, "ai");
      enterConcept(disposeFixture.document, disposeFixture.window as unknown as Window, "Dispose");
      disposeFixture.document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();
      await vi.advanceTimersByTimeAsync(100);
      mounted.dispose();
      const disposeCalls = disposeProgress.mock.calls.length;
      await vi.advanceTimersByTimeAsync(500);
      expect(disposeProgress).toHaveBeenCalledTimes(disposeCalls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles a failed terminal progress event, announces its error, and restores retry while preview remains pending", async () => {
    vi.useFakeTimers();
    try {
      const { document, root, window } = creationFixture();
      const pendingPreview = deferred<typeof generatedPreview>();
      const generateWorldPreview = vi.fn(() => pendingPreview.promise);
      const loadWorldGenerationProgress = vi.fn().mockResolvedValue({
        status: "failed",
        phase: "failed",
        progressPercent: 35,
        message: "Generation stopped",
        errorMessage: "The provider rejected this concept."
      });
      mountWorldCreationPage(root, {
        generateWorldPreview,
        loadWorldGenerationProgress,
        generationPollIntervalMs: 100
      });
      chooseMethod(document, window as unknown as Window, "ai");
      enterConcept(document, window as unknown as Window, "Keep this local concept");

      document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();
      await vi.advanceTimersByTimeAsync(100);

      expect((generateWorldPreview.mock.calls[0]?.[1] as AbortSignal).aborted).toBe(true);
      expect(loadWorldGenerationProgress).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-generation-status]')?.textContent).toContain("The provider rejected this concept.");
      expect(document.querySelector<HTMLTextAreaElement>('[data-prompt="compact"]')?.value).toBe("Keep this local concept");
      expect(document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.disabled).toBe(false);
      expect(document.querySelector<HTMLButtonElement>('[data-action="cancel-generation"]')?.hidden).toBe(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(loadWorldGenerationProgress).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("invalidates a pending AI result when switching to Manual and preserves later Foundation edits", async () => {
    const { document, root, window } = creationFixture();
    const pending = deferred<typeof generatedPreview>();
    const generateWorldPreview = vi.fn(() => pending.promise);
    mountWorldCreationPage(root, { generateWorldPreview, loadWorldGenerationProgress: vi.fn() });
    chooseMethod(document, window as unknown as Window, "ai");
    enterConcept(document, window as unknown as Window, "Generate this");
    document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();

    chooseMethod(document, window as unknown as Window, "manual");
    expect((generateWorldPreview.mock.calls[0]?.[1] as AbortSignal).aborted).toBe(true);
    document.querySelector<HTMLButtonElement>('[data-action="continue-manual"]')?.click();
    inputValue(document, window as unknown as Window, '[name="world.title"]', "Manual Atlas");
    inputValue(document, window as unknown as Window, '[name="world.genre"]', "Hand-authored fantasy");
    pending.resolve(generatedPreview);
    await settle();

    expect(document.querySelector<HTMLInputElement>('[name="world.title"]')?.value).toBe("Manual Atlas");
    expect(document.querySelector<HTMLInputElement>('[name="world.genre"]')?.value).toBe("Hand-authored fantasy");
    expect(document.querySelector('[data-creation-stage="foundation"]')).not.toBeNull();
  });

  it("preserves existing Foundation fields and concept after generation failures", async () => {
    const { document, root, window } = creationFixture();
    const generateWorldPreview = vi.fn()
      .mockResolvedValueOnce({ title: "Broken", content: { schemaVersion: 5 } })
      .mockRejectedValueOnce(new WorldCreationApiError("unavailable", "offline", 503));
    mountWorldCreationPage(root, {
      generateWorldPreview: generateWorldPreview as never,
      loadWorldGenerationProgress: vi.fn(),
      confirmGeneratedReplacement: () => true
    });
    chooseMethod(document, window as unknown as Window, "manual");
    document.querySelector<HTMLButtonElement>('[data-action="continue-manual"]')?.click();
    inputValue(document, window as unknown as Window, '[name="world.title"]', "Existing Atlas");
    inputValue(document, window as unknown as Window, '[name="world.genre"]', "Existing genre");
    document.querySelector<HTMLButtonElement>('[data-action="back-stage"]')?.click();
    chooseMethod(document, window as unknown as Window, "ai");
    enterConcept(document, window as unknown as Window, "Preserve this concept");

    for (const expected of ["could not be generated", "unavailable"]) {
      document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();
      await settle();
      expect(document.querySelector("[data-generation-status]")?.textContent).toContain(expected);
    }
    chooseMethod(document, window as unknown as Window, "manual");
    document.querySelector<HTMLButtonElement>('[data-action="continue-manual"]')?.click();
    expect(document.querySelector<HTMLInputElement>('[name="world.title"]')?.value).toBe("Existing Atlas");
    expect(document.querySelector<HTMLInputElement>('[name="world.genre"]')?.value).toBe("Existing genre");
    document.querySelector<HTMLButtonElement>('[data-action="back-stage"]')?.click();
    chooseMethod(document, window as unknown as Window, "ai");
    expect(document.querySelector<HTMLTextAreaElement>('[data-prompt="compact"]')?.value).toBe("Preserve this concept");
  });

  it("recovers from malformed output and provider failure while preserving concept and local fields", async () => {
    const { document, root, window } = creationFixture();
    const confirmGeneratedReplacement = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const generateWorldPreview = vi.fn()
      .mockResolvedValueOnce({ title: "Broken", content: { schemaVersion: 5 } })
      .mockRejectedValueOnce(new WorldCreationApiError("unavailable", "offline", 503))
      .mockResolvedValueOnce(generatedPreview);
    mountWorldCreationPage(root, {
      generateWorldPreview: generateWorldPreview as never,
      loadWorldGenerationProgress: vi.fn(),
      confirmGeneratedReplacement
    });
    chooseMethod(document, window as unknown as Window, "ai");
    enterConcept(document, window as unknown as Window, "A glass city");
    document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();
    await settle();
    expect(document.querySelector("[data-generation-status]")?.textContent).toContain("could not be generated");
    expect(document.querySelector<HTMLTextAreaElement>('[data-prompt="compact"]')?.value).toBe("A glass city");
    document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();
    await settle();
    expect(document.querySelector("[data-generation-status]")?.textContent).toContain("unavailable");

    chooseMethod(document, window as unknown as Window, "manual");
    document.querySelector<HTMLButtonElement>('[data-action="continue-manual"]')?.click();
    inputValue(document, window as unknown as Window, '[name="world.title"]', "Local Atlas");
    document.querySelector<HTMLButtonElement>('[data-action="back-stage"]')?.click();
    chooseMethod(document, window as unknown as Window, "ai");
    enterConcept(document, window as unknown as Window, "Replace it");
    document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();
    expect(generateWorldPreview).toHaveBeenCalledTimes(2);
    expect(confirmGeneratedReplacement).toHaveBeenCalledTimes(1);
    document.querySelector<HTMLButtonElement>('[data-action="generate-world"]')?.click();
    await settle();
    expect(document.querySelector<HTMLInputElement>('[name="world.title"]')?.value).toBe("Glass Atlas");
  });

  it("validates and preserves the shared Foundation path without authoritative requests", () => {
    const { document, root, window } = creationFixture();
    const generateWorldPreview = vi.fn();
    const loadWorldGenerationProgress = vi.fn();
    mountWorldCreationPage(root, { generateWorldPreview, loadWorldGenerationProgress });
    chooseMethod(document, window as unknown as Window, "manual");
    document.querySelector<HTMLButtonElement>('[data-action="continue-manual"]')?.click();
    document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')?.click();
    const title = document.querySelector<HTMLInputElement>('[name="world.title"]');
    expect(title?.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(title);
    expect(title?.querySelector("[data-field-error]")?.textContent).toContain("required");

    inputValue(document, window as unknown as Window, '[name="world.title"]', "Local Atlas");
    inputValue(document, window as unknown as Window, '[name="world.genre"]', "Solar fantasy");
    document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')?.click();
    const completedFoundation = document.querySelector<HTMLElement>('[data-stage="foundation"]');
    expect(completedFoundation?.dataset.stageState).toBe("completed");
    expect(completedFoundation?.querySelector(".visually-hidden")?.textContent?.trim()).toBe("Completed:");
    expect(completedFoundation?.textContent).toMatch(/Completed:\s*Foundation/);
    expect(completedFoundation?.hasAttribute("aria-label")).toBe(false);
    const currentCanon = document.querySelector<HTMLElement>('[data-stage="canon"]');
    const upcomingMechanics = document.querySelector<HTMLElement>('[data-stage="mechanics"]');
    expect(currentCanon?.dataset.stageState).toBe("current");
    expect(currentCanon?.getAttribute("aria-current")).toBe("step");
    expect(currentCanon?.querySelector(".visually-hidden")).toBeNull();
    expect((upcomingMechanics as HTMLButtonElement | null)?.disabled).toBe(true);
    expect(upcomingMechanics?.querySelector(".visually-hidden")).toBeNull();
    document.querySelector<HTMLButtonElement>('[data-action="back-stage"]')?.click();
    expect(document.querySelector<HTMLInputElement>('[name="world.title"]')?.value).toBe("Local Atlas");
    expect(document.querySelector<HTMLInputElement>('[name="world.genre"]')?.value).toBe("Solar fantasy");
    expect(generateWorldPreview).not.toHaveBeenCalled();
    expect(loadWorldGenerationProgress).not.toHaveBeenCalled();
  });

  it("uses enabled stage buttons for completed and revisitable navigation while keeping unavailable stages disabled", () => {
    const { document, root, window } = creationFixture();
    mountWorldCreationPage(root, { initialState: reviewedState() });
    const foundation = document.querySelector<HTMLButtonElement>('[data-stage="foundation"]');
    const review = document.querySelector<HTMLButtonElement>('[data-stage="review"]');
    expect(foundation?.disabled).toBe(false);
    expect(review?.getAttribute("aria-current")).toBe("step");

    foundation?.click();
    expect(document.querySelector('[data-creation-stage="foundation"]')).not.toBeNull();
    const revisitableReview = document.querySelector<HTMLButtonElement>('[data-stage="review"]');
    expect(revisitableReview?.disabled).toBe(false);
    expect(revisitableReview?.dataset.stageState).toBe("revisitable");

    inputValue(document, window as unknown as Window, '[name="world.title"]', "");
    revisitableReview?.click();
    expect(document.querySelector('[data-creation-stage="foundation"]')).not.toBeNull();
    expect(document.querySelector('[name="world.title"]')?.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(document.querySelector('[name="world.title"]'));

    inputValue(document, window as unknown as Window, '[name="world.title"]', "Glass Atlas");
    document.querySelector<HTMLButtonElement>('[data-stage="review"]')?.click();
    expect(document.querySelector('[data-creation-stage="review"]')).not.toBeNull();

    const fresh = creationFixture();
    mountWorldCreationPage(fresh.root);
    expect(fresh.document.querySelector<HTMLButtonElement>('[data-stage="foundation"]')?.disabled).toBe(true);
  });

  it("keeps Canon detail mounted while filtering, caps rows, edits aliases, and undoes removal", () => {
    const { document, root, window } = creationFixture();
    mountWorldCreationPage(root, { generateWorldPreview: vi.fn() });
    chooseMethod(document, window as unknown as Window, "manual");
    document.querySelector<HTMLButtonElement>('[data-action="continue-manual"]')?.click();
    inputValue(document, window as unknown as Window, '[name="world.title"]', "Atlas");
    document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')?.click();
    for (let index = 0; index < 105; index += 1) {
      document.querySelector<HTMLButtonElement>('[data-action="add-item"]')?.click();
      inputValue(document, window as unknown as Window, '[data-structured-field="name"]', `Entity ${index}`);
    }
    expect(document.querySelectorAll("[data-collection-row]")).toHaveLength(100);
    const detail = document.querySelector("[data-record-detail]");
    inputValue(document, window as unknown as Window, "[data-collection-search]", "no match");
    expect(document.querySelector("[data-record-detail]")).toBe(detail);
    inputValue(document, window as unknown as Window, "[data-collection-search]", "Entity 104");
    document.querySelector<HTMLButtonElement>("[data-collection-row] button")?.click();
    document.querySelector<HTMLButtonElement>('[data-action="remove-item"]')?.click();
    expect(document.querySelector("[data-pending-removals]")?.textContent).toContain("Entity 104");
    document.querySelector<HTMLButtonElement>('[data-action="undo-removal"]')?.click();
    expect(document.querySelector("[data-pending-removals]")?.textContent).not.toContain("Entity 104");
    document.querySelector<HTMLButtonElement>('[data-collection-target="relationships"]')?.click();
    expect(document.querySelector('[data-collection-editor]')?.getAttribute("data-active-collection")).toBe("relationships");
  });

  it("edits all Mechanics collections, defaults, and advanced unknown properties without characters", () => {
    const { document, root, window } = creationFixture();
    const generateWorldPreview = vi.fn();
    mountWorldCreationPage(root, { generateWorldPreview });
    chooseMethod(document, window as unknown as Window, "manual");
    document.querySelector<HTMLButtonElement>('[data-action="continue-manual"]')?.click();
    inputValue(document, window as unknown as Window, '[name="world.title"]', "Atlas");
    document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')?.click();
    document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')?.click();
    document.querySelector<HTMLButtonElement>('[data-action="add-item"]')?.click();
    inputValue(document, window as unknown as Window, '[data-structured-field="name"]', "Resolve");
    inputValue(document, window as unknown as Window, '[data-structured-field="value"]', "3");
    inputValue(document, window as unknown as Window, '[data-structured-field="note"]', "Resist fear");
    let advanced = document.querySelector<HTMLTextAreaElement>("[data-advanced-json]");
    if (!advanced) throw new Error("Advanced JSON editor missing.");
    advanced.value = '{"name":"Resolve","value":3,"unknownRule":"keep"}';
    advanced.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-action="apply-advanced-json"]')?.click();
    inputValue(document, window as unknown as Window, '[data-structured-field="name"]', "Composure");
    advanced = document.querySelector<HTMLTextAreaElement>("[data-advanced-json]");
    expect(advanced?.value).toContain('"unknownRule": "keep"');
    expect(advanced?.value).toContain('"name": "Composure"');
    for (const [collection, values, fields] of [
      ["defaultTriggers", ["Torch", "Unlit", "At dusk"], ["value", "rules"]],
      ["eventTriggers", ["Bell", "When danger nears", "Sound the alarm"], ["condition", "effect"]]
    ] as const) {
      document.querySelector<HTMLButtonElement>(`[data-collection-target="${collection}"]`)?.click();
      document.querySelector<HTMLButtonElement>('[data-action="add-item"]')?.click();
      inputValue(document, window as unknown as Window, '[data-structured-field="name"]', values[0]);
      inputValue(document, window as unknown as Window, `[data-structured-field="${fields[0]}"]`, values[1]);
      inputValue(document, window as unknown as Window, `[data-structured-field="${fields[1]}"]`, values[2]);
      const triggerJson = document.querySelector<HTMLTextAreaElement>("[data-advanced-json]")?.value ?? "{}";
      expect(JSON.parse(triggerJson)).toEqual({ name: values[0], [fields[0]]: values[1], [fields[1]]: values[2] });
    }
    const defaults = document.querySelector<HTMLTextAreaElement>("[data-defaults-json]");
    if (!defaults) throw new Error("Defaults JSON editor missing.");
    defaults.value = '{"difficulty":"heroic"}';
    defaults.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-action="apply-defaults-json"]')?.click();
    expect(document.querySelector<HTMLTextAreaElement>("[data-defaults-json]")?.value).toContain("heroic");
    expect(document.querySelector('[data-stage="characters"]')).not.toBeNull();
    expect(document.querySelector('[data-collection-target="playableCharacters"]')).toBeNull();
    expect(generateWorldPreview).not.toHaveBeenCalled();
  });
});

it.each(["empty", "unchanged"])("includes a reviewed character on return to an %s parent and in the saved world", async (parentState) => {
  const { document, root } = creationFixture();
  const character = reviewedCharacter("returned", "Returned character");
  const content = generatedPreview.content;
  const createWorld = vi.fn().mockResolvedValue(createdWorld);
  const mounted = mountWorldCreationPage(root, {
    initialState: parentState === "empty" ? undefined : { ...reviewedState("ai"), draft: structuredClone(content) },
    resumeCharacterJobId: "character-job", createWorld, navigate: vi.fn(),
    authoringJobsApi: {
      loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept", "character"] }),
      loadAuthoringJob: vi.fn().mockResolvedValue({ id: "character-job", revision: 3, kind: "character", status: "awaiting_review", target: { kind: "new_world" }, stages: [], expiresAt: "2026-09-17T00:00:00.000Z", incomplete: false, canApply: false,
        request: { kind: "character", idempotencyKey: "request", prompt: "Create character", target: { kind: "new_world" }, content }, result: character, reviewedContent: character })
    } as never
  });
  try {
    await vi.waitFor(() => expect(document.querySelectorAll("[data-character-roster-item]")).toHaveLength(1));
    expect(root.textContent).toContain("Returned character");
    document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')!.click();
    await vi.waitFor(() => expect(createWorld).toHaveBeenCalled());
    expect(createWorld.mock.calls[0]?.[0].playableCharacters).toEqual([character]);
  } finally { mounted.dispose(); }
});

it.each(["loading", "failed"])("blocks world creation while the returned character is %s", async (status) => {
  const { document, root } = creationFixture();
  const createWorld = vi.fn().mockResolvedValue(createdWorld);
  const mounted = mountWorldCreationPage(root, { initialState: reviewedState(), resumeCharacterJobId: "character-job", createWorld, navigate: vi.fn(), authoringJobsApi: {
    loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept", "character"] }),
    loadAuthoringJob: status === "failed" ? vi.fn().mockRejectedValue(new Error("Offline")) : vi.fn(() => new Promise(() => {}))
  } as never });
  try {
    await settle(); await settle();
    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')!.click();
    await settle();
    expect(createWorld).not.toHaveBeenCalled();
    expect(root.textContent).toContain("character");
  } finally { mounted.dispose(); }
});

it("restores a server-backed character parent beyond the legacy storage limit only after reviewing local differences", async () => {
  const { document, root } = creationFixture();
  const original = reviewedCharacter("selected", "Original");
  const companion = reviewedCharacter("companion", "Companion");
  const content = { ...generatedPreview.content, playableCharacters: [original, companion], preservedLore: "x".repeat(600_000) };
  const createWorld = vi.fn();
  const mounted = mountWorldCreationPage(root, { initialState: reviewedState(), createWorld, resumeCharacterJobId: "character-job", authoringJobsApi: {
    loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept", "character"] }),
    loadAuthoringJob: vi.fn().mockResolvedValue({ id: "character-job", revision: 3, kind: "character", status: "awaiting_review", target: { kind: "new_world" }, stages: [], expiresAt: "2026-09-13T00:00:00.000Z", incomplete: false, canApply: false,
      request: { kind: "character", idempotencyKey: "request", prompt: "Improve selected", characterId: "selected", target: { kind: "new_world" }, content }, reviewedContent: reviewedCharacter("selected", "Reviewed") })
  } as never });
  await settle(); await settle();
  await vi.waitFor(() => expect(document.querySelector('[data-action="restore-reviewed-parent"]')).not.toBeNull());
  document.querySelector<HTMLButtonElement>('[data-action="create-world"]')!.click();
  await settle();
  expect(createWorld).not.toHaveBeenCalled();
  document.querySelector<HTMLButtonElement>('[data-action="restore-reviewed-parent"]')?.click();
  expect(root.textContent).toContain("Reviewed");
  expect(root.textContent).toContain("Companion");
  expect(document.querySelectorAll("[data-character-roster-item]")).toHaveLength(2);
  mounted.dispose();
});


it("bounds the readable comparison and omits schema metadata", async () => {
  const { root, document, window } = creationFixture();
  const localState = editCreationDraft(selectCreationMethod(createWorldCreationState(), "manual"), ["world", "title"], "Local title");
  const remote = { ...generatedPreview.content, world: { ...generatedPreview.content.world, title: "Remote title" } };
  const job = { id: "job", revision: 1, kind: "world_concept", target: { kind: "new_world" }, status: "awaiting_review", stages: [], expiresAt: "2026-09-13T00:00:00.000Z", incomplete: false, canApply: false, result: remote };
  Object.defineProperty(window, "location", { configurable: true, value: { href: "http://local/app/worlds/new?authoringJob=job" } });
  Object.defineProperty(window, "history", { configurable: true, value: { replaceState: vi.fn() } });
  const mounted = mountWorldCreationPage(root, { initialState: localState, authoringJobsApi: { loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept"] }), loadAuthoringJob: vi.fn().mockResolvedValue(job) } as never });
  await vi.waitFor(() => expect(root.textContent).toContain("Proposal job"));
  document.querySelector<HTMLButtonElement>('[data-action="compare-authoring"]')?.click();
  await vi.waitFor(() => expect(document.querySelector("[data-authoring-compare-remote]")?.textContent).toContain("Remote title"));
  expect(document.querySelector("[data-authoring-comparison]")?.textContent).not.toContain("schemaVersion");
  mounted.dispose();
});

it("lets a saved world proposal awaiting review be cancelled from the new-world screen", async () => {
  const { document, root, window } = creationFixture();
  Object.defineProperty(window, "history", { configurable: true, value: { replaceState: vi.fn() } });
  let job = { id: "world-job", revision: 3, kind: "world_concept", status: "awaiting_review", target: { kind: "new_world" }, stages: [], expiresAt: "2026-09-17T00:00:00.000Z", incomplete: false, canApply: false, result: generatedPreview.content };
  const cancel = vi.fn(async () => { job = { ...job, status: "cancelled", revision: 4 }; return job; });
  const mounted = mountWorldCreationPage(root, { authoringJobsApi: {
    loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept"] }),
    listAuthoringJobs: vi.fn(async () => ({ jobs: [job] })),
    loadAuthoringJob: vi.fn(async () => job),
    cancelAuthoringJob: cancel
  } as never });
  try {
    await vi.waitFor(() => expect(document.querySelector("[data-authoring-resume]")?.hasAttribute("hidden")).toBe(false));
    document.querySelector<HTMLButtonElement>('[data-action="resume-authoring"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-action="select-authoring-job"]')).not.toBeNull());
    document.querySelector<HTMLButtonElement>('[data-action="select-authoring-job"]')!.click();
    await vi.waitFor(() => expect(document.querySelector("[data-authoring-resume-status]")?.textContent).toContain("awaiting review"));
    const cancelButton = document.querySelector<HTMLButtonElement>('[data-action="cancel-authoring"]')!;
    expect(cancelButton.hidden).toBe(false);
    cancelButton.click();
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith("world-job", { expectedRevision: 3 }, expect.any(AbortSignal)));
    await vi.waitFor(() => expect(document.querySelector("[data-authoring-resume-status]")?.textContent).toContain("cancelled"));
    expect(document.querySelector('[data-action="select-authoring-job"]')?.textContent).toContain("cancelled");
    expect(cancelButton.hidden).toBe(true);
  } finally { mounted.dispose(); }
});

function durableReviewFixture(stage: WorldCreationState["stage"] = "mechanics", extras: Partial<Parameters<typeof mountWorldCreationPage>[1]> = {}) {
  const fixture = creationFixture(); const { window, root } = fixture;
  Object.defineProperty(window, "location", { configurable: true, value: { href: "http://local/app/worlds/new?authoringJob=world-job" } });
  Object.defineProperty(window, "history", { configurable: true, value: { replaceState: vi.fn() } });
  let server: import("../../packages/contracts/src/authoring.js").AuthoringJobView = { id: "world-job", revision: 1, kind: "world_concept", status: "awaiting_review", target: { kind: "new_world" }, stages: [], expiresAt: "2026-09-13T00:00:00.000Z", incomplete: false, canApply: false, result: generatedPreview.content, reviewedContent: generatedPreview.content };
  const save = vi.fn(async (_id: string, input: import("../../packages/contracts/src/authoring.js").AuthoringReview) => {
    server = { ...server, revision: server.revision + 1, reviewedContent: input.content } as typeof server; return server;
  });
  const load = vi.fn(async (_id?: string) => server), retry = vi.fn(async (_id: string, _input: object, _signal: AbortSignal) => server), cancel = vi.fn(async () => server);
  const list = vi.fn(async (): Promise<{ jobs: Array<typeof server>; nextCursor?: string }> => ({ jobs: [server] }));
  const mounted = mountWorldCreationPage(root, { initialState: { ...createWorldCreationState(), method: "ai", stage, furthestStageIndex: 6, draft: generatedPreview.content }, authoringJobsApi: { loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept"] }), listAuthoringJobs: list, loadAuthoringJob: load, saveAuthoringReview: save, retryAuthoringStage: retry, cancelAuthoringJob: cancel } as never, ...extras });
  return { ...fixture, mounted, save, load, retry, cancel, list, getServer: () => server, setServer: (next: typeof server) => { server = next; } };
}

it("tells why a saved world stopped, beside its Retry button", async () => {
  vi.useFakeTimers(); const { document, mounted, getServer, setServer } = durableReviewFixture("foundation");
  const show = async (status: string, ...stages: object[]) => {
    setServer({ ...getServer(), revision: getServer().revision + 1, status, stages } as never);
    await vi.advanceTimersByTimeAsync(1_500);
  };
  const stopped = (key: string, code: string, issues: object[] = [], changes: object = {}) =>
    ({ id: `${key}-1`, key, generation: 1, status: "recoverable", attemptCount: 1, failure: { code, stage: "world", retryable: true, issues }, ...changes });
  const status = document.querySelector("[data-authoring-resume-status]")!;
  const retries = () => [...document.querySelectorAll('[data-action="retry-authoring-stage"]')].map((retry) => retry.textContent);
  try {
    await show("recoverable", stopped("world", "authoring_provider_unavailable", [{ path: "generatedWorld", code: "model_unverified", message: authoringIssueMessage("", "model_unverified") }]));
    expect(status.textContent).toMatch(/^Proposal world-job is recoverable .*not verified.*Structured output/u);
    expect(retries()).toEqual(["Retry world"]);

    const outline = { id: "world-2", key: "world", generation: 2, status: "validated", attemptCount: 1 };
    await show("recoverable", stopped("world", "authoring_provider_rejected"), outline,
      stopped("character:char-1-ann", "authoring_provider_timeout", [], { status: "failed" }), stopped("character:char-2-bo", "authoring_provider_timeout"));
    expect(status.textContent).toMatch(/^Proposal world-job is recoverable .*The text provider took too long to answer\. Choose Retry to try again\.$/u);
    expect(retries()).toEqual(["Retry character:char-1-ann", "Retry character:char-2-bo"]);
    // The section is read aloud when it changes, and the page asks for the job every second.
    const written = status.firstChild; await vi.advanceTimersByTimeAsync(3_000); expect(status.firstChild).toBe(written);

    await show("failed", stopped("world", "authoring_provider_timeout", [], { status: "failed" }));
    expect(status.textContent).toMatch(/^Proposal world-job is failed .*took too long to answer\. Start a new proposal\.$/u);
    expect(retries()).toEqual([]);
  } finally { mounted.dispose(); vi.useRealTimers(); }
});

it("keeps the buttons of a saved world, and the focus on them, while polls bring nothing new", async () => {
  vi.useFakeTimers(); const { document, window, mounted, retry, getServer, setServer } = durableReviewFixture("foundation");
  const section = document.querySelector<HTMLElement>("[data-authoring-resume]")!, heading = section.querySelector("h2");
  const stopped = (key: string) => ({ id: `${key}-1`, key, generation: 1, status: "recoverable", attemptCount: 1 });
  const show = async (status: string, ...stages: object[]) => {
    setServer({ ...getServer(), revision: getServer().revision + 1, status, stages } as never);
    await vi.advanceTimersByTimeAsync(1_500);
  };
  const retries = () => [...section.querySelectorAll<HTMLButtonElement>('[data-action="retry-authoring-stage"]')];
  const labels = () => retries().map((item) => `${item.textContent} (${item.dataset.stageId})`);
  const cancel = section.querySelector<HTMLButtonElement>('[data-action="cancel-authoring"]')!;
  try {
    await vi.advanceTimersByTimeAsync(0);
    section.querySelector<HTMLElement>('[data-action="resume-authoring"]')!.click();
    await show("recoverable", stopped("character:bo"), stopped("character:cy"));
    const button = retries()[0]!; button.focus();
    // The section is read aloud when something is put in it, and the page asks for the job every second.
    const written: string[] = [], observer = new window.MutationObserver((records) => {
      // Linkedom reports attributes too.
      for (const { type, target } of records) if (type === "childList") written.push(target.textContent ?? "");
    });
    observer.observe(section as never, { childList: true, subtree: true });
    await vi.advanceTimersByTimeAsync(3_000);
    observer.disconnect();
    expect(written).toEqual([]);
    expect(retries()[0] === button && document.activeElement === button).toBe(true);

    await show("recoverable", stopped("character:ann"), stopped("character:bo"));
    expect(labels()).toEqual(["Retry character:ann (character:ann-1)", "Retry character:bo (character:bo-1)"]);
    expect(retries()[1] === button && document.activeElement === button).toBe(true);

    const answer = deferred<ReturnType<typeof getServer>>(); retry.mockReturnValueOnce(answer.promise);
    button.click();
    expect(retry).toHaveBeenCalledWith("world-job", { stageId: "character:bo-1", expectedRevision: getServer().revision }, expect.any(AbortSignal));
    expect([...retries(), cancel].map((item) => item.disabled)).toEqual([true, true, true]);
    // A browser takes the focus from a button that is switched off.
    expect(document.activeElement === heading).toBe(true);
    setServer({ ...getServer(), revision: getServer().revision + 1, status: "running", stages: [stopped("character:ann"), stopped("character:bo"), { ...stopped("character:bo"), id: "character:bo-2", generation: 2, status: "queued" }] } as never);
    answer.resolve(getServer()); await vi.advanceTimersByTimeAsync(0);
    expect(labels()).toEqual(["Retry character:ann (character:ann-1)"]);
    expect([...retries(), cancel].map((item) => item.disabled)).toEqual([false, false]);
    expect(document.activeElement === heading).toBe(true);

    cancel.focus();
    await show("cancelled");
    expect(cancel.hidden).toBe(true);
    expect(document.activeElement === heading).toBe(true);
  } finally { mounted.dispose(); vi.useRealTimers(); }
});

/** A saved world with a stopped step and a new result, so that each of its commands is offered. */
async function stoppedWorldFixture() {
  vi.useFakeTimers(); const fixture = durableReviewFixture("foundation");
  const { document, window, getServer, setServer } = fixture;
  const titled = (title: string) => ({ ...generatedPreview.content, world: { ...generatedPreview.content.world, title } });
  const change = async (next: object) => {
    setServer({ ...getServer(), revision: getServer().revision + 1, ...next } as never);
    await vi.advanceTimersByTimeAsync(1_500);
  };
  const press = async (action: string) => {
    document.querySelector<HTMLElement>(`[data-action="${action}"]`)!.click();
    await vi.advanceTimersByTimeAsync(0);
  };
  const type = (title: string) => {
    const field = document.querySelector<HTMLInputElement>('[name="world.title"]')!;
    field.value = title; field.dispatchEvent(new window.Event("input", { bubbles: true }));
  };
  await vi.advanceTimersByTimeAsync(600);
  await press("resume-authoring");
  await change({ status: "recoverable", stages: [{ id: "bo-1", key: "character:bo", generation: 1, status: "recoverable", attemptCount: 1 }], result: titled("Later generated") });
  return { ...fixture, status: document.querySelector("[data-authoring-resume-status]")!, titled, change, press, type };
}

const RETRY_FAILED = "Retry could not be confirmed. Reload the proposal before trying again.";

it.each([
  ["retry-authoring-stage", "retry", RETRY_FAILED],
  ["cancel-authoring", "cancel", "Cancellation could not be confirmed. Reload the proposal."],
  ["compare-authoring", "load", "Server review could not be loaded for comparison."],
  ["reload-authoring", "load", "Server review could not be loaded."],
  ["resume-authoring", "list", "Saved proposals could not be loaded. Try again."],
  ["select-authoring-job", "load", "This saved proposal is unavailable or expired."]
] as const)("keeps the message of a failed command until the saved world changes: %s", async (action, request, message) => {
  const fixture = await stoppedWorldFixture(); const { document, mounted, save, status, titled, change, press, type } = fixture;
  try {
    const conflict = action === "reload-authoring";
    if (conflict) await change({ reviewedContent: titled("Other tab") });
    fixture[request].mockRejectedValueOnce(new Error("Service unavailable"));
    save.mockClear();
    await press(action);
    expect(status.textContent).toBe(message);

    // The status line is read aloud when it is written. The page asks for the job every second, and saves what the player types.
    const written = status.firstChild;
    await vi.advanceTimersByTimeAsync(3_000);
    type("Typed after the failure");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(save.mock.calls.length > 0).toBe(!conflict);
    expect(status.textContent).toBe(message);
    expect(status.firstChild === written).toBe(true);

    await change({ status: "cancelled" });
    expect(status.textContent).toMatch(/^Proposal world-job is cancelled/u);
    expect(document.querySelector<HTMLElement>('[data-action="cancel-authoring"]')!.hidden).toBe(true);
  } finally { mounted.dispose(); vi.useRealTimers(); }
});

it("takes the message of a failed command away when the player gives another one, and says a second failure again", async () => {
  const { window, mounted, retry, status, press } = await stoppedWorldFixture();
  const said: string[] = [], observer = new window.MutationObserver(() => { if (said.at(-1) !== status.textContent) said.push(status.textContent!); });
  try {
    observer.observe(status as never, { childList: true });
    const failure = deferred<never>();
    retry.mockRejectedValueOnce(new Error("Service unavailable")).mockReturnValueOnce(failure.promise);
    await press("retry-authoring-stage");
    await press("retry-authoring-stage");
    failure.reject(new Error("Service unavailable")); await vi.advanceTimersByTimeAsync(0);
    expect(said).toEqual([RETRY_FAILED, expect.stringMatching(/^Proposal world-job is recoverable/u), RETRY_FAILED]);

    await press("compare-authoring");
    expect(status.textContent).toMatch(/^Proposal world-job is recoverable/u);
  } finally { observer.disconnect(); mounted.dispose(); vi.useRealTimers(); }
});

it("shows newer trouble with the saved world instead of the message of a failed command", async () => {
  const { mounted, load, retry, save, status, titled, change, press, type } = await stoppedWorldFixture();
  const fail = async () => { retry.mockRejectedValueOnce(new Error("Service unavailable")); await press("retry-authoring-stage"); expect(status.textContent).toBe(RETRY_FAILED); };
  try {
    await fail();
    save.mockRejectedValue(new Error("Service unavailable"));
    type("Not saved"); await vi.advanceTimersByTimeAsync(600);
    expect(status.textContent).toBe("Proposal world-job is recoverable · error.");
    // A failed command saves the edits again. That is the same trouble as before.
    await fail(); save.mockClear(); await vi.advanceTimersByTimeAsync(3_000);
    expect(save).toHaveBeenCalled();
    expect(status.textContent).toBe(RETRY_FAILED);

    await change({ reviewedContent: titled("Other tab") });
    expect(status.textContent).toContain("another tab");
    await fail();
    load.mockRejectedValue(Object.assign(new Error("Gone"), { status: 404 }));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(status.textContent).toContain("unavailable or expired");
  } finally { mounted.dispose(); vi.useRealTimers(); }
});

it("does not say that a command failed for a saved world that the player has left", async () => {
  const { document, mounted, retry, list, getServer, setServer, status, press } = await stoppedWorldFixture();
  try {
    const other = { ...getServer(), id: "other-job" };
    list.mockResolvedValueOnce({ jobs: [other] });
    await press("resume-authoring");
    retry.mockImplementationOnce((_id, _input, signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("Aborted"))); }));
    await press("retry-authoring-stage");
    setServer(other);
    document.querySelector<HTMLElement>('[data-job-id="other-job"]')!.click();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(retry.mock.calls[0]![2].aborted).toBe(true);
    expect(status.textContent).toMatch(/^Proposal other-job is recoverable/u);
  } finally { mounted.dispose(); vi.useRealTimers(); }
});

it.each([
  ["Show saved proposals", "resume-authoring", "loaded"],
  ["Show saved proposals", "resume-authoring", "failed"],
  ["Load more world proposals", "more-authoring", "loaded"],
  ["the heading, when nothing more can be loaded,", "more-authoring", "ended"]
] as const)("gives the focus back to %s after the list was asked for (%s, %s)", async (_name, action, outcome) => {
  vi.useFakeTimers(); const { document, mounted, list, getServer } = durableReviewFixture("foundation");
  const page = (id: string, nextCursor?: string) => ({ jobs: [{ ...getServer(), id }], ...(nextCursor ? { nextCursor } : {}) });
  const button = document.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!, heading = document.querySelector("[data-authoring-resume] h2");
  try {
    await vi.advanceTimersByTimeAsync(0);
    if (action === "more-authoring") {
      list.mockResolvedValueOnce(page("first", "page-two"));
      document.querySelector<HTMLElement>('[data-action="resume-authoring"]')!.click(); await vi.advanceTimersByTimeAsync(0);
    }
    const press = async (nextCursor: string, whileLoading: () => void) => {
      const answer = deferred<ReturnType<typeof page>>(), drawn = deferred<void>();
      list.mockReturnValueOnce(answer.promise);
      Object.assign(button, { updateComplete: drawn.promise });
      button.focus(); button.click();
      expect(button.disabled).toBe(true);
      // A browser takes the focus from a button that is switched off.
      document.body.focus(); whileLoading();
      if (outcome === "failed") answer.reject(new Error("Service unavailable")); else answer.resolve(page("next", outcome === "loaded" ? nextCursor : undefined));
      await vi.advanceTimersByTimeAsync(0);
      expect(button.disabled).toBe(false);
      return { beforeDrawn: document.activeElement, afterDrawn: async () => { drawn.resolve(); await vi.advanceTimersByTimeAsync(0); return document.activeElement; } };
    };
    // The player has moved on.
    const field = document.querySelector<HTMLElement>('[name="world.title"]')!;
    if (outcome !== "ended") {
      const moved = await press("page-three", () => field.focus());
      expect(await moved.afterDrawn() === field).toBe(true);
    }
    // A button cannot take the focus before it is drawn as switched on.
    const { beforeDrawn, afterDrawn } = await press("page-four", () => {});
    expect(beforeDrawn === document.body).toBe(true);
    expect(await afterDrawn() === (outcome === "ended" ? heading : button)).toBe(true);
  } finally { mounted.dispose(); vi.useRealTimers(); }
});

it("P27-F2 autosaves applied defaults JSON but not its unapplied text or collection search", async () => {
  vi.useFakeTimers(); const { document, window, mounted, save } = durableReviewFixture();
  await vi.advanceTimersByTimeAsync(600); save.mockClear();
  const area = document.querySelector<HTMLTextAreaElement>("[data-defaults-json]")!;
  area.value = '{"difficulty":"heroic"}'; area.dispatchEvent(new window.Event("input", { bubbles: true }));
  await vi.advanceTimersByTimeAsync(600); expect(save).not.toHaveBeenCalled();
  document.querySelector<HTMLButtonElement>('[data-action="apply-defaults-json"]')!.click();
  await vi.advanceTimersByTimeAsync(500);
  expect(save.mock.calls.at(-1)?.[1].content).toMatchObject({ defaults: { difficulty: "heroic" } });
  save.mockClear();
  const search = document.querySelector<HTMLInputElement>("[data-collection-search]")!; search.value = "unrelated"; search.dispatchEvent(new window.Event("input", { bubbles: true }));
  await vi.advanceTimersByTimeAsync(600); expect(save).not.toHaveBeenCalled(); mounted.dispose(); vi.useRealTimers();
});

it("P27-F2 autosaves roster removal and undo through the child roster handlers", async () => {
  vi.useFakeTimers(); const initial = { ...generatedPreview.content, playableCharacters: [reviewedCharacter("hero", "Hero")] };
  const { document, mounted, save } = durableReviewFixture("characters", { initialState: { ...createWorldCreationState(), method: "ai", stage: "characters", furthestStageIndex: 6, draft: initial } });
  await vi.advanceTimersByTimeAsync(600); save.mockClear();
  document.querySelector<HTMLButtonElement>('[data-action="remove-character"]')!.click(); await vi.advanceTimersByTimeAsync(500);
  expect(save.mock.calls.at(-1)?.[1].content).toMatchObject({ playableCharacters: [] });
  document.querySelector<HTMLButtonElement>('[data-action="undo-character-removal"]')!.click(); await vi.advanceTimersByTimeAsync(500);
  expect(save.mock.calls.at(-1)?.[1].content).toMatchObject({ playableCharacters: [expect.objectContaining({ id: "hero" })] });
  mounted.dispose(); vi.useRealTimers();
});

it("P27-F1 mounted review adopts the pending generation after two repeated polls", async () => {
  vi.useFakeTimers(); const { document, mounted, setServer, getServer } = durableReviewFixture("foundation");
  await vi.advanceTimersByTimeAsync(600);
  const server = getServer(); setServer({ ...server, revision: server.revision + 1, result: { ...generatedPreview.content, world: { ...generatedPreview.content.world, title: "Later generated" } } });
  await vi.advanceTimersByTimeAsync(3500);
  expect(document.querySelector('[data-action="compare-authoring"]')?.hasAttribute("hidden")).toBe(false);
  document.querySelector<HTMLButtonElement>('[data-action="adopt-authoring-result"]')!.click();
  expect(document.querySelector<HTMLInputElement>('[name="world.title"]')?.value).toBe("Later generated"); mounted.dispose(); vi.useRealTimers();
});

it("P27-F3 mounted controls remain available after an old successful save follows a conflict", async () => {
  vi.useFakeTimers(); const { document, window, mounted, save, getServer, setServer } = durableReviewFixture("foundation");
  await vi.advanceTimersByTimeAsync(600);
  let resolve!: (value: import("../../packages/contracts/src/authoring.js").AuthoringJobView) => void;
  save.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const title = document.querySelector<HTMLInputElement>('[name="world.title"]')!; title.value = "Local typed"; title.dispatchEvent(new window.Event("input", { bubbles: true }));
  await vi.advanceTimersByTimeAsync(500); const old = getServer();
  setServer({ ...old, revision: old.revision + 2, reviewedContent: { ...generatedPreview.content, world: { ...generatedPreview.content.world, title: "Other tab" } } });
  await vi.advanceTimersByTimeAsync(1000);
  resolve({ ...old, revision: old.revision + 1, reviewedContent: { ...generatedPreview.content, world: { ...generatedPreview.content.world, title: "Local typed" } } });
  await vi.advanceTimersByTimeAsync(1000);
  expect(document.querySelector("[data-authoring-resume-status]")?.textContent).toContain("another tab");
  expect(document.querySelector('[data-action="reload-authoring"]')?.hasAttribute("hidden")).toBe(false);
  expect(document.querySelector('[data-action="compare-authoring"]')?.hasAttribute("hidden")).toBe(false);
  expect(title.value).toBe("Local typed"); mounted.dispose(); vi.useRealTimers();
});

it("P27-F4 world recovery reaches page two when page one contains only character jobs", async () => {
  vi.useFakeTimers();
  const world = { id: "page-two-world", revision: 1, kind: "world_concept", status: "recoverable", target: { kind: "new_world" }, stages: [], expiresAt: "2026-09-13T00:00:00.000Z", incomplete: false, canApply: false };
  const list = vi.fn().mockResolvedValueOnce({ jobs: [{ ...world, id: "other-kind", kind: "character" }], nextCursor: "page-two" }).mockResolvedValueOnce({ jobs: [world] });
  const { document, mounted } = durableReviewFixture("foundation", { authoringJobsApi: { loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept"] }), loadAuthoringJob: vi.fn().mockResolvedValue({ ...world, result: generatedPreview.content }), listAuthoringJobs: list } as never });
  await vi.advanceTimersByTimeAsync(0);
  document.querySelector<HTMLButtonElement>('[data-action="resume-authoring"]')!.click(); await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector("[data-authoring-resume-list]")?.textContent).not.toContain("other-kind");
  const more = document.querySelector<HTMLButtonElement>('[data-action="more-authoring"]'); expect(more).not.toBeNull(); expect(more!.hidden).toBe(false);
  more!.click(); await vi.advanceTimersByTimeAsync(0);
  expect(list).toHaveBeenLastCalledWith("page-two", expect.any(AbortSignal));
  expect(document.querySelector("[data-authoring-resume-list]")?.textContent).toContain("page-two-world"); expect(more!.hidden).toBe(true);
  mounted.dispose(); vi.useRealTimers();
});

it("P27-F2 returned local character handoff autosaves the parent roster", async () => {
  vi.useFakeTimers(); const handoff = handoffStore(); const pointer = creationHandoffPointerStore();
  const { document, window, mounted, save } = durableReviewFixture("characters", { characterSessionStore: handoff.store, characterHandoffPointerStore: pointer.store, navigate: vi.fn() });
  await vi.advanceTimersByTimeAsync(600); save.mockClear();
  document.querySelector<HTMLButtonElement>('[data-action="add-character"]')!.click();
  const session = [...handoff.sessions.values()][0]!;
  expect(handoff.store.complete(session.key, session.workflowId, { status: "accepted", candidate: reviewedCharacter("returned", "Returned Hero") })).toBe(true);
  window.dispatchEvent(new window.Event("pageshow")); await vi.advanceTimersByTimeAsync(500);
  expect(save.mock.calls.at(-1)?.[1].content).toMatchObject({ playableCharacters: [expect.objectContaining({ id: "returned", name: "Returned Hero" })] });
  mounted.dispose(); vi.useRealTimers();
});

it("P27-F1 durable adoption retains the saved roster without scheduling a changed review", async () => {
  vi.useFakeTimers(); const { document, root, window } = creationFixture();
  Object.defineProperty(window, "location", { configurable: true, value: { href: "http://local/app/worlds/new?authoringJob=world-job" } });
  Object.defineProperty(window, "history", { configurable: true, value: { replaceState: vi.fn() } });
  const { campaignUse: _use, startingCastDefault: _default, alwaysInContext: _context, ...legacyCharacter } = reviewedCharacter("retained", "Retained Hero");
  const saved = { ...generatedPreview.content, playableCharacters: [legacyCharacter] };
  const job = { id: "world-job", revision: 1, kind: "world_concept", status: "awaiting_review", target: { kind: "new_world" }, stages: [], expiresAt: "2026-09-13T00:00:00.000Z", incomplete: false, canApply: false, result: saved, reviewedContent: saved, reviewedStageIds: [] };
  const save = vi.fn().mockResolvedValue(job);
  const mounted = mountWorldCreationPage(root, { authoringJobsApi: { loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept"] }), loadAuthoringJob: vi.fn().mockResolvedValue(job), saveAuthoringReview: save } as never });
  await vi.advanceTimersByTimeAsync(0); document.querySelector<HTMLButtonElement>('[data-action="adopt-authoring-result"]')!.click();
  await vi.advanceTimersByTimeAsync(600); expect(save).not.toHaveBeenCalled();
  for (let index = 0; index < 4; index += 1) document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')!.click();
  expect(document.querySelector("[data-character-roster]")?.textContent).toContain("Retained Hero");
  mounted.dispose(); vi.useRealTimers();
});

it.each(["identical", "changed"])("P28-F3 fix2 mounted resumed %s replacement saves current selection on explicit review and applies it", async scenario => {
  vi.useFakeTimers();
  const fixture = creationFixture();
  Object.defineProperty(fixture.window, "location", { configurable: true, value: { href: "http://local/app/worlds/new?authoringJob=world-job" } });
  Object.defineProperty(fixture.window, "history", { configurable: true, value: { replaceState: vi.fn() } });
  let server: import("../../packages/contracts/src/authoring.js").AuthoringJobView = {
    id: "world-job", kind: "world_concept", target: { kind: "new_world" }, revision: 2, status: "awaiting_review", canApply: false, incomplete: false,
    expiresAt: "2026-09-13T00:00:00.000Z", reviewedContent: generatedPreview.content, reviewedStageIds: ["old-world"],
    result: { ...generatedPreview.content, world: { ...generatedPreview.content.world, title: scenario === "changed" ? "Replacement generated" : generatedPreview.content.world.title } },
    stages: [
      { id: "old-world", key: "world", generation: 1, status: "validated", attemptCount: 1 },
      { id: "current-world", key: "world", generation: 2, status: "validated", attemptCount: 1 },
      { id: "unselected-sibling", key: "character:other", generation: 1, status: "validated", attemptCount: 1 }
    ]
  };
  const save = vi.fn(async (_id, input) => { server = { ...server, revision: server.revision + 1, reviewedContent: input.content, reviewedStageIds: input.selectedStageIds, canApply: true }; return server; });
  const apply = vi.fn().mockResolvedValue({ jobId: server.id, worldId: createdWorld.id, draftRevision: 1 }); const legacy = vi.fn();
  const mounted = mountWorldCreationPage(fixture.root, { createWorld: legacy, navigate: vi.fn(), authoringJobsApi: {
    loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept"] }),
    loadAuthoringJob: vi.fn(async () => server), saveAuthoringReview: save, applyAuthoringJob: apply
  } as never });
  try {
    await vi.advanceTimersByTimeAsync(2100); expect(save).not.toHaveBeenCalled();
    fixture.document.querySelector<HTMLButtonElement>('[data-action="adopt-authoring-result"]')!.click();
    await vi.advanceTimersByTimeAsync(2100);
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]?.[1]).toMatchObject({ selectedStageIds: ["current-world"], content: generatedPreview.content });
    const title = fixture.document.querySelector<HTMLInputElement>('[name="world.title"]')!;
    expect(title.value).toBe(generatedPreview.content.world.title);
    title.value = "Human after review"; title.dispatchEvent(new fixture.window.Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(500);
    for (let index = 0; index < 5; index += 1) fixture.document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')!.click();
    fixture.document.querySelector<HTMLButtonElement>('[data-action="create-world"]')!.click(); await vi.advanceTimersByTimeAsync(0);
    expect(apply).toHaveBeenCalledWith(server.id, expect.objectContaining({ selectedStageIds: ["current-world"], content: expect.objectContaining({ world: expect.objectContaining({ title: "Human after review" }) }) }), expect.any(AbortSignal));
    expect(legacy).not.toHaveBeenCalled();
  } finally { mounted.dispose(); vi.useRealTimers(); }
});

it("P28-F3 fix3 mounted explicit review queues current selection after an already pending historical autosave", async () => {
  vi.useFakeTimers();
  const fixture = creationFixture();
  Object.defineProperty(fixture.window, "location", { configurable: true, value: { href: "http://local/app/worlds/new?authoringJob=world-job" } });
  Object.defineProperty(fixture.window, "history", { configurable: true, value: { replaceState: vi.fn() } });
  let server: import("../../packages/contracts/src/authoring.js").AuthoringJobView = {
    id: "world-job", kind: "world_concept", target: { kind: "new_world" }, revision: 1, status: "awaiting_review", canApply: true, incomplete: false,
    expiresAt: "2026-09-13T00:00:00.000Z", reviewedContent: generatedPreview.content, reviewedStageIds: ["old-world"], result: generatedPreview.content,
    stages: [{ id: "old-world", key: "world", generation: 1, status: "validated", attemptCount: 1 }]
  };
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const save = vi.fn(async (_id, input) => {
    server = { ...server, revision: server.revision + 1, reviewedContent: input.content, reviewedStageIds: input.selectedStageIds, canApply: true };
    const response = server;
    if (save.mock.calls.length === 1) await pending;
    return response;
  });
  const apply = vi.fn().mockResolvedValue({ jobId: server.id, worldId: createdWorld.id, draftRevision: 1 }); const legacy = vi.fn();
  const mounted = mountWorldCreationPage(fixture.root, { createWorld: legacy, navigate: vi.fn(), authoringJobsApi: {
    loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept"] }),
    loadAuthoringJob: vi.fn(async () => server), saveAuthoringReview: save, applyAuthoringJob: apply
  } as never });
  try {
    await vi.advanceTimersByTimeAsync(0);
    fixture.document.querySelector<HTMLButtonElement>('[data-action="adopt-authoring-result"]')!.click();
    const title = fixture.document.querySelector<HTMLInputElement>('[name="world.title"]')!;
    title.value = "Human before replacement"; title.dispatchEvent(new fixture.window.Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(500);
    expect(save.mock.calls[0]?.[1].selectedStageIds).toEqual(["old-world"]);
    server = { ...server, revision: 3, result: server.reviewedContent, canApply: false, stages: [
      ...server.stages,
      { id: "current-world", key: "world", generation: 2, status: "validated", attemptCount: 1 },
      { id: "unselected-sibling", key: "character:other", generation: 1, status: "validated", attemptCount: 1 }
    ] };
    await vi.advanceTimersByTimeAsync(2100);
    fixture.document.querySelector<HTMLButtonElement>('[data-action="adopt-authoring-result"]')!.click();
    await vi.advanceTimersByTimeAsync(2100); expect(save).toHaveBeenCalledOnce();
    release(); await vi.advanceTimersByTimeAsync(2100);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]?.[1]).toMatchObject({ expectedRevision: 3, selectedStageIds: ["current-world"], content: { world: { title: "Human before replacement" } } });
    for (let index = 0; index < 5; index += 1) fixture.document.querySelector<HTMLButtonElement>('[data-action="continue-stage"]')!.click();
    fixture.document.querySelector<HTMLButtonElement>('[data-action="create-world"]')!.click(); await vi.advanceTimersByTimeAsync(0);
    expect(apply).toHaveBeenCalledWith(server.id, expect.objectContaining({ expectedRevision: 4, selectedStageIds: ["current-world"], content: expect.objectContaining({ world: expect.objectContaining({ title: "Human before replacement" }) }) }), expect.any(AbortSignal));
    expect(legacy).not.toHaveBeenCalled();
  } finally { release(); mounted.dispose(); vi.useRealTimers(); }
});

it.each([undefined, []])("P28-F3 never reconstructs an absent or empty saved selection (%s)", async reviewedStageIds => {
  vi.useFakeTimers();
  const job = { id: "world-job", kind: "world_concept", target: { kind: "new_world" }, revision: 1, status: "awaiting_review",
    expiresAt: "2026-09-13T00:00:00.000Z", incomplete: false, canApply: true, result: generatedPreview.content, reviewedContent: generatedPreview.content,
    reviewedStageIds, stages: [{ id: "historical", key: "world", generation: 1, status: "validated", attemptCount: 1 }] };
  const apply = vi.fn(); const legacy = vi.fn();
  const { document, mounted } = durableReviewFixture("review", { createWorld: legacy, authoringJobsApi: {
    loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept"] }),
    loadAuthoringJob: vi.fn().mockResolvedValue(job), saveAuthoringReview: vi.fn().mockResolvedValue(job), applyAuthoringJob: apply
  } as never });
  try {
    await vi.advanceTimersByTimeAsync(0);
    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(apply).not.toHaveBeenCalled(); expect(legacy).not.toHaveBeenCalled();
    expect(document.querySelector("[data-creation-error]")?.textContent).toContain("not ready to apply");
  } finally { mounted.dispose(); vi.useRealTimers(); }
});

it("P28-F1 flushes the first current-generation review before checking canApply", async () => {
  vi.useFakeTimers();
  const initial: import("../../packages/contracts/src/authoring.js").AuthoringJobView = {
    id: "world-job", kind: "world_concept", target: { kind: "new_world" }, revision: 1, status: "awaiting_review",
    expiresAt: "2026-09-13T00:00:00.000Z", incomplete: false, canApply: false, result: generatedPreview.content,
    stages: [
      { id: "old-world", key: "world", generation: 1, status: "validated", attemptCount: 1 },
      { id: "current-world", key: "world", generation: 2, status: "validated", attemptCount: 1 }
    ]
  };
  const calls: string[] = [];
  const save = vi.fn(async (_id, input) => { calls.push("save"); return { ...initial, revision: 2, canApply: true, reviewedContent: input.content, reviewedStageIds: input.selectedStageIds }; });
  const apply = vi.fn(async () => { calls.push("apply"); return { jobId: initial.id, worldId: createdWorld.id, draftRevision: 1 }; });
  const legacy = vi.fn();
  const { document, window, mounted } = durableReviewFixture("foundation", {
    createWorld: legacy, navigate: vi.fn(), authoringJobsApi: {
      loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept"] }),
      loadAuthoringJob: vi.fn().mockResolvedValue(initial), saveAuthoringReview: save, applyAuthoringJob: apply
    } as never
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    const title = document.querySelector<HTMLInputElement>('[name="world.title"]')!;
    title.value = "Human first review"; title.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-stage="review"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-action="create-world"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["save", "apply"]);
    expect(save.mock.calls[0]?.[1].selectedStageIds).toEqual(["current-world"]);
    expect(apply).toHaveBeenCalledWith(initial.id, expect.objectContaining({ expectedRevision: 2, selectedStageIds: ["current-world"], content: expect.objectContaining({ world: expect.objectContaining({ title: "Human first review" }) }) }), expect.any(AbortSignal));
    expect(legacy).not.toHaveBeenCalled();
  } finally { mounted.dispose(); vi.useRealTimers(); }
});

it.each(["applied poll", "edited review", "invalid review"])("P28-F1 replays the exact frozen world request after %s without legacy creation", async scenario => {
  vi.useFakeTimers();
  const { document, root, window } = creationFixture();
  Object.defineProperty(window, "location", { configurable: true, value: { href: "http://local/app/worlds/new?authoringJob=world-job" } });
  Object.defineProperty(window, "history", { configurable: true, value: { replaceState: vi.fn() } });
  const job = {
    id: "world-job", revision: 4, kind: "world_concept" as const, status: "awaiting_review" as const,
    target: { kind: "new_world" as const },
    stages: [
      { id: "historical-world", key: "world", generation: 1, status: "validated" as const, attemptCount: 1 },
      { id: "validated-world", key: "world", generation: 2, status: "validated" as const, attemptCount: 1 },
      { id: "unselected-child", key: "character:hero", generation: 1, status: "validated" as const, attemptCount: 1 }
    ],
    reviewedStageIds: ["validated-world"],
    expiresAt: "2026-09-13T00:00:00.000Z", incomplete: false, canApply: true,
    request: { kind: "world_concept" as const, idempotencyKey: "proposal", target: { kind: "new_world" as const }, prompt: "Build the glass atlas." },
    result: generatedPreview.content, reviewedContent: generatedPreview.content
  };
  const apply = vi.fn()
    .mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValueOnce({ jobId: job.id, worldId: createdWorld.id, draftRevision: 1 });
  const legacyCreate = vi.fn();
  const save = vi.fn().mockResolvedValue(job);
  const load = vi.fn(async () => scenario === "applied poll" && apply.mock.calls.length
    ? { ...job, revision: 5, status: "applied", canApply: false, request: undefined, result: undefined, reviewedContent: undefined, reviewedStageIds: undefined }
    : job);
  const initialState = { ...createWorldCreationState(), method: "ai" as const, stage: "review" as const, furthestStageIndex: 6, draft: generatedPreview.content };
  const mounted = mountWorldCreationPage(root, {
    initialState, createWorld: legacyCreate, navigate: vi.fn(),
    authoringJobsApi: {
      loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept"] }),
      loadAuthoringJob: load,
      saveAuthoringReview: save,
      applyAuthoringJob: apply
    } as never
  });
  try {
  await vi.advanceTimersByTimeAsync(0);
  expect(root.textContent).toContain("Proposal world-job");
  document.querySelector<HTMLButtonElement>('[data-action="create-world"]')?.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(apply).toHaveBeenCalledTimes(1);
  expect(document.querySelector("[data-creation-error]")?.textContent).toContain("did not confirm");
  const savedCount = save.mock.calls.length;
  if (scenario === "applied poll") {
    await vi.advanceTimersByTimeAsync(1100);
    expect(document.querySelector("[data-authoring-resume-status]")?.textContent).toContain("applied");
  } else {
    document.querySelector<HTMLButtonElement>('[data-stage="foundation"]')!.click();
    const title = document.querySelector<HTMLInputElement>('[name="world.title"]')!;
    title.value = scenario === "invalid review" ? "" : "Later local edit";
    title.dispatchEvent(new window.Event("input", { bubbles: true }));
    expect(title.value).toBe(scenario === "invalid review" ? "" : "Later local edit");
    document.querySelector<HTMLButtonElement>('[data-stage="review"]')!.click();
  }
  const retryAction = scenario === "invalid review" ? "retry-authoring-apply" : "create-world";
  document.querySelector<HTMLButtonElement>(`[data-action="${retryAction}"]`)!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(apply).toHaveBeenCalledTimes(2);
  expect(apply).toHaveBeenCalledWith(job.id, expect.objectContaining({ expectedRevision: job.revision, selectedStageIds: ["validated-world"], content: generatedPreview.content }), expect.any(AbortSignal));
  expect(apply.mock.calls[1]?.slice(0, 2)).toEqual(apply.mock.calls[0]?.slice(0, 2));
  expect(save).toHaveBeenCalledTimes(savedCount);
  expect(legacyCreate).not.toHaveBeenCalled();
  } finally { mounted.dispose(); vi.useRealTimers(); }
});

it("hands a source submission to the durable world session and records its resume URL immediately", async () => {
  const { document, root, window } = creationFixture();
  const replaceState = vi.fn();
  Object.defineProperty(window, "location", { configurable: true, value: { href: "http://local/app/worlds/new" } });
  Object.defineProperty(window, "history", { configurable: true, value: { replaceState } });
  const sourceJob = {
    id: "source-job", revision: 1, kind: "story_source", status: "running", target: { kind: "new_world" },
    request: { kind: "story_source", idempotencyKey: "source-request", target: { kind: "new_world" }, name: "Pasted story", text: "Mara waits.", mode: "faithful", boundaryParagraphId: "paragraph:0", instructions: "" },
    stages: [], expiresAt: "2026-09-13T00:00:00.000Z", incomplete: true, canApply: false,
    source: { source: { id: "source", name: "Pasted story", text: "Mara waits.", sha256: "0".repeat(64), paragraphs: [{ id: "paragraph:0", start: 0, end: 11 }] }, boundaryParagraphId: "paragraph:0", mode: "faithful", facts: [], extractionComplete: false, acceptedFactIds: [], rejectedFactIds: [], uncertainFactIds: [], selectedCharacterFactIds: [], characterIdentityGroups: [], expansionCandidates: [] }
  };
  let sourceSignal: AbortSignal | undefined;
  vi.stubGlobal("fetch", vi.fn((_path: string, init?: RequestInit) => {
    sourceSignal = init?.signal ?? undefined;
    return Promise.resolve(new Response(JSON.stringify(sourceJob), { status: 202 }));
  }));
  const mounted = mountWorldCreationPage(root, { authoringJobsApi: {
    loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept", "story_source"] }),
    loadAuthoringJob: vi.fn().mockResolvedValue(sourceJob)
  } as never });
  try {
    await settle();
    chooseMethod(document, window as unknown as Window, "source");
    const editor = document.querySelector<HTMLTextAreaElement>("[data-source-text]")!;
    editor.value = "Mara waits.";
    editor.dispatchEvent(new window.Event("input"));
    document.querySelector<HTMLButtonElement>("[data-action='submit-source']")!.click();
    await settle(); await settle();
    expect(sourceSignal).toBeInstanceOf(AbortSignal);
    expect(replaceState.mock.calls.at(-1)?.[2]).toContain("authoringJob=source-job");
    expect(document.querySelector("[data-authoring-resume-status]")?.textContent).toContain("Proposal source-job");
  } finally {
    mounted.dispose();
    vi.unstubAllGlobals();
  }
});

it("uses one AuthoringJobSession poll loop for a resumed source extraction", async () => {
  vi.useFakeTimers();
  const { document, root, window } = creationFixture();
  Object.defineProperty(window, "location", { configurable: true, value: { href: "http://local/app/worlds/new?authoringJob=source-job" } });
  Object.defineProperty(window, "history", { configurable: true, value: { replaceState: vi.fn() } });
  const sourceJob = {
    id: "source-job", revision: 1, kind: "story_source", status: "running", target: { kind: "new_world" },
    request: { kind: "story_source", idempotencyKey: "source-request", target: { kind: "new_world" }, name: "chapter.txt", text: "Mara waits.", mode: "faithful", boundaryParagraphId: "paragraph:0", instructions: "" },
    stages: [], expiresAt: "2026-09-13T00:00:00.000Z", incomplete: true, canApply: false,
    source: { source: { id: "source", name: "chapter.txt", text: "Mara waits.", sha256: "0".repeat(64), paragraphs: [{ id: "paragraph:0", start: 0, end: 11 }] }, boundaryParagraphId: "paragraph:0", mode: "faithful", facts: [], extractionComplete: false, acceptedFactIds: [], rejectedFactIds: [], uncertainFactIds: [], selectedCharacterFactIds: [], characterIdentityGroups: [], expansionCandidates: [] }
  };
  const load = vi.fn().mockResolvedValue(sourceJob);
  const mounted = mountWorldCreationPage(root, { authoringJobsApi: {
    loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["world_concept", "story_source"] }),
    loadAuthoringJob: load
  } as never });
  try {
    await vi.advanceTimersByTimeAsync(0); await settle();
    await vi.waitFor(() => expect(document.querySelector("[data-source-authoring]")?.hasAttribute("hidden")).toBe(false));
    load.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(load).toHaveBeenCalledTimes(1);
  } finally { mounted.dispose(); vi.useRealTimers(); }
});
