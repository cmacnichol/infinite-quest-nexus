import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { playableCharacterSchema, type PlayableCharacter } from "@infinite-quest/contracts";
import { createEditorDraft } from "../../packages/client-core/src/characters/editor-model.js";
import { renderCharacterEditor } from "../../apps/web/src/character-editor/renderer.js";
import { createWorldFormSession } from "../../apps/web/src/character-editor/world-form-session.js";
import { duplicateNameMessage, mountWorldCharacterEditor, type WorldPlacementFields } from "../../apps/web/src/character-editor/world-character-editor.js";

const html = readFileSync("apps/web/public/index.html", "utf8");
const script = readFileSync("apps/web/src/nexus.js", "utf8").replace(/\r\n/gu, "\n");

function nexusFunction(name: string): string {
  const start = script.search(new RegExp(`\\n(?:async )?function ${name}\\(`, "u"));
  if (start < 0) throw new Error(`Missing ${name}`);
  const next = /\n(?:async )?function /u.exec(script.slice(start + 1));
  return script.slice(start + 1, start + 1 + next!.index);
}

const mira = (fields: Record<string, unknown> = {}) => playableCharacterSchema.parse({
  id: "mira", name: "Mira", profile: { story: { role: "Guide" } },
  rpgStats: [{ id: "s", skill: "Resolve", score: 12, extension: [1] }], defaultTriggers: [{ id: "t", label: "Oil", initialValue: "3", extension: true }], ...fields
});

/** Mount the world editor on the real Nexus page markup with the shared form rendered into #characterDialog. */
function setup(character: PlayableCharacter, options: { roster?: PlayableCharacter[]; detailed?: boolean; refineAvailable?: boolean } = {}) {
  const { document, Event, window } = parseHTML(html);
  // The shared presentations check element types through the globals, as in the browser.
  Object.assign(globalThis, { Node: window.Node, HTMLElement: window.HTMLElement, HTMLDetailsElement: window.HTMLDetailsElement });
  // linkedom's select has no value setter; select the matching option as the browser does.
  const selectPrototype = window.HTMLSelectElement.prototype as unknown as HTMLSelectElement;
  const getter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(selectPrototype), "value")?.get ?? Object.getOwnPropertyDescriptor(selectPrototype, "value")?.get;
  Object.defineProperty(selectPrototype, "value", { configurable: true, get() { return getter?.call(this); }, set(this: HTMLSelectElement, next: string) {
    for (const option of [...this.querySelectorAll("option")]) option.toggleAttribute("selected", option.value === next);
  } });
  const characterDialog = document.getElementById("characterDialog") as unknown as HTMLElement;
  const worldEditor = document.getElementById("worldCharacterEditor") as unknown as HTMLElement;
  renderCharacterEditor(characterDialog, null, {});
  const form = document.getElementById("characterForm") as unknown as HTMLFormElement;
  const byId = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as unknown as T;
  let draft = createEditorDraft("world-draft", character);
  byId("characterName").value = character.name;
  const session = createWorldFormSession(character);
  let editor: ReturnType<typeof mountWorldCharacterEditor>;
  const bindings = {
    worldCharacterSession: session, characterEditorDraft: draft, profileFromForm: () => {}, characterRowOriginals: new Map(), opaqueCharacterId: () => "row",
    elements: { characterName: byId("characterName"), characterGuidance: byId("characterGuidance"), characterStats: byId("characterStats"), characterTrackers: byId("characterTrackers") },
    get worldCharacterEditor() { return editor; }
  };
  const capture = Function("bindings", `with (bindings) { ${nexusFunction("captureWorldCharacterForm")}; return captureWorldCharacterForm; }`)(bindings) as () => void;
  const placements: WorldPlacementFields[] = [];
  const onSave = vi.fn(async () => true);
  editor = mountWorldCharacterEditor(worldEditor, session, {
    form, characters: options.roster ?? [character], characterId: character.id, detailed: options.detailed ?? true,
    state: () => ({ destination: "World draft: Test", status: "", dirty: false, busy: false, readOnly: false, values: draft.values, errorPaths: [], mechanicsRecovery: false }),
    flush: () => {}, onInput: () => {},
    // Nexus captures the form into the session through its real captureWorldCharacterForm on every placement edit.
    onPlacementChange: (fields) => {
      placements.push(fields);
      // The harness renders no mechanics rows, so the real capture would empty them; keep the session's rows.
      const { statRows, trackerRows } = session.read();
      capture();
      session.capture({ ...session.read(), statRows, trackerRows });
    },
    onSave, onCancel: async () => true,
    refine: { available: options.refineAvailable ?? true, unavailableText: "Unavailable", current: () => character, generate: async () => character, apply: () => {} }
  });
  // linkedom does not toggle inputs on click; do what the browser does, then fire its events.
  const click = (id: string) => {
    const control = byId(id);
    if (control.type === "radio") { for (const radio of document.querySelectorAll(`input[name="${control.name}"]`)) (radio as unknown as HTMLInputElement).checked = false; control.checked = true; }
    else control.checked = !control.checked;
    control.dispatchEvent(new Event("input", { bubbles: true })); control.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const rail = () => [...worldEditor.querySelectorAll(".character-workspace-rail button")].map((button) => button.textContent!.split(" · ")[0]);
  const notes = () => [...byId("worldCharacterPlacementNotes").querySelectorAll("p")].map((line) => line.textContent);
  const setDraft = (next: PlayableCharacter) => { draft = createEditorDraft("world-draft", next); };
  return { document, characterDialog, worldEditor, form, byId, session, editor, placements, click, rail, notes, setDraft, onSave };
}

