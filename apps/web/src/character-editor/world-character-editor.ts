import type { PlayableCharacter } from "@infinite-quest/contracts";
import {
  applyRosterPlacement, duplicateNameOf, isThinWorldCharacter, placementNotes, pointOfViewAfterMove, pointOfViewToWrite, rosterPlacement, shownPointOfView, subjectFields,
  WORLD_PROFILE_FIELDS, type EditorSectionId, type EditorSectionSummary, type EditorValue, type RefineSection, type RosterPlacement
} from "@infinite-quest/client-core";
import { mountCharacterWorkspace } from "./workspace.js";
import { mountQuickCharacterCreate } from "./quick-create.js";
import { mountSectionRefine } from "./section-refine.js";
import type { createWorldFormSession } from "./world-form-session.js";

export type WorldFormSession = ReturnType<typeof createWorldFormSession>;
export type WorldEditorSectionId = Extract<EditorSectionId, "identity" | "appearance" | "story" | "mechanics" | "notes">;
export type WorldPlacementFields = Pick<PlayableCharacter, "campaignUse" | "startingCastDefault" | "alwaysInContext" | "pointOfViewEligible">;

const SECTIONS: readonly { id: WorldEditorSectionId; label: string }[] = [
  { id: "identity", label: "Identity" }, { id: "appearance", label: "Appearance" }, { id: "story", label: "Story" },
  { id: "mechanics", label: "Mechanics" }, { id: "notes", label: "Notes" }
];
const REFINE_SECTIONS: readonly RefineSection[] = ["identity", "story", "appearance"];
/** subjectFields ignores the entry for the world host; the field list is the same for every roster entry. */
const worldFields = () => subjectFields({ host: "world", entry: { id: "", name: "" } as PlayableCharacter });

