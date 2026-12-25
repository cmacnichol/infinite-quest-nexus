import "./worlds/world-editor.css";
import {
  addPreset,
  duplicateNameOf,
  groupWorldRoster,
  initialsOf,
  characterExpansionNote,
  isThinWorldCharacter,
  worldPublishIssues,
  type WorldRosterList
} from "@infinite-quest/client-core";
import type { PlayableCharacter, WorldContent } from "@infinite-quest/contracts";
import { createNexusApiClient, createNoopSessionPort, createWorldCharacterPhotos, type NexusApiClient } from "@infinite-quest/client-web";
import { characterAvatar } from "./characters/character-avatar.js";
import { createPhotoControl, type CharacterPhotoControl } from "./characters/photo-control.js";
import "./characters/character-mechanics.css";
import { renderMechanicsTable } from "./character-mechanics-table";
import { characterProfileSummary } from "./worlds/character-details.js";
import { renderInfiniteWorldsOriginal } from "../../shared-ui/world/infinite-worlds-original.js";
import { mountAppShell } from "./app-shell-lifecycle";
import { AuthoringJobsApiError, type AuthoringJobsApi } from "./authoring-jobs-api";
import type { AuthoringApply, AuthoringApplyReceipt, AuthoringJobView } from "../../../packages/contracts/src/authoring.js";
import { MAX_CHARACTER_MECHANICS_ITEMS } from "../../../packages/contracts/src/world-library.js";
import {
  loadWorld as loadWorldRequest,
  saveWorldDraft as saveWorldDraftRequest,
  WorldEditorApiError,
  type WorldDraftSaveResponse
} from "./world-editor-api";
import { confirmAction } from "./ui/confirm-dialog.js";
import { CONTROL_SELECTOR, FIELD_SELECTOR, createButton, createField, focusWhenReady, setFieldError, type ButtonControl, type ButtonKind, type FieldControl } from "./ui/controls.js";
import { mountMenu, type MenuHandle } from "./ui/menu.js";
import { convertibleEntities, openEntityConversion } from "./worlds/convert-entities.js";
import { createJsonEditor } from "./worlds/json-editor.js";
import { openCastSuggestions } from "./worlds/suggest-cast.js";
import { worldApi as worldRequests, type WorldApi } from "./worlds/world-api.js";
import { mountWorldCover, type WorldCover } from "./worlds/world-cover.js";
import { reloadOnReturn } from "./navigation/leave.js";
import { mountWorldPublishing } from "./worlds/world-publishing.js";
import { openImageLibrary } from "./characters/image-library.js";
import {
  collectionItemSummary,
  mergeStructuredFields,
  parseAdvancedJson,
  serializeAdvancedJson,
  structuredFieldsFor,
  type AdvancedJsonShape,
  type StructuredRecordKind
} from "./world-editor-fields";
import {
  mergeRootDraftExtras,
  mergeWorldExtras,
  rootDraftExtras,
  worldExtras
} from "./world-editor-extras";
import type { CharacterMethod } from "./character-workspace-model";
import type { EditableWorldDraft, WorldAggregate } from "./world-editor-model";
import {
  characterWorkspacePath,
  createCharacterWorkspaceSessionStore,
  type CharacterWorkspacePreset,
  type CharacterWorkspaceSession,
  type CharacterWorkspaceSessionStore
} from "./character-workspace-session.js";
import {
  applyWorldEditorCharacterResult,
  DuplicateCharacterNameError,
  beginWorldEditorCharacterSession,
  createWorldEditorCharacterHandoffPointerStore,
  sameWorldCharacter,
  type WorldEditorCharacterHandoffPointer,
  type WorldEditorCharacterHandoffPointerStore
} from "./world-editor-character-workspace.js";
import {
  addCollectionItem,
  beginDraftSave,
  completeDraftSave,
  createWorldEditorState,
  setWorldCharacterPhoto,
  draftReadiness,
  editWorldDraft,
  failDraftSave,
  removeCollectionItem,
  replaceWorldDraft,
  restoreCollectionItem,
  updateCollectionItem,
  validateWorldDraft,
  type DraftCollectionName,
  type WorldEditorState
} from "./world-editor-state";
import { sameJson } from "./same-json.js";
import type { MountedPage } from "./world-library-page";

export interface WorldEditorPageDependencies {
  authoringJobsApi?: AuthoringJobsApi;
  loadWorld?: (worldId: string, signal?: AbortSignal) => Promise<WorldAggregate>;
  saveWorldDraft?: (
    worldId: string,
    expectedRevision: number,
    draft: EditableWorldDraft,
    signal?: AbortSignal
  ) => Promise<WorldDraftSaveResponse>;
  worldApi?: WorldApi;
  castApi?: Pick<NexusApiClient["worlds"], "suggestCastPreview" | "generateCharacterPreview">;
  copyUnsavedDraft?: (serializedDraft: string) => Promise<void>;
  downloadUnsavedDraft?: (serializedDraft: string, filename: string) => void;
  confirmReload?: () => boolean | Promise<boolean>;
  creationStatusSearch?: string;
  navigate?: (path: string) => void;
  characterSessionStore?: CharacterWorkspaceSessionStore;
  characterHandoffPointerStore?: WorldEditorCharacterHandoffPointerStore;
  characterWorkflowIdFactory?: () => string;
}

type OverviewField = "title" | "genre" | "tone" | "premise" | "backgroundStory" | "firstAction" | "rules";
type EditorSection = "overview" | "characters" | "canon" | "mechanics" | "assets" | "publish";
/** A section that edits lists of the draft. */
type ListSection = Exclude<EditorSection, "overview" | "publish">;

interface CollectionSpec {
  collection: DraftCollectionName;
  label: string;
  singular: string;
  kind: StructuredRecordKind;
}

interface PendingStructuredValidation {
  collection: DraftCollectionName;
  itemId: string;
  field: string;
  value: string;
  message: string;
}

interface PendingJsonInput {
  key: string;
  raw: string;
  shape: AdvancedJsonShape;
  error: string | null;
  section: EditorSection;
  collection?: DraftCollectionName;
  itemId?: string;
}

const SECTION_LABELS: Record<EditorSection, string> = {
  overview: "Overview",
  characters: "Characters",
  canon: "Canon",
  mechanics: "Mechanics",
  assets: "Assets",
  publish: "Publish & versions"
};

const SECTION_DESCRIPTIONS: Record<Exclude<EditorSection, "overview">, string> = {
  characters: "Shape playable identities, narrative guidance, profiles, stats, and trackers.",
  canon: "Maintain the people, places, and relationships that define this world.",
  mechanics: "Set stats, trackers, triggers, and world defaults without mixing mechanics into narration.",
  assets: "Choose the world's cover and manage its retained assets.",
  publish: "Make a version that campaigns can start from, and manage the versions there are."
};

const PROPOSAL_UNAVAILABLE = "The reviewed character proposal is unavailable or expired. The current draft was not changed.";
const APPLY_JSON_FIRST = "Apply or discard JSON changes before saving.";

const ROSTER_LISTS: readonly { list: WorldRosterList; label: string }[] = [
  { list: "canStartAs", label: "Can start as" },
  { list: "startsInStory", label: "Starts in the story" },
  { list: "availableToStory", label: "Available to the story" }
];

const COLLECTIONS: Record<DraftCollectionName, CollectionSpec> = {
  playableCharacters: { collection: "playableCharacters", label: "Characters", singular: "character", kind: "character" },
  entities: { collection: "entities", label: "Entities", singular: "entity", kind: "entity" },
  relationships: { collection: "relationships", label: "Relationships", singular: "relationship", kind: "relationship" },
  rpgStats: { collection: "rpgStats", label: "Stats", singular: "stat", kind: "stat" },
  defaultTriggers: { collection: "defaultTriggers", label: "Default trackers", singular: "tracker", kind: "tracker" },
  eventTriggers: { collection: "eventTriggers", label: "Event triggers", singular: "trigger", kind: "trigger" },
  assets: { collection: "assets", label: "Assets", singular: "asset", kind: "asset" }
};

const SECTION_COLLECTIONS: Record<ListSection, DraftCollectionName[]> = {
  characters: ["playableCharacters"],
  canon: ["entities", "relationships"],
  mechanics: ["rpgStats", "defaultTriggers", "eventTriggers"],
  assets: ["assets"]
};

const STRUCTURED_FIELDS: Record<Exclude<StructuredRecordKind, "asset">, Array<{
  name: string;
  label: string;
  kind: "input" | "textarea";
}>> = {
  character: [
    { name: "name", label: "Name", kind: "input" },
    { name: "characterText", label: "Narrative guidance", kind: "textarea" }
  ],
  entity: [
    { name: "name", label: "Name", kind: "input" },
    { name: "type", label: "Type", kind: "input" },
    { name: "description", label: "Description", kind: "textarea" }
  ],
  relationship: [
    { name: "source", label: "Source", kind: "input" },
    { name: "target", label: "Target", kind: "input" },
    { name: "type", label: "Type", kind: "input" },
    { name: "description", label: "Description", kind: "textarea" }
  ],
  stat: [
    { name: "name", label: "Name", kind: "input" },
    { name: "value", label: "Value", kind: "input" },
    { name: "note", label: "Note", kind: "textarea" }
  ],
  tracker: [
    { name: "name", label: "Name", kind: "input" },
    { name: "value", label: "Starting value", kind: "textarea" },
    { name: "rules", label: "When it changes", kind: "textarea" }
  ],
  trigger: [
    { name: "name", label: "Name", kind: "input" },
    { name: "condition", label: "Condition", kind: "textarea" },
    { name: "effect", label: "Effect", kind: "textarea" }
  ]
};

const fieldDefinitions: Array<{ name: OverviewField; label: string; kind: "input" | "textarea"; rows?: number }> = [
  { name: "title", label: "Title", kind: "input" },
  { name: "genre", label: "Genre", kind: "input" },
  { name: "tone", label: "Tone", kind: "textarea", rows: 2 },
  { name: "premise", label: "Premise", kind: "textarea", rows: 4 },
  { name: "backgroundStory", label: "Background story", kind: "textarea", rows: 7 },
  { name: "firstAction", label: "First action", kind: "textarea", rows: 4 },
  { name: "rules", label: "Rules", kind: "textarea", rows: 6 }
];

function requiredElement<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error("The World Editor interface could not be initialized.");
  return element;
}

const editorMarkup = `
  <main id="main-content" class="editor-main" data-page="world-editor" aria-busy="true">
    <section class="editor-command-row" aria-labelledby="editor-title">
      <div class="editor-identity">
        <a href="/app/worlds">World Library</a>
        <h1 id="editor-title">World Editor</h1>
        <div class="editor-readonly-context" aria-label="Published world context">
          <p data-version-context></p>
          <p data-campaign-context></p>
        </div>
      </div>
    </section>
    <div class="editor-workspace">
      <nav class="editor-section-index" data-section-index aria-label="World editor sections"></nav>
      <div class="editor-canvas">
        <section id="overview" class="overview-editor" data-editor-section="overview" aria-labelledby="overview-heading">
          <header><h2 id="overview-heading">Overview</h2><p>Set the world’s identity and the opening frame the Story Engine can build from.</p></header>
          <div class="editor-load-state" data-load-state></div>
          <form class="overview-form" novalidate></form>
          <div class="overview-extras">
            <details class="advanced-json" data-original-file hidden></details>
          </div>
        </section>
        <section class="overview-editor collection-section" data-editor-section="characters" hidden aria-labelledby="collection-section-heading">
          <header><h2 id="collection-section-heading" data-section-heading>Characters</h2><p data-section-description></p></header>
          <div data-section-extra></div>
          <div data-section-content></div>
        </section>
        <div data-conflict-host></div>
      </div>
    </div>
    <section class="draft-ledger" data-draft-ledger aria-label="Draft ledger">
      <p class="save-announcement" data-save-announcement aria-live="assertive"></p>
      <div class="draft-ledger-summary">
        <span data-editor-state data-ledger-state aria-live="polite">Loading world editor…</span><span data-ledger-revision>Revision —</span>
        <span data-ledger-readiness>Readiness —</span><span data-ledger-warnings>Warnings —</span>
      </div>
      <div id="draft-ledger-details" class="draft-ledger-details" hidden></div>
    </section>
  </main>`;