describe("Nexus world character editor", () => {
  it("edits a world character in #worldCharacterEditor, never #characterDialog", () => {
    const { characterDialog, worldEditor, form, editor, byId } = setup(mira());
    expect(form.parentElement).toBe(worldEditor);
    expect(characterDialog.querySelector("#characterForm, #characterName")).toBeNull();
    expect(worldEditor.querySelector(".character-workspace #worldCharacterCanStartAs")).not.toBeNull();
    expect(byId("characterCampaignUse").closest(".character-presentation-storage")).not.toBeNull();
    const ids = [...worldEditor.ownerDocument.querySelectorAll("[id]")].map((element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);
    editor.destroy();
    expect(form.parentElement).toBe(characterDialog);
    expect(worldEditor.children).toHaveLength(0);
    expect(characterDialog.querySelector("#worldCharacterCanStartAs")).toBeNull();
    // Nexus: the world entry point opens only the world element; the shared dialog's world branches are gone.
    const open = nexusFunction("openWorldCharacterEditor");
    expect(open).toContain("mountWorldCharacterEditor(dialog, worldCharacterSession");
    expect(open).toContain("const dialog = elements.worldCharacterEditor;");
    expect(open).not.toMatch(/elements\.characterDialog\b/u);
    expect(script).not.toContain("characterModalScope");
    expect(script).not.toContain("function openCharacterDialog(");
    for (const name of ["saveCharacterFromModal", "deleteCharacterFromModal", "generateCharacterFromPrompt"]) {
      expect(nexusFunction(name)).toContain("elements.worldCharacterEditor");
    }
    expect(nexusFunction("deleteCharacterFromModal")).not.toMatch(/elements\.characterDialog\b/u);
    expect(nexusFunction("generateCharacterFromPrompt")).not.toMatch(/elements\.characterDialog\b/u);
  });

  it("orders sections Identity, Appearance, Story, Mechanics, Notes and hides Mechanics for a story-only character", () => {
    const both = setup(mira({ campaignUse: "both" }));
    expect(both.rail()).toEqual(["Identity", "Appearance", "Story", "Mechanics", "Notes"]);
    const section = (id: string) => both.worldEditor.querySelector(`[data-world-editor-section="${id}"]`)!;
    expect(section("identity").querySelector("#characterName")).not.toBeNull();
    expect(section("identity").querySelector("#characterRole")).not.toBeNull();
    expect(section("appearance").querySelector("#characterHair")).not.toBeNull();
    expect(section("story").querySelector("#characterPersonality")).not.toBeNull();
    expect(section("story").querySelector("#characterBackground")).not.toBeNull();
    expect(section("mechanics").querySelector("#characterStats")).not.toBeNull();
    expect(section("notes").querySelector("#characterUnclassifiedNotes")).not.toBeNull();
    expect(section("notes").querySelector("#organizeCharacterProfile")).not.toBeNull();
    expect(both.worldEditor.textContent).not.toMatch(/main character/iu);
    const story = setup(mira({ campaignUse: "supporting", startingCastDefault: true }));
    expect(story.rail()).toEqual(["Identity", "Appearance", "Story", "Notes"]);
  });

  it("shows the placement notes when moving a character between lists", () => {
    const { byId, click, notes, placements, editor } = setup(mira({ campaignUse: "both", startingCastDefault: true }));
    expect(byId("worldCharacterCanStartAs").checked).toBe(true);
    expect(byId("worldCharacterStoryStarts").checked).toBe(true);
    expect(notes()).toEqual([]);
    click("worldCharacterStoryAvailable");
    expect(notes()).toEqual(["Offered, unticked, in a new campaign's starting cast."]);
    expect(placements.at(-1)).toMatchObject({ campaignUse: "both", startingCastDefault: false });
    click("worldCharacterCanStartAs");
    expect(notes()).toEqual(["No longer offered as a Starting Character. Its mechanics are kept but hidden.", "Offered, unticked, in a new campaign's starting cast."]);
    expect(editor.fields()).toMatchObject({ campaignUse: "supporting", startingCastDefault: false });
    // A character must stay in at least one list: Not in the story is not offered without Can start as.
    expect(byId("worldCharacterStoryNone").disabled).toBe(true);
    click("worldCharacterCanStartAs");
    click("worldCharacterStoryNone");
    expect(byId("worldCharacterCanStartAs").disabled).toBe(true);
    expect(editor.fields()).toMatchObject({ campaignUse: "playable", startingCastDefault: true });
    expect(byId("worldCharacterAlwaysInContext").closest("label")!.hidden).toBe(true);
    expect(notes()).toEqual(["No longer offered in the starting cast."]);
  });

  it("keeps hidden mechanics unchanged across a move out of and back into Can start as", () => {
    const original = mira();
    const { click, rail, session, byId } = setup(original);
    expect(rail()).toContain("Mechanics");
    click("worldCharacterStoryStarts");
    click("worldCharacterCanStartAs");
    expect(rail()).not.toContain("Mechanics");
    const story = session.projectForCommit();
    expect(story.campaignUse).toBe("supporting");
    expect(story.rpgStats).toEqual(original.rpgStats);
    expect(story.defaultTriggers).toEqual(original.defaultTriggers);
    click("worldCharacterCanStartAs");
    click("worldCharacterStoryNone");
    expect(rail()).toContain("Mechanics");
    const back = session.projectForCommit();
    expect(back.campaignUse).toBe("playable");
    expect(back.rpgStats).toEqual(original.rpgStats);
    expect(back.defaultTriggers).toEqual(original.defaultTriggers);
    // Nexus keeps the invalid-mechanics recovery: a mechanics error reveals hidden mechanics.
    expect(nexusFunction("updateCharacterUseControls")).toContain('elements.characterMechanics.classList.toggle("hidden", supporting && !worldCharacterMechanicsRecovery);');
    expect(nexusFunction("saveCharacterFromModal")).toContain("worldCharacterMechanicsRecovery = true;");
    expect(nexusFunction("characterMechanicsFromForm")).toContain('characterUseFromForm().campaignUse === "supporting"');
  });

  it("shows the defaulted checkbox in Identity and sends the key only after the author changes it", () => {
    const { worldEditor, byId, click, editor, session } = setup(mira({ campaignUse: "supporting" }));
    const box = byId("worldCharacterPointOfViewEligible");
    expect(worldEditor.querySelector("[data-world-editor-section='identity'] #worldCharacterPointOfViewEligible")).not.toBeNull();
    expect(box.closest("label")!.textContent!.trim()).toBe("Available as point of view");
    expect(box.checked).toBe(false);
    expect(editor.fields()).not.toHaveProperty("pointOfViewEligible");
    click("worldCharacterPointOfViewEligible");
    expect(editor.fields().pointOfViewEligible).toBe(true);
    expect(session.projectForCommit().pointOfViewEligible).toBe(true);
    // Toggling back to the shown value stops sending the key.
    click("worldCharacterPointOfViewEligible");
    expect(editor.fields()).not.toHaveProperty("pointOfViewEligible");
    expect(session.projectForCommit()).not.toHaveProperty("pointOfViewEligible");
    editor.destroy();
  });

  it("shows a stored value, follows the placement default until touched, and saves an untouched character unchanged", () => {
    const stored = mira({ campaignUse: "playable", pointOfViewEligible: false });
    const first = setup(stored);
    expect(first.byId("worldCharacterPointOfViewEligible").checked).toBe(false);
    expect(first.editor.fields().pointOfViewEligible).toBe(false);
    expect(JSON.stringify(first.session.projectForCommit())).toBe(JSON.stringify(stored));
    first.editor.destroy();
    const plain = mira();
    const second = setup(plain);
    expect(second.byId("worldCharacterPointOfViewEligible").checked).toBe(true);
    expect(JSON.stringify(second.session.projectForCommit())).toBe(JSON.stringify(plain));
    second.click("worldCharacterStoryAvailable");
    second.click("worldCharacterCanStartAs");
    expect(second.byId("worldCharacterPointOfViewEligible").checked).toBe(false);
    expect(second.editor.fields()).not.toHaveProperty("pointOfViewEligible");
    second.editor.destroy();
  });

  it("settles untick, retick then move the same way as web-next: the box follows the new default and no key is written", () => {
    const { byId, click, editor, session } = setup(mira());
    click("worldCharacterPointOfViewEligible"); click("worldCharacterPointOfViewEligible");
    click("worldCharacterStoryAvailable"); click("worldCharacterCanStartAs");
    expect(byId("worldCharacterPointOfViewEligible").checked).toBe(false);
    expect(editor.fields()).not.toHaveProperty("pointOfViewEligible");
    expect(session.projectForCommit()).not.toHaveProperty("pointOfViewEligible");
    editor.destroy();
  });

  it("keeps an explicit untick across playable → supporting → playable", () => {
    const { byId, click, editor, session } = setup(mira());
    click("worldCharacterPointOfViewEligible");
    click("worldCharacterStoryAvailable"); click("worldCharacterCanStartAs");
    expect(byId("worldCharacterPointOfViewEligible").checked).toBe(false);
    expect(editor.fields().pointOfViewEligible).toBe(false);
    click("worldCharacterCanStartAs");
    expect(session.projectForCommit().campaignUse).not.toBe("supporting");
    expect(byId("worldCharacterPointOfViewEligible").checked).toBe(false);
    expect(editor.fields().pointOfViewEligible).toBe(false);
    expect(session.projectForCommit().pointOfViewEligible).toBe(false);
    editor.destroy();
  });

  it("refuses a duplicate name ignoring case and surrounding spaces", () => {
    const other = mira({ id: "other", name: "Bram Holt" });
    const { editor } = setup(mira(), { roster: [mira(), other] });
    expect(editor.duplicateOf("  bram HOLT ")).toBe(other);
    expect(editor.duplicateOf("Mira")).toBeNull();
    expect(editor.duplicateOf("Bram")).toBeNull();
    expect(duplicateNameMessage(other)).toBe("Another character is already called Bram Holt");
    const save = nexusFunction("saveCharacterFromModal");
    expect(save).toContain("const duplicate = worldCharacterEditor.duplicateOf(character.name);");
    expect(save).toContain("new Error(duplicateNameMessage(duplicate))");
    expect(save.indexOf("duplicateOf")).toBeLessThan(save.indexOf("updateWorldAuthorCharacters(roster)"));
    // The alias clash stays the non-blocking warning.
    expect(nexusFunction("updateWorldCharacterDuplicateWarning")).toContain("Matching by name may be less reliable.");
  });

  it("refuses Save for a duplicate name, marks the name and reveals Identity, and leaves the roster alone", async () => {
    const other = mira({ id: "other", name: "Bram Holt" });
    const { editor, byId, worldEditor, form } = setup(mira(), { roster: [mira(), other] });
    // linkedom has no layout; the workspace scrolls the revealed control into view.
    (form.ownerDocument.defaultView!.HTMLElement.prototype as unknown as { scrollIntoView(): void }).scrollIntoView = () => {};
    editor.reveal("story");
    const section = (id: string) => worldEditor.querySelector(`[data-world-editor-section="${id}"]`) as HTMLElement;
    expect(section("identity").hidden).toBe(true);
    byId("characterName").value = "  bram HOLT ";
    const updateWorldAuthorCharacters = vi.fn();
    const close = vi.fn();
    const statuses: Array<[string, string]> = [];
    const bindings = {
      elements: { worldCharacterEditor: { open: true, close }, characterDialog: { open: false }, characterName: byId("characterName") },
      worldCharacterEditor: editor, worldCharacterSession: null, worldAuthorBusy: false, characterModalBusy: false,
      characterFromForm: () => ({ name: byId("characterName").value }), duplicateNameMessage, worldEditorSectionForPath: editor.sectionForPath,
      HTMLElement: form.ownerDocument.defaultView!.HTMLElement, worldCharacterInvalidControl: null, worldCharacterMechanicsRecovery: false,
      captureWorldCharacterForm: () => {}, updateCharacterUseControls: () => {},
      setCharacterStatus: (message: string, type: string) => statuses.push([message, type]),
      worldAuthorWorkingContent: { playableCharacters: [mira(), other] }, playableCharactersFromContent: (content: { playableCharacters: unknown[] }) => content.playableCharacters,
      updateWorldAuthorCharacters, copyJsonValue: structuredClone, editingCharacterId: "mira", suggestionApply: null
    };
    const save = Function(...Object.keys(bindings), `${nexusFunction("saveCharacterFromModal")}; return saveCharacterFromModal;`)(...Object.values(bindings));
    await save({ preventDefault() {} });
    expect(statuses).toEqual([["Another character is already called Bram Holt", "error"]]);
    expect(byId("characterName").getAttribute("aria-invalid")).toBe("true");
    expect(section("identity").hidden).toBe(false);
    expect(updateWorldAuthorCharacters).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it("returns the form to #characterDialog when the mount fails part-way", () => {
    for (const failure of ["read", "state"] as const) {
      const { document } = parseHTML(html);
      Object.assign(globalThis, { Node: document.defaultView!.Node, HTMLElement: document.defaultView!.HTMLElement, HTMLDetailsElement: document.defaultView!.HTMLDetailsElement });
      const characterDialog = document.getElementById("characterDialog") as unknown as HTMLElement;
      const worldEditor = document.getElementById("worldCharacterEditor") as unknown as HTMLElement;
      renderCharacterEditor(characterDialog, null, {});
      const form = document.getElementById("characterForm") as unknown as HTMLFormElement;
      const before = [...form.childNodes];
      const ids = [...form.querySelectorAll("[id]")].map((element) => element.id);
      const session = createWorldFormSession(mira());
      if (failure === "read") session.read = () => { throw new Error("read failed"); };
      expect(() => mountWorldCharacterEditor(worldEditor, session, {
        form, characters: [mira()], characterId: "mira", detailed: true,
        // state() first runs once the sections and presentation are built, so this fails late in the mount.
        state: () => { if (failure === "state") throw new Error("state failed"); return { destination: "", status: "", dirty: false, busy: false, readOnly: false, values: {}, errorPaths: [], mechanicsRecovery: false }; },
        flush: () => {}, onInput: () => {}, onPlacementChange: () => {}, onSave: async () => true, onCancel: async () => true,
        refine: { available: false, unavailableText: "", current: () => mira(), generate: async () => mira(), apply: () => {} }
      })).toThrow(`${failure} failed`);
      expect(form.parentElement).toBe(characterDialog);
      expect(worldEditor.childNodes).toHaveLength(0);
      expect([...form.childNodes]).toEqual(before);
      expect([...form.querySelectorAll("[id]")].map((element) => element.id)).toEqual(ids);
      expect(form.querySelector("#characterStatus")!.getAttribute("role")).toBe("status");
    }
  });

  it("opens From a concept with the generator focused, and a late close event leaves a reopened editor alone", () => {
    const { document } = parseHTML(html);
    const window = document.defaultView!;
    Object.assign(globalThis, { Node: window.Node, HTMLElement: window.HTMLElement, HTMLDetailsElement: window.HTMLDetailsElement });
    renderCharacterEditor(document.getElementById("characterDialog")!, null, {});
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element])) as Record<string, HTMLElement & { open: boolean; value: string }>;
    for (const id of ["worldCharacterEditor", "worldAuthorDialog", "characterGenerator"]) Object.defineProperty(elements[id], "open", { configurable: true, writable: true, value: id === "worldAuthorDialog" });
    const focused: string[] = [];
    for (const element of Object.values(elements)) element.focus = () => { focused.push(element.id); };
    const mounted: Array<{ destroy(): void }> = [];
    const destroyed: number[] = [];
    const bindings = {
      elements, worldAuthorBusy: false, worldAuthorWorkingContent: { playableCharacters: [mira()] },
      playableCharactersFromContent: (content: { playableCharacters: PlayableCharacter[] }) => content.playableCharacters,
      worldMessage: (message: string) => { throw new Error(message); }, setCampaignCharacterReviewLock: () => {}, opaqueCharacterId: () => `draft-${mounted.length}`,
      createWorldFormSession, populateCharacterForm: () => {}, editDialogSessions: new Map(), worldSelectionEpoch: 0,
      mountWorldCharacterEditor: (...args: Parameters<typeof mountWorldCharacterEditor>) => {
        const editor = mountWorldCharacterEditor(...args);
        const index = mounted.length;
        const tracked = { ...editor, destroy() { destroyed.push(index); editor.destroy(); } };
        mounted.push(tracked);
        return tracked;
      },
      modalFormSnapshot: () => ({}), captureWorldCharacterForm: () => {}, updateCharacterUseControls: () => {}, saveCharacterFromModal: async () => true,
      dismissEditDialog: async () => "dismissed", configuredDefaultTextProvider: () => ({}), playableCharacterSchema, characterFromForm: () => mira(),
      characterApi: {}, sectionRefineRequest: () => ({}), worldContentFromForm: () => ({}), updateWorldCharacterDuplicateWarning: () => {},
      setCharacterStatus: () => {}, setCharacterModalControls: () => {}, setCharacterProfileOrganizationProgress: () => {},
      openEditDialog: (dialog: { open: boolean }) => { dialog.open = true; }, updateCharacterGeneratorAvailability: () => true, performance
    };
    const start = script.indexOf('elements.worldCharacterEditor.addEventListener("close", () => {');
    const closeListener = script.slice(start, script.indexOf("\n});\n", start) + 4);
    const state = "let worldCharacterEditor = null, worldCharacterSession = null, suggestionApply = null, editingCharacterId = '', characterProfileOrganizationResult = null, worldCharacterMechanicsRecovery = false, worldCharacterInvalidControl = null, characterModalWorkingCharacter = null, characterEditorDraft = null, characterModalBusy = false, characterDialogClosedAt = 0;";
    const nexus = Function(...Object.keys(bindings), `${state}\n${nexusFunction("openWorldCharacterEditor")}\n${closeListener}\nreturn { open: openWorldCharacterEditor, editor: () => worldCharacterEditor };`)(...Object.values(bindings));

    nexus.open(null, { preset: { campaignUse: "supporting", startingCastDefault: false }, concept: true });
    expect(elements.characterGenerator!.open).toBe(true);
    expect(focused.at(-1)).toBe("characterGeneratorPrompt");
    expect(elements.worldCharacterEditor!.contains(elements.characterForm!)).toBe(true);

    // close() queues its event; the editor reopens before that event runs.
    elements.worldCharacterEditor!.open = false;
    nexus.open("mira");
    expect(destroyed).toEqual([0]);
    expect(focused.at(-1)).toBe("characterName");
    elements.worldCharacterEditor!.dispatchEvent(new window.Event("close"));
    expect(destroyed).toEqual([0]);
    expect(nexus.editor()).toBe(mounted[1]);
    expect(elements.worldCharacterEditor!.contains(elements.characterForm!)).toBe(true);

    elements.worldCharacterEditor!.open = false;
    elements.worldCharacterEditor!.dispatchEvent(new window.Event("close"));
    expect(destroyed).toEqual([0, 1]);
    expect(nexus.editor()).toBeNull();
    expect(elements.characterDialog!.contains(elements.characterForm!)).toBe(true);
  });

  it("warns on a name-only Can start as character, offers Refine with AI, and saves", () => {
    const thin = playableCharacterSchema.parse({ id: "solo", name: "Solo" });
    const { byId, session, worldEditor, click, setDraft } = setup(thin);
    const warning = byId("worldCharacterThinWarning");
    expect(warning.hidden).toBe(false);
    expect(warning.textContent).toContain("Only a name so far");
    warning.querySelector("button")!.click();
    const story = worldEditor.querySelector('[data-world-editor-section="story"]') as HTMLElement;
    expect(story.hidden).toBe(false);
    const panel = story.querySelector("[data-refine-panel=story] [data-refine-open]")!.nextElementSibling as HTMLElement;
    expect(panel.hidden).toBe(false);
    expect(session.projectForCommit()).toMatchObject({ name: "Solo", campaignUse: "playable" });
    // Only Can start as characters carry the warning, and story details clear it.
    click("worldCharacterStoryStarts"); click("worldCharacterCanStartAs");
    expect(warning.hidden).toBe(true);
    click("worldCharacterCanStartAs");
    expect(warning.hidden).toBe(false);
    setDraft({ ...thin, profile: { story: { role: "Guide" } } } as PlayableCharacter);
    byId("characterRole").dispatchEvent(new (worldEditor.ownerDocument.defaultView as unknown as { Event: typeof Event }).Event("input", { bubbles: true }));
    expect(warning.hidden).toBe(true);
  });

  it("opens campaign mode in #characterDialog unchanged", async () => {
    const { document } = parseHTML(html);
    renderCharacterEditor(document.getElementById("characterDialog")!, null, {});
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element])) as Record<string, HTMLElement & { focus(): void }>;
    elements.characterName!.focus = () => {};
    const opened: unknown[] = [];
    const bindings = {
      elements, document, HTMLElement: document.defaultView!.HTMLElement, selectedCampaign: { id: "campaign" },
      characterApi: { campaigns: { getCharacterProfile: async () => ({ name: "Mira", profile: {} }) }, generation: { syncStatus: async () => ({ pendingGeneration: null, generationRecovery: null }) } },
      campaignProfileEditorRecord: (profile: unknown) => profile, setCampaignCharacterReviewLock: () => {},
      createCampaignMainController: () => ({ setLocked: () => {} }),
      mountMainCharacterWorkspace: (form: HTMLElement) => { opened.push(form.parentElement); return { refresh() {}, dispose() {} }; }, campaignCharacterPresentation: null,
      campaignCharacterController: null, campaignCharacterLocked: false, campaignCharacterOpenEpoch: 0, campaignCharacterGenerationLocked: () => false,
      campaignCharacterProfileRevision: 0, editingCharacterId: "", characterProfileOrganizationResult: null,
      populateCharacterForm: () => {}, setCharacterStatus: () => {}, setCharacterModalControls: () => {},
      openEditDialog: (dialog: unknown) => opened.push(dialog),
      campaignMessage: (message: string) => { throw new Error(message); }
    };
    const source = nexusFunction("openCampaignCharacterDialog");
    const campaignOpener = (worldCharacterEditor: unknown) => {
      const scoped = { ...bindings, worldCharacterEditor };
      return Function(...Object.keys(scoped), `${source}; return openCampaignCharacterDialog;`)(...Object.values(scoped));
    };
    // A profile fetch that resolves while the world editor is mounted does not open the campaign dialog.
    await campaignOpener({})();
    expect(opened).toEqual([]);
    await campaignOpener(null)();
    expect(opened).toEqual([elements.characterDialog, elements.characterDialog]);
    expect(elements.characterUseLabel!.hidden).toBe(true);
    expect(elements.characterDialog!.querySelector(".eyebrow")!.textContent).toBe("Campaign");
    expect(document.querySelector("#worldCharacterCanStartAs")).toBeNull();
    // Saving in campaign mode still goes through the campaign controller only.
    expect(nexusFunction("saveCharacterFromModal")).toContain("if (!worldCharacterEditor) {\n    if (characterModalBusy || !elements.characterDialog.open) return false;\n    await campaignCharacterController?.save(); return;");
  });
});