/** Identity and Appearance keep their field section, unclassified notes are Notes, and every other profile field is Story. */
export function worldEditorSectionForPath(path: string): WorldEditorSectionId | undefined {
  if (/^(rpgStats|defaultTriggers)(\.|\[|$)/u.test(path)) return "mechanics";
  const field = worldFields().find((candidate) => candidate.path === path);
  if (!field) return undefined;
  if (field.path === "unclassifiedNotes") return "notes";
  return field.section === "Identity" ? "identity" : field.section === "Appearance" ? "appearance" : "story";
}

/** Section summaries in the world editor order: Identity, Appearance, Story, Mechanics (only when shown), Notes. */
export function worldEditorSections(values: Record<string, EditorValue>, errorPaths: readonly string[], mechanics: { statistics: number; trackers: number }, showMechanics: boolean): EditorSectionSummary[] {
  const paths = worldFields().map((field) => field.path);
  return SECTIONS.filter((section) => section.id !== "mechanics" || showMechanics).map(({ id, label }) => {
    const own = paths.filter((path) => worldEditorSectionForPath(path) === id);
    const populated = own.filter((path) => { const value = values[path]; return Array.isArray(value) ? value.some((item) => item.trim()) : Boolean(String(value ?? "").trim()); }).length;
    const errors = errorPaths.filter((path) => worldEditorSectionForPath(path) === id).length;
    const detail = id === "mechanics" ? `${mechanics.statistics} statistics, ${mechanics.trackers} trackers` : populated ? `${populated} ${populated === 1 ? "detail" : "details"}` : "Not added";
    return { id, label, paths: own, populated, errors, hasErrors: errors > 0, detail };
  });
}

export type WorldCharacterEditorState = {
  destination: string; status: string; dirty: boolean; busy: boolean; readOnly: boolean;
  values: Record<string, EditorValue>; errorPaths: string[]; mechanicsRecovery: boolean;
};
export type WorldCharacterEditorOptions = {
  /** The character form; it is hosted inside root while the editor is mounted and returned on destroy. */
  form: HTMLFormElement;
  /** The world roster, for the duplicate-name refusal. */
  characters: PlayableCharacter[];
  /** The roster id being edited; empty for a new character or a cast suggestion. */
  characterId: string;
  /** An existing character opens the detailed editor; a new one opens the quick form. */
  detailed: boolean;
  /** The reference photo control, or the line that says why there is none yet. */
  photo?: HTMLElement | null;
  state(): WorldCharacterEditorState;
  /** Capture the raw form into the session, without validation. */
  flush(): void;
  /** Called on every edit except section navigation. */
  onInput(): void;
  onPlacementChange(fields: WorldPlacementFields): void;
  onSave(): Promise<boolean>;
  onCancel(): Promise<boolean>;
  refine: {
    available: boolean; unavailableText: string;
    current(): PlayableCharacter;
    generate(section: RefineSection, current: PlayableCharacter, instruction: string, signal: AbortSignal): Promise<PlayableCharacter>;
    apply(next: PlayableCharacter): void;
  };
};
export type WorldCharacterEditor = {
  /** The placement fields as the save should write them; unchanged entries keep their stored values. */
  fields(): WorldPlacementFields;
  /** The other roster character with this name, ignoring case and surrounding spaces. */
  duplicateOf(name: string): PlayableCharacter | null;
  sectionForPath(path: string): WorldEditorSectionId | undefined;
  setDisabled(disabled: boolean): void;
  refresh(): void;
  openRefine(section: RefineSection): boolean;
  reveal(section: WorldEditorSectionId, control?: HTMLElement): void;
  destroy(): void;
};

/** The duplicate-name refusal (Global Constraints); the message lives once in client-core. */
export { duplicateNameMessage } from "@infinite-quest/client-core";

function placementControls(document: Document, initial: RosterPlacement, alwaysInContext: boolean) {
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "") => { const node = document.createElement(tag); if (className) node.className = className; return node; };
  const choice = (type: "checkbox" | "radio", id: string, text: string, value = "") => {
    const label = make("label"), input = make("input"); input.type = type; input.id = id;
    if (type === "radio") { input.name = "worldCharacterStory"; input.value = value; }
    label.append(input, ` ${text}`); return { label, input };
  };
  const root = make("fieldset", "world-character-placement"); root.dataset.worldCharacterPlacement = "";
  const legend = make("legend"); legend.textContent = "Lists"; root.append(legend);
  const canStartAs = choice("checkbox", "worldCharacterCanStartAs", "Can start as");
  const story = make("fieldset", "world-character-story"); const storyLegend = make("legend"); storyLegend.textContent = "In the story"; story.append(storyLegend);
  const radios = ([["starts", "Starts in the story"], ["available", "Available to the story"], ["none", "Not in the story"]] as const).map(([value, text]) => {
    const option = choice("radio", `worldCharacterStory${value[0]!.toUpperCase()}${value.slice(1)}`, text, value); story.append(option.label); return option.input;
  });
  const always = choice("checkbox", "worldCharacterAlwaysInContext", "Always include in narrator context");
  const notes = make("div", "field-note world-character-placement-notes"); notes.id = "worldCharacterPlacementNotes"; notes.setAttribute("role", "status"); notes.setAttribute("aria-live", "polite");
  root.append(canStartAs.label, story, always.label, notes);
  canStartAs.input.checked = initial.canStartAs;
  for (const radio of radios) radio.checked = radio.value === initial.story;
  always.input.checked = alwaysInContext;
  let locked = false;
  const read = (): RosterPlacement => ({ canStartAs: canStartAs.input.checked, story: (radios.find((radio) => radio.checked)?.value ?? "none") as RosterPlacement["story"] });
  // A placement in no list is never offered: the last list a character is in cannot be left.
  const sync = () => {
    const placement = read();
    canStartAs.input.disabled = locked || placement.story === "none";
    radios.find((radio) => radio.value === "none")!.disabled = locked || !placement.canStartAs;
    for (const radio of radios) if (radio.value !== "none") radio.disabled = locked;
    always.input.disabled = locked;
    always.label.hidden = placement.story === "none";
    notes.replaceChildren(...placementNotes(initial, placement).map((text) => { const line = make("p"); line.textContent = text; return line; }));
  };
  sync();
  return { root, read, sync, alwaysInContext: () => always.input.checked, setLocked(value: boolean) { locked = value; sync(); } };
}

/**
 * The Available as point of view checkbox shows the stored value, else the default for the current placement. The rule
 * for what to write lives in client-core and is shared with web-next: only a box that differs from the shown value is a choice.
 */
