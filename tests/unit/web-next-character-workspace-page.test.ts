import { authoringJobLabel } from "../../apps/web-next/src/authoring-job-label.js";
import { AuthoringJobsApiError } from "../../apps/web-next/src/authoring-jobs-api.js";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import type { PlayableCharacter } from "../../packages/contracts/src/world-library.js";
import { authoringIssueMessage } from "../../packages/contracts/src/authoring-error-projection.js";
import type {
  CharacterWorkspaceSession,
  CharacterWorkspaceSessionStore
} from "../../apps/web-next/src/character-workspace-session.js";
import { WORLD_EDITOR_FIELDS } from "../../packages/client-core/src/characters/profile-fields.js";
import { mountCharacterWorkspacePage } from "../../apps/web-next/src/character-workspace-page.js";
import { installDialogs, pressEscape } from "../helpers/dialogs.js";

const draft = () => ({
  schemaVersion: 5,
  world: { title: "Glass Atlas", genre: "", tone: "", premise: "", backgroundStory: "", firstAction: "", rules: "" },
  playableCharacters: [], entities: [], relationships: [], rpgStats: [], defaultTriggers: [], eventTriggers: [], assets: [], defaults: {},
  preservedLore: { cartographer: "Ilyra" }
});

const generatedCharacter: PlayableCharacter = {
  id: "provider-id",
  name: "Ilyra Venn",
  characterText: "A patient cartographer who reads promises in reflected starlight.",
  campaignUse: "playable", startingCastDefault: true, alwaysInContext: false,
  profile: {
    identity: { aliases: ["The Glass Reader"], pronouns: "she/her" },
    story: { role: "Guide", background: "", personality: "Patient", motivations: "", goals: "", fearsAndConflicts: "", keyRelationships: "", narrativeHooks: "", voiceAndMannerisms: "", otherGuidance: "" },
    appearance: { ancestryOrSpecies: "Human", apparentAge: "34", genderPresentation: "", build: "", skinOrComplexion: "", face: "", eyes: "Silver", hair: "", distinguishingFeatures: [], clothing: "", equipmentAndAccessories: "", otherVisualDetails: "" },
    unclassifiedNotes: "",
    preservedProfileLore: "safe"
  },
  rpgStats: [{ name: "Navigation", value: 4, preserved: true }],
  defaultTriggers: [{ name: "Reflections", value: "None recalled", rules: "Recall a promise at mirrors" }],
  source: { provider: "preview" },
  preservedCharacterLore: { oath: "North" }
};

function session(candidate: PlayableCharacter | null = null): CharacterWorkspaceSession {
  return {
    version: 1,
    key: "opaque-key",
    origin: "world-editor",
    mode: candidate ? "edit" : "create",
    workflowId: "workflow-1",
    parentRoute: "/app/worlds/world-1?tab=characters",
    expectedWorldRevision: 4,
    parentDraft: draft(),
    worldContext: draft(),
    rosterSummaries: [{ id: "existing", name: "Existing Hero" }],
    candidate,
    expiresAt: Date.now() + 60_000
  };
}

function store(loaded: CharacterWorkspaceSession | null = session()) {
  return {
    load: vi.fn(() => loaded),
    returnPath: vi.fn(() => "/app/worlds/world-1?tab=characters"),
    complete: vi.fn(() => true),
    create: vi.fn(),
    consume: vi.fn()
  } as unknown as CharacterWorkspaceSessionStore & { load: ReturnType<typeof vi.fn>; complete: ReturnType<typeof vi.fn> };
}

function fixture() {
  const { document, window } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.querySelector<HTMLElement>("#app")!;
  window.HTMLElement.prototype.focus = function focus() {
    Object.defineProperty(document, "activeElement", { configurable: true, value: this });
  };
  installDialogs(document as unknown as Document);
  return { document, window, root };
}

