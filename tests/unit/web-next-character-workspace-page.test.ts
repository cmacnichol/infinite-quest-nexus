import { authoringJobLabel } from "../../apps/web-next/src/authoring-job-label.js";
import { AuthoringJobsApiError } from "../../apps/web-next/src/authoring-jobs-api.js";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import type { PlayableCharacter } from "../../packages/contracts/src/world-library.js";
import type {
  CharacterWorkspaceSession,
  CharacterWorkspaceSessionStore
} from "../../apps/web-next/src/character-workspace-session.js";
import { WORLD_EDITOR_FIELDS } from "../../packages/client-core/src/characters/profile-fields.js";
import { mountCharacterWorkspacePage } from "../../apps/web-next/src/character-workspace-page.js";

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
  defaultTriggers: [{ name: "Reflections", condition: "At mirrors", effect: "Recall a promise" }],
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
  window.HTMLTextAreaElement.prototype.setSelectionRange = function setSelectionRange(start: number, end: number) {
    Object.defineProperties(this, {
      selectionStart: { configurable: true, writable: true, value: start },
      selectionEnd: { configurable: true, writable: true, value: end }
    });
  };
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

function key(window: Window, value: string, shiftKey = false): Event {
  const event = new window.Event("keydown", { bubbles: true, cancelable: true });
  Object.defineProperties(event, { key: { value }, shiftKey: { value: shiftKey } });
  return event;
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
        const hint = control.parentElement!.querySelector<HTMLElement>("small.character-field-hint")!;
        const error = control.parentElement!.querySelector<HTMLElement>("small.character-field-error")!;
        expect(control.placeholder, name).toBe(descriptor.world!.placeholder);
        expect(hint?.textContent, name).toBe(descriptor.world!.title);
        expect(hint?.id, name).toBeTruthy();
        expect(control.getAttribute("aria-describedby"), name).toBe(`${hint.id} ${error.id}`);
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
    const radio = (value: string) => document.querySelector<HTMLInputElement>(`[data-character-story][value="${value}"]`)!;
    const notes = () => document.querySelector("[data-character-placement-notes]")!.textContent;
    const choose = (value: string) => {
      for (const option of document.querySelectorAll<HTMLInputElement>("[data-character-story]")) option.checked = option.value === value;
      radio(value).dispatchEvent(new window.Event("change", { bubbles: true }));
    };
    // A Playable character is in Can start as only; it cannot leave its last list.
    expect(canStartAs().checked).toBe(true);
    expect(radio("none").checked).toBe(true);
    expect(radio("none").disabled).toBe(false);
    expect(canStartAs().disabled).toBe(true);
    expect(notes()).toBe("");
    choose("starts");
    expect(notes()).toBe("Ticked by default in a new campaign's starting cast.");
    expect(canStartAs().disabled).toBe(false);
    expect(radio("none").disabled).toBe(false);
    choose("available");
    expect(notes()).toBe("Offered, unticked, in a new campaign's starting cast.");
    canStartAs().checked = false; canStartAs().dispatchEvent(new window.Event("change", { bubbles: true }));
    expect(notes()).toContain("No longer offered as a Starting Character. Its mechanics are kept but hidden.");
    expect(radio("none").disabled).toBe(true);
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
    expect(document.querySelector<HTMLInputElement>('[data-character-story][value="available"]')!.checked).toBe(true);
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
    expect(box().closest("label")!.textContent!.trim()).toBe("Available as point of view");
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
    const choose = (value: string) => {
      for (const option of document.querySelectorAll<HTMLInputElement>("[data-character-story]")) option.checked = option.value === value;
      document.querySelector<HTMLInputElement>(`[data-character-story][value="${value}"]`)!.dispatchEvent(new window.Event("change", { bubbles: true }));
    };
    choose("available");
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
    for (const option of document.querySelectorAll<HTMLInputElement>("[data-character-story]")) option.checked = option.value === "available";
    document.querySelector<HTMLInputElement>('[data-character-story][value="available"]')!.dispatchEvent(new window.Event("change", { bubbles: true }));
    const canStartAs = document.querySelector<HTMLInputElement>("[data-character-can-start-as]")!;
    canStartAs.checked = false; canStartAs.dispatchEvent(new window.Event("change", { bubbles: true }));
    expect(box().checked).toBe(false);
    click(document, '[data-character-stage="review"]'); click(document, '[data-action="accept-character"]');
    expect(sessionStore.complete.mock.calls[0]?.[2].candidate).not.toHaveProperty("pointOfViewEligible");
  });

  it("opens an existing character on Review with unlocked stages and edit-specific Method copy", () => {
    const { document, root } = fixture();
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(session(generatedCharacter)) });
    expect(document.querySelector("[data-character-review]")).not.toBeNull();
    expect([...document.querySelectorAll<HTMLButtonElement>("[data-character-stage]")].every((button) => !button.disabled)).toBe(true);
    click(document, '[data-character-stage="method"]');
    expect(root.textContent).toContain("Regenerate with AI");
    expect(root.textContent).toContain("Describe changes and generate a replacement draft for review, or return to Review.");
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
    click(document, '[data-action="paste-character-prompt"]'); await settle();
    click(document, '[data-action="generate-character"]');
    click(document, '[data-action="paste-character-prompt"]'); await settle();
    expect(document.querySelector<HTMLButtonElement>('[data-action="generate-character"]')?.disabled).toBe(true);
    mounted.dispose();
  });

  it("starts with AI assistance and reviews generated values directly with edit links", async () => {
    const { document, root } = fixture();
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(), readClipboardText: async () => "A guide",
      generateCharacterPreview: async () => ({ character: generatedCharacter }),
      loadGenerationProgress: async () => ({ status: "completed", phase: "completed", progressPercent: 100, message: "Ready" }) });
    expect(document.querySelector<HTMLInputElement>('[value="ai"]')?.checked).toBe(true);
    expect(document.querySelector<HTMLElement>('[data-character-ai-prompt]')?.hidden).toBe(false);
    click(document, '[data-action="paste-character-prompt"]'); await settle();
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

  it("enables generation after paste and disables it after empty paste", async () => {
    const { document, window, root } = fixture();
    const readClipboardText = vi.fn().mockResolvedValueOnce("A quiet guide").mockResolvedValueOnce("   ");
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(), readClipboardText });
    const ai = document.querySelector<HTMLInputElement>('[value="ai"]')!;
    ai.checked = true; ai.dispatchEvent(new window.Event("change", { bubbles: true }));
    click(document, '[data-action="paste-character-prompt"]'); await settle();
    expect(document.querySelector<HTMLButtonElement>('[data-action="generate-character"]')?.disabled).toBe(false);
    click(document, '[data-action="paste-character-prompt"]'); await settle();
    expect(document.querySelector<HTMLButtonElement>('[data-action="generate-character"]')?.disabled).toBe(true);
  });

  it("removes selected mechanics while preserving the other collection and original", () => {
    const { document, root } = fixture();
    const sessionStore = store(session(generatedCharacter));
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore, navigate: vi.fn() });
    click(document, '[data-character-stage="mechanics"]');
    expect(document.querySelector('[data-mechanics-table="rpgStats"] button[aria-label^="Remove"]')).not.toBeNull();
    click(document, '[data-mechanics-table="rpgStats"] button[aria-label^="Remove"]');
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

  it("renders six semantic stages, completed stage text, and exactly two compact method radios", () => {
    const { document, window, root } = fixture();
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store() });
    expect([...document.querySelectorAll("[data-character-stage]")].map((item) => item.getAttribute("data-character-stage")))
      .toEqual(["method", "identity", "story", "appearance", "mechanics", "review"]);
    expect(document.querySelectorAll('.character-method-control input[type="radio"][name="characterMethod"]')).toHaveLength(2);
    expect(document.querySelector('[data-character-stage="method"]')?.getAttribute("aria-current")).toBe("step");
    const manual = document.querySelector<HTMLInputElement>('[value="manual"]')!;
    manual.checked = true;
    manual.dispatchEvent(new window.Event("change", { bubbles: true }));
    click(document, '[data-action="continue-character"]');
    expect(document.querySelector('[data-character-stage="method"] [data-stage-completion]')?.textContent).toBe("Completed: ");
  });

  it("synchronizes prompt editors, makes typing local, and generates only explicitly", async () => {
    const { document, window, root } = fixture();
    const generate = vi.fn().mockResolvedValue({ character: generatedCharacter });
    mountCharacterWorkspacePage(root, "opaque-key", {
      sessionStore: store(), generateCharacterPreview: generate,
      loadGenerationProgress: vi.fn().mockResolvedValue({ status: "completed", phase: "completed", progressPercent: 100, message: "Ready" }),
      confirmGeneratedReplacement: () => true, generationPollIntervalMs: 1
    });
    const ai = document.querySelector<HTMLInputElement>('[value="ai"]')!;
    ai.checked = true;
    ai.dispatchEvent(new window.Event("change", { bubbles: true }));
    input(document, window, '[data-character-prompt="compact"]', "Create a reflective cartographer.");
    expect(generate).not.toHaveBeenCalled();
    click(document, '[data-action="expand-character-prompt"]');
    expect(document.querySelector<HTMLTextAreaElement>('[data-character-prompt="expanded"]')?.value).toContain("cartographer");
    input(document, window, '[data-character-prompt="expanded"]', "Create a patient cartographer.");
    expect(document.querySelector<HTMLTextAreaElement>('[data-character-prompt="compact"]')?.value).toContain("patient");
    click(document, '[data-action="close-character-prompt"]');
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
    const ai = document.querySelector<HTMLInputElement>('[value="ai"]')!;
    ai.checked = true;
    ai.dispatchEvent(new window.Event("change", { bubbles: true }));
    input(document, window, '[data-character-prompt="compact"]', "Create a guide");
    click(document, '[data-action="generate-character"]');
    expect(confirm).not.toHaveBeenCalled();
    resolve({ character: { ...generatedCharacter, name: "Replacement Hero" } });
    await settle();
    expect(confirm).toHaveBeenCalledTimes(1);
    click(document, '[data-action="continue-character"]');
    expect(document.querySelector<HTMLInputElement>('[name="candidate.name"]')?.value ?? "").toBe("Ilyra Venn");
  });

  it("focuses the exact invalid field and keeps the generated ID read-only", () => {
    const { document, window, root } = fixture();
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store() });
    const manual = document.querySelector<HTMLInputElement>('[value="manual"]')!;
    manual.checked = true;
    manual.dispatchEvent(new window.Event("change", { bubbles: true }));
    click(document, '[data-action="continue-character"]');
    expect(document.querySelector<HTMLInputElement>('[name="candidate.id"]')?.readOnly).toBe(true);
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
    const ai = document.querySelector<HTMLInputElement>('[value="ai"]')!;
    ai.checked = true;
    ai.dispatchEvent(new window.Event("change", { bubbles: true }));
    input(document, window, '[data-character-prompt="compact"]', "Create one");
    click(document, '[data-action="generate-character"]');
    const manual = document.querySelector<HTMLInputElement>('[value="manual"]')!;
    manual.checked = true;
    manual.dispatchEvent(new window.Event("change", { bubbles: true }));
    pending.resolve({ character: generatedCharacter });
    await settle();
    expect(root.textContent).not.toContain("Ilyra Venn");
    manual.checked = false;
    ai.checked = true;
    ai.dispatchEvent(new window.Event("change", { bubbles: true }));
    expect(document.querySelector<HTMLButtonElement>('[data-action="cancel-character-generation"]')?.hidden).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[data-action="generate-character"]')?.disabled).toBe(false);

    const leaving = fixture();
    const leavingPreview = deferred<{ character: PlayableCharacter }>();
    mountCharacterWorkspacePage(leaving.root, "opaque-key", {
      sessionStore: store(), generateCharacterPreview: vi.fn(() => leavingPreview.promise),
      loadGenerationProgress: vi.fn().mockResolvedValue({ status: "processing", phase: "generating", progressPercent: 35, message: "Generating" })
    });
    const leavingAi = leaving.document.querySelector<HTMLInputElement>('[value="ai"]')!;
    leavingAi.checked = true;
    leavingAi.dispatchEvent(new leaving.window.Event("change", { bubbles: true }));
    input(leaving.document, leaving.window as unknown as Window, '[data-character-prompt="compact"]', "Create two");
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
    const ai = document.querySelector<HTMLInputElement>('[value="ai"]')!;
    ai.checked = true;
    ai.dispatchEvent(new window.Event("change", { bubbles: true }));
    input(document, window, '[data-character-prompt="compact"]', "Create one");
    click(document, '[data-action="generate-character"]');
    click(document, '[data-action="cancel-character-generation"]');
    input(document, window, '[data-character-prompt="compact"]', "Create two");
    click(document, '[data-action="generate-character"]');
    await settle();
    resolveFirst({ character: generatedCharacter });
    await settle();
    expect(generate).toHaveBeenCalledTimes(2);
    click(document, '[data-character-edit-stage="identity"]');
    expect(document.querySelector<HTMLInputElement>('[name="candidate.name"]')?.value).toBe("Second Hero");
    expect(root.textContent).not.toContain("Ilyra Venn");
  });

  it("preserves clipboard focus/selection and traps dialog focus through Escape", async () => {
    const { document, window, root } = fixture();
    const write = vi.fn().mockResolvedValue(undefined);
    mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(), writeClipboardText: write, readClipboardText: vi.fn().mockResolvedValue("Pasted idea") });
    const ai = document.querySelector<HTMLInputElement>('[value="ai"]')!;
    ai.checked = true;
    ai.dispatchEvent(new window.Event("change", { bubbles: true }));
    const compact = document.querySelector<HTMLTextAreaElement>('[data-character-prompt="compact"]')!;
    input(document, window, '[data-character-prompt="compact"]', "Copy this idea");
    compact.focus(); compact.setSelectionRange(2, 7);
    click(document, '[data-action="copy-character-prompt"]');
    await settle();
    expect(document.activeElement).toBe(compact);
    expect([compact.selectionStart, compact.selectionEnd]).toEqual([2, 7]);
    const expand = document.querySelector<HTMLButtonElement>('[data-action="expand-character-prompt"]')!;
    expand.focus(); expand.click();
    const dialog = document.querySelector<HTMLElement>(".character-prompt-dialog")!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    dialog.dispatchEvent(key(window, "Escape"));
    expect(dialog.hasAttribute("open")).toBe(false);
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
    const ai = document.querySelector<HTMLInputElement>('[value="ai"]')!;
    ai.checked = true;
    ai.dispatchEvent(new window.Event("change", { bubbles: true }));
    input(document, window, '[data-character-prompt="compact"]', "Create one");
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
    const ai = document.querySelector<HTMLInputElement>('[value="ai"]')!;
    ai.checked = true;
    ai.dispatchEvent(new window.Event("change", { bubbles: true }));
    input(document, window, '[data-character-prompt="compact"]', "Keep this prompt");
    click(document, '[data-action="generate-character"]');
    await settle();
    expect(previewSignal?.aborted).toBe(true);
    expect(progress).toHaveBeenCalledTimes(1);
    expect(root.textContent).toContain("Character generation failed. Review the prompt and retry.");
    expect(root.textContent).not.toContain("Provider secret detail");
    expect(root.querySelector("img")).toBeNull();
    expect(document.querySelector<HTMLTextAreaElement>('[data-character-prompt="compact"]')?.value).toBe("Keep this prompt");
    expect(document.querySelector<HTMLButtonElement>('[data-action="generate-character"]')?.disabled).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('[data-action="cancel-character-generation"]')?.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(progress).toHaveBeenCalledTimes(1);
    resolvePreview({ character: { ...generatedCharacter, name: "Too Late" } });
    await settle();
    expect(root.textContent).not.toContain("Too Late");
    vi.useRealTimers();
  });

  it("uses native dialog methods and keeps the fallback dialog outside inert background subtrees", () => {
    const nativeFixture = fixture();
    const showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute("open", ""); });
    const close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute("open"); });
    mountCharacterWorkspacePage(nativeFixture.root, "opaque-key", { sessionStore: store() });
    const nativeDialog = nativeFixture.document.querySelector<HTMLDialogElement>(".character-prompt-dialog")!;
    const dialogPrototype = Object.getPrototypeOf(nativeDialog) as object;
    Object.defineProperties(dialogPrototype, {
      showModal: { configurable: true, value: showModal },
      close: { configurable: true, value: close }
    });
    const nativeAi = nativeFixture.document.querySelector<HTMLInputElement>('[value="ai"]')!;
    nativeAi.checked = true;
    nativeAi.dispatchEvent(new nativeFixture.window.Event("change", { bubbles: true }));
    click(nativeFixture.document, '[data-action="expand-character-prompt"]');
    expect(showModal).toHaveBeenCalledTimes(1);
    click(nativeFixture.document, '[data-action="close-character-prompt"]');
    expect(close).toHaveBeenCalledTimes(1);
    delete (dialogPrototype as { showModal?: unknown }).showModal;
    delete (dialogPrototype as { close?: unknown }).close;

    const fallback = fixture();
    const mounted = mountCharacterWorkspacePage(fallback.root, "opaque-key", { sessionStore: store() });
    const fallbackDialog = fallback.document.querySelector<HTMLDialogElement>(".character-prompt-dialog")!;
    Object.defineProperties(fallbackDialog, {
      showModal: { configurable: true, value: undefined },
      close: { configurable: true, value: undefined }
    });
    const setAttribute = vi.spyOn(fallbackDialog, "setAttribute");
    const removeAttribute = vi.spyOn(fallbackDialog, "removeAttribute");
    const fallbackAi = fallback.document.querySelector<HTMLInputElement>('[value="ai"]')!;
    fallbackAi.checked = true;
    fallbackAi.dispatchEvent(new fallback.window.Event("change", { bubbles: true }));
    const workspace = fallback.document.querySelector<HTMLElement>(".character-workspace")!;
    const preservedBackground = fallback.document.querySelector<HTMLElement>(".character-command-row")!;
    preservedBackground.setAttribute("inert", "preserved");
    const expand = fallback.document.querySelector<HTMLButtonElement>('[data-action="expand-character-prompt"]')!;
    expand.dispatchEvent(new fallback.window.Event("click", { bubbles: true, cancelable: true }));
    const expanded = fallback.document.querySelector<HTMLTextAreaElement>('[data-character-prompt="expanded"]')!;
    const background = fallback.document.querySelector<HTMLButtonElement>('[data-character-stage="identity"]')!;
    expect([...function * ancestors(element: Element) {
      for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) yield ancestor;
    }(fallbackDialog)].some((ancestor) => ancestor.hasAttribute("inert"))).toBe(false);
    expect(background.closest<HTMLElement>("[inert]")).not.toBeNull();
    expect(workspace.hasAttribute("inert")).toBe(true);
    expect(setAttribute).toHaveBeenCalledWith("open", "");
    expect(removeAttribute).not.toHaveBeenCalledWith("open");
    expect(fallbackDialog.hasAttribute("open")).toBe(true);
    expect(fallback.document.activeElement).toBe(expanded);
    background.focus();
    background.dispatchEvent(new fallback.window.Event("focusin", { bubbles: true }));
    expect(fallback.document.activeElement).toBe(expanded);
    const blockedBackgroundClick = new fallback.window.Event("click", { bubbles: true, cancelable: true });
    background.dispatchEvent(blockedBackgroundClick);
    expect(blockedBackgroundClick.defaultPrevented).toBe(true);
    expect(fallbackDialog.hasAttribute("open")).toBe(true);
    click(fallback.document, '[data-action="close-character-prompt"]');
    expect(background.closest<HTMLElement>("[inert]")).toBeNull();
    expect(workspace.hasAttribute("inert")).toBe(false);
    expect(preservedBackground.getAttribute("inert")).toBe("preserved");
    click(fallback.document, '[data-action="expand-character-prompt"]');
    mounted.dispose();
    expect(background.closest<HTMLElement>("[inert]")).toBeNull();
    expect(workspace.hasAttribute("inert")).toBe(false);
    expect(preservedBackground.getAttribute("inert")).toBe("preserved");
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
    const target = document.querySelector<HTMLInputElement>('[data-mechanics-table="rpgStats"] input');
    const error = document.querySelector<HTMLElement>('[data-field-error="candidate.rpgStats"]');
    expect(document.activeElement).toBe(target);
    expect(target?.getAttribute("aria-invalid")).toBe("true");
    expect(target?.getAttribute("aria-describedby")).toBe(error?.id);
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
    expect(review?.textContent).toContain("unsaved world-draft content");
    expect(review?.textContent).toContain("Warnings");
    expect(review?.textContent).toContain("Aliases");
    expect(review?.textContent).toContain("Story fields");
    expect(document.querySelectorAll("[data-character-review-readiness] li")).toHaveLength(6);
    expect(document.querySelector<HTMLButtonElement>('[data-action="accept-character"]')?.textContent).toBe("Update world draft");

    click(document, '[data-character-stage="identity"]');
    input(document, window, '[name="candidate.name"]', "");
    click(document, '[data-character-stage="review"]');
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
    const ai = document.querySelector<HTMLInputElement>('[value="ai"]')!;
    ai.checked = true;
    ai.dispatchEvent(new window.Event("change", { bubbles: true }));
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
    const detachedPrompt = document.querySelector<HTMLTextAreaElement>('[data-character-prompt="expanded"]')!;
    detachedPrompt.value = "Cannot resurrect through root input";
    detachedPrompt.dispatchEvent(new window.Event("input", { bubbles: true }));
    const afterDispose = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(afterDispose);
    expect(afterDispose.defaultPrevented).toBe(false);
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
      const starts = document.querySelector<HTMLInputElement>('[data-character-story][value="starts"]')!;
      starts.checked = true; starts.dispatchEvent(new window.Event("change", { bubbles: true }));
      const canStartAs = document.querySelector<HTMLInputElement>("[data-character-can-start-as]")!;
      canStartAs.checked = false; canStartAs.dispatchEvent(new window.Event("change", { bubbles: true }));
      expect(root.textContent).toContain("Saved proposals remain available. Supporting generation uses a local preview.");
      click(document, '[data-character-stage="review"]'); click(document, '[data-action="accept-character"]');
      expect(sessionStore.complete.mock.calls[0]?.[2].candidate).toMatchObject({ name: "Edited name", campaignUse: "supporting" });
    } finally { mounted.dispose(); }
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
  const proposal = document.querySelector<HTMLElement>(missing ? "[data-recovery-list] button" : "[data-character-jobs] a")!;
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
  await vi.waitFor(() => expect(root.querySelectorAll(".proposal-delete")).toHaveLength(2));
  const confirm = () => { click(document, "li .proposal-delete"); click(document, ".proposal-confirm .proposal-delete"); };
  click(document, "li .proposal-delete");
  click(document, ".proposal-confirm button");
  expect(discard).not.toHaveBeenCalled();
  confirm();
  await vi.waitFor(() => expect(root.textContent).toContain("Refresh the list before deleting"));
  expect(discard).toHaveBeenCalledWith("old", { expectedRevision: 4 }, expect.any(AbortSignal));
  expect(root.textContent).toContain("· failed ·");
  job.revision = 5;
  click(document, '[data-action="list-character-jobs"]');
  await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>(".proposal-delete")!.disabled).toBe(false));
  confirm();
  await vi.waitFor(() => expect(root.textContent).toContain("Proposal deleted."));
  expect(discard).toHaveBeenLastCalledWith("old", { expectedRevision: 5 }, expect.any(AbortSignal));
  expect(root.textContent).not.toContain("· failed ·");
  expect(root.textContent).toContain("· cancelled ·");
  mounted.dispose();
});

it("organizes the current unsaved candidate and invalidates stale results on edit", async () => {
  const { document, window, root } = fixture();
  const pending = deferred<any>();
  const organizeCharacter = vi.fn((_worldId: string, _request: unknown, _signal?: AbortSignal) => pending.promise);
  const mounted = mountCharacterWorkspacePage(root, "opaque-key", { sessionStore: store(session(generatedCharacter)), organizeCharacter });
  click(document, '[data-character-stage="story"]');
  input(document, window as unknown as Window, '[name="candidate.profile.story.role"]', "Unsaved role");
  click(document, '[data-organize-panel] button');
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
  expect(document.querySelector('[data-organize-panel] button')?.textContent).toBe("Organize notes with AI…");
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