function serializeDraft(draft: EditableWorldDraft): string {
  return `${JSON.stringify(draft, null, 2)}\n`;
}

function downloadDraft(document: Document, serializedDraft: string, filename: string): void {
  const view = document.defaultView;
  if (!view || typeof view.URL?.createObjectURL !== "function") return;
  const url = view.URL.createObjectURL(new Blob([serializedDraft], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  view.URL.revokeObjectURL(url);
}

function textValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function creationHandoffMessage(search: string): string {
  const parameters = new URLSearchParams(search);
  if (parameters.get("creation") !== "created") return "";
  const cover = parameters.get("cover");
  if (cover === "none") return "World created. You can continue editing its draft.";
  if (cover === "pending") return "World created. Cover generation is continuing in the background.";
  if (cover === "completed") return "World created. Its cover is ready.";
  if (cover === "recovery") return "World created. Its cover still needs attention. Try again in Assets.";
  return "";
}

export function mountWorldEditorPage(
  root: HTMLElement,
  worldId: string,
  dependencies: WorldEditorPageDependencies = {}
): MountedPage {
  const shell = mountAppShell(root, editorMarkup, "world-editor");
  const document = root.ownerDocument;
  const view = document.defaultView;
  if (!view) {
    shell.dispose();
    throw new Error("The World Editor interface could not be initialized.");
  }
  const pageView = view;

  const main = requiredElement<HTMLElement>(root, '[data-page="world-editor"]');
  const editorTitle = requiredElement<HTMLElement>(root, "#editor-title");
  const versionContext = requiredElement<HTMLElement>(root, "[data-version-context]");
  const campaignContext = requiredElement<HTMLElement>(root, "[data-campaign-context]");
  const form = requiredElement<HTMLFormElement>(root, ".overview-form");
  const overviewSection = requiredElement<HTMLElement>(root, '[data-editor-section="overview"]');
  const collectionSection = requiredElement<HTMLElement>(root, ".collection-section");
  const sectionExtra = requiredElement<HTMLElement>(root, "[data-section-extra]");
  const sectionContent = requiredElement<HTMLElement>(root, "[data-section-content]");
  const sectionHeading = requiredElement<HTMLElement>(root, "[data-section-heading]");
  const sectionDescription = requiredElement<HTMLElement>(root, "[data-section-description]");
  const sectionIndex = requiredElement<HTMLElement>(root, "[data-section-index]");
  const editorState = requiredElement<HTMLElement>(root, "[data-editor-state]");
  const loadState = requiredElement<HTMLElement>(root, "[data-load-state]");
  const announcement = requiredElement<HTMLElement>(root, "[data-save-announcement]");
  const conflictHost = requiredElement<HTMLElement>(root, "[data-conflict-host]");
  const authoringCharacterActions = document.createElement("div");
  authoringCharacterActions.dataset.authoringCharacterActions = "";
  conflictHost.before(authoringCharacterActions);
  const ledgerRevision = requiredElement<HTMLElement>(root, "[data-ledger-revision]");
  const ledgerReadiness = requiredElement<HTMLElement>(root, "[data-ledger-readiness]");
  const ledgerWarnings = requiredElement<HTMLElement>(root, "[data-ledger-warnings]");
  const ledgerDetails = requiredElement<HTMLElement>(root, "#draft-ledger-details");
  const ledgerToggle = button("toggle-ledger", "Draft details", "quiet"), saveButton = button("save-draft", "Save draft", "primary");
  ledgerToggle.setAttribute("aria-expanded", "false");
  saveButton.disabled = true;
  requiredElement<HTMLElement>(root, ".draft-ledger-summary").append(ledgerToggle, saveButton);
  for (const section of Object.keys(SECTION_LABELS) as EditorSection[]) {
    const open = createButton(document, SECTION_LABELS[section], { kind: "quiet" });
    open.dataset.sectionTarget = section;
    if (section === "overview") open.setAttribute("aria-current", "page");
    sectionIndex.append(open);
  }
  for (const { name, label, rows } of fieldDefinitions) {
    const field = createField(document, label, { ...(rows ? { rows } : {}), disabled: true });
    field.className = `editor-field editor-field-${name}`;
    field.setAttribute("name", `world.${name}`);
    form.append(field);
  }

  const loadWorld = dependencies.loadWorld ?? loadWorldRequest;
  const saveWorldDraft = dependencies.saveWorldDraft ?? saveWorldDraftRequest;
  const worldApi = dependencies.worldApi ?? worldRequests;
  const castApi = () => dependencies.castApi ?? createNexusApiClient({ basePath: "/api/v1", session: createNoopSessionPort() }).worlds;
  const copyUnsavedDraft = dependencies.copyUnsavedDraft ?? (async (serializedDraft: string) => {
    if (!pageView.navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable.");
    await pageView.navigator.clipboard.writeText(serializedDraft);
  });
  const downloadUnsavedDraft = dependencies.downloadUnsavedDraft ?? ((serializedDraft: string, filename: string) =>
    downloadDraft(document, serializedDraft, filename));
  const confirmReload = dependencies.confirmReload ?? (() => confirmAction(document, {
    title: "Reload the saved draft?", message: "Your unsaved changes will be discarded.", confirm: "Reload", kind: "danger"
  }));
  const navigate = dependencies.navigate ?? ((path: string) => pageView.location.assign(path));
  let defaultCharacterSessionStore: CharacterWorkspaceSessionStore | null = null;
  if (!dependencies.characterSessionStore) {
    try {
      defaultCharacterSessionStore = createCharacterWorkspaceSessionStore(pageView.sessionStorage);
    } catch {
      defaultCharacterSessionStore = null;
    }
  }
  const characterSessionStore = dependencies.characterSessionStore ?? defaultCharacterSessionStore;
  let defaultCharacterHandoffPointerStore: WorldEditorCharacterHandoffPointerStore | null = null;
  if (!dependencies.characterHandoffPointerStore) {
    try {
      defaultCharacterHandoffPointerStore = createWorldEditorCharacterHandoffPointerStore(pageView.sessionStorage);
    } catch {
      defaultCharacterHandoffPointerStore = null;
    }
  }
  const characterHandoffPointerStore = dependencies.characterHandoffPointerStore ?? defaultCharacterHandoffPointerStore;
  const characterWorkflowIdFactory = dependencies.characterWorkflowIdFactory ?? (() => crypto.randomUUID());
  const arrivalSearch = dependencies.creationStatusSearch ?? pageView.location?.search ?? "";
  let creationMessage = creationHandoffMessage(arrivalSearch);

  let state: WorldEditorState | null = null;
  let authoritativeStatus: WorldAggregate["status"] | null = null;
  let cover: WorldCover | null = null;
  const requestedSection = new URLSearchParams(arrivalSearch).get("tab");
  let activeSection: EditorSection = requestedSection !== null && Object.hasOwn(SECTION_LABELS, requestedSection) ? requestedSection as EditorSection : "overview";
  let activeCollection: DraftCollectionName = "playableCharacters";
  const rosterMenus = new Map<WorldRosterList, MenuHandle>();
  let rosterAvailableOpen = false;
  let disposed = false;
  let loadController: AbortController | null = null;
  let saveController: AbortController | null = null;
  let unloadInstalled = false;
  let activeCharacterHandoff: Pick<CharacterWorkspaceSession, "key" | "workflowId"> | null = null;
  let characterHandoffError: string | null = null;
  let characterHandoffResultInvalid = false;
  /** The AI proposal that the author accepted in the workspace. It stays on the server until the saved draft holds its character. */
  let returningJobId = new URLSearchParams(arrivalSearch).get("authoringCharacter");
  /** The same proposal, once its character is in the draft on this page. The next save completes it. */
  let placedProposal: { jobId: string; expectedRevision: number } | null = null;
  // A lost response must retry the identical job/body, not merely reuse a key.
  let authoringApply: { jobId: string; input: AuthoringApply } | null = null;
  /** Nexus refused to put the character into the saved draft itself, so this page does it. */
  let applyRefused = false;
  const selectedIndexes = new Map<DraftCollectionName, number>();
  const searches = new Map<DraftCollectionName, string>();
  const itemIdentities = new Map<DraftCollectionName, string[]>();
  const removedItemIdentities = new Map<string, string>();
  const pendingStructuredValidations = new Map<string, PendingStructuredValidation>();
  const pendingJsonInputs = new Map<string, PendingJsonInput>();
  let nextItemIdentity = 1;
  // A control stays with its character while the editor is open, so a portrait in progress is not lost between renders.
  const photoControls = new Map<string, CharacterPhotoControl>();
  let savedCharacterIds: ReadonlySet<string> = new Set();

  function rememberSavedCharacters(draft: EditableWorldDraft): void {
    savedCharacterIds = new Set(draft.playableCharacters.flatMap((entry) => {
      const id = (entry as { id?: unknown } | null)?.id;
      return typeof id === "string" ? [id] : [];
    }));
  }

  function disposePhotoControls(): void {
    for (const control of photoControls.values()) control.dispose();
    photoControls.clear();
  }

  function characterPhotoRegion(characterId: string): HTMLElement {
    if (!savedCharacterIds.has(characterId)) {
      const note = document.createElement("p");
      note.className = "character-photo-unsaved";
      note.textContent = "To add a reference photo, save the draft first.";
      return note;
    }
    const existing = photoControls.get(characterId);
    if (existing) return existing.element;
    const control = createPhotoControl(document, {
      port: createWorldCharacterPhotos({
        worldId,
        characterId,
        revision: () => state?.revision ?? 0,
        changed: ({ photoAssetId, draftRevision }) => {
          if (disposed || !state) return;
          state = setWorldCharacterPhoto(state, characterId, photoAssetId, draftRevision);
          showChangedPhoto(characterId);
        }
      }),
      name: () => textValue((state?.draft.playableCharacters as Array<{ id?: unknown; name?: unknown }> | undefined)
        ?.find((entry) => entry?.id === characterId)?.name),
      editable: () => !isReadOnly() && state?.status !== "saving"
    });
    photoControls.set(characterId, control);
    return control.element;
  }

  /** Follows a photo in the list and in the JSON of the shown character. The rest of the form keeps its state. */
  function showChangedPhoto(characterId: string): void {
    renderStatus();
    if (!state || activeSection !== "characters") return;
    refreshRoster();
    const shown = state.draft.playableCharacters[selectedIndexes.get("playableCharacters") ?? 0] as { id?: unknown } | undefined;
    const advanced = sectionContent.querySelector<FieldControl>("[data-advanced-json]");
    if (shown?.id === characterId && advanced && !pendingJsonInputs.has(advanced.dataset.jsonEditorKey ?? "")) {
      advanced.value = serializeAdvancedJson(shown);
    }
  }

  /** Draws the character lists again, with their advice and the publish checks. The form beside them keeps its state. */
  function refreshRoster(): void {
    const count = sectionContent.querySelector<HTMLElement>("[data-result-count]");
    const list = sectionContent.querySelector<HTMLElement>("[data-collection-list]");
    if (!state || !count || !list) return;
    renderCollectionResults(count, list, COLLECTIONS.playableCharacters, state.draft.playableCharacters, selectedIndexes.get("playableCharacters") ?? 0, searches.get("playableCharacters") ?? "");
    const shown = sectionContent.querySelector<HTMLElement>("[data-publish-checks]"), next = document.createElement("div");
    renderPublishChecks(next);
    // A check that says the same is left alone: a screen reader reads it aloud when it is written.
    if ((shown?.textContent ?? "") === next.textContent) return;
    shown?.remove();
    sectionContent.prepend(...next.childNodes);
  }

  /** What the lists say about a character. */
  const rosterLine = (value: unknown): string => {
    const entry = value as PlayableCharacter;
    return JSON.stringify([entry.name, isThinWorldCharacter(entry), characterExpansionNote(entry)]);
  };

  function createItemIdentity(): string {
    const identity = `editor-item-${nextItemIdentity}`;
    nextItemIdentity += 1;
    return identity;
  }

  function itemIdentity(collection: DraftCollectionName, index: number): string | undefined {
    return itemIdentities.get(collection)?.[index];
  }

  function resetItemIdentities(draft: EditableWorldDraft): void {
    removedItemIdentities.clear();
    itemIdentities.clear();
    for (const collection of Object.keys(COLLECTIONS) as DraftCollectionName[]) {
      itemIdentities.set(collection, draft[collection].map(() => createItemIdentity()));
    }
  }

  function structuredValidationKey(collection: DraftCollectionName, itemId: string, field: string): string {
    return `${collection}:${itemId}:${field}`;
  }

  function clearPendingStructuredValidations(collection: DraftCollectionName, itemId?: string): void {
    for (const [key, pending] of pendingStructuredValidations) {
      if (pending.collection === collection && (itemId === undefined || pending.itemId === itemId)) {
        pendingStructuredValidations.delete(key);
      }
    }
  }

  function clearPendingJsonInputs(collection: DraftCollectionName, itemId?: string): void {
    for (const [key, pending] of pendingJsonInputs) {
      if (pending.collection === collection && (itemId === undefined || pending.itemId === itemId)) {
        pendingJsonInputs.delete(key);
      }
    }
  }

  function firstPendingStructuredValidation(
    collection?: DraftCollectionName,
    itemId?: string
  ): PendingStructuredValidation | undefined {
    for (const [key, pending] of pendingStructuredValidations) {
      const remainsPresent = itemIdentities.get(pending.collection)?.includes(pending.itemId) ?? false;
      if (!remainsPresent) {
        pendingStructuredValidations.delete(key);
        continue;
      }
      if ((collection === undefined || pending.collection === collection) &&
        (itemId === undefined || pending.itemId === itemId)) return pending;
    }
    return undefined;
  }

  const beforeUnload = (event: Event) => event.preventDefault();

  function setDirtyGuard(dirty: boolean): void {
    if (dirty && !unloadInstalled) {
      pageView.addEventListener("beforeunload", beforeUnload);
      unloadInstalled = true;
    } else if (!dirty && unloadInstalled) {
      pageView.removeEventListener("beforeunload", beforeUnload);
      unloadInstalled = false;
    }
  }

  const overviewField = (name: OverviewField): FieldControl => form.querySelector<FieldControl>(`[name="world.${name}"]`)!;

  function jsonControl(key: string): FieldControl | null {
    return [...root.querySelectorAll<FieldControl>("[data-json-shape][data-json-editor-key]")]
      .find((control) => control.dataset.jsonEditorKey === key) ?? null;
  }

  /** Says what is wrong with the text, or that it still has to be applied. */
  function showJsonState(field: FieldControl, pending: Pick<PendingJsonInput, "error"> | undefined): void {
    setFieldError(field, pending?.error ?? "");
    if (pending && !pending.error) field.setAttribute("hint", APPLY_JSON_FIRST);
    else field.removeAttribute("hint");
  }

  function configureJsonEditor(
    field: FieldControl,
    key: string,
    shape: AdvancedJsonShape,
    canonicalValue: unknown,
    location: Omit<PendingJsonInput, "key" | "raw" | "shape" | "error">
  ): void {
    const pending = pendingJsonInputs.get(key);
    field.dataset.jsonEditorKey = key;
    field.dataset.jsonShape = shape;
    field.dataset.jsonSection = location.section;
    if (location.collection) field.dataset.jsonCollection = location.collection;
    else delete field.dataset.jsonCollection;
    if (location.itemId) field.dataset.jsonItemId = location.itemId;
    else delete field.dataset.jsonItemId;
    field.value = pending?.raw ?? serializeAdvancedJson(canonicalValue);
    if (pending) Object.assign(pending, location);
    showJsonState(field, pending);
  }

  /** A part of the draft as JSON text. It takes effect when it is applied. */
  function jsonEditor(options: Readonly<{ title: string; label: string; marker: string; key: string; rows: number; applyAction: string; applyLabel?: string }>): { element: HTMLDetailsElement; field: FieldControl } {
    const apply = button(options.applyAction, options.applyLabel ?? "Apply JSON"), discard = button("discard-json", "Discard changes", "quiet");
    apply.dataset.jsonEditorKey = discard.dataset.jsonEditorKey = options.key;
    const editor = createJsonEditor(document, options, apply, discard);
    editor.field.dataset[options.marker] = "";
    return editor;
  }

  const worldExtrasEditor = jsonEditor({ title: "Unknown world properties", label: "Unknown world properties JSON", marker: "worldExtrasJson", key: "world-extras", rows: 10, applyAction: "apply-world-extras-json" });
  const rootExtrasEditor = jsonEditor({ title: "Unknown root draft properties", label: "Unknown root draft properties JSON", marker: "rootExtrasJson", key: "root-extras", rows: 10, applyAction: "apply-root-extras-json" });
  requiredElement<HTMLElement>(root, ".overview-extras").append(worldExtrasEditor.element, rootExtrasEditor.element);

  function renderWorldContext(world: WorldAggregate): void {
    editorTitle.textContent = world.title;
    const latestVersion = world.versions.reduce((latest, version) =>
      latest === null || version.versionNumber > latest.versionNumber ? version : latest, null as WorldAggregate["versions"][number] | null);
    const activeCampaigns = world.campaigns.filter((campaign) => campaign.status === "active");
    const latestCampaign = world.campaigns.reduce((latest, campaign) =>
      latest === null || campaign.updatedAt > latest.updatedAt ? campaign : latest, null as WorldAggregate["campaigns"][number] | null);
    const latestTurn = world.campaigns.reduce((turn, campaign) => Math.max(turn, campaign.activeTurnNumber), 0);
    const versions = createButton(document, "Publish & versions", { kind: "quiet" });
    versions.dataset.sectionTarget = "publish";
    versionContext.replaceChildren(
      `${world.versions.length} published version${world.versions.length === 1 ? "" : "s"}${latestVersion ? ` · Latest v${latestVersion.versionNumber}` : ""}`,
      versions
    );
    const campaignLink = document.createElement("a");
    campaignLink.href = "/app/campaigns";
    campaignLink.textContent = "Manage campaigns";
    campaignContext.replaceChildren(
      `${activeCampaigns.length} active campaign${activeCampaigns.length === 1 ? "" : "s"}${world.campaigns.length !== activeCampaigns.length ? ` · ${world.campaigns.length} total` : ""}${world.campaigns.length ? ` · Turn ${latestTurn}` : ""}${latestCampaign ? ` · Latest ${latestCampaign.title}` : ""} · `,
      campaignLink
    );
  }

  function renderOverviewValidation(): void {
    if (!state) return;
    const issues = validateWorldDraft(state).issues.filter((issue) => issue.severity === "error");
    for (const { name } of fieldDefinitions) setFieldError(overviewField(name), issues.find((issue) => issue.path === `world.${name}`)?.message ?? "");
  }

  function renderOverviewExtras(): void {
    if (!state) return;
    configureJsonEditor(worldExtrasEditor.field, "world-extras", "object", worldExtras(state.draft), { section: "overview" });
    configureJsonEditor(rootExtrasEditor.field, "root-extras", "object", rootDraftExtras(state.draft), { section: "overview" });
  }

  function isReadOnly(): boolean {
    return authoritativeStatus === "archived" || state?.revision === null;
  }

  function renderFieldAvailability(): void {
    if (!state) return;
    const readOnly = authoritativeStatus === "archived";
    const disabled = state.revision === null || state.status === "saving";
    const editable = [overviewSection, sectionContent].flatMap((host) => [...host.querySelectorAll<FieldControl | ButtonControl>(CONTROL_SELECTOR)]);
    for (const control of editable) {
      // Whoever may not change a list may still look through it.
      if (control.matches('[data-collection-search], [data-action="select-item"], [data-action="switch-collection"], [data-turn-rows]')) continue;
      const field = control.matches(FIELD_SELECTOR);
      control.disabled = disabled || (readOnly && !field);
      if (field) (control as FieldControl).readonly = readOnly;
    }
    for (const control of photoControls.values()) control.update();
  }

  function renderOverviewFields(): void {
    if (!state) return;
    for (const { name } of fieldDefinitions) overviewField(name).value = state.draft.world[name];
    renderInfiniteWorldsOriginal(requiredElement<HTMLElement>(root, "[data-original-file]"), state.draft);
    renderOverviewValidation();
    renderOverviewExtras();
    renderFieldAvailability();
  }

  function renderLedger(): void {
    if (!state) return;
    const readiness = draftReadiness(state);
    const readyCount = readiness.sections.filter((section) => section.ready).length;
    ledgerRevision.textContent = state.revision === null ? "Revision Not created" : `Revision ${state.revision}`;
    ledgerReadiness.textContent = `Readiness ${readyCount === readiness.sections.length ? "Ready" : `${readyCount} of ${readiness.sections.length}`}`;
    ledgerWarnings.textContent = `Warnings ${readiness.warningCount}`;
    ledgerDetails.replaceChildren();
    for (const section of readiness.sections) {
      const row = document.createElement("p");
      row.textContent = `${section.section}: ${section.ready ? "ready" : "needs attention"}${section.issueCount ? ` · ${section.issueCount} issue${section.issueCount === 1 ? "" : "s"}` : ""}`;
      ledgerDetails.append(row);
    }
    for (const issue of readiness.campaignIssues) {
      const row = document.createElement("p");
      row.dataset.campaignIssue = "";
      row.textContent = `${issue} A campaign cannot start until this is fixed.`;
      ledgerDetails.append(row);
    }
  }

  function renderStatus(): void {
    if (!state) return;
    const hasInvalidInput = validateWorldDraft(state).issues.some((issue) => issue.severity === "error") ||
      pendingStructuredValidations.size > 0 || [...pendingJsonInputs.values()].some((input) => input.error);
    const hasConflict = state.status === "error" && state.saveError?.kind === "conflict";
    if (authoritativeStatus === "archived") editorState.textContent = "Archived worlds are read-only.";
    else if (state.revision === null) editorState.textContent = "No editable draft is available.";
    else if (state.status === "saving") editorState.textContent = "Saving draft…";
    else if (hasConflict) editorState.textContent = "Conflict — local draft preserved";
    else if (hasInvalidInput) editorState.textContent = "Invalid input — review highlighted fields";
    else if (pendingJsonInputs.size > 0) editorState.textContent = "Unsaved JSON changes";
    else if (state.status === "unsaved" || state.status === "error") editorState.textContent = "Unsaved changes";
    else editorState.textContent = "Draft saved";
    const canSave = state.status === "unsaved" || pendingStructuredValidations.size > 0 || pendingJsonInputs.size > 0 ||
      (state.status === "error" && state.saveError?.kind !== "conflict");
    saveButton.disabled = isReadOnly() || state.status === "saving" || hasConflict || !canSave;
    setDirtyGuard(!isReadOnly() && (
      pendingStructuredValidations.size > 0 || pendingJsonInputs.size > 0 || state.status === "unsaved" ||
      state.status === "saving" || state.status === "error"
    ));
    renderFieldAvailability();
    renderLedger();
    updatePublishing();
  }

  /** Text on this page that the draft does not hold: JSON that is not applied, or a value that is not valid. */
  const hasPendingInput = (): boolean => pendingStructuredValidations.size > 0 || pendingJsonInputs.size > 0;
  const isSaved = (): boolean => state?.status === "saved" && !hasPendingInput();
  const roster = (): PlayableCharacter[] => (state?.draft.playableCharacters ?? []).filter((entry): entry is PlayableCharacter => typeof entry === "object" && entry !== null);

  const publishing = mountWorldPublishing(document, { api: worldApi, refresh: refreshWorld, say: (message) => { announcement.textContent = message; }, go: navigate,
    deleted: () => { setDirtyGuard(false); reloadOnReturn(document); navigate("/app/worlds"); } });
  function updatePublishing(): void {
    if (!state || activeSection !== "publish") return;
    publishing.update({ world: { ...state.authoritativeWorld, status: authoritativeStatus ?? state.authoritativeWorld.status }, revision: state.revision, saved: isSaved(), blockers: worldPublishIssues(roster()).blocking.map((issue) => issue.message) });
  }

  function button(action: string, label: string, kind?: ButtonKind): ButtonControl {
    const result = createButton(document, label, kind ? { kind } : {});
    result.dataset.action = action;
    return result;
  }

  function renderCharacterHandoffRecovery(host: HTMLElement): void {
    if (!activeCharacterHandoff || !characterHandoffError) return;
    const recovery = document.createElement("div");
    recovery.dataset.characterHandoffError = "";
    recovery.setAttribute("role", "alert");
    const message = document.createElement("p");
    message.textContent = characterHandoffError;
    const retry = button("retry-character-result", "Retry result");
    const returnLink = document.createElement("a");
    returnLink.href = characterWorkspacePath(activeCharacterHandoff.key);
    returnLink.textContent = "Return to character workspace";
    recovery.append(message, retry, returnLink);
    host.append(recovery);
  }

  function renderPendingRemovals(host: HTMLElement, collection: DraftCollectionName): void {
    if (!state) return;
    const removals = state.pendingRemovals.filter((removal) => removal.collection === collection);
    const region = document.createElement("div");
    region.dataset.pendingRemovals = "";
    region.className = "pending-removals";
    for (const removal of removals) {
      const message = document.createElement("p");
      message.textContent = `${collectionItemSummary(COLLECTIONS[collection].kind, removal.value, removal.originalIndex)} removed.`;
      const undo = button("undo-removal", "Undo removal");
      undo.dataset.removalId = removal.id;
      message.append(" ", undo);
      region.append(message);
    }
    host.append(region);
  }

  /** The shown character's statistics and trackers. A supporting character has none of its own, unless some were kept. */
  function characterMechanics(character: Record<string, unknown>, supporting: boolean, index: number): HTMLElement[] {
    const mechanics = document.createElement("div");
    mechanics.className = "character-mechanics";
    for (const [collection, kind, label] of [["rpgStats", "stat", "Statistics"], ["defaultTriggers", "tracker", "Trackers"]] as const) {
      const value = character[collection], items = Array.isArray(value) ? value : [];
      if (supporting && !items.length) continue;
      const part = document.createElement("section"), heading = document.createElement("h4"), table = document.createElement("div");
      heading.textContent = label;
      table.dataset.mechanicsTable = collection;
      part.append(heading, table);
      renderMechanicsTable(table, { kind, items, max: MAX_CHARACTER_MECHANICS_ITEMS, onChange: (next) => updateSelectedItem(index, { [collection]: next }), rendered: renderFieldAvailability });
      mechanics.append(part);
    }
    return mechanics.childElementCount ? [mechanics] : [];
  }

  function renderRecordDetail(host: HTMLElement, spec: CollectionSpec, index: number): void {
    if (!state) return;
    const record = state.draft[spec.collection][index];
    if (record === undefined) {
      const empty = document.createElement("p");
      empty.className = "collection-empty";
      empty.textContent = `No ${spec.label.toLowerCase()} yet. Add one to begin.`;
      host.append(empty);
      return;
    }
    const detail = document.createElement("div");
    detail.className = "collection-detail";
    detail.dataset.recordDetail = "";
    const heading = document.createElement("h3");
    heading.textContent = collectionItemSummary(spec.kind, record, index);
    detail.append(heading);
    if (spec.collection === "playableCharacters" && !isReadOnly()) {
      const characterId = textValue((record as { id?: unknown }).id);
      const edit = button("edit-character", "Edit in character workspace", "primary");
      edit.dataset.characterId = characterId;
      if (characterId) detail.append(characterPhotoRegion(characterId));
      detail.append(edit);
    }

    if (spec.kind !== "asset") {
      const structured = structuredFieldsFor(spec.kind, record);
      const structuredForm = document.createElement("div");
      structuredForm.className = "structured-fields";
      for (const definition of STRUCTURED_FIELDS[spec.kind]) {
        const control = createField(document, definition.label, definition.kind === "input" ? {} : { rows: 3 });
        control.setAttribute("name", `structured.${definition.name}`);
        control.dataset.structuredField = definition.name;
        const value = structured[definition.name];
        const currentItemId = itemIdentity(spec.collection, index);
        const pending = currentItemId
          ? pendingStructuredValidations.get(structuredValidationKey(spec.collection, currentItemId, definition.name))
          : undefined;
        control.value = pending?.value ?? textValue(value);
        setFieldError(control, pending?.message ?? "");
        structuredForm.append(control);
      }
      detail.append(structuredForm);
      if (spec.kind === "character") detail.append(characterProfileSummary(document, structured.profile), ...characterMechanics(structured, (record as { campaignUse?: unknown } | null)?.campaignUse === "supporting", index));
    }

    const currentItemId = itemIdentity(spec.collection, index);
    const jsonKey = `record:${spec.collection}:${currentItemId ?? index}`;
    const advanced = jsonEditor({ title: "Advanced JSON", label: `Advanced JSON for selected ${spec.singular}`, marker: "advancedJson", key: jsonKey, rows: 12, applyAction: "apply-advanced-json" });
    advanced.element.dataset.advancedDisclosure = "";
    configureJsonEditor(advanced.field, jsonKey, "object", record, { section: activeSection, collection: spec.collection, itemId: currentItemId });
    detail.append(advanced.element);
    detail.append(button("remove-item", `Remove ${spec.singular}`, "danger"));
    host.append(detail);
  }

  function renderDefaultsEditor(host: HTMLElement): void {
    if (!state) return;
    const { element, field } = jsonEditor({ title: "World defaults JSON", label: "World defaults JSON", marker: "defaultsJson", key: "defaults", rows: 10, applyAction: "apply-defaults-json", applyLabel: "Apply defaults JSON" });
    configureJsonEditor(field, "defaults", "object", state.draft.defaults, { section: "mechanics" });
    host.append(element);
  }

  function renderCollectionJson(host: HTMLElement, collection: DraftCollectionName): void {
    if (!state || collection !== "assets") return;
    const { element, field } = jsonEditor({ title: "Assets JSON", label: "Assets JSON", marker: "collectionJson", key: "collection:assets", rows: 10, applyAction: "apply-collection-json", applyLabel: "Apply assets JSON" });
    configureJsonEditor(field, "collection:assets", "array", state.draft.assets, { section: "assets", collection: "assets" });
    host.append(element);
  }

  function renderCollectionResults(
    count: HTMLElement,
    list: HTMLElement,
    spec: CollectionSpec,
    items: unknown[],
    selected: number,
    query: string
  ): void {
    const matches = items.map((value, index) => ({
      index,
      summary: collectionItemSummary(spec.kind, value, index)
    })).filter((item) => item.summary.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
    const visible = matches.slice(0, 100);
    count.textContent = `${spec.collection === "playableCharacters" ? matches.length : visible.length} of ${items.length} items shown${matches.length !== items.length ? ` · ${matches.length} match` : ""}`;
    list.replaceChildren();
    if (spec.collection === "playableCharacters") {
      // The 100-row cap applies to the plain collection lists; character lists show every match so none is hidden.
      renderRosterLists(list, items, new Set(matches.map((item) => item.index)), selected, query.trim() !== "");
      return;
    }
    for (const item of visible) {
      const row = document.createElement("li");
      row.dataset.collectionRow = "";
      const select = button("select-item", item.summary, "quiet");
      select.dataset.itemIndex = String(item.index);
      select.setAttribute("aria-current", String(item.index === selected));
      row.append(select);
      list.append(row);
    }
  }

  function renderRosterLists(
    host: HTMLElement,
    items: unknown[],
    visible: ReadonlySet<number>,
    selected: number,
    searching: boolean
  ): void {
    const groups = groupWorldRoster(items as PlayableCharacter[]);
    for (const { list: listName, label } of ROSTER_LISTS) {
      const entries = groups[listName];
      const shown = entries.filter((item) => visible.has(item.index));
      const collapsible = listName === "availableToStory";
      const section = document.createElement(collapsible ? "details" : "section");
      section.dataset.rosterList = listName;
      if (collapsible) {
        // Collapsed by default; a search match or the author's own choice opens it.
        if (rosterAvailableOpen || (searching && shown.length > 0)) section.setAttribute("open", "");
        section.addEventListener("toggle", () => {
          if (!searching) rosterAvailableOpen = section.hasAttribute("open");
        });
      }
      const heading = document.createElement(collapsible ? "summary" : "h4");
      heading.dataset.rosterHeading = "";
      heading.textContent = label;
      const total = document.createElement("span");
      total.dataset.rosterCount = "";
      total.textContent = ` (${entries.length})`;
      heading.append(total);
      const addHost = document.createElement("div");
      addHost.className = "roster-add";
      rosterMenus.get(listName)?.dispose();
      const menu = mountMenu(document, "Add", [{ id: "blank", label: "Blank character" }, { id: "concept", label: "From a concept" }], (option) => {
        if (!isReadOnly()) beginCharacterHandoff(undefined, { preset: addPreset(listName), method: option === "concept" ? "ai" : "manual" });
      });
      menu.element.dataset.rosterAdd = listName;
      menu.element.querySelector("wa-button")!.setAttribute("aria-label", `Add to ${label}`);
      rosterMenus.set(listName, menu);
      addHost.append(menu.element);
      const rows = document.createElement("ul");
      rows.dataset.rosterRows = "";
      for (const item of shown) {
        const row = document.createElement("li");
        row.dataset.collectionRow = "";
        const select = button("select-item", textValue(item.entry.name).trim() || `Character ${item.index + 1}`, "quiet");
        select.dataset.itemIndex = String(item.index);
        select.setAttribute("aria-current", String(item.index === selected));
        const name = textValue(item.entry.name);
        if (item.entry.photoAssetId) select.prepend(characterAvatar(document, "world-roster-photo", { initials: initialsOf(name), photoAssetId: item.entry.photoAssetId }).element);
        if (item.both) {
          const badge = document.createElement("span");
          badge.className = "world-roster-badge";
          badge.textContent = "Both";
          select.append(" ", badge);
        }
        const thin = listName === "canStartAs" && isThinWorldCharacter(item.entry);
        if (thin) {
          const flag = document.createElement("span");
          flag.className = "world-roster-flag";
          flag.textContent = "Only a name so far";
          select.append(" ", flag);
        }
        row.append(select);
        const expansion = thin ? "" : characterExpansionNote(item.entry);
        if (expansion) {
          const note = document.createElement("small");
          note.className = "world-roster-note";
          note.id = `roster-note-${listName}-${item.index}`;
          note.textContent = expansion;
          select.setAttribute("aria-describedby", note.id);
          row.append(note);
        }
        rows.append(row);
      }
      if (!shown.length) {
        const empty = document.createElement("li");
        empty.className = "roster-empty";
        empty.textContent = searching && entries.length
          ? "No characters match this search."
          : items.length ? "No characters in this list yet." : "No characters yet.";
        rows.append(empty);
      }
      section.append(heading, addHost, rows);
      host.append(section);
    }
  }

  /**
   * What the roster means for publishing: without a Can start as character a world cannot be published, and one that is
   * only a name gives a warning and offers Refine.
   */
  function renderPublishChecks(host: HTMLElement): void {
    if (!state) return;
    const characters = roster(), issues = worldPublishIssues(characters);
    const panel = document.createElement("section");
    panel.dataset.publishChecks = "";
    panel.setAttribute("aria-label", "Publish checks");
    for (const blocker of issues.blocking) {
      const line = document.createElement("p");
      line.dataset.publishBlocker = blocker.code;
      line.setAttribute("role", "alert");
      line.append(`${blocker.message}. The world cannot be published until then. `);
      const add = button("add-can-start-as", "Add to Can start as");
      line.append(add);
      panel.append(line);
    }
    for (const warning of issues.warnings) {
      const entry = characters.find((candidate) => candidate.id === warning.characterId);
      if (!entry) continue;
      const line = document.createElement("p");
      line.dataset.publishWarning = warning.code;
      line.append(`${textValue(entry.name).trim()}: ${warning.message}. Publishing is still allowed. `);
      const refine = button("refine-character", "Refine with AI");
      refine.dataset.characterId = entry.id;
      refine.setAttribute("aria-label", `Refine ${textValue(entry.name).trim()} with AI`);
      line.append(refine);
      panel.append(line);
    }
    if (panel.childElementCount) host.append(panel);
  }

  function renderCollectionEditor(): void {
    if (!state || activeSection === "overview" || activeSection === "publish") return;
    const validCollections = SECTION_COLLECTIONS[activeSection];
    if (!validCollections.includes(activeCollection)) activeCollection = validCollections[0]!;
    const spec = COLLECTIONS[activeCollection];
    const items = state.draft[activeCollection];
    const selected = Math.min(selectedIndexes.get(activeCollection) ?? 0, Math.max(items.length - 1, 0));
    selectedIndexes.set(activeCollection, selected);
    const query = searches.get(activeCollection) ?? "";

    sectionContent.replaceChildren();
    const editor = document.createElement("div");
    editor.className = "collection-editor";
    editor.dataset.collectionEditor = "";
    editor.dataset.activeCollection = activeCollection;
    const toolbar = document.createElement("div");
    toolbar.className = "collection-toolbar";
    const name = document.createElement("h3");
    name.dataset.collectionName = "";
    name.textContent = spec.label;
    const switches = document.createElement("div");
    switches.className = "collection-switches";
    for (const collection of validCollections) {
      if (validCollections.length < 2) break;
      const switchButton = button("switch-collection", COLLECTIONS[collection].label);
      switchButton.dataset.collectionTarget = collection;
      switchButton.setAttribute("aria-pressed", String(collection === activeCollection));
      switches.append(switchButton);
    }
    toolbar.append(name, switches);
    // Characters are added from their own list's Add menu, so that list's preset travels with the new character.
    if (activeCollection !== "playableCharacters") toolbar.append(button("add-item", `Add ${spec.singular}`));
    else {
      toolbar.append(button("suggest-cast", "Suggest a cast"));
      if (convertibleEntities(state.draft).length) toolbar.append(button("convert-entities", "Make characters of entities"));
    }

    const master = document.createElement("div");
    master.className = "collection-master";
    const search = createField(document, `Search ${spec.label.toLowerCase()}`, { type: "search", value: query });
    search.dataset.collectionSearch = "";
    const count = document.createElement("p");
    count.dataset.resultCount = "";
    const list = document.createElement(activeCollection === "playableCharacters" ? "div" : "ol");
    list.dataset.collectionList = "";
    renderCollectionResults(count, list, spec, items, selected, query);
    master.append(search, count, list);

    const detailHost = document.createElement("div");
    detailHost.className = "collection-detail-host";
    if (activeCollection === "playableCharacters") renderCharacterHandoffRecovery(detailHost);
    renderRecordDetail(detailHost, spec, selected);
    renderPendingRemovals(detailHost, activeCollection);
    editor.append(toolbar, master, detailHost);
    if (activeCollection === "playableCharacters") renderPublishChecks(sectionContent);
    sectionContent.append(editor);
    if (activeSection === "mechanics") renderDefaultsEditor(sectionContent);
    renderCollectionJson(sectionContent, activeCollection);
    renderFieldAvailability();
  }

  function renderSection(): void {
    for (const navigation of sectionIndex.querySelectorAll<HTMLElement>("[data-section-target]")) {
      if (navigation.dataset.sectionTarget === activeSection) navigation.setAttribute("aria-current", "page");
      else navigation.removeAttribute("aria-current");
    }
    overviewSection.hidden = activeSection !== "overview";
    collectionSection.hidden = activeSection === "overview";
    if (activeSection === "overview") {
      collectionSection.dataset.editorSection = "characters";
      return;
    }
    collectionSection.dataset.editorSection = activeSection;
    sectionHeading.textContent = SECTION_LABELS[activeSection];
    sectionDescription.textContent = SECTION_DESCRIPTIONS[activeSection];
    const extra = activeSection === "publish" ? publishing.element : activeSection === "assets" ? cover?.element : undefined;
    // Left in place when it is already there, because moving it would take the focus away.
    if (sectionExtra.firstElementChild !== (extra ?? null)) sectionExtra.replaceChildren(...(extra ? [extra] : []));
    if (activeSection === "publish") {
      sectionContent.replaceChildren();
      updatePublishing();
      return;
    }
    activeCollection = SECTION_COLLECTIONS[activeSection][0]!;
    renderCollectionEditor();
  }

  function adoptWorld(world: WorldAggregate): void {
    authoritativeStatus = world.status;
    cover ??= mountWorldCover(document, worldId, { api: worldApi, library: openImageLibrary });
    cover.update(world.imageUrl, world.status === "archived");
    state = createWorldEditorState(world);
    rememberSavedCharacters(state.draft);
    renderWorldContext(world);
    pendingStructuredValidations.clear();
    pendingJsonInputs.clear();
    activeCharacterHandoff = null;
    characterHandoffError = null;
    characterHandoffResultInvalid = false;
    placedProposal = null;
    resetItemIdentities(state.draft);
    main.setAttribute("aria-busy", "false");
    loadState.replaceChildren();
    if (world.draftRevision === null) {
      const blockedState = document.createElement("section");
      blockedState.dataset.noEditableDraft = "";
      const heading = document.createElement("h2");
      heading.textContent = "No editable draft is available";
      const guidance = document.createElement("p");
      guidance.textContent = "This world has no draft to edit. You can still use its published versions.";
      blockedState.append(heading, guidance);
      loadState.append(blockedState);
    }
    conflictHost.replaceChildren();
    authoringCharacterActions.replaceChildren();
    announcement.textContent = creationMessage;
    creationMessage = "";
    renderOverviewFields();
    renderSection();
    renderStatus();
  }

  function renderLoadError(error: unknown): void {
    main.setAttribute("aria-busy", "false");
    for (const { name } of fieldDefinitions) overviewField(name).disabled = true;
    saveButton.disabled = true;
    loadState.replaceChildren();
    const heading = document.createElement("h2");
    const guidance = document.createElement("p");
    const notFound = error instanceof WorldEditorApiError && error.kind === "not_found";
    heading.textContent = notFound ? "World not found" : "The World Editor could not be loaded.";
    guidance.textContent = notFound
      ? "This world is unavailable or is not owned by the current account."
      : "Check that Nexus is running, then try again.";
    loadState.append(heading, guidance);
    editorState.textContent = heading.textContent;
    if (!notFound) {
      const retry = button("retry-load", "Try again");
      retry.addEventListener("click", () => void requestWorld(), { once: true });
      loadState.append(retry);
    }
  }

  /** After a change that was not made to the draft. Edits that are not saved stay on the page. */
  async function refreshWorld(message: string): Promise<void> {
    const world = await loadWorld(worldId);
    if (disposed || !state) return;
    if (isSaved()) adoptWorld(world);
    else {
      authoritativeStatus = world.status;
      state = { ...state, authoritativeWorld: world };
      renderWorldContext(world);
      renderStatus();
    }
    announcement.textContent = message;
  }

  async function requestWorld(): Promise<void> {
    loadController?.abort(new DOMException("World request replaced", "AbortError"));
    const controller = new AbortController();
    loadController = controller;
    main.setAttribute("aria-busy", "true");
    editorState.textContent = "Loading world editor…";
    loadState.replaceChildren();
    try {
      const world = await loadWorld(worldId, controller.signal);
      if (!disposed && loadController === controller && !controller.signal.aborted) {
        disposePhotoControls();
        adoptWorld(world);
        recoverCharacterHandoffPointer();
        if (returningJobId && dependencies.authoringJobsApi) await receiveReviewedCharacter(dependencies.authoringJobsApi, returningJobId, controller.signal);
      }
    } catch (error) {
      if (!disposed && loadController === controller && !controller.signal.aborted) renderLoadError(error);
    }
  }

  /** Shows where a character landed in its list. */
  function showReturnedCharacter(characterId: string): void {
    if (!state) return;
    activeSection = "characters";
    activeCollection = "playableCharacters";
    // A returned character takes the place of its entry or comes last, so the other entries keep their identities.
    const identities = itemIdentities.get("playableCharacters") ?? [];
    while (identities.length < state.draft.playableCharacters.length) identities.push(createItemIdentity());
    itemIdentities.set("playableCharacters", identities);
    const index = state.draft.playableCharacters.findIndex((entry) => (entry as { id?: unknown } | null)?.id === characterId);
    selectedIndexes.set("playableCharacters", Math.max(index, 0));
    const shown = state.draft.playableCharacters[index] as PlayableCharacter | undefined;
    if (shown) {
      // The collapsed list opens when it is the only one that holds the character.
      const placed = groupWorldRoster([shown]);
      if (placed.availableToStory.length && !placed.canStartAs.length) rosterAvailableOpen = true;
    }
    renderSection();
    renderStatus();
  }

  const savedCharacterMessage = (name: string, added: boolean): string =>
    `${name} was ${added ? "added to" : "updated in"} the world draft and saved.`;
  const unsavedCharacterMessage = (name: string): string =>
    `${name} is in the draft with your other unsaved changes. Press Save draft to keep them.`;
  /** Putting the character in draws the page again, so text that the draft does not hold comes first. */
  const waitingCharacterMessage = (name: string): string =>
    `${name} is not in the draft yet. First apply, correct or discard the changes on this page that the draft does not hold.`;

  /** The draft on this page with the character in it: in place of the entry with its ID, or as a new entry. */
  function draftWithCharacter(current: WorldEditorState, candidate: PlayableCharacter): EditableWorldDraft {
    const entry = roster().find(({ id }) => id === candidate.id) ?? null;
    return applyWorldEditorCharacterResult({
      draft: current.draft,
      session: { mode: entry ? "edit" : "create", candidate: entry },
      result: { status: "accepted", candidate }
    });
  }

  /** The saved draft holds the character, so a reload of the page must not bring its proposal back. */
  function forgetReturningProposal(): void {
    returningJobId = null;
    authoringApply = null;
    if (!pageView.location?.href) return;
    const url = new URL(pageView.location.href);
    if (!url.searchParams.has("authoringCharacter")) return;
    url.searchParams.delete("authoringCharacter");
    pageView.history.replaceState(pageView.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }

  function completePlacedProposal(): void {
    const proposal = placedProposal;
    if (!proposal) return;
    placedProposal = null;
    forgetReturningProposal();
    // An open proposal counts toward the limit of proposals until it expires. The character is safe without it.
    void dependencies.authoringJobsApi?.discardAuthoringJob(proposal.jobId, { expectedRevision: proposal.expectedRevision }).catch(() => undefined);
  }

  /** Says why the character is not in the draft yet, next to the button that puts it there. */
  function offerReviewedCharacter(message: string, label: string, accept: () => void): void {
    const reason = document.createElement("p"), action = button("apply-authoring-character", label, "primary");
    reason.textContent = message;
    action.addEventListener("click", () => {
      if (hasPendingInput()) { focusPendingInput(); return; }
      authoringCharacterActions.replaceChildren();
      accept();
    });
    authoringCharacterActions.replaceChildren(reason, action);
    announcement.textContent = message;
  }

  /** The author accepted this character in the workspace, so it goes into the draft and is saved without another step. */
  async function receiveReviewedCharacter(api: AuthoringJobsApi, jobId: string, signal: AbortSignal): Promise<void> {
    let job: AuthoringJobView;
    try {
      job = await api.loadAuthoringJob(jobId, signal);
    } catch {
      if (!disposed && !signal.aborted) announcement.textContent = PROPOSAL_UNAVAILABLE;
      return;
    }
    if (disposed || signal.aborted || !state) return;
    if (job.kind !== "character" || job.target.kind !== "world_draft" || job.target.worldId !== worldId) {
      announcement.textContent = "This proposal belongs to a different world. The current draft was not changed.";
      return;
    }
    const request = authoringApply?.jobId === job.id ? authoringApply : null;
    if (job.status === "applied") {
      // The draft that was just loaded holds the character already.
      forgetReturningProposal();
      const applied = roster().find(({ id }) => id === (request?.input.content as PlayableCharacter | undefined)?.id);
      if (applied) { showReturnedCharacter(applied.id); announcement.textContent = `${applied.name} is saved in the world draft.`; }
      return;
    }
    const reviewed = job.reviewedContent;
    if (!reviewed || ["cancelled", "expired", "failed"].includes(job.status)) { announcement.textContent = PROPOSAL_UNAVAILABLE; return; }
    if (isReadOnly()) { announcement.textContent = "This world is read-only. The reviewed character was not added."; return; }
    await bringInReviewedCharacter(api, job, reviewed);
  }

  async function bringInReviewedCharacter(api: AuthoringJobsApi, job: AuthoringJobView, reviewed: PlayableCharacter): Promise<void> {
    if (disposed || !state) return;
    if (hasPendingInput()) {
      offerReviewedCharacter(waitingCharacterMessage(reviewed.name), "Use the reviewed character", () => void bringInReviewedCharacter(api, job, reviewed));
      return;
    }
    const request = authoringApply?.jobId === job.id ? authoringApply : null;
    if (!applyRefused && job.canApply && job.reviewedStageIds?.length && state.status === "saved" &&
        job.target.kind === "world_draft" && state.revision === job.target.expectedRevision &&
        !duplicateNameOf(roster(), reviewed.name, reviewed.id)) {
      await applyReviewedCharacter(api, job, reviewed, request ?? {
        jobId: job.id,
        input: { expectedRevision: job.revision, idempotencyKey: crypto.randomUUID(), selectedStageIds: [...job.reviewedStageIds], content: structuredClone(reviewed) }
      });
    } else placeReviewedCharacter(job, reviewed);
  }

  /** Nexus puts the character into the saved draft. The page waits for it, as it does for a save. */
  async function applyReviewedCharacter(api: AuthoringJobsApi, job: AuthoringJobView, reviewed: PlayableCharacter, request: NonNullable<typeof authoringApply>): Promise<void> {
    if (disposed || !state || isReadOnly() || state.status === "saving") return;
    const before = state.status, added = !roster().some(({ id }) => id === reviewed.id);
    authoringApply = request;
    state = beginDraftSave(state);
    announcement.textContent = "Saving the reviewed character…";
    renderStatus();
    let receipt: AuthoringApplyReceipt;
    try {
      receipt = await api.applyAuthoringJob(request.jobId, request.input);
    } catch (error) {
      if (disposed) return;
      state = { ...state, status: before };
      const kind = error instanceof AuthoringJobsApiError ? error.kind : "request_failed";
      // The draft is loaded again then, so the fields stay off until it is here.
      const reload = kind === "conflict" && isSaved();
      if (!reload) renderStatus();
      if (kind === "not_found") announcement.textContent = PROPOSAL_UNAVAILABLE;
      else if (kind !== "conflict") {
        offerReviewedCharacter(`Nexus did not confirm that ${reviewed.name} was saved.`, "Try again", () => void applyReviewedCharacter(api, job, reviewed, request));
      } else {
        // The draft or the proposal changed since the page loaded them.
        authoringApply = null;
        applyRefused = true;
        if (reload) await requestWorld();
        else placeReviewedCharacter(job, reviewed);
      }
      return;
    }
    if (disposed) return;
    forgetReturningProposal();
    if (before === "saved") {
      state = { ...state, status: before };
      await requestWorld();
      if (disposed || (state.revision ?? 0) < receipt.draftRevision) return;
      showReturnedCharacter(reviewed.id);
      announcement.textContent = savedCharacterMessage(reviewed.name, added);
      return;
    }
    // Changes that were made here while the answer was missing stay, on top of the revision that holds the character.
    const world = await loadWorld(worldId).catch(() => null);
    if (disposed) return;
    const saved = world?.draftContent?.playableCharacters.find((entry) => (entry as { id?: unknown } | null)?.id === reviewed.id);
    try {
      if (!world || !saved || world.draftRevision !== receipt.draftRevision) throw new Error("The draft changed again.");
      if (changedInDraft(job, reviewed)) {
        state = { ...state, authoritativeWorld: world, revision: world.draftRevision, status: before };
        renderStatus();
        offerReviewedCharacter(`${reviewed.name} is saved, but it also changed on this page. Save draft keeps the version on this page. Use the version from the workspace instead?`,
          "Use the reviewed character", () => placeReviewedCharacter(job, saved as PlayableCharacter, true));
        return;
      }
      state = { ...replaceWorldDraft(state, draftWithCharacter(state, saved as PlayableCharacter)), authoritativeWorld: world, revision: world.draftRevision };
      showReturnedCharacter(reviewed.id);
      announcement.textContent = `${reviewed.name} is saved. Your other changes are not; press Save draft to keep them.`;
    } catch {
      state = { ...state, status: before };
      renderStatus();
      announcement.textContent = `${reviewed.name} is saved. Your other changes are still on this page; copy them before you reload the draft.`;
    }
  }

  /** Whether the draft on this page has another version of the character than the workspace opened and than it returned. */
  function changedInDraft(job: AuthoringJobView, reviewed: PlayableCharacter): boolean {
    const current = roster().find(({ id }) => id === reviewed.id);
    const opened = job.request?.kind === "character" ? job.request.content.playableCharacters.find(({ id }) => id === reviewed.id) : undefined;
    if (current && sameWorldCharacter(current, reviewed)) return false;
    return opened ? !sameWorldCharacter(current, opened) : current !== undefined;
  }

  /** Puts the character into the draft on this page, for a draft that holds other changes or has moved on. */
  function placeReviewedCharacter(job: AuthoringJobView, reviewed: PlayableCharacter, confirmed = false): void {
    if (disposed || !state || isReadOnly() || state.status === "saving") return;
    const current = roster().find(({ id }) => id === reviewed.id);
    const same = current !== undefined && sameWorldCharacter(current, reviewed);
    if (!confirmed && changedInDraft(job, reviewed)) {
      offerReviewedCharacter(current
        ? `${current.name} changed in this draft after you opened the character workspace. Use the version from the workspace instead?`
        : `${reviewed.name} is no longer in this draft. Add the version from the workspace?`,
      "Use the reviewed character", () => placeReviewedCharacter(job, reviewed, true));
      return;
    }
    const wasSaved = state.status === "saved";
    if (!same) {
      try {
        state = replaceWorldDraft(state, draftWithCharacter(state, reviewed));
      } catch (error) {
        offerReviewedCharacter(error instanceof DuplicateCharacterNameError
          ? `${error.message}. Rename one of the two, then try again.`
          : `${reviewed.name} could not be added. The roster may be full.`,
        "Try again", () => placeReviewedCharacter(job, reviewed, confirmed));
        return;
      }
    }
    // A proposal that Nexus applied already has nothing left to complete.
    if (returningJobId) placedProposal = { jobId: job.id, expectedRevision: job.revision };
    showReturnedCharacter(reviewed.id);
    if (!wasSaved) announcement.textContent = unsavedCharacterMessage(reviewed.name);
    else if (same) {
      completePlacedProposal();
      announcement.textContent = `${reviewed.name} is saved in the world draft.`;
    } else void saveDraft(savedCharacterMessage(reviewed.name, !current));
  }

  function renderConflict(): void {
    conflictHost.replaceChildren();
    const region = document.createElement("section");
    region.className = "save-conflict";
    region.dataset.saveConflict = "";
    region.setAttribute("aria-labelledby", "save-conflict-title");
    const heading = document.createElement("h2");
    heading.id = "save-conflict-title";
    heading.tabIndex = -1;
    heading.textContent = "This draft changed elsewhere";
    const message = document.createElement("p");
    message.textContent = "Your fields are still here. Preserve a copy, or reload the authoritative draft before continuing.";
    const actions = document.createElement("div");
    actions.className = "save-conflict-actions";
    for (const [action, label] of [["copy-unsaved-draft", "Copy unsaved draft"], ["download-unsaved-draft", "Download unsaved draft"], ["reload-authoritative-draft", "Reload authoritative draft"]] as const) {
      actions.append(button(action, label));
    }
    region.append(heading, message, actions);
    conflictHost.append(region);
    heading.focus();
  }

  function focusPendingJsonInput(pending: PendingJsonInput): void {
    const selectedItemId = pending.collection
      ? itemIdentity(pending.collection, selectedIndexes.get(pending.collection) ?? 0)
      : undefined;
    const alreadyRendered = activeSection === pending.section &&
      (!pending.collection || (activeCollection === pending.collection && (!pending.itemId || selectedItemId === pending.itemId)));
    if (!alreadyRendered) {
      activeSection = pending.section;
      renderSection();
      if (pending.collection) {
        activeCollection = pending.collection;
        if (pending.itemId) {
          const index = itemIdentities.get(pending.collection)?.indexOf(pending.itemId) ?? -1;
          if (index >= 0) selectedIndexes.set(pending.collection, index);
        }
        renderCollectionEditor();
      }
    }
    const control = jsonControl(pending.key);
    control?.closest("details")?.setAttribute("open", "");
    control?.focus();
    announcement.textContent = pending.error ?? APPLY_JSON_FIRST;
  }

  /** Leads to the first text that the draft does not hold. False when there is none. */
  function focusPendingInput(): boolean {
    const pendingJson = pendingJsonInputs.values().next().value as PendingJsonInput | undefined;
    if (pendingJson) {
      focusPendingJsonInput(pendingJson);
      return true;
    }
    const pendingStructuredValidation = firstPendingStructuredValidation();
    if (pendingStructuredValidation) {
      const section = (Object.entries(SECTION_COLLECTIONS) as Array<[ListSection, DraftCollectionName[]]>).find(([, collections]) => collections.includes(pendingStructuredValidation.collection))?.[0];
      if (section) {
        activeSection = section;
        renderSection();
        activeCollection = pendingStructuredValidation.collection;
        const pendingIndex = itemIdentities.get(activeCollection)?.indexOf(pendingStructuredValidation.itemId) ?? -1;
        if (pendingIndex < 0) return true;
        selectedIndexes.set(activeCollection, pendingIndex);
        renderCollectionEditor();
      }
      sectionContent.querySelector<HTMLElement>(
        `[data-structured-field="${pendingStructuredValidation.field}"]`
      )?.focus();
      announcement.textContent = pendingStructuredValidation.message;
      return true;
    }
    return false;
  }

  async function saveDraft(savedMessage = "Draft saved."): Promise<void> {
    if (!state || isReadOnly() || state.status === "saving") return;
    renderOverviewValidation();
    const firstError = validateWorldDraft(state).issues.find((issue) => issue.severity === "error");
    if (firstError) {
      form.querySelector<HTMLElement>(`[name="${firstError.path}"]`)?.focus();
      announcement.textContent = firstError.message;
      renderStatus();
      return;
    }
    if (focusPendingInput()) return;
    if (state.status === "saved") return;
    saveController?.abort(new DOMException("Draft save replaced", "AbortError"));
    const controller = new AbortController();
    saveController = controller;
    // A photo on its way changes the revision and the character that this save sends.
    for (const control of photoControls.values()) {
      await control.settled();
      if (disposed || saveController !== controller) return;
    }
    const expectedRevision = state.revision;
    if (expectedRevision === null) return;
    state = beginDraftSave(state);
    announcement.textContent = "Saving draft…";
    renderStatus();
    try {
      const result = await saveWorldDraft(worldId, expectedRevision, state.draft, controller.signal);
      if (disposed || saveController !== controller || controller.signal.aborted) return;
      state = completeDraftSave(state, result);
      renderWorldContext(state.authoritativeWorld);
      // The save holds what a character session returned. Its older draft must not come back.
      const returned = characterHandoffPointerStore?.read(worldId);
      if (returned && placedProposal) endCharacterSession(returned);
      else if (returned) clearCharacterHandoffPointer(returned);
      completePlacedProposal();
      rememberSavedCharacters(state.draft);
      resetItemIdentities(state.draft);
      conflictHost.replaceChildren();
      renderOverviewFields();
      renderSection();
      renderStatus();
      announcement.textContent = savedMessage;
    } catch (error) {
      if (disposed || saveController !== controller || controller.signal.aborted) return;
      const kind = error instanceof WorldEditorApiError ? error.kind : "request_failed";
      const message = error instanceof Error ? error.message : "The draft could not be saved.";
      state = failDraftSave(state, kind, message);
      renderStatus();
      if (kind === "conflict") {
        announcement.textContent = "Save conflict. Your unsaved draft has been preserved.";
        renderConflict();
      } else {
        announcement.textContent = "The draft could not be saved. Your changes are still here; try again.";
      }
    }
  }

  function beginCharacterHandoff(characterId?: string, options?: { preset?: CharacterWorkspacePreset; method?: CharacterMethod }): void {
    if (!state || state.revision === null || isReadOnly()) return;
    if (!characterSessionStore) {
      announcement.textContent = "Character editing is unavailable in this browser session. Your world draft is unchanged.";
      return;
    }
    try {
      const session = beginWorldEditorCharacterSession({
        store: characterSessionStore,
        worldId,
        workflowId: characterWorkflowIdFactory(),
        revision: state.revision,
        draft: state.draft,
        saved: state.status === "saved",
        ...(characterId ? { characterId } : {}),
        ...(options ? { options } : {})
      });
      const pointer = { key: session.key, workflowId: session.workflowId };
      if (characterHandoffPointerStore && !characterHandoffPointerStore.write(worldId, pointer)) {
        announcement.textContent = "The character workspace could not preserve a safe return pointer. Your world draft is unchanged; try again.";
        return;
      }
      activeCharacterHandoff = pointer;
      characterHandoffError = null;
      characterHandoffResultInvalid = false;
      navigate(characterWorkspacePath(session.key));
    } catch {
      announcement.textContent = "The character workspace could not be opened. Your world draft is unchanged; try again.";
    }
  }

  function resetInvalidCharacterHandoff(): void {
    if (!activeCharacterHandoff || !characterSessionStore) return;
    const destination = characterWorkspacePath(activeCharacterHandoff.key);
    const reset = characterSessionStore.resetInvalidResult(
      activeCharacterHandoff.key,
      "world-editor",
      activeCharacterHandoff.workflowId
    );
    if (!reset) {
      characterHandoffError = "The invalid character result could not be safely removed. Your draft and handoff are unchanged; try again.";
      renderCollectionEditor();
      return;
    }
    characterHandoffError = null;
    characterHandoffResultInvalid = false;
    navigate(destination);
  }

  function clearCharacterHandoffPointer(pointer: WorldEditorCharacterHandoffPointer): void {
    characterHandoffPointerStore?.clear(worldId, pointer);
  }

  /** Ends a session whose character came back through its proposal. */
  function endCharacterSession(pointer: WorldEditorCharacterHandoffPointer): void {
    characterSessionStore?.complete(pointer.key, pointer.workflowId, { status: "cancelled" });
    characterSessionStore?.consume(pointer.key, "world-editor", pointer.workflowId);
    clearCharacterHandoffPointer(pointer);
  }

  function recoverCharacterHandoffPointer(): void {
    if (!state || !characterSessionStore || !characterHandoffPointerStore) return;
    const pointer = characterHandoffPointerStore.read(worldId);
    if (!pointer) return;
    activeCharacterHandoff = pointer;
    const session = characterSessionStore.load(pointer.key);
    activeSection = "characters";
    activeCollection = "playableCharacters";
    if (!session && returningJobId) {
      // The proposal holds the character, and the saved draft stands for the rest.
      activeCharacterHandoff = null;
      clearCharacterHandoffPointer(pointer);
      renderSection();
      return;
    }
    if (!session) {
      characterHandoffError = "Character session unavailable. It may have expired or been removed. The authoritative world draft is unchanged.";
      clearCharacterHandoffPointer(pointer);
      renderSection();
      renderStatus();
      return;
    }
    if (session.origin !== "world-editor" || session.workflowId !== pointer.workflowId ||
        session.expectedWorldRevision === null || session.parentRoute !== `/app/worlds/${encodeURIComponent(worldId)}`) {
      characterHandoffError = "This character handoff does not match this world editor. It was not applied; the stored session is preserved for safe recovery.";
      clearCharacterHandoffPointer(pointer);
      renderSection();
      renderStatus();
      return;
    }
    // A draft without unsaved changes is the one that was just loaded, which may have moved on since.
    if (!session.parentSaved && !sameJson(state.draft, session.parentDraft)) {
      state = {
        ...replaceWorldDraft(state, session.parentDraft),
        revision: session.expectedWorldRevision
      };
    }
    resetItemIdentities(state.draft);
    renderOverviewFields();
    if (!returningJobId) { consumeCharacterHandoff(); return; }
    // The character itself comes from its proposal. The session stays only for changes that are not saved yet.
    activeCharacterHandoff = null;
    if (state.status === "saved") endCharacterSession(pointer);
    renderSection();
    renderStatus();
  }

  function consumeCharacterHandoff(): void {
    if (!state || !activeCharacterHandoff || !characterSessionStore) return;
    const pointer = activeCharacterHandoff;
    const pending = characterSessionStore.peek(
      pointer.key,
      "world-editor",
      pointer.workflowId
    );
    activeSection = "characters";
    activeCollection = "playableCharacters";
    if (!pending) {
      characterHandoffError = "This character session has not returned a result yet. Your unsaved draft is preserved; return to the character workspace or retry after it completes.";
      renderSection();
      renderStatus();
      return;
    }
    if (pending.status === "invalid") {
      characterHandoffResultInvalid = true;
      characterHandoffError = "The stored character result is invalid and could not be recovered. It was not applied or removed; return to the character workspace to review the handoff.";
      renderSection();
      renderStatus();
      return;
    }

    if (pending.result.status === "accepted" && hasPendingInput()) {
      characterHandoffResultInvalid = false;
      characterHandoffError = waitingCharacterMessage(pending.result.candidate.name);
      renderSection();
      renderStatus();
      return;
    }
    // The draft on this page already holds the unsaved changes of the session, and any that were made here since.
    const wasSaved = state.status === "saved";
    let nextDraft = state.draft;
    if (pending.result.status === "accepted") {
      try {
        nextDraft = applyWorldEditorCharacterResult({
          draft: nextDraft,
          session: pending.session,
          result: pending.result
        });
      } catch (error) {
        characterHandoffResultInvalid = false;
        characterHandoffError = error instanceof DuplicateCharacterNameError
          ? `${error.message}. The result is preserved; rename it in the character workspace.`
          : pending.session.mode === "edit"
          ? "This character could not be updated because the roster changed. The result is preserved; retry it or return to the character workspace."
          : "This character could not be added because it is invalid, duplicated, or the roster is full. The result is preserved; adjust the roster and retry it, or return to the character workspace.";
        renderSection();
        renderStatus();
        return;
      }
    }

    const consumed = characterSessionStore.consume(
      activeCharacterHandoff.key,
      "world-editor",
      activeCharacterHandoff.workflowId
    );
    if (!consumed) {
      characterHandoffResultInvalid = false;
      characterHandoffError = "The character result could not be applied. It may still be recoverable; retry it or return to the character workspace.";
      renderSection();
      renderStatus();
      return;
    }
    clearCharacterHandoffPointer(pointer);
    activeCharacterHandoff = null;
    characterHandoffError = null;
    characterHandoffResultInvalid = false;
    if (pending.result.status !== "accepted") {
      renderSection();
      renderStatus();
      return;
    }
    const { candidate } = pending.result, opened = pending.session.candidate;
    const changedHere = opened !== null && !sameWorldCharacter(roster().find(({ id }) => id === opened.id), opened);
    state = replaceWorldDraft(state, nextDraft);
    showReturnedCharacter(candidate.id);
    if (wasSaved && !changedHere) void saveDraft(savedCharacterMessage(candidate.name, opened === null));
    else {
      announcement.textContent = changedHere
        ? `${candidate.name} changed in this draft while the character workspace was open. The version from the workspace is in the draft now. Press Save draft to keep it.`
        : unsavedCharacterMessage(candidate.name);
    }
  }

  function updateSelectedStructuredField(target: FieldControl): void {
    if (!state || activeSection === "overview" || activeSection === "publish") return;
    const spec = COLLECTIONS[activeCollection];
    if (spec.kind === "asset") return;
    const index = selectedIndexes.get(activeCollection) ?? 0;
    const original = state.draft[activeCollection][index];
    if (original === undefined) return;
    const field = target.dataset.structuredField!;
    const currentItemId = itemIdentity(activeCollection, index);
    if (!currentItemId) return;
    const validationKey = structuredValidationKey(activeCollection, currentItemId, field);
    let value: unknown = target.value;
    let validationMessage: string | undefined;
    if (spec.kind === "stat" && field === "value" && typeof structuredFieldsFor("stat", original).value === "number") {
      const numericValue = target.value.trim() === "" ? Number.NaN : Number(target.value);
      if (!Number.isFinite(numericValue)) validationMessage = "Enter a valid number.";
      else value = numericValue;
    }
    if (validationMessage) {
      pendingStructuredValidations.set(validationKey, {
        collection: activeCollection,
        itemId: currentItemId,
        field,
        value: target.value,
        message: validationMessage
      });
      setFieldError(target, validationMessage);
      renderStatus();
      return;
    }
    pendingStructuredValidations.delete(validationKey);
    setFieldError(target, "");
    updateSelectedItem(index, { [field]: value });
  }

  /** Writes fields of the shown entry into the draft, and into its JSON unless that holds changes of its own. */
  function updateSelectedItem(index: number, changes: Record<string, unknown>): void {
    const { kind } = COLLECTIONS[activeCollection];
    if (!state || isReadOnly() || state.status === "saving" || kind === "asset") return;
    const before = state.draft[activeCollection][index];
    const merged = mergeStructuredFields(kind, before, changes);
    state = updateCollectionItem(state, activeCollection, index, merged);
    if (kind === "character" && rosterLine(before) !== rosterLine(merged)) refreshRoster();
    const advanced = sectionContent.querySelector<FieldControl>("[data-advanced-json]");
    if (advanced && !pendingJsonInputs.has(advanced.dataset.jsonEditorKey ?? "")) {
      advanced.value = serializeAdvancedJson(merged);
    }
    announcement.textContent = "";
    conflictHost.replaceChildren();
    renderStatus();
  }

  const onInput = (event: Event) => {
    const target = (event.target as Element | null)?.closest?.<FieldControl>(FIELD_SELECTOR);
    if (!state || !target) return;
    if (target.dataset.collectionSearch !== undefined) {
      searches.set(activeCollection, target.value);
      const count = sectionContent.querySelector<HTMLElement>("[data-result-count]");
      const list = sectionContent.querySelector<HTMLElement>("[data-collection-list]");
      if (count && list) {
        const items = state.draft[activeCollection];
        const selected = selectedIndexes.get(activeCollection) ?? 0;
        renderCollectionResults(count, list, COLLECTIONS[activeCollection], items, selected, target.value);
        renderFieldAvailability();
      }
      return;
    }
    if (isReadOnly() || state.status === "saving") return;
    if (target.dataset.jsonEditorKey && target.dataset.jsonShape) {
      const key = target.dataset.jsonEditorKey, shape = target.dataset.jsonShape as AdvancedJsonShape;
      const pending: PendingJsonInput = {
        key,
        raw: target.value,
        shape,
        error: parseAdvancedJson(target.value, shape).error ?? null,
        section: target.dataset.jsonSection as EditorSection,
        collection: target.dataset.jsonCollection as DraftCollectionName | undefined,
        itemId: target.dataset.jsonItemId
      };
      pendingJsonInputs.set(key, pending);
      showJsonState(target, pending);
      renderStatus();
      return;
    }
    if (target.dataset.structuredField) {
      updateSelectedStructuredField(target);
      return;
    }
    const match = /^world\.(.+)$/.exec(target.getAttribute("name") ?? "");
    const field = match?.[1] as OverviewField | undefined;
    if (!field || !fieldDefinitions.some((definition) => definition.name === field)) return;
    state = editWorldDraft(state, ["world", field], target.value);
    renderOverviewValidation();
    announcement.textContent = "";
    conflictHost.replaceChildren();
    renderStatus();
  };

  /** The list was drawn again, so the button that opened a dialog is gone and cannot take the focus back. */
  const focusSelectedCharacter = () => focusWhenReady(sectionContent.querySelector<HTMLElement>(`[data-action="select-item"][data-item-index="${selectedIndexes.get("playableCharacters")}"]`));

  function addSuggestedCast(characters: PlayableCharacter[]): void {
    if (!state) return;
    state = replaceWorldDraft(state, { ...state.draft, playableCharacters: [...state.draft.playableCharacters, ...characters] });
    itemIdentities.get("playableCharacters")?.push(...characters.map(() => createItemIdentity()));
    selectedIndexes.set("playableCharacters", state.draft.playableCharacters.length - characters.length);
    renderCollectionEditor();
    renderStatus();
    announcement.textContent = `${characters.length} ${characters.length === 1 ? "character" : "characters"} added to the draft. Save the draft to keep them.`;
  }

  const suggestCast = (opener: HTMLElement) => openCastSuggestions(document, {
    content: () => state!.draft as unknown as WorldContent,
    suggest: (content, count, direction, signal) => castApi().suggestCastPreview({ content, count, ...(direction ? { direction } : {}) }, signal),
    expand: (content, seed, signal) => castApi().generateCharacterPreview({ content, prompt: seed.concept, seed, campaignUse: "supporting" }, signal),
    add: addSuggestedCast,
    closed: (added) => { if (added) void focusSelectedCharacter(); }
  }, opener);

  const convertEntities = (opener: HTMLElement) => openEntityConversion(document, state!.draft, (next, count) => {
    const first = state!.draft.playableCharacters.length;
    state = replaceWorldDraft(state!, next);
    itemIdentities.get("playableCharacters")?.push(...Array.from({ length: count }, () => createItemIdentity()));
    selectedIndexes.set("playableCharacters", first);
    rosterAvailableOpen = true;
    renderCollectionEditor();
    renderStatus();
    void focusSelectedCharacter();
    announcement.textContent = `${count} ${count === 1 ? "entity has" : "entities have"} a character now. Save the draft to keep this.`;
  }, opener);

  const onClick = (event: Event) => {
    const target = event.target;
    if (!(target instanceof pageView.Element)) return;
    const sectionButton = target.closest<HTMLElement>("wa-button[data-section-target]");
    if (sectionButton?.dataset.sectionTarget && state) {
      activeSection = sectionButton.dataset.sectionTarget as EditorSection;
      renderSection();
      return;
    }
    const actionButton = target.closest<HTMLElement>("wa-button[data-action]");
    const action = actionButton?.dataset.action;
    if (action === "save-draft") void saveDraft();
    if (action === "toggle-ledger") {
      const expanded = ledgerToggle.getAttribute("aria-expanded") === "true";
      ledgerToggle.setAttribute("aria-expanded", String(!expanded));
      ledgerDetails.hidden = expanded;
    }
    if (!state) return;
    if (action === "switch-collection" && actionButton?.dataset.collectionTarget) {
      activeCollection = actionButton.dataset.collectionTarget as DraftCollectionName;
      renderCollectionEditor();
    }
    if (action === "select-item" && actionButton?.dataset.itemIndex) {
      const { itemIndex } = actionButton.dataset, listName = actionButton.closest<HTMLElement>("[data-roster-list]")?.dataset.rosterList;
      selectedIndexes.set(activeCollection, Number(itemIndex));
      renderCollectionEditor();
      // The list is drawn again, so the focus and the place in a long list are given back.
      const list = listName ? sectionContent.querySelector(`[data-roster-list="${listName}"]`) : sectionContent;
      list?.querySelector<HTMLElement>(`[data-action="select-item"][data-item-index="${itemIndex}"]`)?.focus();
    }
    if (action === "add-item" && !isReadOnly()) {
      state = addCollectionItem(state, activeCollection, {});
      itemIdentities.get(activeCollection)?.push(createItemIdentity());
      selectedIndexes.set(activeCollection, state.draft[activeCollection].length - 1);
      announcement.textContent = "";
      renderCollectionEditor();
      renderStatus();
    }
    if (action === "add-can-start-as" && !isReadOnly()) {
      rosterMenus.get("canStartAs")?.element.querySelector<HTMLElement>("wa-button")?.click();
      return;
    }
    if (action === "suggest-cast" && !isReadOnly()) { suggestCast(actionButton!); return; }
    if (action === "convert-entities" && !isReadOnly()) { convertEntities(actionButton!); return; }
    if ((action === "edit-character" || action === "refine-character") && actionButton?.dataset.characterId && !isReadOnly()) {
      beginCharacterHandoff(actionButton.dataset.characterId);
      return;
    }
    if (action === "retry-character-result") {
      if (characterHandoffResultInvalid) resetInvalidCharacterHandoff();
      else consumeCharacterHandoff();
      return;
    }
    const returnToCharacterWorkspace = target.closest<HTMLAnchorElement>("[data-character-handoff-error] a");
    if (returnToCharacterWorkspace && characterHandoffResultInvalid) {
      event.preventDefault();
      resetInvalidCharacterHandoff();
      return;
    }
    if (action === "remove-item" && !isReadOnly()) {
      const index = selectedIndexes.get(activeCollection) ?? 0;
      const removedItemId = itemIdentity(activeCollection, index);
      const previousRemovalIds = new Set(state.pendingRemovals.map((removal) => removal.id));
      state = removeCollectionItem(state, activeCollection, index);
      const removal = state.pendingRemovals.find((candidate) => !previousRemovalIds.has(candidate.id));
      if (removedItemId) {
        clearPendingStructuredValidations(activeCollection, removedItemId);
        clearPendingJsonInputs(activeCollection, removedItemId);
        itemIdentities.get(activeCollection)?.splice(index, 1);
        if (removal) removedItemIdentities.set(removal.id, removedItemId);
      }
      selectedIndexes.set(activeCollection, Math.min(index, Math.max(state.draft[activeCollection].length - 1, 0)));
      renderCollectionEditor();
      renderStatus();
    }
    if (action === "undo-removal" && actionButton?.dataset.removalId && !isReadOnly()) {
      const removalId = actionButton.dataset.removalId;
      const removal = state.pendingRemovals.find((candidate) => candidate.id === removalId);
      if (removal) {
        const earlierPendingCount = state.pendingRemovals.filter((candidate) =>
          candidate.collection === removal.collection && candidate.originalIndex < removal.originalIndex
        ).length;
        const restorationIndex = removal.originalIndex - earlierPendingCount;
        state = restoreCollectionItem(state, removalId);
        const restoredItemId = removedItemIdentities.get(removalId) ?? createItemIdentity();
        const identities = itemIdentities.get(removal.collection) ?? [];
        identities.splice(restorationIndex, 0, restoredItemId);
        itemIdentities.set(removal.collection, identities);
        removedItemIdentities.delete(removalId);
      }
      renderCollectionEditor();
      renderStatus();
    }
    if (action === "discard-json" && actionButton?.dataset.jsonEditorKey) {
      pendingJsonInputs.delete(actionButton.dataset.jsonEditorKey);
      if (activeSection === "overview") renderOverviewExtras();
      else renderCollectionEditor();
      renderStatus();
    }
    if ((action === "apply-root-extras-json" || action === "apply-world-extras-json") && actionButton?.dataset.jsonEditorKey && !isReadOnly()) {
      const key = actionButton.dataset.jsonEditorKey;
      const textarea = jsonControl(key);
      if (textarea) {
        const parsed = parseAdvancedJson(textarea.value, "object");
        if (parsed.error) textarea.dispatchEvent(new pageView.Event("input", { bubbles: true }));
        else {
          state = replaceWorldDraft(state, action === "apply-root-extras-json"
            ? mergeRootDraftExtras(state.draft, parsed.value as Record<string, unknown>)
            : mergeWorldExtras(state.draft, parsed.value as Record<string, unknown>));
          pendingJsonInputs.delete(key);
          renderOverviewFields();
          renderStatus();
        }
      }
    }
    if (action === "apply-advanced-json" && !isReadOnly()) {
      const textarea = sectionContent.querySelector<FieldControl>("[data-advanced-json]");
      if (textarea) {
        const parsed = parseAdvancedJson(textarea.value, "object");
        if (parsed.error) textarea.dispatchEvent(new pageView.Event("input", { bubbles: true }));
        else {
          const index = selectedIndexes.get(activeCollection) ?? 0;
          const replacedItemId = itemIdentity(activeCollection, index);
          state = updateCollectionItem(state, activeCollection, index, parsed.value);
          pendingJsonInputs.delete(textarea.dataset.jsonEditorKey ?? "");
          if (replacedItemId) clearPendingStructuredValidations(activeCollection, replacedItemId);
          renderCollectionEditor();
          renderStatus();
        }
      }
    }
    if (action === "apply-defaults-json" && !isReadOnly()) {
      const textarea = sectionContent.querySelector<FieldControl>("[data-defaults-json]");
      if (textarea) {
        const parsed = parseAdvancedJson(textarea.value, "object");
        if (parsed.error) textarea.dispatchEvent(new pageView.Event("input", { bubbles: true }));
        else {
          state = editWorldDraft(state, ["defaults"], parsed.value);
          pendingJsonInputs.delete("defaults");
          renderCollectionEditor();
          renderStatus();
        }
      }
    }
    if (action === "apply-collection-json" && !isReadOnly()) {
      const textarea = sectionContent.querySelector<FieldControl>("[data-collection-json]");
      if (textarea) {
        const parsed = parseAdvancedJson(textarea.value, "array");
        if (parsed.error) textarea.dispatchEvent(new pageView.Event("input", { bubbles: true }));
        else {
          state = editWorldDraft(state, [activeCollection], parsed.value);
          pendingJsonInputs.delete(textarea.dataset.jsonEditorKey ?? "");
          clearPendingStructuredValidations(activeCollection);
          clearPendingJsonInputs(activeCollection);
          itemIdentities.set(activeCollection, state.draft[activeCollection].map(() => createItemIdentity()));
          selectedIndexes.set(activeCollection, 0);
          renderCollectionEditor();
          renderStatus();
        }
      }
    }
    const serialized = serializeDraft(state.draft);
    if (action === "copy-unsaved-draft") {
      void copyUnsavedDraft(serialized).then(
        () => { announcement.textContent = "Unsaved draft copied."; },
        () => { announcement.textContent = "The unsaved draft could not be copied. Download it instead."; }
      );
    }
    if (action === "download-unsaved-draft") {
      downloadUnsavedDraft(serialized, `${worldId}-unsaved-draft.json`);
      announcement.textContent = "Unsaved draft downloaded.";
    }
    if (action === "reload-authoritative-draft") void Promise.resolve(confirmReload()).then((reload) => { if (reload && !disposed) void requestWorld(); });
  };

  const onPageShow = () => consumeCharacterHandoff();

  const onSubmit = (event: Event) => { event.preventDefault(); void saveDraft(); };

  root.addEventListener("input", onInput);
  root.addEventListener("click", onClick);
  form.addEventListener("submit", onSubmit);
  pageView.addEventListener("pageshow", onPageShow);
  void requestWorld();

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      loadController?.abort(new DOMException("World Editor closed", "AbortError"));
      saveController?.abort(new DOMException("World Editor closed", "AbortError"));
      setDirtyGuard(false);
      disposePhotoControls();
      root.removeEventListener("input", onInput);
      root.removeEventListener("click", onClick);
      form.removeEventListener("submit", onSubmit);
      for (const menu of rosterMenus.values()) menu.dispose();
      cover?.dispose();
      pageView.removeEventListener("pageshow", onPageShow);
      shell.dispose();
    }
  };
}