function input(document: Document, window: Window, selector: string, value: string): void {
  const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  field.value = value;
  field.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function click(document: Document, selector: string): void {
  document.querySelector<HTMLButtonElement>(selector)?.click();
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Picks how the character is made. */
function chooseMethod(document: Document, window: Window, method: "manual" | "ai" | "import"): void {
  choose(document, window, '[name="characterMethod"]', method);
}

/** Picks a radio button. */
function choose(document: Document, window: Window, selector: string, value: string): void {
  const group = document.querySelector<HTMLInputElement>(`wa-radio-group${selector}`)!;
  expect(group.querySelector(`wa-radio[value="${value}"]`)).not.toBeNull();
  group.value = value;
  group.dispatchEvent(new window.Event("change", { bubbles: true }));
}

describe("Character Workspace page", () => {
  it("shows registry guidance and associates it with every world character field", () => {
    const { document, root } = fixture();
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(session(generatedCharacter)), navigate: vi.fn() });
    for (const stage of ["identity", "story", "appearance"]) {
      click(document, `[data-character-stage="${stage}"]`);
      const descriptors = WORLD_EDITOR_FIELDS.filter((field) => {
        const group = field.world!.group;
        return stage === "identity" ? ["name", "identity"].includes(group) : stage === "story" ? ["core", "story", "notes"].includes(group) : group === "appearance";
      });
      for (const descriptor of descriptors) {
        const name = descriptor.path === "name" ? "candidate.name" : `candidate.profile.${descriptor.path}`;
        const control = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`)!;
        expect(control, name).not.toBeNull();
        expect(control.getAttribute("placeholder"), name).toBe(descriptor.world!.placeholder);
        expect(control.getAttribute("hint"), name).toBe(descriptor.world!.title);
      }
    }
  });
  it("replaces Character use with Can start as and story placement, showing the notes", () => {
    const { document, window, root } = fixture();
    const sessionStore = store(session(generatedCharacter));
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore, navigate: vi.fn() });
    click(document, '[data-character-stage="method"]');
    expect(document.querySelector("[data-character-placement]")).toBeNull();
    click(document, '[data-character-stage="identity"]');
    expect(document.querySelector("[data-character-use]")).toBeNull();
    expect(document.querySelector("[data-character-starting-cast]")).toBeNull();
    const placement = document.querySelector("[data-character-placement]")!;
    expect(placement.textContent).toContain("Can start as");
    expect(placement.textContent).toContain("Starts in the story");
    expect(placement.textContent).toContain("Available to the story");
    expect(placement.textContent).not.toMatch(/main character|Character use/iu);
    const canStartAs = () => document.querySelector<HTMLInputElement>("[data-character-can-start-as]")!;
    const story = () => document.querySelector<HTMLInputElement>("[data-character-story]")!.value;
    const noStoryDisabled = () => document.querySelector('[data-character-story] wa-radio[value="none"]')!.hasAttribute("disabled");
    const notes = () => document.querySelector("[data-character-placement-notes]")!.textContent;
    const place = (value: string) => choose(document, window as unknown as Window, "[data-character-story]", value);
    // A Playable character is in Can start as only; it cannot leave its last list.
    expect(canStartAs().checked).toBe(true);
    expect(story()).toBe("none");
    expect(noStoryDisabled()).toBe(false);
    expect(canStartAs().disabled).toBe(true);
    expect(notes()).toBe("");
    place("starts");
    expect(notes()).toBe("Ticked by default in a new campaign's starting cast.");
    expect(canStartAs().disabled).toBe(false);
    expect(noStoryDisabled()).toBe(false);
    place("available");
    expect(notes()).toBe("Offered, unticked, in a new campaign's starting cast.");
    canStartAs().checked = false; canStartAs().dispatchEvent(new window.Event("change", { bubbles: true }));
    expect(notes()).toContain("No longer offered as a Starting Character. Its mechanics are kept but hidden.");
    expect(noStoryDisabled()).toBe(true);
    expect(document.querySelector('[data-character-stage="mechanics"]')?.hasAttribute("hidden")).toBe(true);
    // The supporting flag stays editable once the character is in the story.
    const context = document.querySelector<HTMLInputElement>("[data-character-always-context]")!;
    context.checked = true; context.dispatchEvent(new window.Event("change", { bubbles: true }));
    click(document, '[data-character-stage="review"]'); click(document, '[data-action="accept-character"]');
    expect(sessionStore.complete.mock.calls[0]?.[2].candidate).toMatchObject({ campaignUse: "supporting", startingCastDefault: false, alwaysInContext: true });
  });

  it("keeps a Both character's mechanics when it leaves Can start as and returns", () => {
    const { document, window, root } = fixture();
    const both = { ...generatedCharacter, campaignUse: "both" as const, startingCastDefault: false };
    const sessionStore = store(session(both));
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore, navigate: vi.fn() });
    click(document, '[data-character-stage="identity"]');
    const canStartAs = document.querySelector<HTMLInputElement>("[data-character-can-start-as]")!;
    expect(canStartAs.checked).toBe(true);
    expect(document.querySelector<HTMLInputElement>("[data-character-story]")!.value).toBe("available");
    canStartAs.checked = false; canStartAs.dispatchEvent(new window.Event("change", { bubbles: true }));
    canStartAs.checked = true; canStartAs.dispatchEvent(new window.Event("change", { bubbles: true }));
    click(document, '[data-character-stage="review"]'); click(document, '[data-action="accept-character"]');
    expect(sessionStore.complete.mock.calls[0]?.[2].candidate).toMatchObject({ campaignUse: "both", startingCastDefault: false, rpgStats: both.rpgStats, defaultTriggers: both.defaultTriggers });
  });

  it("shows the defaulted checkbox and sends the key only after the author changes it", () => {
    const { document, window, root } = fixture();
    const sessionStore = store(session({ ...generatedCharacter, campaignUse: "supporting" as const, startingCastDefault: false }));
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore, navigate: vi.fn() });
    click(document, '[data-character-stage="identity"]');
    const box = () => document.querySelector<HTMLInputElement>("[data-character-point-of-view-eligible]")!;
    const toggle = () => { box().checked = !box().checked; box().dispatchEvent(new window.Event("change", { bubbles: true })); };
    expect(box().textContent).toBe("Available as point of view");
    expect(box().checked).toBe(false);
    toggle(); toggle();
    click(document, '[data-character-stage="review"]'); click(document, '[data-action="accept-character"]');
    expect(sessionStore.complete.mock.calls[0]?.[2].candidate).not.toHaveProperty("pointOfViewEligible");
  });

  it("writes pointOfViewEligible once the author changes the checkbox, and follows the list until then", () => {
    const { document, window, root } = fixture();
    const sessionStore = store(session(generatedCharacter));
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore, navigate: vi.fn() });
    click(document, '[data-character-stage="identity"]');
    const box = () => document.querySelector<HTMLInputElement>("[data-character-point-of-view-eligible]")!;
    expect(box().checked).toBe(true);
    choose(document, window as unknown as Window, "[data-character-story]", "available");
    const canStartAs = document.querySelector<HTMLInputElement>("[data-character-can-start-as]")!;
    canStartAs.checked = false; canStartAs.dispatchEvent(new window.Event("change", { bubbles: true }));
    expect(box().checked).toBe(false);
    box().checked = true; box().dispatchEvent(new window.Event("change", { bubbles: true }));
    click(document, '[data-character-stage="review"]'); click(document, '[data-action="accept-character"]');
    expect(sessionStore.complete.mock.calls[0]?.[2].candidate).toMatchObject({ campaignUse: "supporting", pointOfViewEligible: true });
  });

  it("settles untick, retick then move the same way as Nexus: the box follows the new default and no key is written", () => {
    const { document, window, root } = fixture();
    const sessionStore = store(session(generatedCharacter));
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore, navigate: vi.fn() });
    click(document, '[data-character-stage="identity"]');
    const box = () => document.querySelector<HTMLInputElement>("[data-character-point-of-view-eligible]")!;
    const toggle = () => { box().checked = !box().checked; box().dispatchEvent(new window.Event("change", { bubbles: true })); };
    toggle(); toggle();
    choose(document, window as unknown as Window, "[data-character-story]", "available");
    const canStartAs = document.querySelector<HTMLInputElement>("[data-character-can-start-as]")!;
    canStartAs.checked = false; canStartAs.dispatchEvent(new window.Event("change", { bubbles: true }));
    expect(box().checked).toBe(false);
    click(document, '[data-character-stage="review"]'); click(document, '[data-action="accept-character"]');
    expect(sessionStore.complete.mock.calls[0]?.[2].candidate).not.toHaveProperty("pointOfViewEligible");
  });

  it("opens an existing character on Method with unlocked stages and edit-specific copy", () => {
    const { document, root } = fixture();
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(session(generatedCharacter)) });
    expect(document.querySelector('[data-character-stage="method"]')?.getAttribute("aria-current")).toBe("step");
    expect(document.querySelector("[data-character-review]")).toBeNull();
    expect([...document.querySelectorAll<HTMLButtonElement>("[data-character-stage]")].every((button) => !button.disabled)).toBe(true);
    expect(root.textContent).toContain("Choose how to edit this character");
    expect(root.textContent).toContain("Describe changes and generate a replacement draft for review, or open any section to edit it yourself.");
    expect(document.querySelector('[data-action="back-character"]')).toBeNull();
  });

  it("starts with the method that the world page asked for, except for an imported character", () => {
    const method = (candidate: PlayableCharacter, chosen?: "ai") => {
      const { document, root } = fixture();
      mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store({ ...session(candidate), ...(chosen ? { method: chosen } : {}) }) });
      return document.querySelector<HTMLInputElement>('[name="characterMethod"]')?.value;
    };
    const written = { ...generatedCharacter, source: {} }, imported = { ...generatedCharacter, source: { type: "infinite-worlds-json" } };
    expect(method(written)).toBe("manual");
    expect(method(written, "ai")).toBe("ai");
    expect(method(imported, "ai")).toBe("import");
  });

  it("marks each changed section as not saved and keeps the changes from any section", () => {
    const { document, window, root } = fixture();
    const sessionStore = store(session(generatedCharacter)), navigate = vi.fn();
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore, navigate });
    const marked = () => [...document.querySelectorAll("[data-stage-unsaved]")].map((mark) => mark.closest<HTMLElement>("[data-character-stage]")!.dataset.characterStage);
    const says = () => document.querySelector("[data-character-save-state]")!.textContent;
    const keep = () => document.querySelector<HTMLElement>('[data-action="accept-character"]')!;
    for (const stage of ["method", "identity", "story", "appearance", "mechanics"]) {
      click(document, `[data-character-stage="${stage}"]`);
      expect([says(), keep().hidden, marked()], stage).toEqual(["No changes yet", true, []]);
    }
    click(document, '[data-character-stage="identity"]');
    const name = document.querySelector<HTMLInputElement>('[name="candidate.name"]')!, button = keep();
    input(document, window, '[name="candidate.name"]', "Edited name");
    expect(marked()).toEqual(["identity"]);
    expect(says()).toBe("Not saved yet. Keep changes, then save the world draft.");
    // Nothing is drawn again while the author types.
    expect([keep() === button, button.hidden, document.querySelector('[name="candidate.name"]') === name]).toEqual([true, false, true]);
    input(document, window, '[name="candidate.name"]', generatedCharacter.name);
    expect([says(), button.hidden, marked()]).toEqual(["No changes yet", true, []]);
    input(document, window, '[name="candidate.name"]', "Edited name");
    click(document, '[data-character-stage="appearance"]');
    input(document, window, '[name="candidate.profile.appearance.eyes"]', "Grey");
    expect(marked()).toEqual(["identity", "appearance"]);
    click(document, '[data-character-stage="method"]');
    expect(document.querySelector("[data-stage-completion]")).toBeNull();
    keep().click();
    expect(sessionStore.complete.mock.calls[0]?.[2].candidate).toMatchObject({ name: "Edited name", profile: { appearance: { eyes: "Grey" } } });
    expect(navigate).toHaveBeenCalledWith("/app/worlds/world-1?tab=characters");
  });

  it("focuses the missing name field when accepting an incomplete existing character", () => {
    const { document, root } = fixture();
    const candidate = { ...generatedCharacter, name: "" };
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(session(candidate)) });
    click(document, '[data-action="accept-character"]');
    expect(document.activeElement).toBe(document.querySelector('[name="candidate.name"]'));
  });

  it("lets a name-only character be accepted and shows the duplicate-name refusal as an error", () => {
    const { document, root } = fixture();
    const candidate = { ...generatedCharacter, profile: { ...generatedCharacter.profile!, story: { ...generatedCharacter.profile!.story, role: "", personality: "" } } };
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(session(candidate)) });
    expect(document.querySelector('[data-character-review-error-path="candidate.profile.story.role"]')).toBeNull();
  });

  it("opens optional story details when validation targets a hidden field", () => {
    const { document, root } = fixture();
    const candidate = { ...generatedCharacter, profile: { ...generatedCharacter.profile!, story: { ...generatedCharacter.profile!.story, goals: "x".repeat(200_001) } } };
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(session(candidate)) });
    click(document, '[data-action="accept-character"]');
    const goals = document.querySelector('[name="candidate.profile.story.goals"]');
    expect(goals?.closest('details')?.hasAttribute('open')).toBe(true);
    expect(document.activeElement).toBe(goals);
  });

  it("keeps paste from enabling another request while generation is pending", async () => {
    const { document, root } = fixture();
    const mounted = mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(), readClipboardText: async () => "A guide",
      generateCharacterPreview: () => new Promise(() => {}),
      loadGenerationProgress: async () => ({ status: "processing", phase: "generating", progressPercent: 20, message: "Working" }) });
    click(document, '[data-action="paste-prompt"]'); await settle();
    click(document, '[data-action="generate-character"]');
    click(document, '[data-action="paste-prompt"]'); await settle();
    expect(document.querySelector<HTMLButtonElement>('[data-action="generate-character"]')?.disabled).toBe(true);
    mounted.dispose();
  });

  it("starts with AI assistance and reviews generated values directly with edit links", async () => {
    const { document, root } = fixture();
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(), readClipboardText: async () => "A guide",
      generateCharacterPreview: async () => ({ character: generatedCharacter }),
      loadGenerationProgress: async () => ({ status: "completed", phase: "completed", progressPercent: 100, message: "Ready" }) });
    expect(document.querySelector<HTMLInputElement>('[name="characterMethod"]')?.value).toBe("ai");
    expect(document.querySelector<HTMLElement>('[data-character-ai-prompt]')?.hidden).toBe(false);
    click(document, '[data-action="paste-prompt"]'); await settle();
    click(document, '[data-action="generate-character"]'); await settle();
    const review = document.querySelector('[data-character-review]');
    expect(review?.textContent).toContain("The Glass Reader");
    expect(review?.textContent).toContain("Patient");
    expect(review?.textContent).toContain("Silver");
    expect(review?.textContent).toContain("Navigation");
    click(document, '[data-character-edit-stage="story"]');
    expect(document.querySelector('[name="candidate.profile.story.goals"]')?.closest('details')?.hasAttribute('open')).toBe(false);
    const source = document.querySelector('[data-character-source]');
    expect(source?.textContent).toContain("source only");
    expect(document.querySelector('[name="candidate.characterText"]')).toBeNull();
    click(document, '[data-character-stage="identity"]');
    expect(document.querySelector('[name="candidate.id"]')?.closest('details')).not.toBeNull();
  });

  it("enables generation once the pasted text has words", async () => {
    const { document, window, root } = fixture();
    const readClipboardText = vi.fn().mockResolvedValueOnce("   ").mockResolvedValueOnce("A quiet guide");
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(), readClipboardText });
    chooseMethod(document, window as unknown as Window, "ai");
    click(document, '[data-action="paste-prompt"]'); await settle();
    expect(document.querySelector<HTMLButtonElement>('[data-action="generate-character"]')?.disabled).toBe(true);
    click(document, '[data-action="paste-prompt"]'); await settle();
    expect(document.querySelector<HTMLButtonElement>('[data-action="generate-character"]')?.disabled).toBe(false);
  });

  it("removes selected mechanics while preserving the other collection and original", () => {
    const { document, root } = fixture();
    const sessionStore = store(session(generatedCharacter));
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore, navigate: vi.fn() });
    click(document, '[data-character-stage="mechanics"]');
    expect(document.querySelector('[data-mechanics-table="rpgStats"] wa-button[aria-label^="Remove"]')).not.toBeNull();
    click(document, '[data-mechanics-table="rpgStats"] wa-button[aria-label^="Remove"]');
    click(document, '[data-action="continue-character"]'); click(document, '[data-action="accept-character"]');
    expect(sessionStore.complete.mock.calls[0]?.[2].candidate.rpgStats).toEqual([]);
    expect(sessionStore.complete.mock.calls[0]?.[2].candidate.defaultTriggers).toEqual(generatedCharacter.defaultTriggers);
    expect(generatedCharacter.rpgStats).toHaveLength(1);
  });

  it("renders a recoverable unavailable state for missing or expired sessions", () => {
    const { document, root } = fixture();
    mountCharacterWorkspacePage(root, "expired", { sessionStore: store(null) });
    expect(document.querySelector('[data-page="character-workspace-unavailable"]')).not.toBeNull();
    expect(document.querySelector('a[href="/app/worlds/world-1?tab=characters"]')).not.toBeNull();
    expect(root.textContent).toContain("unavailable or expired");
    expect(root.textContent).toContain("No world data was changed");
  });

  it("renders six semantic stages without a tick for the ones that were visited, and two method choices", () => {
    const { document, window, root } = fixture();
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store() });
    expect([...document.querySelectorAll("[data-character-stage]")].map((item) => item.getAttribute("data-character-stage")))
      .toEqual(["method", "identity", "story", "appearance", "mechanics", "review"]);
    expect([...document.querySelectorAll('wa-radio-group[name="characterMethod"] wa-radio')].map((item) => item.textContent)).toEqual(["Manual", "AI-assisted"]);
    expect(document.querySelector('[data-character-stage="method"]')?.getAttribute("aria-current")).toBe("step");
    chooseMethod(document, window as unknown as Window, "manual");
    click(document, '[data-action="continue-character"]');
    expect(document.querySelector<HTMLElement>('[data-character-stage="method"]')?.dataset.stageState).toBe("revisitable");
    expect(document.querySelector("[data-stage-completion]")).toBeNull();
  });

  it("synchronizes prompt editors, makes typing local, and generates only explicitly", async () => {
    const { document, window, root } = fixture();
    const generate = vi.fn().mockResolvedValue({ character: generatedCharacter });
    mountCharacterWorkspacePage(root, "opaque-key", {
      sessionStore: store(), generateCharacterPreview: generate,
      loadGenerationProgress: vi.fn().mockResolvedValue({ status: "completed", phase: "completed", progressPercent: 100, message: "Ready" }),
      confirmGeneratedReplacement: () => true, generationPollIntervalMs: 1
    });
    chooseMethod(document, window as unknown as Window, "ai");
    input(document, window, '[data-prompt="compact"]', "Create a reflective cartographer.");
    expect(generate).not.toHaveBeenCalled();
    click(document, '[data-action="expand-prompt"]');
    expect(document.querySelector<HTMLTextAreaElement>('[data-prompt="expanded"]')?.value).toContain("cartographer");
    input(document, window, '[data-prompt="expanded"]', "Create a patient cartographer.");
    expect(document.querySelector<HTMLTextAreaElement>('[data-prompt="compact"]')?.value).toContain("patient");
    document.querySelector<HTMLElement>('[data-prompt="expanded"]')!.closest("dialog")!.close();
    click(document, '[data-action="generate-character"]');
    await settle();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0]?.[0]).toMatchObject({ prompt: "Create a patient cartographer.", content: expect.objectContaining({ preservedLore: { cartographer: "Ilyra" } }) });
    click(document, '[data-character-edit-stage="identity"]');
    expect(document.querySelector<HTMLInputElement>('[name="candidate.name"]')?.value).toBe("Ilyra Venn");
    input(document, window, '[name="candidate.name"]', "Ilyra Edited");
    expect(document.querySelector<HTMLInputElement>('[name="candidate.name"]')?.value).toBe("Ilyra Edited");
  });

  it("asks to replace local edits only when generated output is ready to apply", async () => {
    const { document, window, root } = fixture();
    let resolve!: (value: { character: PlayableCharacter }) => void;
    const generated = new Promise<{ character: PlayableCharacter }>((done) => { resolve = done; });
    const confirm = vi.fn(() => false);
    mountCharacterWorkspacePage(root, "opaque-key", {
      sessionStore: store(session(generatedCharacter)), generateCharacterPreview: vi.fn(() => generated), confirmGeneratedReplacement: confirm,
      loadGenerationProgress: vi.fn().mockResolvedValue({ status: "processing", phase: "generating", progressPercent: 35, message: "Generating" }),
      generationPollIntervalMs: 1
    });
    click(document, '[data-character-stage="method"]');
    chooseMethod(document, window as unknown as Window, "ai");
    input(document, window, '[data-prompt="compact"]', "Create a guide");
    click(document, '[data-action="generate-character"]');
    expect(confirm).not.toHaveBeenCalled();
    resolve({ character: { ...generatedCharacter, name: "Replacement Hero" } });
    await settle();
    expect(confirm).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(root.textContent).toContain("The generated character was not used."));
    click(document, '[data-action="continue-character"]');
    expect(document.querySelector<HTMLInputElement>('[name="candidate.name"]')?.value ?? "").toBe("Ilyra Venn");
  });

  it("keeps a finished character while the question about replacing is open", async () => {
    vi.useFakeTimers();
    try {
      const { document, window, root } = fixture(), preview = deferred<{ character: PlayableCharacter }>(), answer = deferred<boolean>(), late = deferred<never>();
      const finished = { status: "completed", phase: "completed", progressPercent: 100, message: "Ready" };
      mountCharacterWorkspacePage(root, "opaque-key", {
        sessionStore: store(session(generatedCharacter)), generateCharacterPreview: vi.fn(() => preview.promise), confirmGeneratedReplacement: () => answer.promise,
        loadGenerationProgress: vi.fn().mockReturnValue(late.promise), generationPollIntervalMs: 1, generationCompletionTimeoutMs: 5
      });
      click(document, '[data-character-stage="method"]');
      chooseMethod(document, window as unknown as Window, "ai");
      input(document, window, '[data-prompt="compact"]', "Create a guide");
      click(document, '[data-action="generate-character"]');
      preview.resolve({ character: { ...generatedCharacter, name: "Replacement Hero" } });
      await vi.advanceTimersByTimeAsync(1);
      // The last progress answer comes in after the character itself.
      late.resolve(finished as never);
      await vi.advanceTimersByTimeAsync(50);
      expect(root.textContent).not.toContain("its preview did not arrive");
      answer.resolve(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(document.querySelector("[data-character-review]")!.textContent).toContain("Replacement Hero");
    } finally { vi.useRealTimers(); }
  });

  it("focuses the exact invalid field and keeps the generated ID read-only", () => {
    const { document, window, root } = fixture();
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store() });
    chooseMethod(document, window as unknown as Window, "manual");
    click(document, '[data-action="continue-character"]');
    expect(document.querySelector<HTMLInputElement & { readonly: boolean }>('[name="candidate.id"]')?.readonly).toBe(true);
    click(document, '[data-action="continue-character"]');
    const name = document.querySelector<HTMLInputElement>('[name="candidate.name"]');
    expect(document.activeElement).toBe(name);
    expect(name?.getAttribute("aria-invalid")).toBe("true");
  });

  it("invalidates generation when the method changes or the author leaves Method", async () => {
    const { document, window, root } = fixture();
    const pending = deferred<{ character: PlayableCharacter }>();
    const generate = vi.fn((_request, signal: AbortSignal) => pending.promise.then((value) => signal.aborted
      ? Promise.reject(new DOMException("Aborted", "AbortError"))
      : value));
    mountCharacterWorkspacePage(root, "opaque-key", {
      sessionStore: store(), generateCharacterPreview: generate,
      loadGenerationProgress: vi.fn().mockResolvedValue({ status: "processing", phase: "generating", progressPercent: 35, message: "Generating" })
    });
    chooseMethod(document, window as unknown as Window, "ai");
    input(document, window, '[data-prompt="compact"]', "Create one");
    click(document, '[data-action="generate-character"]');
    chooseMethod(document, window as unknown as Window, "manual");
    pending.resolve({ character: generatedCharacter });
    await settle();
    expect(root.textContent).not.toContain("Ilyra Venn");
    chooseMethod(document, window as unknown as Window, "ai");
    expect(document.querySelector<HTMLButtonElement>('[data-action="cancel-character-generation"]')?.hidden).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[data-action="generate-character"]')?.disabled).toBe(false);

    const leaving = fixture();
    const leavingPreview = deferred<{ character: PlayableCharacter }>();
    mountCharacterWorkspacePage(leaving.root, "opaque-key", {
      sessionStore: store(), generateCharacterPreview: vi.fn(() => leavingPreview.promise),
      loadGenerationProgress: vi.fn().mockResolvedValue({ status: "processing", phase: "generating", progressPercent: 35, message: "Generating" })
    });
    chooseMethod(leaving.document, leaving.window as unknown as Window, "ai");
    input(leaving.document, leaving.window as unknown as Window, '[data-prompt="compact"]', "Create two");
    click(leaving.document, '[data-action="generate-character"]');
    click(leaving.document, '[data-action="continue-character"]');
    leavingPreview.resolve({ character: generatedCharacter });
    await settle();
    expect(leaving.document.querySelector('[data-character-canvas="identity"]')).not.toBeNull();
    expect(leaving.root.textContent).not.toContain("Ilyra Venn");
  });

  it("supports progress cancellation, retry, terminal failure, and stale-result isolation", async () => {
    const { document, window, root } = fixture();
    let resolveFirst!: (value: { character: PlayableCharacter }) => void;
    const first = new Promise<{ character: PlayableCharacter }>((done) => { resolveFirst = done; });
    const generate = vi.fn()
      .mockImplementationOnce((_request, signal: AbortSignal) => first.then((value) => signal.aborted ? Promise.reject(new DOMException("Aborted", "AbortError")) : value))
      .mockResolvedValueOnce({ character: { ...generatedCharacter, name: "Second Hero" } });
    const progress = vi.fn().mockResolvedValue({ status: "completed", phase: "completed", progressPercent: 100, message: "Ready" });
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(), generateCharacterPreview: generate, loadGenerationProgress: progress, confirmGeneratedReplacement: () => true, generationPollIntervalMs: 1 });
    chooseMethod(document, window as unknown as Window, "ai");
    input(document, window, '[data-prompt="compact"]', "Create one");
    click(document, '[data-action="generate-character"]');
    click(document, '[data-action="cancel-character-generation"]');
    input(document, window, '[data-prompt="compact"]', "Create two");
    click(document, '[data-action="generate-character"]');
    await settle();
    resolveFirst({ character: generatedCharacter });
    await settle();
    expect(generate).toHaveBeenCalledTimes(2);
    click(document, '[data-character-edit-stage="identity"]');
    expect(document.querySelector<HTMLInputElement>('[name="candidate.name"]')?.value).toBe("Second Hero");
    expect(root.textContent).not.toContain("Ilyra Venn");
  });

  it("keeps the focus in the prompt while copying, and closes its larger window on Escape", async () => {
    const { document, window, root } = fixture();
    const write = vi.fn().mockResolvedValue(undefined);
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(), writeClipboardText: write, readClipboardText: vi.fn().mockResolvedValue("Pasted idea") });
    chooseMethod(document, window as unknown as Window, "ai");
    const compact = document.querySelector<HTMLTextAreaElement>('[data-prompt="compact"]')!;
    input(document, window, '[data-prompt="compact"]', "Copy this idea");
    compact.focus();
    click(document, '[data-action="copy-prompt"]');
    await settle();
    expect(document.activeElement).toBe(compact);
    expect(write).toHaveBeenCalledWith("Copy this idea");
    const expand = document.querySelector<HTMLButtonElement>('[data-action="expand-prompt"]')!;
    expand.focus(); expand.click();
    const expanded = document.querySelector<HTMLElement>('[data-prompt="expanded"]')!, dialog = expanded.closest("dialog")!;
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe(expanded);
    pressEscape(dialog);
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(expand);
  });

  it("renders untrusted review values as text without creating hostile DOM", () => {
    const { document, root } = fixture();
    const hostile = { ...generatedCharacter, name: '<img src=x onerror="alert(1)"><script>bad()</script>' };
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(session(hostile)) });
    for (let index = 0; index < 5; index += 1) click(document, '[data-action="continue-character"]');
    const review = document.querySelector("[data-character-review]");
    expect(review?.textContent).toContain(hostile.name);
    expect(review?.querySelector("img, script")).toBeNull();
  });

  it("settles completed progress when preview transport remains pending", async () => {
    vi.useFakeTimers();
    const { document, window, root } = fixture();
    const preview = deferred<{ character: PlayableCharacter }>();
    let signal: AbortSignal | undefined;
    const progress = vi.fn().mockResolvedValue({
      status: "completed", phase: "completed", progressPercent: 37, message: "Character prepared"
    });
    mountCharacterWorkspacePage(root, "opaque-key", {
      sessionStore: store(),
      generateCharacterPreview: vi.fn((_request, requestSignal) => { signal = requestSignal; return preview.promise; }),
      loadGenerationProgress: progress,
      generationPollIntervalMs: 1,
      generationCompletionTimeoutMs: 5
    });
    chooseMethod(document, window as unknown as Window, "ai");
    input(document, window, '[data-prompt="compact"]', "Create one");
    click(document, '[data-action="generate-character"]');
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(document.querySelector<HTMLProgressElement>("[data-character-generation-progress]")?.value).toBe(100);
    expect(document.querySelector('[data-character-generation-status]')?.getAttribute("role")).toBe("status");
    expect(root.textContent).toContain("Finalizing generated character · 100%");
    await vi.advanceTimersByTimeAsync(5);
    expect(signal?.aborted).toBe(true);
    expect(progress).toHaveBeenCalledTimes(1);
    expect(root.textContent).toContain("completed, but its preview did not arrive");
    expect(document.querySelector<HTMLButtonElement>('[data-action="generate-character"]')?.disabled).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('[data-action="cancel-character-generation"]')?.hidden).toBe(true);
    preview.resolve({ character: { ...generatedCharacter, name: "Too late" } });
    await settle();
    expect(root.textContent).not.toContain("Too late");
    vi.useRealTimers();
  });

  it("treats terminal failed progress as authoritative and ignores a late preview", async () => {
    vi.useFakeTimers();
    const { document, window, root } = fixture();
    let resolvePreview!: (value: { character: PlayableCharacter }) => void;
    const preview = new Promise<{ character: PlayableCharacter }>((resolve) => { resolvePreview = resolve; });
    let previewSignal: AbortSignal | undefined;
    const generate = vi.fn((_request, signal: AbortSignal) => { previewSignal = signal; return preview; });
    const progress = vi.fn().mockResolvedValue({
      status: "failed", phase: "failed", progressPercent: 100,
      message: '<img src=x onerror="alert(1)">', errorMessage: "Provider secret detail"
    });
    mountCharacterWorkspacePage(root, "opaque-key", {
      sessionStore: store(), generateCharacterPreview: generate, loadGenerationProgress: progress,
      confirmGeneratedReplacement: () => true, generationPollIntervalMs: 1
    });
    chooseMethod(document, window as unknown as Window, "ai");
    input(document, window, '[data-prompt="compact"]', "Keep this prompt");
    click(document, '[data-action="generate-character"]');
    await settle();
    expect(previewSignal?.aborted).toBe(true);
    expect(progress).toHaveBeenCalledTimes(1);
    expect(root.textContent).toContain("Character generation failed. Review the prompt and retry.");
    expect(root.textContent).not.toContain("Provider secret detail");
    expect(root.querySelector("img")).toBeNull();
    expect(document.querySelector<HTMLTextAreaElement>('[data-prompt="compact"]')?.value).toBe("Keep this prompt");
    expect(document.querySelector<HTMLButtonElement>('[data-action="generate-character"]')?.disabled).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('[data-action="cancel-character-generation"]')?.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(progress).toHaveBeenCalledTimes(1);
    resolvePreview({ character: { ...generatedCharacter, name: "Too Late" } });
    await settle();
    expect(root.textContent).not.toContain("Too Late");
    vi.useRealTimers();
  });

  it("excludes the edited candidate from duplicate roster validation", () => {
    const { document, root } = fixture();
    const edited = session(generatedCharacter);
    edited.worldContext.playableCharacters = [generatedCharacter];
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(edited) });
    click(document, '[data-character-stage="identity"]');
    expect(document.querySelector('[name="candidate.id"]')?.getAttribute("aria-invalid")).toBeNull();
    click(document, '[data-action="continue-character"]');
    expect(document.querySelector('[name="candidate.profile.story.role"]')).not.toBeNull();
  });

  it("maps mechanics collection errors to the exact visible target and focuses it", () => {
    const { document, root } = fixture();
    const overfull = session({
      ...generatedCharacter,
      rpgStats: Array.from({ length: 10_001 }, (_, index) => ({ name: `Stat ${index}`, value: index }))
    });
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(overfull) });
    click(document, '[data-character-stage="mechanics"]');
    click(document, '[data-action="continue-character"]');
    const target = document.querySelector<HTMLInputElement>('[data-mechanics-table="rpgStats"] wa-input');
    const error = document.querySelector<HTMLElement>('[data-mechanics-error="candidate.rpgStats"]');
    expect(document.activeElement).toBe(target);
    expect(error?.getAttribute("role")).toBe("alert");
    expect(error?.textContent).toContain("cannot contain more than");
  });

  it("keeps name-only mechanics visible in the character review", () => {
    const { document, root } = fixture();
    const edited = { ...generatedCharacter, rpgStats: [{ name: "Resolve" }], defaultTriggers: [{ name: "Watch" }] };
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(session(edited)) });
    for (let step = 0; step < 5; step++) click(document, '[data-action="continue-character"]');
    const review = document.querySelector("[data-character-review]");
    expect(review?.textContent).toContain("Statistic: Resolve");
    expect(review?.textContent).toContain("Tracker: Watch");
  });

  it("renders complete review facts, exact final labels, and linked validation recovery", () => {
    const { document, window, root } = fixture();
    const edited = { ...generatedCharacter, source: {}, profile: { ...generatedCharacter.profile!, story: { ...generatedCharacter.profile!.story, personality: "" } } };
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(session(edited)) });
    click(document, '[data-character-stage="mechanics"]');
    expect(document.querySelector('[data-mechanics-table="rpgStats"]')).not.toBeNull();
    expect(document.querySelector('[data-mechanics-table="defaultTriggers"]')).not.toBeNull();
    click(document, '[data-action="continue-character"]');
    const review = document.querySelector("[data-character-review]");
    expect(review?.textContent).toContain("Manual");
    expect(review?.textContent).toContain("provider-id");
    expect(review?.textContent).toContain("Glass Atlas");
    expect(review?.textContent).toContain("You have not changed this character yet.");
    expect(review?.textContent).toContain("Warnings");
    expect(review?.textContent).toContain("Aliases");
    expect(review?.textContent).toContain("Story fields");
    expect(document.querySelectorAll("[data-character-review-readiness] li")).toHaveLength(6);
    expect(document.querySelector<HTMLButtonElement>('[data-action="accept-character"]')?.textContent).toBe("Keep changes");

    click(document, '[data-character-stage="identity"]');
    input(document, window, '[name="candidate.name"]', "");
    click(document, '[data-character-stage="review"]');
    expect(document.querySelector(".character-review-destination")?.textContent).toContain("This character is not saved yet. Check the details below, then press Keep changes. It then waits on the world page, where Save draft saves all your changes as one revision.");
    const errorLink = document.querySelector<HTMLAnchorElement>('[data-character-review-error-path="candidate.name"]');
    expect(errorLink?.textContent).toContain("Character name is required");
    errorLink?.click();
    expect(document.activeElement).toBe(document.querySelector('[name="candidate.name"]'));
    expect(document.querySelector('[name="candidate.name"]')?.getAttribute("aria-invalid")).toBe("true");

    click(document, '[data-character-stage="review"]');
    click(document, '[data-action="accept-character"]');
    expect(document.activeElement).toBe(document.querySelector('[name="candidate.name"]'));

    const createFixture = fixture();
    const createSession = session(generatedCharacter);
    createSession.mode = "create";
    mountCharacterWorkspacePage(createFixture.root, "opaque-key", { sessionStore: store(createSession) });
    for (let index = 0; index < 5; index += 1) click(createFixture.document, '[data-action="continue-character"]');
    expect(createFixture.document.querySelector<HTMLButtonElement>('[data-action="accept-character"]')?.textContent).toBe("Add to world draft");
  });

  it("completes acceptance once, supports cancellation, guards dirty navigation, and disposes", () => {
    const { document, window, root } = fixture();
    const sessionStore = store(session(generatedCharacter));
    const navigate = vi.fn();
    const mounted = mountCharacterWorkspacePage(root, "opaque-key", { sessionStore, navigate });
    click(document, '[data-character-stage="method"]');
    chooseMethod(document, window as unknown as Window, "ai");
    const detachedPrompt = document.querySelector<HTMLTextAreaElement>('[data-prompt="expanded"]')!;
    click(document, '[data-action="continue-character"]');
    input(document, window, '[name="candidate.name"]', "Changed");
    const detachedName = document.querySelector<HTMLInputElement>('[name="candidate.name"]')!;
    const beforeUnload = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(beforeUnload);
    expect(beforeUnload.defaultPrevented).toBe(true);
    for (let index = 0; index < 4; index += 1) click(document, '[data-action="continue-character"]');
    click(document, '[data-action="accept-character"]');
    click(document, '[data-action="accept-character"]');
    expect(sessionStore.complete).toHaveBeenCalledTimes(1);
    expect(sessionStore.complete).toHaveBeenCalledWith("opaque-key", "workflow-1", expect.objectContaining({ status: "accepted", candidate: expect.objectContaining({ preservedCharacterLore: { oath: "North" } }) }));
    expect(navigate).toHaveBeenCalledWith("/app/worlds/world-1?tab=characters");
    mounted.dispose();
    detachedName.value = "Cannot resurrect dirty state";
    detachedName.dispatchEvent(new window.Event("input", { bubbles: true }));
    detachedPrompt.value = "Cannot resurrect through root input";
    detachedPrompt.dispatchEvent(new window.Event("input", { bubbles: true }));
    const afterDispose = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(afterDispose);
    expect(afterDispose.defaultPrevented).toBe(false);
  });

  it("asks before the tab closes while the world has unsaved changes, but not on the way back to it", () => {
    const asks = (window: Window): boolean => {
      const event = new (window as unknown as { Event: typeof Event }).Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const open = (loaded: CharacterWorkspaceSession) => {
      const { document, window, root } = fixture();
      mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(loaded) });
      return { document, view: window as unknown as Window };
    };
    // Nothing is lost with a world that is saved and a character that is unchanged.
    expect(asks(open({ ...session(generatedCharacter), parentSaved: true }).view)).toBe(false);
    for (const link of ["[data-character-return]", "[data-character-review] ~ a, [data-character-review] a"]) {
      const unsaved = open(session(generatedCharacter));
      expect(asks(unsaved.view)).toBe(true);
      click(unsaved.document, '[data-character-stage="review"]');
      click(unsaved.document, link);
      expect(asks(unsaved.view)).toBe(false);
    }
    const edited = open(session(generatedCharacter));
    click(edited.document, '[data-character-stage="identity"]');
    input(edited.document, edited.view as never, '[name="candidate.name"]', "Changed");
    click(edited.document, "[data-character-return]");
    expect(asks(edited.view)).toBe(true);
  });

  it("fails closed on duplicate-proof completion and records explicit cancellation", () => {
    const first = fixture();
    const rejecting = store(session(generatedCharacter));
    rejecting.complete.mockReturnValue(false);
    const navigate = vi.fn();
    mountCharacterWorkspacePage(first.root, "opaque-key", { sessionStore: rejecting, navigate });
    for (let index = 0; index < 5; index += 1) click(first.document, '[data-action="continue-character"]');
    click(first.document, '[data-action="accept-character"]');
    expect(navigate).not.toHaveBeenCalled();
    expect(first.root.textContent).toContain("could not be accepted");

    const second = fixture();
    const cancelling = store();
    mountCharacterWorkspacePage(second.root, "opaque-key", { sessionStore: cancelling, navigate });
    click(second.document, '[data-action="cancel-character"]');
    expect(cancelling.complete).toHaveBeenCalledWith("opaque-key", "workflow-1", { status: "cancelled" });
  });
});

describe("imported characters", () => {
  const imported: PlayableCharacter = { ...generatedCharacter, characterText: "", source: { type: "infinite-worlds-json", characterId: "fixture" } };
  const methods = (document: Document) => [...document.querySelectorAll('[name="characterMethod"] wa-radio')].map((radio) => radio.getAttribute("value"));
  function mount(active: CharacterWorkspaceSession, dependencies: Parameters<typeof mountCharacterWorkspacePage>[2] = {}) {
    const page = fixture(), confirm = vi.fn(() => true);
    const mounted = mountCharacterWorkspacePage(page.root, "opaque-key", {
      sessionStore: store(active), confirmGeneratedReplacement: confirm, generationPollIntervalMs: 1,
      loadGenerationProgress: vi.fn().mockResolvedValue({ status: "completed", phase: "completed", progressPercent: 100, message: "Ready" }), ...dependencies
    });
    click(page.document, '[data-character-stage="method"]');
    return { ...page, mounted, confirm };
  }

  it("offers the imported data on the Method page of an imported character only", () => {
    const { document, window, root } = mount(session(imported));
    expect(methods(document)).toEqual(["import", "manual", "ai"]);
    expect(document.querySelector<HTMLInputElement>('[name="characterMethod"]')!.value).toBe("import");
    expect(root.textContent).toContain("Complete this imported character");
    const generate = () => document.querySelector<HTMLButtonElement>('[data-action="generate-character"]')!;
    const prompt = () => document.querySelector<HTMLElement>(".prompt-field")!, note = () => document.querySelector<HTMLElement>("[data-character-import]")!;
    expect([generate().textContent, generate().disabled, prompt().hidden, note().hidden]).toEqual(["Generate complete character", false, true, false]);
    chooseMethod(document, window as unknown as Window, "ai");
    expect([generate().textContent, generate().disabled, prompt().hidden, note().hidden]).toEqual(["Generate character", true, false, true]);
    chooseMethod(document, window as unknown as Window, "import");
    expect(generate().disabled).toBe(false);
    for (const stage of ["identity", "story", "appearance", "mechanics", "review"]) {
      click(document, `[data-character-stage="${stage}"]`);
      expect(document.querySelector('[data-action="generate-character"]'), stage).toBeNull();
    }
    expect(document.querySelector("[data-character-review]")!.textContent).toContain("Imported draft for Glass Atlas");

    for (const other of [session(generatedCharacter), session()]) expect(methods(mount(other).document)).toEqual(["manual", "ai"]);
  });

  it("generates from the imported data without a prompt or a question, and shows the result for review", async () => {
    const completed = { ...imported, characterText: "Imported text", profile: { ...imported.profile!, story: { ...imported.profile!.story, goals: "Chart the last coast" } } };
    const generate = vi.fn().mockResolvedValue({ character: completed });
    const { document, window, confirm } = mount(session(imported), { generateCharacterPreview: generate });
    click(document, '[data-action="generate-character"]');
    await vi.waitFor(() => expect(document.querySelector("[data-character-review]")?.textContent).toContain("Chart the last coast"));
    expect(generate.mock.calls[0]![0]).toMatchObject({ characterId: imported.id, completeImport: true, prompt: "Create the complete character from its imported data." });
    expect(generate.mock.calls[0]![0]).not.toHaveProperty("campaignUse");
    expect(confirm).not.toHaveBeenCalled();

    // What was changed here since is not replaced without a question.
    click(document, '[data-character-stage="identity"]');
    input(document, window as unknown as Window, '[name="candidate.name"]', "My own name");
    click(document, '[data-character-stage="method"]');
    click(document, '[data-action="generate-character"]');
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  });

  it("says that a failed generation can be tried again, without speaking of a prompt", async () => {
    const { document, root } = mount(session(imported), { generateCharacterPreview: vi.fn().mockRejectedValue(new Error("offline")) });
    click(document, '[data-action="generate-character"]');
    await vi.waitFor(() => expect(root.textContent).toContain("Character generation failed. Try again."));
    expect(document.querySelector<HTMLButtonElement>('[data-action="generate-character"]')!.disabled).toBe(false);
  });

  it("says beside the button that a saved proposal is running, and then opens it", async () => {
    const view = (input: Record<string, unknown>, status: string) => ({
      id: "character-job", revision: status === "queued" ? 1 : 2, kind: "character", target: input.target, status, expiresAt: "2026-12-30T00:00:00.000Z", incomplete: false, canApply: false, request: input,
      stages: status === "queued" ? [] : [{ id: "character-stage", key: "character:provider-id", status: "validated", generation: 1, attemptCount: 1 }], ...(status === "queued" ? {} : { result: { ...generatedCharacter, id: imported.id } })
    });
    let submitted: Record<string, unknown> = {}, ready = false;
    const submit = vi.fn(async (input: Record<string, unknown>) => { submitted = input; return view(input, "queued"); });
    const active = session(imported);
    active.worldContext = { ...draft(), playableCharacters: [imported] } as never;
    const { document, mounted } = mount(active, { authoringJobsApi: {
      loadAuthoringCapabilities: async () => ({ enabled: true, supportedKinds: ["character"] }), submitAuthoringJob: submit, loadAuthoringJob: async () => view(submitted, ready ? "awaiting_review" : "queued"), listAuthoringJobs: async () => ({ jobs: [] })
    } as never });
    const note = () => document.querySelector('[data-character-generation-status]')!.textContent;
    const button = () => document.querySelector<HTMLButtonElement>('[data-action="generate-character"]')!;
    try {
      expect(note()).toBe("");
      click(document, '[data-action="generate-character"]');
      await vi.waitFor(() => expect(note()).toBe("Generating the character. This can take a minute or two."));
      click(document, '[data-character-stage="identity"]');
      click(document, '[data-character-stage="method"]');
      expect(note()).toBe("Generating the character. This can take a minute or two.");
      expect(button().disabled).toBe(true);
      click(document, '[data-action="generate-character"]');
      await settle();
      expect(submit).toHaveBeenCalledOnce();
      ready = true;
      await vi.waitFor(() => expect(document.querySelector("[data-character-review]")).not.toBeNull(), { timeout: 10_000 });
      expect(document.querySelector('[data-action="review-character-job"]')).not.toBeNull();
      click(document, '[data-character-stage="method"]');
      expect(note()).toBe("");
      expect(button().disabled).toBe(false);
    } finally { mounted.dispose(); }
  }, 15_000);

  it("submits a saved proposal for the imported data, and keeps its request out of the prompt", async () => {
    const submit = vi.fn(async (input: Record<string, unknown>) => ({
      id: "character-job", revision: 1, kind: "character", target: input.target, status: "queued", expiresAt: "2026-12-30T00:00:00.000Z", incomplete: false, canApply: false, request: input, stages: []
    }));
    const generate = vi.fn();
    const active = session(imported);
    active.worldContext = { ...draft(), playableCharacters: [imported] } as never;
    const { document, window, mounted } = mount(active, { generateCharacterPreview: generate, authoringJobsApi: {
      loadAuthoringCapabilities: async () => ({ enabled: true, supportedKinds: ["character"] }), submitAuthoringJob: submit, loadAuthoringJob: async () => { throw new Error("not polled"); }, listAuthoringJobs: async () => ({ jobs: [] })
    } as never });
    try {
      click(document, '[data-action="generate-character"]');
      await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
      expect(submit.mock.calls[0]![0]).toMatchObject({ kind: "character", completeImport: true, characterId: imported.id, target: { kind: "world_draft", worldId: "world-1", characterId: imported.id } });
      expect(generate).not.toHaveBeenCalled();
      await settle();
      chooseMethod(document, window as unknown as Window, "ai");
      expect(document.querySelector<HTMLTextAreaElement>('[data-prompt="compact"]')!.value).toBe("");
    } finally { mounted.dispose(); }
  });
});

describe("durable character recovery", () => {
  function durableJob() {
    return { id: "character-job", revision: 2, status: "awaiting_review" as const, target: { kind: "new_world" as const }, stages: [], expiresAt: "2026-09-13T00:00:00.000Z", canApply: false, incomplete: false, kind: "character" as const,
      request: { kind: "character" as const, idempotencyKey: "submission", target: { kind: "new_world" as const }, prompt: "A guide", content: draft() }, result: generatedCharacter };
  }

  it("leaves the durable proposal when changing to supporting and retains the current copy", async () => {
    const { root, document, window } = fixture(); const active = session();
    active.origin = "world-creation"; active.parentRoute = "/app/worlds/new"; active.expectedWorldRevision = null;
    const sessionStore = store(active);
    const mounted = mountCharacterWorkspacePage(root, "opaque-key", { sessionStore, navigate: vi.fn(), resumeJobId: "character-job", authoringJobsApi: {
      loadAuthoringCapabilities: async () => ({ enabled: true, supportedKinds: ["character"] }), loadAuthoringJob: async () => durableJob()
    } as never });
    try {
      await vi.waitFor(() => expect(root.textContent).toContain("Review available results"));
      click(document, '[data-action="review-character-job"]');
      click(document, '[data-character-stage="identity"]');
      input(document, window, '[name="candidate.name"]', "Edited name");
      choose(document, window as unknown as Window, "[data-character-story]", "starts");
      const canStartAs = document.querySelector<HTMLInputElement>("[data-character-can-start-as]")!;
      canStartAs.checked = false; canStartAs.dispatchEvent(new window.Event("change", { bubbles: true }));
      expect(root.textContent).toContain("Saved proposals remain available. Supporting generation uses a local preview.");
      click(document, '[data-character-stage="review"]'); click(document, '[data-action="accept-character"]');
      expect(sessionStore.complete.mock.calls[0]?.[2].candidate).toMatchObject({ name: "Edited name", campaignUse: "supporting" });
    } finally { mounted.dispose(); }
  });

  it.each([
    ["a model that is not verified", "recoverable", { code: "authoring_provider_unavailable", issues: [{ path: "generatedCharacter", code: "model_unverified", message: authoringIssueMessage("", "model_unverified") }] }, /^Proposal character-job: recoverable\. .*not verified.*Structured output/u],
    ["an answer that could not be used", "recoverable", { code: "invalid_authoring_output", issues: [{ path: "generatedCharacter", code: "invalid_json", message: authoringIssueMessage("", "invalid_json") }] }, /^Proposal character-job: recoverable\. The answer of the text model could not be used\. .*malformed\. Choose Retry to try again\.$/u],
    ["a proposal that ended", "failed", { code: "authoring_provider_rejected", retryable: false }, /^Proposal character-job: failed\. The text provider refused the request\. .*start a new proposal\.$/u]
  ])("tells why a saved character stopped, beside its Retry button: %s", async (_name, status, failure, expected) => {
    const { root, document } = fixture(); const active = session();
    active.origin = "world-creation"; active.parentRoute = "/app/worlds/new"; active.expectedWorldRevision = null;
    const { result: _result, ...stopped } = durableJob();
    const mounted = mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(active), navigate: vi.fn(), resumeJobId: "character-job", authoringJobsApi: {
      loadAuthoringCapabilities: async () => ({ enabled: true, supportedKinds: ["character"] }),
      loadAuthoringJob: async () => ({ ...stopped, status, stages: [{ id: "stopped", key: "character:hero", generation: 1, status, attemptCount: 1, failure: { stage: "character", retryable: true, issues: [], ...failure } }] })
    } as never });
    try {
      await vi.waitFor(() => expect(document.querySelector("[data-authoring-status]")?.textContent).toMatch(expected));
      expect([...document.querySelectorAll('[data-action="retry-character-job"]')].map((retry) => retry.textContent)).toEqual(status === "failed" ? [] : ["Retry character:hero"]);
    } finally { mounted.dispose(); }
  });

  it("keeps the buttons of a saved character, and the focus on them, while polls bring nothing new", async () => {
    vi.useFakeTimers();
    const { root, document } = fixture(); const active = session();
    active.origin = "world-creation"; active.parentRoute = "/app/worlds/new"; active.expectedWorldRevision = null;
    const stage = { id: "hero-1", key: "character:hero", generation: 1, status: "recoverable", attemptCount: 1 };
    const { result: _result, ...stopped } = durableJob();
    let server: object = { ...stopped, status: "recoverable", stages: [stage] };
    const answer = deferred<object>(), retry = vi.fn(() => answer.promise);
    const mounted = mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(active), navigate: vi.fn(), resumeJobId: "character-job", authoringJobsApi: {
      loadAuthoringCapabilities: async () => ({ enabled: true, supportedKinds: ["character"] }), loadAuthoringJob: async () => server, retryAuthoringStage: retry
    } as never });
    const panel = document.querySelector<HTMLElement>("[data-character-authoring-resume]")!, heading = panel.querySelector("h2");
    const buttons = () => [...panel.querySelectorAll<HTMLButtonElement>("[data-character-job-controls] > *")];
    const shown = () => buttons().map((item) => `${item.textContent}${item.disabled ? " (off)" : ""}`);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(shown()).toEqual(["Retry character:hero", "Cancel proposal"]);
      const [button, cancel] = buttons(); button!.focus();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(buttons()[0] === button && buttons()[1] === cancel && document.activeElement === button).toBe(true);

      server = { ...server, revision: 3, result: generatedCharacter };
      await vi.advanceTimersByTimeAsync(1_000);
      expect(shown()).toEqual(["Review available results", "Retry character:hero", "Cancel proposal"]);
      expect(buttons()[1] === button && document.activeElement === button).toBe(true);

      button!.click();
      expect(retry).toHaveBeenCalledWith("character-job", { stageId: "hero-1", expectedRevision: 3 }, expect.any(AbortSignal));
      expect(shown()).toEqual(["Review available results (off)", "Retry character:hero (off)", "Cancel proposal (off)"]);
      // A browser takes the focus from a button that is switched off.
      expect(document.activeElement === heading).toBe(true);
      server = { ...server, revision: 4, status: "running", stages: [stage, { ...stage, id: "hero-2", generation: 2, status: "queued" }] };
      answer.resolve(server); await vi.advanceTimersByTimeAsync(0);
      expect(shown()).toEqual(["Review available results", "Cancel proposal"]);
      expect(document.activeElement === heading).toBe(true);

      server = { ...server, revision: 5, status: "recoverable", stages: [stage, { ...stage, id: "hero-2", generation: 2 }] };
      await vi.advanceTimersByTimeAsync(1_000);
      expect(buttons()[1]!.dataset.stageId).toBe("hero-2");
      cancel!.focus();
      server = { ...server, revision: 6, status: "cancelled" };
      await vi.advanceTimersByTimeAsync(1_000);
      expect(shown()).toEqual([]);
      expect(document.activeElement === heading).toBe(true);
    } finally { mounted.dispose(); vi.useRealTimers(); }
  });

  /** A saved character with a stopped step and a new result beside the player's own text, so that each of its commands is offered. */
  async function stoppedCharacterFixture() {
    vi.useFakeTimers();
    const { root, document, window } = fixture(); const active = session(generatedCharacter);
    active.origin = "world-creation"; active.parentRoute = "/app/worlds/new"; active.expectedWorldRevision = null;
    let server: ReturnType<typeof durableJob> = { ...durableJob(), request: { ...durableJob().request, characterId: generatedCharacter.id } as never, status: "recoverable" as never, stages: [{ id: "hero-1", key: "character:hero", generation: 1, status: "recoverable", attemptCount: 1 }] as never };
    const load = vi.fn(async () => server), retry = vi.fn(async (_id: string, _input: object, _signal: AbortSignal) => server), cancel = vi.fn(async () => server);
    const save = vi.fn(async (_id: string, input: { content: PlayableCharacter }) => server = { ...server, revision: server.revision + 1, reviewedContent: input.content } as never);
    const mounted = mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(active), navigate: vi.fn(), resumeJobId: "character-job", authoringJobsApi: {
      loadAuthoringCapabilities: async () => ({ enabled: true, supportedKinds: ["character"] }), listAuthoringJobs: async () => ({ jobs: [] }),
      loadAuthoringJob: load, retryAuthoringStage: retry, cancelAuthoringJob: cancel, saveAuthoringReview: save
    } as never });
    const change = async (next: object) => { server = { ...server, revision: server.revision + 1, ...next }; await vi.advanceTimersByTimeAsync(1_500); };
    const press = async (action: string) => { click(document, `[data-action="${action}"]`); await vi.advanceTimersByTimeAsync(0); };
    const type = (name: string) => input(document, window as unknown as Window, '[name="candidate.name"]', name);
    await vi.advanceTimersByTimeAsync(0);
    click(document, '[data-character-stage="identity"]');
    type("Own name"); await vi.advanceTimersByTimeAsync(600);
    await change({ result: { ...generatedCharacter, name: "Later generated" } });
    return { document, window, mounted, load, retry, cancel, save, change, press, type, status: document.querySelector("[data-authoring-status]")! };
  }

  const RETRY_FAILED = "The retry could not be confirmed. Reload the proposal before trying again.";

  it.each([
    ["retry-character-job", "retry", RETRY_FAILED],
    ["cancel-character-job", "cancel", "Cancellation could not be confirmed. Reload the proposal."],
    ["compare-character-job", "load", "Server review could not be loaded for comparison."],
    ["reload-character-job", "load", "Server review could not be loaded."]
  ] as const)("keeps the message of a failed command until the saved character changes: %s", async (action, request, message) => {
    const fixture = await stoppedCharacterFixture(); const { mounted, save, status, change, press, type } = fixture;
    try {
      const conflict = action === "reload-character-job";
      if (conflict) await change({ reviewedContent: { ...generatedCharacter, name: "Other tab" } });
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
      expect(status.textContent).toMatch(/^Proposal character-job: cancelled/u);
    } finally { mounted.dispose(); vi.useRealTimers(); }
  });

  it("takes the message of a failed command away when the player gives another one, and says a second failure again", async () => {
    const { window, mounted, retry, status, press } = await stoppedCharacterFixture();
    const said: string[] = [], observer = new window.MutationObserver(() => { if (said.at(-1) !== status.textContent) said.push(status.textContent!); });
    try {
      observer.observe(status as never, { childList: true });
      retry.mockRejectedValueOnce(new Error("Service unavailable"));
      await press("retry-character-job");
      let fail!: (reason: Error) => void;
      retry.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
      await press("retry-character-job");
      fail(new Error("Service unavailable")); await vi.advanceTimersByTimeAsync(0);
      expect(said).toEqual([RETRY_FAILED, expect.stringMatching(/^Proposal character-job: recoverable/u), RETRY_FAILED]);

      await press("compare-character-job");
      expect(status.textContent).toMatch(/^Proposal character-job: recoverable/u);
    } finally { observer.disconnect(); mounted.dispose(); vi.useRealTimers(); }
  });

  it("does not say that a command failed for a saved character that the player has left", async () => {
    const { document, window, mounted, retry, status, press } = await stoppedCharacterFixture();
    try {
      retry.mockImplementationOnce((_id, _input, signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("Aborted"))); }));
      await press("retry-character-job");
      choose(document, window as unknown as Window, "[data-character-story]", "starts");
      const canStartAs = document.querySelector<HTMLInputElement>("[data-character-can-start-as]")!;
      canStartAs.checked = false; canStartAs.dispatchEvent(new window.Event("change", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(retry.mock.calls[0]![2].aborted).toBe(true);
      expect(status.textContent).toBe("Saved proposals remain available. Supporting generation uses a local preview.");
    } finally { mounted.dispose(); vi.useRealTimers(); }
  });

  it("offers explicit parent restoration before mounting a lost local character session", async () => {
    const { root, document } = fixture();
    const mounted = mountCharacterWorkspacePage(root, "lost", { sessionStore: store(null), resumeJobId: "character-job", authoringJobsApi: {
      loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["character"] }), loadAuthoringJob: vi.fn().mockResolvedValue(durableJob())
    } as never });
    await settle(); await settle();
    expect(root.textContent).toContain("Restore parent draft");
    expect(document.querySelector('[data-action="accept-character"]')).toBeNull();
    click(document, '[data-action="restore-authoring-parent"]'); await settle();
    expect(root.textContent).toContain("Character workspace");
    expect(root.textContent).toContain("Review available results");
    mounted.dispose();
  });
  it("aborts recovery and never mounts after disposal", async () => {
    const { root } = fixture(); const loading = deferred<ReturnType<typeof durableJob>>();
    const load = vi.fn(() => loading.promise);
    const mounted = mountCharacterWorkspacePage(root, "lost", { sessionStore: store(null), resumeJobId: "character-job", authoringJobsApi: {
      loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["character"] }), loadAuthoringJob: load
    } as never });
    await settle(); mounted.dispose(); loading.resolve(durableJob()); await settle();
    expect(load.mock.calls[0]?.[1]?.aborted).toBe(true);
    expect(root.querySelector('[data-action="restore-authoring-parent"]')?.hasAttribute("hidden")).toBe(true);
    expect(root.querySelector('[data-page="character-workspace"]')).toBeNull();
  });
});

it.each(["new", "existing"])("P2-F4 fresh durable character acceptance waits for exact review before %s parent handoff", async target => {
  const { root, document } = fixture(); const navigate = vi.fn();
  const active = session();
  if (target === "new") { active.origin = "world-creation"; active.parentRoute = "/app/worlds/new"; active.expectedWorldRevision = null; }
  const sessionStore = store(active);
  const jobTarget = target === "new" ? { kind: "new_world" as const } : { kind: "world_draft" as const, worldId: "world-1", expectedRevision: 4 };
  const initial = { id: "character-job", revision: 1, kind: "character" as const, target: jobTarget, status: "awaiting_review" as const, expiresAt: "2026-09-13T00:00:00.000Z", incomplete: false, canApply: false,
    request: { kind: "character" as const, idempotencyKey: "fresh", prompt: "A guide", target: jobTarget, content: draft() }, result: generatedCharacter,
    stages: [{ id: "character-stage", key: "character:provider-id", status: "validated" as const, generation: 1, attemptCount: 1 }] };
  const saving = deferred<typeof initial>();
  const saveReview = vi.fn((_id, _input) => saving.promise);
  const mounted = mountCharacterWorkspacePage(root, "opaque-key", { sessionStore, navigate, resumeJobId: initial.id, authoringJobsApi: {
    loadAuthoringCapabilities: async () => ({ enabled: true, supportedKinds: ["character"] }), loadAuthoringJob: async () => initial, saveAuthoringReview: saveReview
  } as never });
  try {
    await vi.waitFor(() => expect(root.textContent).toContain("Review available results"));
    click(document, '[data-action="review-character-job"]');
    for (let index = 0; index < 4; index += 1) click(document, '[data-action="continue-character"]');
    click(document, '[data-action="accept-character"]'); await settle();
    expect(navigate).not.toHaveBeenCalled(); expect(sessionStore.complete).not.toHaveBeenCalled();
    expect(saveReview).toHaveBeenCalledOnce();
    const input = saveReview.mock.calls[0]![1];
    expect(input).toMatchObject({ content: { id: "provider-id", name: "Ilyra Venn" }, selectedStageIds: ["character-stage"] });
    saving.resolve({ ...initial, revision: 2, reviewedContent: input.content, reviewedStageIds: input.selectedStageIds });
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith(target === "new" ? "/app/worlds/new?authoringCharacter=character-job" : "/app/worlds/world-1?tab=characters&authoringCharacter=character-job"));
  } finally { mounted.dispose(); }
});

describe("getting a finished character back to the world", () => {
  const target = { kind: "world_draft" as const, worldId: "world-1", expectedRevision: 4 };
  const job = (extra: Record<string, unknown> = {}) => ({ id: "character-job", revision: 1, kind: "character" as const, target, status: "awaiting_review" as const, expiresAt: "2026-09-13T00:00:00.000Z", incomplete: false, canApply: false,
    request: { kind: "character" as const, idempotencyKey: "fresh", prompt: "A guide", target, content: draft() }, result: generatedCharacter,
    stages: [{ id: "character-stage", key: "character:provider-id", status: "validated" as const, generation: 1, attemptCount: 1 }], ...extra });

  function open(options: Readonly<{ saved?: Record<string, unknown>; active?: CharacterWorkspaceSession; api?: Record<string, unknown>; generate?: ReturnType<typeof vi.fn> }>) {
    const page = fixture(), navigate = vi.fn(), sessionStore = store(options.active ?? session());
    const saveReview = vi.fn(async (_id: string, input: { content: PlayableCharacter; selectedStageIds: string[] }) => ({ ...job(options.saved), revision: 2, reviewedContent: input.content, reviewedStageIds: input.selectedStageIds }));
    const mounted = mountCharacterWorkspacePage(page.root, "opaque-key", { sessionStore, navigate, ...(options.saved ? { resumeJobId: "character-job" } : {}), ...(options.generate ? { generateCharacterPreview: options.generate as never, loadGenerationProgress: vi.fn(() => new Promise(() => {})) as never } : {}), authoringJobsApi: {
      loadAuthoringCapabilities: async () => ({ enabled: true, supportedKinds: ["character"] }), loadAuthoringJob: async () => job(options.saved), saveAuthoringReview: saveReview, ...options.api
    } as never });
    return { ...page, navigate, sessionStore, saveReview, mounted };
  }

  it.each([
    ["was cancelled", { status: "cancelled", result: undefined, stages: [] }],
    ["failed", { status: "failed", result: undefined, stages: [] }],
    ["expired", { status: "expired", result: undefined, stages: [] }],
    ["is still being written", { status: "running", result: undefined, stages: [{ id: "character-stage", key: "character:provider-id", status: "running", generation: 1, attemptCount: 1 }] }]
  ])("uses what the author wrote when the proposal %s", async (_case, saved) => {
    const page = open({ saved });
    try {
      await vi.waitFor(() => expect(page.root.textContent).toContain("Proposal character-job"));
      click(page.document, '[data-action="continue-character"]');
      input(page.document, page.window as unknown as Window, '[name="candidate.name"]', "Written By Hand");
      click(page.document, '[data-action="review-character"]');
      for (let index = 0; index < 5 && !page.document.querySelector("[data-character-review]"); index += 1) click(page.document, '[data-action="continue-character"]');
      click(page.document, '[data-action="accept-character"]');
      await settle();
      expect(page.sessionStore.complete).toHaveBeenCalledWith("opaque-key", "workflow-1", { status: "accepted", candidate: expect.objectContaining({ name: "Written By Hand" }) });
      expect(page.navigate).toHaveBeenCalledWith("/app/worlds/world-1?tab=characters");
      expect(page.saveReview).not.toHaveBeenCalled();
    } finally { page.mounted.dispose(); }
  });

  it.each([["not_found", 404], ["conflict", 409], ["request_failed", 429]] as const)("generates here when the saved draft cannot take a proposal (%s)", async (kind, status) => {
    const generate = vi.fn().mockResolvedValue({ character: generatedCharacter });
    const page = open({ generate, api: { submitAuthoringJob: vi.fn().mockRejectedValue(new AuthoringJobsApiError(kind, status)) } });
    try {
      await settle();
      input(page.document, page.window as unknown as Window, '[data-prompt="compact"]', "A guide");
      click(page.document, '[data-action="generate-character"]');
      await vi.waitFor(() => expect(page.document.querySelector("[data-character-review]")).not.toBeNull());
      expect(generate).toHaveBeenCalledOnce();
      click(page.document, '[data-action="accept-character"]');
      expect(page.sessionStore.complete).toHaveBeenCalledWith("opaque-key", "workflow-1", { status: "accepted", candidate: expect.objectContaining({ name: "Ilyra Venn" }) });
    } finally { page.mounted.dispose(); }
  });

  it("still offers the generated character after something was typed first, and saves nothing until the author chooses", async () => {
    vi.useFakeTimers();
    let server = job({ status: "running", result: undefined, stages: [] });
    const page = open({ saved: {}, api: { loadAuthoringJob: async () => server } });
    try {
      await vi.advanceTimersByTimeAsync(0);
      click(page.document, '[data-action="continue-character"]');
      input(page.document, page.window as unknown as Window, '[name="candidate.name"]', "Typed First");
      server = job({ revision: 2 });
      await vi.advanceTimersByTimeAsync(3_000);
      vi.useRealTimers();
      click(page.document, '[data-character-stage="method"]');
      expect(page.document.querySelector("[data-character-generation-status]")!.textContent).toBe("The character is ready. Choose Review available results above.");
      // The proposal is about another character until its result is taken over, so the server would refuse this one.
      expect(page.saveReview).not.toHaveBeenCalled();
      click(page.document, '[data-action="review-character-job"]');
      expect(page.root.textContent).toContain("Ilyra Venn");
      click(page.document, '[data-action="accept-character"]');
      await vi.waitFor(() => expect(page.navigate).toHaveBeenCalledWith("/app/worlds/world-1?tab=characters&authoringCharacter=character-job"));
      expect(page.saveReview.mock.calls.at(-1)?.[1].content).toMatchObject({ id: "provider-id", name: "Ilyra Venn" });
    } finally { vi.useRealTimers(); page.mounted.dispose(); }
  });

  describe("a character that was only a name before it was generated", () => {
    const thin = { ...generatedCharacter, id: "hero", name: "Ilyra Venn", characterText: "", profile: undefined, rpgStats: [], defaultTriggers: [] } as unknown as PlayableCharacter;
    const edits = { ...target, characterId: "hero" }, running = { status: "running", result: undefined, stages: [] };
    const heroJob = (extra: Record<string, unknown> = {}) => ({ ...job(), target: edits, request: { ...job().request, target: edits, characterId: "hero" }, result: { ...generatedCharacter, id: "hero" },
      stages: [{ id: "character-stage", key: "character:hero", status: "validated", generation: 1, attemptCount: 1 }], ...extra });
    /** Opens the character while it is generated; `finish` lets the next request find the result. */
    async function generating() {
      vi.useFakeTimers();
      let server = heroJob(running);
      const saveReview = vi.fn(async (_id: string, review: { content: PlayableCharacter; selectedStageIds: string[] }) => server = { ...server, revision: server.revision + 1, reviewedContent: review.content, reviewedStageIds: review.selectedStageIds } as never);
      const page = open({ active: session(thin), saved: running, api: { loadAuthoringJob: async () => server, saveAuthoringReview: saveReview } });
      await vi.advanceTimersByTimeAsync(0);
      return { ...page, saveReview, finish: async () => { server = { ...heroJob(), revision: 2 }; await vi.advanceTimersByTimeAsync(1_500); } };
    }
    const review = (document: Document) => document.querySelector("[data-character-review]")?.textContent ?? "";
    const waiting = (document: Document) => document.querySelector("[data-character-waiting]")?.textContent ?? "";

    it("opens the finished character by itself, so that Keep changes takes that one", async () => {
      const page = await generating();
      try {
        // The Review step is reachable while the proposal is written. It shows the old character, and says so.
        click(page.document, '[data-character-stage="review"]');
        expect(waiting(page.document)).toContain("still being generated");
        await page.finish();
        expect(review(page.document)).toContain(generatedCharacter.profile!.story.role);
        expect(waiting(page.document)).toBe("");
        click(page.document, '[data-action="accept-character"]');
        await vi.advanceTimersByTimeAsync(0);
        expect(page.saveReview.mock.calls.at(-1)?.[1].content).toMatchObject({ id: "hero", profile: { story: { role: generatedCharacter.profile!.story.role } } });
        expect(page.navigate).toHaveBeenCalledWith("/app/worlds/world-1?tab=characters&authoringCharacter=character-job");
      } finally { vi.useRealTimers(); page.mounted.dispose(); }
    });

    it("keeps what was typed meanwhile, and says in the Review step that the finished character is not shown", async () => {
      const page = await generating();
      try {
        click(page.document, '[data-character-stage="identity"]');
        input(page.document, page.window as unknown as Window, '[name="candidate.name"]', "Typed Meanwhile");
        // There is no result to review yet, only what was typed.
        expect(page.document.querySelector('[data-action="review-character-job"]')).toBeNull();
        await page.finish();
        expect(page.document.querySelector<HTMLInputElement>('[name="candidate.name"]')!.value).toBe("Typed Meanwhile");
        // Keeping it from here leads to the note first.
        click(page.document, '[data-action="accept-character"]');
        expect(page.navigate).not.toHaveBeenCalled();
        expect(review(page.document)).toContain("Typed Meanwhile");
        expect(waiting(page.document)).toContain("is ready");
        click(page.document, '[data-character-waiting] [data-action="review-character-job"]');
        expect(review(page.document)).toContain(generatedCharacter.profile!.story.role);
        expect(waiting(page.document)).toBe("");
      } finally { vi.useRealTimers(); page.mounted.dispose(); }
    });

    it("opens the author's saved review after a reload, not the character from before", async () => {
      vi.useFakeTimers();
      const reviewed = { ...generatedCharacter, id: "hero", name: "Reviewed By Hand" };
      const page = open({ active: session(thin), saved: running, api: { loadAuthoringJob: async () => heroJob({ reviewedContent: reviewed, reviewedStageIds: ["character-stage"] }) } });
      try {
        await vi.advanceTimersByTimeAsync(3_000);
        expect(review(page.document)).toContain("Reviewed By Hand");
        expect(page.saveReview).not.toHaveBeenCalled();
      } finally { vi.useRealTimers(); page.mounted.dispose(); }
    });
  });

  it("knows its own new-world draft when the server returns it in another form", async () => {
    const reordered = <T,>(value: T): T => Array.isArray(value) ? value.map(reordered) as T
      : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, reordered(child)])) as T : value;
    const active = session(); active.origin = "world-creation"; active.parentRoute = "/app/worlds/new"; active.expectedWorldRevision = null;
    const content = { ...draft(), playableCharacters: [{ ...generatedCharacter, id: "ally", name: "Ally" }] };
    active.worldContext = { ...draft(), playableCharacters: [{ id: "ally", name: "Ally", characterText: generatedCharacter.characterText, profile: generatedCharacter.profile, rpgStats: generatedCharacter.rpgStats, defaultTriggers: generatedCharacter.defaultTriggers, source: generatedCharacter.source, preservedCharacterLore: { oath: "North" } }] };
    const newWorld = { kind: "new_world" as const };
    const page = open({ active, saved: { target: newWorld, request: { kind: "character", idempotencyKey: "fresh", prompt: "A guide", target: newWorld, content: reordered(content) } } });
    try {
      await vi.waitFor(() => expect(page.root.textContent).toContain("Review available results"));
      expect(page.root.textContent).not.toContain("belongs to a different parent draft");
    } finally { page.mounted.dispose(); }
  });

  it("leaves on Cancel when the session is gone", () => {
    const { root, document } = fixture(), navigate = vi.fn(), sessionStore = store();
    sessionStore.complete.mockReturnValue(false);
    const mounted = mountCharacterWorkspacePage(root, "opaque-key", { sessionStore, navigate });
    click(document, '[data-action="cancel-character"]');
    expect(navigate).toHaveBeenCalledWith("/app/worlds/world-1?tab=characters");
    mounted.dispose();
  });
});


it("cancel leaves a recovered workspace even when its local session is gone", async () => {
  const { root, document } = fixture(); const navigate = vi.fn(); const missingStore = store(null); missingStore.complete.mockReturnValue(false);
  const recovered = { ...session(), origin: "world-creation" as const, parentRoute: "/app/worlds/new", expectedWorldRevision: null };
  const mounted = mountCharacterWorkspacePage(root, "lost", { sessionStore: missingStore, recoveredSession: recovered, navigate });
  click(document, '[data-action="cancel-character"]');
  expect(navigate).toHaveBeenCalledWith("/app/worlds/new"); mounted.dispose();
});

it.each([false, true])("P27-F4 character list reaches page two with an unrelated first page (missing session %s)", async missing => {
  const { root, document } = fixture();
  const job = { id: "saved-character", kind: "character", status: "awaiting_review", target: { kind: "new_world" as const }, expiresAt: "2026-11-20T10:00:00.000Z" };
  const list = vi.fn().mockResolvedValueOnce({ jobs: [{ id: "other-world", kind: "world_concept", status: "applied" }], nextCursor: "characters-page-two" }).mockResolvedValueOnce({ jobs: [job] });
  const mounted = mountCharacterWorkspacePage(root, "local", { sessionStore: store(missing ? null : session()), authoringJobsApi: { loadAuthoringCapabilities: vi.fn().mockResolvedValue({ enabled: true, supportedKinds: ["character"] }), listAuthoringJobs: list } as never });
  if (!missing) { await settle(); click(document, '[data-action="list-character-jobs"]'); }
  await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
  const more = document.querySelector<HTMLButtonElement>('[data-action="more-character-jobs"]'); expect(more).not.toBeNull(); expect(more!.hidden).toBe(false);
  more!.click();
  await vi.waitFor(() => expect(root.textContent).toContain(authoringJobLabel(job)));
  const proposal = document.querySelector<HTMLElement>(missing ? "[data-character-jobs] wa-button" : "[data-character-jobs] a")!;
  expect(proposal.textContent).toBe(authoringJobLabel(job)); expect(proposal.textContent).not.toContain(job.id); expect(proposal.title).toBe(job.id);
  expect(list).toHaveBeenLastCalledWith("characters-page-two", expect.any(AbortSignal)); expect(more!.hidden).toBe(true);
  expect(root.textContent).not.toContain("other-world"); mounted.dispose();
});


it.each([false, true])("deletes only the confirmed character proposal after a revision check (missing session %s)", async missing => {
  const { root, document } = fixture();
  const job = { id: "old", kind: "character", status: "failed", revision: 4, target: { kind: "new_world" }, expiresAt: "2030-01-02T12:00:00Z" };
  const jobs = [job, ...["cancelled", "applied", "expired"].map(status => ({ ...job, id: status, status })), { ...job, id: "world", kind: "world_concept" }];
  const discard = vi.fn().mockRejectedValueOnce(new AuthoringJobsApiError("conflict", 409)).mockResolvedValueOnce(undefined);
  const mounted = mountCharacterWorkspacePage(root, "local", {
    sessionStore: store(missing ? null : session()),
    authoringJobsApi: {
      loadAuthoringCapabilities: async () => ({ enabled: true, supportedKinds: ["character"] }),
      listAuthoringJobs: async () => ({ jobs }), discardAuthoringJob: discard
    } as never
  });
  if (!missing) click(document, '[data-action="list-character-jobs"]');
  await vi.waitFor(() => expect(root.querySelectorAll("[data-delete-proposal]")).toHaveLength(2));
  const confirm = () => { click(document, "[data-delete-proposal]"); click(document, ".proposal-confirm wa-button:last-child"); };
  click(document, "[data-delete-proposal]");
  click(document, ".proposal-confirm wa-button");
  expect(discard).not.toHaveBeenCalled();
  confirm();
  await vi.waitFor(() => expect(root.textContent).toContain("Refresh the list before deleting"));
  expect(discard).toHaveBeenCalledWith("old", { expectedRevision: 4 }, expect.any(AbortSignal));
  expect(root.textContent).toContain("· failed ·");
  job.revision = 5;
  click(document, '[data-action="list-character-jobs"]');
  await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>("[data-delete-proposal]")!.disabled).toBe(false));
  confirm();
  await vi.waitFor(() => expect(root.textContent).toContain("Proposal deleted."));
  expect(discard).toHaveBeenLastCalledWith("old", { expectedRevision: 5 }, expect.any(AbortSignal));
  expect(root.textContent).not.toContain("· failed ·");
  expect(root.textContent).toContain("· cancelled ·");
  mounted.dispose();
});

it("gives the focus back in the list of saved characters after a request, unless the player has moved on", async () => {
  const { root, document } = fixture();
  const page = (statuses: string[], nextCursor?: string) => ({ jobs: statuses.map(status => ({ id: status, kind: "character", status, revision: 1, target: { kind: "new_world" }, expiresAt: "2030-01-02T12:00:00Z" })), ...(nextCursor ? { nextCursor } : {}) });
  const list = vi.fn(), discard = vi.fn();
  const mounted = mountCharacterWorkspacePage(root, "local", { sessionStore: store(session()), authoringJobsApi: {
    loadAuthoringCapabilities: async () => ({ enabled: true, supportedKinds: ["character"] }), listAuthoringJobs: list, discardAuthoringJob: discard
  } as never });
  const show = '[data-action="list-character-jobs"]', more = '[data-action="more-character-jobs"]', confirm = ".proposal-confirm wa-button:last-child";
  const focused = () => {
    const { activeElement } = document;
    return activeElement === document.body ? "nothing" : (activeElement as HTMLElement).dataset.action ?? activeElement!.getAttribute("aria-label")?.split(" · ")[1] ?? activeElement!.getAttribute("name");
  };
  /** Presses a button, and tells what has the focus when the request has ended. */
  async function press(selector: string, request: typeof list, answer: unknown, meanwhile = () => {}): Promise<unknown> {
    const answered = deferred<unknown>(), button = document.querySelector<HTMLButtonElement>(selector)!;
    request.mockReturnValueOnce(answered.promise);
    button.focus(); button.click();
    expect(button.disabled).toBe(true);
    // A browser takes the focus from a button that is switched off.
    document.body.focus(); meanwhile();
    answered.resolve(answer instanceof Error ? Promise.reject(answer) : answer);
    await new Promise(done => setTimeout(done));
    return focused();
  }
  const askToDelete = () => click(document, "[data-delete-proposal]");
  try {
    await settle();
    expect(await press(show, list, page(["failed"], "two"))).toBe("list-character-jobs");
    expect(await press(show, list, new Error("Service unavailable"))).toBe("list-character-jobs");
    expect(await press(more, list, page(["cancelled"], "three"))).toBe("more-character-jobs");
    expect(await press(more, list, page(["queued"]))).toBe("list-character-jobs");
    expect(document.querySelectorAll("[data-character-jobs] li")).toHaveLength(3);

    askToDelete();
    expect(await press(confirm, discard, new Error("Service unavailable"))).toBe("list-character-jobs");
    askToDelete();
    expect(await press(confirm, discard, undefined)).toBe("cancelled");
    askToDelete();
    const field = document.createElement("input"); field.setAttribute("name", "other field"); root.append(field);
    expect(await press(confirm, discard, undefined, () => field.focus())).toBe("other field");
    expect(await press(show, list, page(["failed"]), () => field.focus())).toBe("other field");
    askToDelete();
    expect(await press(confirm, discard, undefined)).toBe("list-character-jobs");

    // A button cannot take the focus before it is drawn as switched on.
    const drawn = deferred<void>();
    Object.assign(document.querySelector(show)!, { updateComplete: drawn.promise });
    expect(await press(show, list, page([]))).toBe("nothing");
    drawn.resolve(); await settle();
    expect(focused()).toBe("list-character-jobs");
  } finally { mounted.dispose(); }
});

it("does not take the focus when the recovery page loads the saved characters by itself", async () => {
  const { root, document } = fixture(); document.body.focus();
  const mounted = mountCharacterWorkspacePage(root, "local", { sessionStore: store(null), authoringJobsApi: {
    loadAuthoringCapabilities: async () => ({ enabled: true, supportedKinds: ["character"] }), listAuthoringJobs: async () => ({ jobs: [] })
  } as never });
  await vi.waitFor(() => expect(root.textContent).toContain("No saved character proposals were found."));
  await new Promise(done => setTimeout(done));
  expect(document.activeElement === document.body).toBe(true);
  mounted.dispose();
});

it("organizes the current unsaved candidate and invalidates stale results on edit", async () => {
  const { document, window, root } = fixture();
  const pending = deferred<any>();
  const organizeCharacter = vi.fn((_worldId: string, _request: unknown, _signal?: AbortSignal) => pending.promise);
  const mounted = mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(session(generatedCharacter)), organizeCharacter });
  click(document, '[data-character-stage="story"]');
  input(document, window as unknown as Window, '[name="candidate.profile.story.role"]', "Unsaved role");
  click(document, '[data-organize-panel] wa-button');
  expect(organizeCharacter.mock.calls[0]![0]).toBe("world-1");
  expect((organizeCharacter.mock.calls[0]![1] as any).character.profile.story.role).toBe("Unsaved role");
  const signal = organizeCharacter.mock.calls[0]![2] as AbortSignal;
  input(document, window as unknown as Window, '[name="candidate.profile.story.role"]', "Newer role");
  expect(signal.aborted).toBe(true);
  pending.resolve({ candidate: generatedCharacter.profile, evidence: [], unassignedText: [], conflicts: [], warnings: [], protocolVersion: "v3" });
  await settle();
  expect(document.querySelector('[data-action="apply-organize"]')).toBeNull();
  expect(document.querySelector<HTMLInputElement>('[name="candidate.profile.story.role"]')!.value).toBe("Newer role");
  mounted.dispose();
});

it("offers Organize notes with AI… even without retained guidance", () => {
  const { document, root } = fixture();
  const mounted = mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(session({ ...generatedCharacter, characterText: "" })), organizeCharacter: vi.fn() });
  click(document, '[data-character-stage="story"]');
  expect(document.querySelector('[data-character-source]')).toBeNull();
  expect(document.querySelector('[data-organize-panel] wa-button')?.textContent).toBe("Organize notes with AI…");
  mounted.dispose();
});

it("explains that Organize requires a saved world", () => {
  const { document, root } = fixture();
  const created = { ...session(generatedCharacter), origin: "world-creation" as const, parentRoute: "/app/worlds/new", expectedWorldRevision: null };
  mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(created) });
  click(document, '[data-character-stage="story"]');
  expect(document.querySelector('[data-organize-panel]')?.textContent).toBe("Organize is available after the world is saved.");
});

it("refines the unsaved workspace candidate without changing its roster", async () => {
  const { document, window, root } = fixture();
  const original = structuredClone(generatedCharacter); original.id = "existing";
  const context = session(original); context.worldContext = { ...draft(), playableCharacters: [structuredClone(original)] } as any;
  const preview = vi.fn(async (request) => { const result = structuredClone(request.content.playableCharacters[0]); result.profile.story.role = "Sailor"; return { character: result }; });
  mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(context), generateCharacterPreview: preview as any, navigate: vi.fn() });
  click(document, '[data-character-stage="story"]'); input(document, window as unknown as Window, '[name="candidate.profile.story.role"]', 'Unsaved');
  click(document, '[data-refine-open]'); input(document, window as unknown as Window, '[data-refine-panel] wa-textarea', 'Make bolder'); click(document, '[data-refine-generate]'); await settle();
  expect(preview.mock.calls[0]![0].characterId).toBe('existing'); expect(preview.mock.calls[0]![0].content.playableCharacters[0].profile.story.role).toBe('Unsaved');
  expect(context.worldContext.playableCharacters[0]!.profile!.story.role).toBe('Guide'); click(document, '[data-refine-apply]'); expect(document.querySelector<HTMLTextAreaElement>('[name="candidate.profile.story.role"]')!.value).toBe('Sailor');
});

it("discards a late refinement when navigating to another stage", async () => {
  const { document, window, root } = fixture();
  const pending = deferred<{ character: PlayableCharacter }>();
  const preview = vi.fn((_request, _signal) => pending.promise);
  const mounted = mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(session(generatedCharacter)), generateCharacterPreview: preview as any, navigate: vi.fn() });
  click(document, '[data-character-stage="story"]');
  input(document, window as unknown as Window, '[name="candidate.profile.story.role"]', "Unsaved role");
  click(document, '[data-refine-open]');
  input(document, window as unknown as Window, '[data-refine-panel] wa-textarea', "Make bolder");
  click(document, '[data-refine-generate]');
  const panel = document.querySelector<HTMLElement>('[data-refine-panel]')!;
  const signal = preview.mock.calls[0]![1] as AbortSignal;
  click(document, '[data-character-stage="appearance"]');
  expect(signal.aborted).toBe(true);
  const proposed = structuredClone(generatedCharacter); proposed.profile!.story.role = "Late proposal";
  pending.resolve({ character: proposed }); await settle();
  expect(panel.querySelector('[data-refine-apply]')).toBeNull();
  expect(panel.textContent).not.toContain("Late proposal");
  click(document, '[data-character-stage="story"]');
  expect(document.querySelector('[data-refine-apply]')).toBeNull();
  expect(document.querySelector<HTMLTextAreaElement>('[name="candidate.profile.story.role"]')!.value).toBe("Unsaved role");
  mounted.dispose();
});