function pointOfViewControl(document: Document, stored: boolean | undefined, initialUse: PlayableCharacter["campaignUse"]) {
  const label = document.createElement("label"); label.dataset.worldCharacterPointOfView = "";
  const input = document.createElement("input"); input.type = "checkbox"; input.id = "worldCharacterPointOfViewEligible";
  label.append(input, " Available as point of view");
  let use = initialUse;
  input.checked = shownPointOfView(stored, use);
  return {
    label,
    /** After a move between lists the box follows the new default unless the author made a choice. */
    followPlacement(next: PlayableCharacter["campaignUse"]) { input.checked = pointOfViewAfterMove(stored, input.checked, use, next); use = next; },
    /** The key to write, or undefined to send none. */
    value(campaignUse: PlayableCharacter["campaignUse"]): boolean | undefined {
      const write = pointOfViewToWrite(stored, input.checked, campaignUse);
      return write === "omit" ? undefined : write;
    },
    setLocked(locked: boolean) { input.disabled = locked; }
  };
}

/**
 * Mount the Nexus world character editor in its own element. The shared form controls move into root,
 * placement replaces Character use, and the sections follow the world field order.
 */
export function mountWorldCharacterEditor(root: HTMLElement, session: WorldFormSession, options: WorldCharacterEditorOptions): WorldCharacterEditor {
  const document = root.ownerDocument, view = document.defaultView!, form = options.form;
  const byId = <T extends HTMLElement = HTMLElement>(id: string) => form.querySelector<T>(`#${id}`)!;
  // Every mount step registers its undo, so destroy and a failed mount both return the form to its home.
  const cleanup: Array<() => void> = [];
  const teardown = (lenient = false) => {
    while (cleanup.length) {
      const undo = cleanup.pop()!;
      if (!lenient) undo();
      else try { undo(); } catch { /* keep restoring; the mount error is the one to report */ }
    }
  };
  try {
    let quickFields: HTMLElement | null = null;
    const home = document.createComment("world-character-editor-form"); form.before(home); root.append(form);
    cleanup.push(() => home.replaceWith(form));
    // A presentation that throws while mounting leaves its own nodes in the form; drop anything the form did not start with.
    const formChildren = new Set(form.childNodes);
    cleanup.push(() => { for (const node of [...form.childNodes]) if (!formChildren.has(node)) node.remove(); });
    const opening = session.read();
    const stored = { campaignUse: opening.campaignUse, startingCastDefault: opening.startingCastDefault } as PlayableCharacter;
    const placement = placementControls(document, rosterPlacement(stored), opening.alwaysInContext);
    const placed = () => applyRosterPlacement(stored, placement.read());
    const pointOfView = pointOfViewControl(document, opening.pointOfViewEligible, placed().campaignUse);
    const fields = (): WorldPlacementFields => {
      const eligible = pointOfView.value(placed().campaignUse);
      return { ...placed(), alwaysInContext: placement.alwaysInContext(), ...(eligible !== undefined ? { pointOfViewEligible: eligible } : {}) };
    };
    const thin = document.createElement("p"); thin.id = "worldCharacterThinWarning"; thin.className = "field-note world-character-thin";
    const thinRefine = document.createElement("button"); thinRefine.type = "button"; thinRefine.className = "button secondary compact-button"; thinRefine.textContent = "Refine with AI";
    thin.append("Only a name so far. ", thinRefine); thin.hidden = true;

    const storage = document.createElement("div"); storage.className = "character-presentation-storage";
    while (form.firstChild) storage.append(form.firstChild);
    form.append(storage);
    cleanup.push(() => { while (storage.firstChild) form.append(storage.firstChild); storage.remove(); });
    const origins = new Map<Node, Comment>();
    const move = (node: Node, destination: HTMLElement) => { const marker = document.createComment("world-character-control"); node.parentNode?.insertBefore(marker, node); origins.set(node, marker); destination.append(node); };
    const sections = new Map<WorldEditorSectionId, HTMLElement>(SECTIONS.map(({ id }) => {
      const node = document.createElement("div"); node.dataset.worldEditorSection = id; node.hidden = true; form.append(node); return [id, node];
    }));
    cleanup.push(() => { for (const [node, marker] of origins) marker.replaceWith(node); for (const node of sections.values()) node.remove(); });
    for (const control of form.querySelectorAll<HTMLElement>("[data-character-profile-path]")) {
      const section = worldEditorSectionForPath(control.dataset.characterProfilePath ?? "");
      const label = control.closest("label");
      if (section && label) move(label, sections.get(section)!);
    }
    const identity = sections.get("identity")!;
    const photo = options.photo ?? null;
    identity.append(placement.root, pointOfView.label, thin, ...(photo ? [photo] : []));
    cleanup.push(() => { quickFields?.remove(); placement.root.remove(); pointOfView.label.remove(); thin.remove(); photo?.remove(); });
    move(byId("characterMechanics"), sections.get("mechanics")!);
    move(byId("characterImportedGuidance"), sections.get("notes")!);
    for (const id of ["characterGenerator", "characterGeneratorUnavailable", "characterStatus", "deleteCharacter", "characterWorldGuidanceHint"]) move(byId(id), identity);
    const status = byId("characterStatus"); status.removeAttribute("role"); status.removeAttribute("aria-live");
    const legacySave = byId("saveCharacter"), legacyCancel = byId("cancelCharacter");
    cleanup.push(() => {
      legacySave.id = "saveCharacter"; legacyCancel.id = "cancelCharacter";
      status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
    });

    let presentation: { refresh?(): void; reveal?(section: EditorSectionId, control?: HTMLElement): void; dispose(): void } | null = null;
    cleanup.push(() => { presentation?.dispose(); presentation = null; });
    const showMechanics = () => fields().campaignUse !== "supporting" || options.state().mechanicsRecovery;
    const port = {
      flush: options.flush,
      snapshot() {
        const state = options.state();
        return { name: byId<HTMLInputElement>("characterName").value, destination: state.destination, status: state.status, dirty: state.dirty, busy: state.busy, locked: false, readOnly: state.readOnly,
          sections: worldEditorSections(state.values, state.errorPaths, { statistics: byId("characterStats").children.length, trackers: byId("characterTrackers").children.length }, showMechanics()) };
      },
      async commit() {
        const applied = await options.onSave();
        if (!applied) {
          const control = form.querySelector<HTMLElement>('[aria-invalid="true"]');
          if (control) view.setTimeout(() => { if (control.isConnected) reveal(worldEditorSectionForPath(control.dataset.characterProfilePath ?? "") ?? "mechanics", control); });
        }
        return applied ? "applied" as const : "blocked" as const;
      },
      requestClose: options.onCancel
    };
    const attachActionIds = () => {
      legacySave.id = "legacySaveCharacter"; legacyCancel.id = "legacyCancelCharacter";
      const buttons = [...form.querySelectorAll<HTMLButtonElement>(".character-workspace footer button, .character-quick-create footer button")];
      buttons.find((button) => button.classList.contains("primary"))?.setAttribute("id", "saveCharacter");
      buttons.find((button) => button.textContent === "Cancel")?.setAttribute("id", "cancelCharacter");
    };
    const showDetailed = () => {
      presentation?.dispose();
      presentation = mountCharacterWorkspace(form, port, { sections: sections as Map<EditorSectionId, HTMLElement>, preview() {
        const preview = document.createElement("div");
        for (const { world } of WORLD_PROFILE_FIELDS) {
          const value = world ? byId<HTMLInputElement>(world.id).value : ""; if (!world || !value.trim()) continue;
          const line = document.createElement("p"); line.textContent = `${world.label}: ${value}`; preview.append(line);
        }
        return preview;
      } });
      attachActionIds();
    };
    let continueDetailed = () => {};
    if (options.detailed) showDetailed();
    else {
      const quick = document.createElement("div"); quickFields = quick; form.append(quick);
      const quickOrigins = new Map<Node, Comment>();
      for (const node of [byId("characterName").closest("label")!, placement.root, thin, byId("characterRole").closest("label")!, byId("characterPersonality").closest("label")!, byId("characterGeneratorUnavailable"), byId("characterWorldGuidanceHint"), status]) {
        const marker = document.createComment("quick-world-control"); node.before(marker); quickOrigins.set(node, marker); quick.append(node);
      }
      const extra = document.createElement("p"); extra.className = "field-note"; extra.dataset.quickCharacterAdditional = ""; extra.hidden = true; quick.append(extra);
      continueDetailed = () => {
        if (!quickFields) return;
        presentation?.dispose(); for (const [node, marker] of quickOrigins) marker.replaceWith(node); quickFields.remove(); quickFields = null; showDetailed();
      };
      presentation = mountQuickCharacterCreate(form, { context: "world-draft", port, fields: quick, aiTools: byId("characterGenerator"), onContinue: continueDetailed });
      attachActionIds();
    }

    // A section owns its proposal only while it is visible in this editor.
    const refinements = new Map<RefineSection, { host: HTMLElement; stage: HTMLElement; panel: { dispose(): void } | null; visible: boolean }>();
    for (const section of REFINE_SECTIONS) {
      const stage = sections.get(section)!;
      const host = document.createElement("div"); host.dataset.refinePanel = section; stage.append(host);
      refinements.set(section, { host, stage, panel: null, visible: false });
    }
    cleanup.push(() => { for (const entry of refinements.values()) { entry.panel?.dispose(); entry.host.remove(); } });
    const resetRefinement = (section: RefineSection) => {
      const entry = refinements.get(section)!; entry.panel?.dispose(); entry.panel = null; entry.host.replaceChildren();
      if (!entry.visible) return;
      entry.panel = mountSectionRefine(entry.host, {
        section, current: options.refine.current, available: options.refine.available, unavailableText: options.refine.unavailableText,
        generate: (current, instruction, signal) => options.refine.generate(section, current, instruction, signal),
        onApply: options.refine.apply
      });
    };
    const syncRefinements = () => {
      for (const [section, entry] of refinements) {
        const visible = !entry.stage.hidden;
        if (entry.visible !== visible) { entry.visible = visible; resetRefinement(section); }
      }
    };
    const refinementObserver = new view.MutationObserver(syncRefinements);
    cleanup.push(() => refinementObserver.disconnect());
    for (const entry of refinements.values()) refinementObserver.observe(entry.stage, { attributes: true, attributeFilter: ["hidden"] });
    syncRefinements();

    const refreshThin = () => {
      const profile: Record<string, Record<string, EditorValue>> = {};
      for (const [path, value] of Object.entries(options.state().values)) {
        const [group, key] = path.split(".");
        if (group && key) (profile[group] ??= {})[key] = value;
      }
      const entry = { id: "", name: byId<HTMLInputElement>("characterName").value, characterText: byId<HTMLTextAreaElement>("characterGuidance").value, profile } as unknown as PlayableCharacter;
      thin.hidden = !placement.read().canStartAs || !isThinWorldCharacter(entry);
    };
    const refresh = () => { refreshThin(); presentation?.refresh?.(); };
    function reveal(section: WorldEditorSectionId, control?: HTMLElement) { presentation?.reveal?.(section, control); }
    /** Reveals a section and opens its Refine panel; true when the panel opened. */
    function openRefine(section: RefineSection): boolean {
      continueDetailed(); reveal(section); syncRefinements();
      const entry = refinements.get(section);
      const open = entry?.host.querySelector<HTMLButtonElement>("[data-refine-open]");
      if (!entry || !open || open.disabled) return false;
      open.click(); entry.host.querySelector<HTMLElement>("textarea")?.focus();
      return true;
    }
    thinRefine.addEventListener("click", () => { openRefine("story"); });
    const captureInput = (event: Event) => {
      const target = event.target as HTMLElement;
      if (target.closest(".character-workspace-narrow")) return;
      if (!target.closest("[data-refine-panel]")) for (const section of refinements.keys()) resetRefinement(section);
      options.onInput();
      refresh();
    };
    const placementChange = (event: Event) => {
      if (!placement.root.contains(event.target as Node)) { if (pointOfView.label.contains(event.target as Node)) options.onPlacementChange(fields()); return; }
      placement.sync(); pointOfView.followPlacement(placed().campaignUse); options.onPlacementChange(fields()); refresh();
    };
    form.addEventListener("input", captureInput);
    form.addEventListener("change", placementChange);
    cleanup.push(() => { form.removeEventListener("input", captureInput); form.removeEventListener("change", placementChange); });
    refreshThin();

    let destroyed = false;
    return {
      fields,
      duplicateOf: (name) => duplicateNameOf(options.characters, name, options.characterId || undefined),
      sectionForPath: worldEditorSectionForPath,
      setDisabled: (disabled) => { placement.setLocked(disabled); pointOfView.setLocked(disabled); },
      refresh, reveal, openRefine,
      destroy() {
        if (destroyed) return; destroyed = true;
        teardown();
      }
    };
  } catch (error) {
    teardown(true);
    throw error;
  }
}
