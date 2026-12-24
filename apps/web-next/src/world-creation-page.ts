import "./worlds/world-editor.css";
import "./worlds/world-creation.css";
import { mountAppShell } from "./app-shell-lifecycle";
import {
  attachCreatedWorldCover as attachCreatedWorldCoverRequest,
  createWorld as createWorldRequest,
  generateCreatedWorldCover as generateCreatedWorldCoverRequest,
  generateWorldPreview as generateWorldPreviewRequest,
  loadWorldGenerationProgress as loadWorldGenerationProgressRequest,
  WorldCreationApiError,
  type CreatedWorldCoverResponse,
  type CreatedWorldResponse,
  type GeneratedWorldCoverResponse,
  type WorldGenerationPreviewRequest,
  type WorldGenerationPreviewResponse,
  type WorldGenerationProgressResponse
} from "./world-creation-api";
import { authoringFailureText } from "./authoring-errors";
import {
  addCreationCollectionItem,
  appendCreationCharacter,
  applyGeneratedPreview,
  beginCreation,
  completeCreation,
  createWorldCreationState,
  creationStageProgress,
  creationReview,
  editCreationDraft,
  failCreation,
  hasLocalWorldCreationContent,
  removeCreationCharacter,
  removeCreationCollectionItem,
  replaceCreationCharacter,
  restoreCreationCharacter,
  restoreCreationCollectionItem,
  selectCreationMethod,
  setCreationCoverIntent,
  setCreationStage,
  updateCreationCollectionItem,
  validateCreationStage,
  worldCreationSubmissionSnapshot,
  type CreationCollectionName,
  type CreationStage,
  type WorldCreationState
} from "./world-creation-model";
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
  createWorldCreationCharacterHandoffPointerStore,
  renderWorldCreationCharacterRoster,
  type WorldCreationCharacterHandoffPointer,
  type WorldCreationCharacterHandoffPointerStore
} from "./world-creation-character-roster.js";
import {
  characterWorkspacePath,
  createCharacterWorkspaceSessionStore,
  type CharacterWorkspaceSession,
  type CharacterWorkspaceSessionStore
} from "./character-workspace-session.js";
import type { MountedPage } from "./world-library-page";
import { openImageLibrary } from "./characters/image-library.js";
import { confirmAction } from "./ui/confirm-dialog.js";
import { createButton, createField, createRadioGroup, FIELD_SELECTOR, setFieldError, setRadioOption, type ButtonControl, type ButtonKind, type FieldControl, type SelectControl } from "./ui/controls.js";
import { createJsonEditor } from "./worlds/json-editor.js";
import { showStageState } from "./worlds/stage-index.js";
import { mountPromptField } from "./worlds/prompt-field.js";
import type { AuthoringJobsApi } from "./authoring-jobs-api.js";
import { createAuthoringJobSession, type AuthoringJobSession } from "./authoring-job-session.js";
import { reviewedCharacterParent } from "./authoring-character-parent.js";
import { renderAuthoringComparison } from "./authoring-comparison.js";
import { mountSourceAuthoringPanel, type SourceAuthoringPanel } from "./source-authoring-panel.js";
import { worldContentSchema } from "../../../packages/contracts/src/world-library.js";
import type { AuthoringApply, AuthoringJobView, AuthoringSubmit } from "../../../packages/contracts/src/authoring.js";

export interface WorldCreationPageDependencies {
  generateWorldPreview?: (
    request: WorldGenerationPreviewRequest,
    signal?: AbortSignal
  ) => Promise<WorldGenerationPreviewResponse>;
  loadWorldGenerationProgress?: (
    progressKey: string,
    signal?: AbortSignal
  ) => Promise<WorldGenerationProgressResponse>;
  readClipboardText?: () => Promise<string>;
  writeClipboardText?: (value: string) => Promise<void>;
  confirmGeneratedReplacement?: () => boolean | Promise<boolean>;
  chooseImage?: typeof openImageLibrary;
  generationPollIntervalMs?: number;
  createWorld?: (draft: WorldCreationState["draft"], signal?: AbortSignal) => Promise<CreatedWorldResponse>;
  attachCreatedWorldCover?: (
    worldId: string,
    assetId: string,
    signal?: AbortSignal
  ) => Promise<CreatedWorldCoverResponse>;
  generateCreatedWorldCover?: (
    worldId: string,
    prompt: string,
    signal?: AbortSignal
  ) => Promise<GeneratedWorldCoverResponse>;
  navigate?: (path: string) => void;
  characterSessionStore?: CharacterWorkspaceSessionStore;
  characterHandoffPointerStore?: WorldCreationCharacterHandoffPointerStore | null;
  characterWorkflowIdFactory?: () => string;
  initialState?: WorldCreationState;
  authoringJobsApi?: AuthoringJobsApi;
  resumeCharacterJobId?: string;
}

type EditableStage = "canon" | "mechanics";
type EditableCollection = Exclude<CreationCollectionName, "assets">;
type CreationCoverHandoff = "none" | "pending" | "completed" | "recovery";

interface CollectionSpec {
  collection: EditableCollection;
  label: string;
  singular: string;
  kind: Exclude<StructuredRecordKind, "character" | "asset">;
}

const STAGE_ORDER: readonly CreationStage[] = ["method", "foundation", "canon", "mechanics", "cover", "characters", "review"];

function createdWorldDestination(worldId: string, cover: CreationCoverHandoff): string {
  return `/app/worlds/${encodeURIComponent(worldId)}?creation=created&cover=${cover}`;
}
const FOUNDATION_FIELDS = [
  ["title", "Title", "input", 1],
  ["genre", "Genre", "input", 1],
  ["tone", "Tone", "textarea", 2],
  ["premise", "Premise", "textarea", 4],
  ["backgroundStory", "Background story", "textarea", 7],
  ["firstAction", "First action", "textarea", 4],
  ["rules", "Rules", "textarea", 6]
] as const;
const COLLECTIONS: Record<EditableCollection, CollectionSpec> = {
  entities: { collection: "entities", label: "Entities", singular: "entity", kind: "entity" },
  relationships: { collection: "relationships", label: "Relationships", singular: "relationship", kind: "relationship" },
  rpgStats: { collection: "rpgStats", label: "Stats", singular: "stat", kind: "stat" },
  defaultTriggers: { collection: "defaultTriggers", label: "Default trackers", singular: "tracker", kind: "trigger" },
  eventTriggers: { collection: "eventTriggers", label: "Event triggers", singular: "trigger", kind: "trigger" }
};
const STAGE_COLLECTIONS: Record<EditableStage, EditableCollection[]> = {
  canon: ["entities", "relationships"],
  mechanics: ["rpgStats", "defaultTriggers", "eventTriggers"]
};
const STRUCTURED_FIELDS: Record<CollectionSpec["kind"], Array<{ name: string; label: string; textarea?: boolean }>> = {
  entity: [
    { name: "name", label: "Name" },
    { name: "type", label: "Type" },
    { name: "description", label: "Description", textarea: true }
  ],
  relationship: [
    { name: "source", label: "Source" },
    { name: "target", label: "Target" },
    { name: "type", label: "Type" },
    { name: "description", label: "Description", textarea: true }
  ],
  stat: [
    { name: "name", label: "Name" },
    { name: "value", label: "Value" },
    { name: "note", label: "Note", textarea: true }
  ],
  trigger: [
    { name: "name", label: "Name" },
    { name: "condition", label: "Condition", textarea: true },
    { name: "effect", label: "Effect", textarea: true }
  ]
};

const creationMarkup = `
  <main id="main-content" class="editor-main" data-page="world-creation">
    <header class="editor-command-row">
      <div class="editor-identity">
        <a href="/app/worlds">Back to World Library</a>
        <h1 id="creation-title">Create world</h1>
        <div class="editor-readonly-context" aria-label="Creation context">
          <p>New reusable world draft</p>
          <p>Review world details and an optional character roster before creation.</p>
        </div>
      </div>
    </header>
    <section class="authoring-actions" data-authoring-resume hidden aria-live="polite">
      <h2>Resume AI Assist</h2>
      <p data-authoring-resume-status>No durable proposal selected.</p>
      <ol data-authoring-resume-list></ol>
      <div class="authoring-commands" data-authoring-commands></div>
      <div data-authoring-comparison hidden></div>
    </section>
    <div class="editor-workspace">
      <nav class="editor-section-index" data-stage-index aria-label="World creation stages"></nav>
      <section class="editor-canvas" data-creation-stage="method" aria-labelledby="method-heading">
        <div class="overview-editor" data-method-stage>
          <header><h2 id="method-heading">Choose how to begin</h2><p>Start from a blank structured draft, or describe a world for the Story Engine to organize.</p></header>
          <div data-method-choice></div>
          <section class="creation-prompt-authoring" data-ai-prompt hidden>
            <div id="creation-generation-status" data-generation-status role="status" aria-live="polite"></div>
            <div class="creation-generation-actions"></div>
          </section>
          <div class="creation-manual-action" data-manual-action hidden></div>
          <section class="creation-source-authoring" data-source-authoring hidden aria-live="polite"></section>
        </div>
        <div class="overview-editor" data-foundation-stage data-editing-stage hidden></div>
      </section>
    </div>
  </main>
`;

function stageLabel(stage: CreationStage): string {
  return stage[0]!.toUpperCase() + stage.slice(1);
}

function requiredElement<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`The World Creation interface is missing ${selector}.`);
  return element;
}

function textValue(value: unknown): string {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : "";
}

export function mountWorldCreationPage(
  root: HTMLElement,
  dependencies: WorldCreationPageDependencies = {}
): MountedPage {
  const shell = mountAppShell(root, creationMarkup, "world-library");
  const document = root.ownerDocument;
  const view = document.defaultView;
  if (!view) {
    shell.dispose();
    throw new Error("The World Creation interface could not be initialized.");
  }
  const pageView = view;
  const canvas = requiredElement<HTMLElement>(root, "[data-creation-stage]");
  const methodStage = requiredElement<HTMLElement>(root, "[data-method-stage]");
  const editingStage = requiredElement<HTMLElement>(root, "[data-editing-stage]");
  const stageItems = STAGE_ORDER.map((stage) => {
    const item = createButton(document, stageLabel(stage), { kind: "quiet", disabled: stage !== "method" });
    item.dataset.stage = stage;
    return item;
  });
  requiredElement<HTMLElement>(root, "[data-stage-index]").append(...stageItems);
  const aiPrompt = requiredElement<HTMLElement>(root, "[data-ai-prompt]");
  const manualAction = requiredElement<HTMLElement>(root, "[data-manual-action]");
  const sourceAuthoringHost = requiredElement<HTMLElement>(root, "[data-source-authoring]");
  const methodChoice = createRadioGroup(document, "Creation method", [
    { value: "manual", label: "Manual", help: "Begin with an empty world and write each section yourself." },
    { value: "ai", label: "AI-assisted", help: "Describe a world and review the draft made from it." },
    { value: "source", label: "From story or chapter", help: "Take the facts of the world from a text you have." }
  ], "");
  methodChoice.setAttribute("name", "creationMethod");
  requiredElement<HTMLElement>(root, "[data-method-choice]").append(methodChoice);
  const generateButton = button("generate-world", "Generate world draft", "primary"), cancelButton = button("cancel-generation", "Cancel generation");
  generateButton.disabled = true;
  cancelButton.hidden = true;
  requiredElement<HTMLElement>(root, ".creation-generation-actions").append(generateButton, cancelButton);
  manualAction.append(button("continue-manual", "Continue manually", "primary"));
  const generationStatus = requiredElement<HTMLElement>(root, "[data-generation-status]");
  const authoringResume = requiredElement<HTMLElement>(root, "[data-authoring-resume]");
  const authoringResumeStatus = requiredElement<HTMLElement>(root, "[data-authoring-resume-status]");
  const authoringComparison = requiredElement<HTMLElement>(authoringResume, "[data-authoring-comparison]");
  const authoringStageActions = document.createElement("div");
  authoringStageActions.className = "authoring-commands";
  authoringStageActions.dataset.authoringStageActions = "";
  const showProposals = button("resume-authoring", "Show saved proposals"), moreProposals = button("more-authoring", "Load more world proposals"),
    adoptResult = button("adopt-authoring-result", "Review available results", "primary"), compareResult = button("compare-authoring", "Compare local and generated result"),
    reloadReview = button("reload-authoring", "Reload server review"), cancelProposal = button("cancel-authoring", "Cancel proposal");
  for (const command of [moreProposals, adoptResult, compareResult, reloadReview, cancelProposal]) command.hidden = true;
  requiredElement<HTMLElement>(authoringResume, "[data-authoring-commands]").append(showProposals, moreProposals, adoptResult, compareResult, reloadReview, authoringStageActions, cancelProposal);

  const generateWorldPreview = dependencies.generateWorldPreview ?? generateWorldPreviewRequest;
  const loadWorldGenerationProgress = dependencies.loadWorldGenerationProgress ?? loadWorldGenerationProgressRequest;
  const authoringJobs = dependencies.authoringJobsApi ?? null;
  let sourceAuthoringPanel: SourceAuthoringPanel | null = null;
  const createWorld = dependencies.createWorld ?? createWorldRequest;
  const attachCreatedWorldCover = dependencies.attachCreatedWorldCover ?? attachCreatedWorldCoverRequest;
  const generateCreatedWorldCover = dependencies.generateCreatedWorldCover ?? generateCreatedWorldCoverRequest;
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
  let defaultCharacterHandoffPointerStore: WorldCreationCharacterHandoffPointerStore | null = null;
  if (dependencies.characterHandoffPointerStore === undefined) {
    try {
      defaultCharacterHandoffPointerStore = createWorldCreationCharacterHandoffPointerStore(pageView.sessionStorage);
    } catch {
      defaultCharacterHandoffPointerStore = null;
    }
  }
  const characterHandoffPointerStore = dependencies.characterHandoffPointerStore === undefined
    ? defaultCharacterHandoffPointerStore
    : dependencies.characterHandoffPointerStore;
  const characterWorkflowIdFactory = dependencies.characterWorkflowIdFactory ?? (() => crypto.randomUUID());
  const pollInterval = Math.max(50, dependencies.generationPollIntervalMs ?? 500);
  const confirmGeneratedReplacement = dependencies.confirmGeneratedReplacement ?? (() => confirmAction(document, {
    title: "Replace what you entered?", message: "The generated draft replaces the fields that are already filled in.", confirm: "Generate and replace"
  }, generateButton));
  const readClipboardText = dependencies.readClipboardText ?? (async () => {
    if (!pageView.navigator.clipboard?.readText) throw new Error("Clipboard permission is unavailable.");
    return pageView.navigator.clipboard.readText();
  });
  const writeClipboardText = dependencies.writeClipboardText ?? (async (value: string) => {
    if (!pageView.navigator.clipboard?.writeText) throw new Error("Clipboard permission is unavailable.");
    await pageView.navigator.clipboard.writeText(value);
  });

  let state = dependencies.initialState
    ? structuredClone(dependencies.initialState)
    : createWorldCreationState();
  let observedAuthoredDraft = JSON.stringify(state.draft);
  let concept = "";
  const prompt = mountPromptField(document, {
    title: "World concept", help: "Describe the setting, mood, conflicts, and rules that make this world distinct.", placeholder: "Describe your world concept",
    onInput(value) { concept = value; generateButton.disabled = generationController !== null || !concept.trim(); },
    read: () => readClipboardText(), write: (value) => writeClipboardText(value)
  });
  aiPrompt.prepend(prompt.element);
  let disposed = false;
  let generationSequence = 0;
  let generationController: AbortController | null = null;
  let creationController: AbortController | null = null;
  let createdWorld: Pick<CreatedWorldResponse, "id"> | null = null;
  // Retrying an uncertain apply must reuse the exact request body as well as
  // its key; the receipt hash deliberately covers both selection and content.
  let authoringApply: { jobId: string; input: AuthoringApply } | null = null;
  let coverError: WorldCreationApiError | Error | null = null;
  let coverStatus: string | null = null;
  let coverHandoff: Exclude<CreationCoverHandoff, "none" | "recovery"> | null = null;
  let assetsJsonInvalid = false;
  let unloadInstalled = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let durableEnabled = false;
  let durableResumeAvailable = false;
  let durableChecked = false;
  let durableCapabilityRequest: Promise<boolean> | null = null;
  let authoringSession: AuthoringJobSession | null = null;
  const authoringController = new AbortController();
  let authoringListCursor: string | undefined;
  let authoringListBusy = false;
  const listedAuthoringIds = new Set<string>();
  async function listAuthoringProposals(reset: boolean): Promise<void> {
    if (!authoringJobs || disposed || authoringListBusy || (!reset && !authoringListCursor)) return;
    authoringListBusy = true;
    const list = requiredElement<HTMLOListElement>(authoringResume, "[data-authoring-resume-list]");
    moreProposals.disabled = showProposals.disabled = true;
    try {
      const cursor = reset ? undefined : authoringListCursor;
      const page = await authoringJobs.listAuthoringJobs(cursor, authoringController.signal);
      if (disposed) return;
      if (reset) { list.replaceChildren(); listedAuthoringIds.clear(); }
      for (const job of page.jobs.filter(job => (job.kind === "world_concept" || job.kind === "story_source") && !listedAuthoringIds.has(job.id))) {
        listedAuthoringIds.add(job.id);
        const choice = button("select-authoring-job", `${job.id} \u00b7 ${job.status.replaceAll("_", " ")}`, "quiet"); choice.dataset.jobId = job.id;
        const item = document.createElement("li"); item.append(choice); list.append(item);
      }
      authoringListCursor = page.nextCursor === cursor ? undefined : page.nextCursor;
      moreProposals.hidden = !authoringListCursor;
      authoringResumeStatus.textContent = listedAuthoringIds.size ? "Choose a saved world proposal to resume." : authoringListCursor ? "No world proposals on this page. Load more to continue." : "No saved world proposals were found.";
    } catch { if (!disposed) authoringResumeStatus.textContent = "Saved proposals could not be loaded. Try again."; }
    finally { authoringListBusy = false; if (!disposed) moreProposals.disabled = showProposals.disabled = false; }
  }
  let pendingSubmission: Extract<AuthoringSubmit, { kind: "world_concept" }> | null = null;
  let savedCharacterParent: AuthoringJobView | null = null;
  let characterReturnPending = false;
  let activeCollection: EditableCollection = "entities";
  let activeCharacterHandoff: Pick<CharacterWorkspaceSession, "key" | "workflowId"> | null = null;
  let characterHandoffError: string | null = null;
  let characterHandoffResultInvalid = false;
  const selectedIndexes = new Map<EditableCollection, number>();
  const searches = new Map<EditableCollection, string>();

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

  function button(action: string, label: string, kind?: ButtonKind): ButtonControl {
    const result = createButton(document, label, kind ? { kind } : {});
    result.dataset.action = action;
    return result;
  }

  function updateAuthoringResume(): void {
    if (disposed) return;
    const snapshot = authoringSession?.state();
    if (!snapshot) return;
    authoringResume.querySelectorAll<HTMLElement>('[data-action="select-authoring-job"]').forEach((choice) => {
      if (choice.dataset.jobId === snapshot.jobId) choice.textContent = `${snapshot.jobId} · ${snapshot.job.status.replaceAll("_", " ")}`;
    });
    authoringResumeStatus.textContent = snapshot.unavailable ? "This proposal is unavailable or expired. Your local draft is preserved." : snapshot.saveState === "conflict"
      ? "A proposal changed in another tab. Reload or compare before saving."
      : `Proposal ${snapshot.jobId} is ${snapshot.job.status.replaceAll("_", " ")} · ${snapshot.saveState}.`;
    const terminal = snapshot.unavailable || ["cancelled", "expired", "failed", "applied"].includes(snapshot.job.status);
    adoptResult.hidden = terminal || (!snapshot.pendingGeneratedResult && !authoringSession?.currentCandidate());
    compareResult.hidden = terminal || (!snapshot.pendingGeneratedResult && snapshot.saveState !== "conflict");
    reloadReview.hidden = terminal || snapshot.saveState !== "conflict";
    authoringStageActions.replaceChildren(...snapshot.job.stages.filter((stage) => !terminal && (stage.status === "recoverable" || stage.status === "failed") && !snapshot.job.stages.some(other => other.key === stage.key && other.generation > stage.generation)).map((stage) => {
      const retry = button("retry-authoring-stage", `Retry ${stage.key}`);
      retry.dataset.stageId = stage.id;
      retry.disabled = snapshot.commandPending;
      return retry;
    }));
    if (authoringApply && !createdWorld) {
      const retryApply = button("retry-authoring-apply", "Retry world apply");
      retryApply.disabled = creationController !== null;
      authoringStageActions.append(retryApply);
    }
    cancelProposal.hidden = terminal || ["queued", "running", "awaiting_review", "recoverable", "cancel_requested"].includes(snapshot.job.status) === false;
    cancelProposal.disabled = snapshot.commandPending;
  }

  function syncAuthoredDraft(): void {
    const serialized = JSON.stringify(state.draft);
    if (serialized === observedAuthoredDraft) return;
    observedAuthoredDraft = serialized;
    if (disposed || !authoringSession || (authoringSession.state().job.kind !== "world_concept" && authoringSession.state().job.kind !== "story_source")) return;
    // Rendering/adopting the server's existing candidate is not a new edit.
    const parsed = worldContentSchema.safeParse(state.draft);
    const current = worldContentSchema.safeParse(authoringSession.currentCandidate());
    if (parsed.success && current.success && JSON.stringify(parsed.data) === JSON.stringify(current.data)) return;
    authoringSession.edit(parsed.success ? parsed.data : null);
  }

  async function loadDurableCapability(): Promise<boolean> {
    if (!authoringJobs) return false;
    if (durableChecked) return durableEnabled;
    if (durableCapabilityRequest) return durableCapabilityRequest;
    durableCapabilityRequest = authoringJobs.loadAuthoringCapabilities(authoringController.signal).then((capabilities) => {
      if (disposed) return false;
      durableEnabled = capabilities.enabled && capabilities.supportedKinds.includes("world_concept");
      durableResumeAvailable = capabilities.enabled && capabilities.supportedKinds.some((kind) => kind === "world_concept" || kind === "story_source");
      durableChecked = true;
      setRadioOption(methodChoice, "source", { disabled: !capabilities.enabled || !capabilities.supportedKinds.includes("story_source") });
      authoringResume.hidden = !durableResumeAvailable;
      return durableResumeAvailable;
    }).finally(() => { durableCapabilityRequest = null; });
    return durableCapabilityRequest;
  }

  function rememberAuthoringJob(jobId: string): void {
    if (!pageView.location?.href) return;
    const url = new URL(pageView.location.href);
    url.searchParams.set("authoringJob", jobId);
    pageView.history.replaceState(null, "", `${url.pathname}${url.search}`);
  }

  function beginAuthoringSession(job: Awaited<ReturnType<AuthoringJobsApi["loadAuthoringJob"]>>): void {
    if (disposed || (job.kind !== "world_concept" && job.kind !== "story_source") || job.target.kind !== "new_world") return;
    if (authoringSession?.state().jobId === job.id) {
      authoringSession.receive(job);
      if (job.kind === "story_source") sourceAuthoringPanel?.resume(job);
      rememberAuthoringJob(job.id);
      updateAuthoringResume();
      return;
    }
    if (job.kind === "story_source") {
      if (state.method !== "source" || !sourceAuthoringPanel) updateMethod("source");
      sourceAuthoringPanel?.resume(job);
    }
    authoringSession?.dispose();
    authoringApply = null;
    authoringSession = createAuthoringJobSession({
      job,
      loadAuthoringJob: authoringJobs!.loadAuthoringJob,
      saveReview: authoringJobs!.saveAuthoringReview,
      retryStage: authoringJobs!.retryAuthoringStage,
      cancel: authoringJobs!.cancelAuthoringJob,
      isHidden: () => document.hidden,
      onChange() {
        updateAuthoringResume();
        const snapshot = authoringSession?.state();
        if (snapshot?.job.kind === "story_source") sourceAuthoringPanel?.resume(snapshot.job);
      }
    });
    authoringSession.startPolling();
    if (hasLocalWorldCreationContent(state.draft)) authoringSession.edit(worldContentSchema.parse(state.draft));
    if (job.kind === "world_concept") { prompt.value = concept = job.request?.prompt ?? concept; }
    rememberAuthoringJob(job.id);
    updateAuthoringResume();
  }

  function adoptAuthoringResult(): void {
    const result = authoringSession?.adoptPendingResult();
    if (!result || (authoringSession?.state().job.kind !== "world_concept" && authoringSession?.state().job.kind !== "story_source")) return;
    const parsed = worldContentSchema.safeParse(result); if (!parsed.success) return;
    state = { ...applyGeneratedPreview(state, { title: parsed.data.world.title, content: parsed.data }), draft: parsed.data };
    state = setCreationStage(state, "foundation");
    renderStage();
  }

  async function compareAuthoringResult(): Promise<void> {
    const selected = authoringSession;
    if (!selected || !authoringJobs) return;
    const job = await authoringJobs.loadAuthoringJob(selected.state().jobId, authoringController.signal);
    if (disposed || selected !== authoringSession) return;
    const remote = selected.state().saveState === "conflict" ? job.reviewedContent ?? job.result : selected.state().remoteCandidate ?? job.reviewedContent ?? job.result;
    if (!remote || (authoringSession?.state().job.kind !== "world_concept" && authoringSession?.state().job.kind !== "story_source")) return;
    const actions = document.createElement("div");
    actions.className = "authoring-commands";
    actions.append(button("dismiss-authoring-compare", "Keep local draft"));
    authoringComparison.hidden = false;
    authoringComparison.replaceChildren(...renderAuthoringComparison(document, state.draft, remote), actions);
  }

  function renderStageIndex(): void {
    for (const progress of creationStageProgress(state)) {
      const item = stageItems.find((candidate) => candidate.dataset.stage === progress.stage);
      if (item) showStageState(item, progress.state);
    }
  }

  /** The last row of a step: which step it is, and where the player can go from here. */
  function stageActions(...choices: HTMLElement[]): HTMLElement {
    const actions = document.createElement("div"), place = document.createElement("p");
    actions.className = "stage-actions";
    place.textContent = `${STAGE_ORDER.indexOf(state.stage) + 1} of ${STAGE_ORDER.length} · ${stageLabel(state.stage)}`;
    actions.append(place, ...(choices.length ? choices : [button("back-stage", "Back"), button("continue-stage", "Continue", "primary")]));
    return actions;
  }

  function renderFoundation(): void {
    editingStage.replaceChildren();
    const header = document.createElement("header");
    const heading = document.createElement("h2");
    heading.id = "foundation-heading";
    heading.textContent = "Foundation";
    const guidance = document.createElement("p");
    guidance.textContent = "Define the world identity and opening premise. Review every field before continuing.";
    header.append(heading, guidance);
    const form = document.createElement("div");
    form.className = "overview-form";
    for (const [name, label, kind, rows] of FOUNDATION_FIELDS) {
      const field = createField(document, label, { value: state.draft.world[name], ...(kind === "textarea" ? { rows } : {}) });
      field.className = `editor-field editor-field-${name}`;
      field.setAttribute("name", `world.${name}`);
      form.append(field);
    }
    editingStage.append(header, form, stageActions());
  }

  function renderCollectionResults(master: HTMLElement): void {
    const spec = COLLECTIONS[activeCollection];
    const items = state.draft[activeCollection];
    const selected = selectedIndexes.get(activeCollection) ?? 0;
    const query = (searches.get(activeCollection) ?? "").trim().toLocaleLowerCase();
    const matches = items.map((value, index) => ({ index, summary: collectionItemSummary(spec.kind, value, index) }))
      .filter(({ summary }) => summary.toLocaleLowerCase().includes(query));
    const visible = matches.slice(0, 100);
    const count = requiredElement<HTMLElement>(master, "[data-result-count]");
    const list = requiredElement<HTMLOListElement>(master, "[data-collection-list]");
    count.textContent = `${visible.length} of ${items.length} items shown${matches.length !== items.length ? ` · ${matches.length} match` : ""}`;
    list.replaceChildren();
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

  function renderPendingRemovals(host: HTMLElement): void {
    const region = document.createElement("div");
    region.className = "pending-removals";
    region.dataset.pendingRemovals = "";
    for (const removal of state.pendingRemovals.filter((candidate) => candidate.collection === activeCollection)) {
      const row = document.createElement("p");
      row.textContent = `${collectionItemSummary(COLLECTIONS[activeCollection].kind, removal.value, removal.originalIndex)} removed. `;
      const undo = button("undo-removal", "Undo removal");
      undo.dataset.removalId = removal.id;
      row.append(undo);
      region.append(row);
    }
    host.append(region);
  }

  function renderRecordDetail(host: HTMLElement): void {
    const spec = COLLECTIONS[activeCollection];
    const index = Math.min(selectedIndexes.get(activeCollection) ?? 0, Math.max(state.draft[activeCollection].length - 1, 0));
    selectedIndexes.set(activeCollection, index);
    const record = state.draft[activeCollection][index];
    if (record === undefined) {
      const empty = document.createElement("p");
      empty.className = "collection-empty";
      empty.textContent = `No ${spec.label.toLowerCase()} yet. Add one to begin.`;
      host.append(empty);
      renderPendingRemovals(host);
      return;
    }
    const detail = document.createElement("div");
    detail.className = "collection-detail";
    detail.dataset.recordDetail = "";
    const heading = document.createElement("h3");
    heading.textContent = collectionItemSummary(spec.kind, record, index);
    detail.append(heading);
    const fields = structuredFieldsFor(spec.kind, record);
    const structuredForm = document.createElement("div");
    structuredForm.className = "structured-fields";
    for (const definition of STRUCTURED_FIELDS[spec.kind]) {
      const field = createField(document, definition.label, { value: textValue(fields[definition.name]), ...(definition.textarea ? { rows: 3 } : {}) });
      field.dataset.structuredField = definition.name;
      structuredForm.append(field);
    }
    const advanced = createJsonEditor(document, { title: "Advanced JSON", label: `Advanced JSON for selected ${spec.singular}`, rows: 10 }, button("apply-advanced-json", "Apply JSON"));
    advanced.field.dataset.advancedJson = "";
    advanced.field.value = serializeAdvancedJson(record);
    detail.append(structuredForm, advanced.element, button("remove-item", `Remove ${spec.singular}`, "danger"));
    host.append(detail);
    renderPendingRemovals(host);
  }

  function renderDefaults(host: HTMLElement): void {
    const defaults = createJsonEditor(document, { title: "World defaults JSON", label: "World defaults JSON", rows: 10 }, button("apply-defaults-json", "Apply defaults JSON"));
    defaults.field.dataset.defaultsJson = "";
    defaults.field.value = serializeAdvancedJson(state.draft.defaults);
    host.append(defaults.element);
  }

  function renderCollectionEditor(): void {
    const stage = state.stage as EditableStage;
    const validCollections = STAGE_COLLECTIONS[stage];
    if (!validCollections.includes(activeCollection)) activeCollection = validCollections[0]!;
    const spec = COLLECTIONS[activeCollection];
    editingStage.replaceChildren();
    const header = document.createElement("header");
    const heading = document.createElement("h2");
    heading.id = `${stage}-heading`;
    heading.textContent = stage === "canon" ? "Canon" : "Mechanics";
    const guidance = document.createElement("p");
    guidance.textContent = stage === "canon"
      ? "Maintain the people, places, and relationships that define this world."
      : "Set stats, trackers, triggers, and world defaults without mixing mechanics into narration.";
    header.append(heading, guidance);
    const editor = document.createElement("div");
    editor.className = "collection-editor";
    editor.dataset.collectionEditor = "";
    editor.dataset.activeCollection = activeCollection;
    const toolbar = document.createElement("div");
    toolbar.className = "collection-toolbar";
    const name = document.createElement("h3");
    name.textContent = spec.label;
    const switches = document.createElement("div");
    switches.className = "collection-switches";
    for (const collection of validCollections) {
      const control = button("switch-collection", COLLECTIONS[collection].label);
      control.dataset.collectionTarget = collection;
      control.setAttribute("aria-pressed", String(collection === activeCollection));
      switches.append(control);
    }
    toolbar.append(name, switches, button("add-item", `Add ${spec.singular}`));
    const master = document.createElement("div");
    master.className = "collection-master";
    const search = createField(document, `Search ${spec.label.toLowerCase()}`, { type: "search", value: searches.get(activeCollection) ?? "" });
    search.dataset.collectionSearch = "";
    const count = document.createElement("p");
    count.dataset.resultCount = "";
    const list = document.createElement("ol");
    list.dataset.collectionList = "";
    master.append(search, count, list);
    renderCollectionResults(master);
    const detailHost = document.createElement("div");
    detailHost.className = "collection-detail-host";
    renderRecordDetail(detailHost);
    editor.append(toolbar, master, detailHost);
    editingStage.append(header, editor);
    if (stage === "mechanics") renderDefaults(editingStage);
    editingStage.append(stageActions());
  }

  function renderCover(): void {
    editingStage.replaceChildren();
    const header = document.createElement("header");
    const heading = document.createElement("h2");
    heading.id = "cover-heading";
    heading.textContent = "Cover";
    const guidance = document.createElement("p");
    guidance.dataset.coverGuidance = "";
    guidance.textContent = "Cover work is optional and runs independently after the world draft is created.";
    header.append(heading, guidance);

    const modes = createRadioGroup(document, "Cover choice", [
      { value: "none", label: "No cover" },
      { value: "retained_asset", label: "Use a picture from the image library" },
      { value: "generated", label: "Generate a cover" }
    ], state.coverIntent.mode);
    modes.setAttribute("name", "coverMode");
    editingStage.append(header, modes);

    if (state.coverIntent.mode === "retained_asset") {
      const { assetId } = state.coverIntent, choice = document.createElement("div"), picture = document.createElement("div");
      choice.className = "cover-editor";
      picture.className = "cover-artwork";
      const choose = button("choose-cover", assetId ? "Choose another picture" : "Choose a picture");
      choose.setAttribute("name", "cover.assetId");
      if (assetId) picture.append(Object.assign(document.createElement("img"), { src: `/api/v1/assets/${encodeURIComponent(assetId)}`, alt: "Chosen world cover" }));
      else picture.append(Object.assign(document.createElement("p"), { textContent: "No picture is chosen yet." }));
      const problem = document.createElement("p");
      problem.className = "field-error";
      problem.dataset.coverProblem = "";
      problem.setAttribute("role", "status");
      choice.append(picture, choose, problem);
      editingStage.append(choice);
    } else if (state.coverIntent.mode === "generated") {
      const field = createField(document, "What the cover shows", {
        rows: 5, value: state.coverIntent.prompt, hint: "If the image provider is not available, the world is still created and the cover can be tried again."
      });
      field.setAttribute("name", "cover.prompt");
      editingStage.append(field);
    }

    const assets = createJsonEditor(document, { title: "World assets JSON", label: "World assets JSON", rows: 10 }, button("apply-assets-json", "Apply assets JSON"));
    assets.field.dataset.assetsJson = "";
    assets.field.value = serializeAdvancedJson(state.draft.assets);
    editingStage.append(assets.element, stageActions());
  }

  function chooseCover(): void {
    void (dependencies.chooseImage ?? openImageLibrary)(document, async (assetId) => {
      if (disposed || state.stage !== "cover" || state.coverIntent.mode !== "retained_asset") return;
      state = setCreationCoverIntent(state, { mode: "retained_asset", assetId });
      renderCover();
      setDirtyGuard(state.navigationDirty);
      editingStage.querySelector<HTMLElement>('[data-action="choose-cover"]')?.focus();
    });
  }

  function renderCharacters(): void {
    editingStage.replaceChildren(renderWorldCreationCharacterRoster({
      document,
      state,
      sessionStore: characterSessionStore,
      workflowIdFactory: characterWorkflowIdFactory,
      navigate,
      onSessionCreated: (session) => {
        const pointer = { key: session.key, workflowId: session.workflowId };
        if (!characterHandoffPointerStore || !characterHandoffPointerStore.write(pointer)) return false;
        activeCharacterHandoff = pointer;
        characterHandoffError = null;
        characterHandoffResultInvalid = false;
        return true;
      },
      onRemove: (characterId) => {
        state = removeCreationCharacter(state, characterId);
        renderCharacters();
        renderStageIndex();
        setDirtyGuard(state.navigationDirty);
      },
      onRestore: (removalId) => {
        state = restoreCreationCharacter(state, removalId);
        renderCharacters();
        renderStageIndex();
        setDirtyGuard(state.navigationDirty);
      },
      ...(characterHandoffError && activeCharacterHandoff ? {
        handoffRecovery: {
          message: characterHandoffError,
          returnPath: characterWorkspacePath(activeCharacterHandoff.key),
          onRetry: characterHandoffResultInvalid
            ? resetInvalidCharacterHandoff
            : () => consumeCharacterHandoff(true),
          ...(characterHandoffResultInvalid ? { onReturn: resetInvalidCharacterHandoff } : {})
        }
      } : {})
    }));
    editingStage.append(stageActions());
  }

  function stageForIssue(path: string): CreationStage {
    if (path === "method") return "method";
    if (path === "world" || path.startsWith("world.")) return "foundation";
    if (path === "entities" || path === "relationships") return "canon";
    if (["rpgStats", "defaultTriggers", "eventTriggers", "defaults"].includes(path)) return "mechanics";
    return "cover";
  }

  function renderReview(): void {
    editingStage.replaceChildren();
    const review = creationReview(state);
    const heading = document.createElement("h2");
    heading.id = "review-heading";
    heading.textContent = "Review";
    const provenance = document.createElement("p");
    provenance.dataset.reviewProvenance = "";
    provenance.textContent = `${review.provenance === "ai" ? "AI-assisted" : "Manual"} creation`;
    const readiness = document.createElement("p");
    readiness.dataset.reviewReadiness = "";
    readiness.textContent = review.ready ? "Ready to create" : "Needs attention before creation";
    const warningCount = document.createElement("p");
    warningCount.dataset.reviewWarningCount = "";
    warningCount.textContent = `Warnings ${review.warningCount}`;
    const coverIntent = document.createElement("p");
    coverIntent.dataset.reviewCoverIntent = "";
    coverIntent.textContent = review.coverIntent.mode === "none"
      ? "Cover: none"
      : review.coverIntent.mode === "retained_asset"
        ? "Cover: a picture from the image library"
        : `Cover: generated from “${review.coverIntent.prompt}”`;
    const readinessList = document.createElement("ul");
    readinessList.dataset.reviewStageReadiness = "";
    for (const stageReadiness of review.readiness) {
      const item = document.createElement("li");
      item.dataset.reviewStage = stageReadiness.stage;
      item.textContent = `${stageLabel(stageReadiness.stage)}: ${stageReadiness.ready ? "ready" : `needs attention · ${stageReadiness.issueCount} issue${stageReadiness.issueCount === 1 ? "" : "s"}`}`;
      readinessList.append(item);
    }
    editingStage.append(heading, provenance, readiness, warningCount, coverIntent, readinessList);

    const validation = validateCreationStage(state, "review");
    if (validation.issues.length > 0) {
      const summary = document.createElement("nav");
      summary.dataset.reviewErrors = "";
      summary.tabIndex = -1;
      summary.setAttribute("aria-label", "Creation errors");
      const list = document.createElement("ul");
      for (const issue of validation.issues) {
        const item = document.createElement("li");
        const link = document.createElement("a");
        const issueStage = stageForIssue(issue.path);
        link.href = `#${issueStage}-heading`;
        link.dataset.reviewIssueStage = issueStage;
        link.dataset.reviewIssuePath = issue.path;
        link.textContent = issue.message;
        item.append(link);
        list.append(item);
      }
      summary.append(list);
      editingStage.append(summary);
    }

    for (const warningText of review.warnings) {
      const warning = document.createElement("p");
      warning.dataset.reviewWarning = "";
      warning.textContent = warningText;
      editingStage.append(warning);
    }
    if (state.creationError) {
      const error = document.createElement("div");
      error.dataset.creationError = "";
      error.tabIndex = -1;
      error.setAttribute("role", "alert");
      error.textContent = authoringApply
        ? `Nexus did not confirm whether the world was created. ${state.creationError.message} Retry uses the same request key and frozen proposal.`
        : `The world was not created. ${state.creationError.message} Your local work is unchanged; try again.`;
      editingStage.append(error);
    }
    if (createdWorld && coverError) {
      const error = document.createElement("div");
      error.dataset.coverError = "";
      error.tabIndex = -1;
      error.setAttribute("role", "alert");
      if (state.coverIntent.mode === "generated" && coverError instanceof WorldCreationApiError && coverError.kind === "unavailable") {
        error.innerHTML = 'The world was created, but the image provider is unavailable. Check <a href="/app/settings?section=providers">Provider settings</a> or retry the cover.';
      } else {
        error.textContent = "The world was created, but its cover could not be completed. Retry the cover or open the world.";
      }
      editingStage.append(error);
    } else if (createdWorld && coverStatus) {
      const status = document.createElement("p");
      status.dataset.coverStatus = "";
      status.setAttribute("role", "status");
      status.textContent = coverStatus;
      editingStage.append(status);
    }
    const counts = document.createElement("dl");
    counts.className = "creation-review-facts";
    for (const [name, count] of Object.entries(review.counts)) {
      const term = document.createElement("dt");
      term.textContent = name[0]!.toUpperCase() + name.slice(1);
      const value = document.createElement("dd");
      value.dataset.reviewCount = name;
      value.textContent = String(count);
      const entry = document.createElement("div");
      entry.append(term, value);
      counts.append(entry);
    }
    const serialized = document.createElement("pre");
    serialized.dataset.reviewSerialized = "";
    serialized.textContent = JSON.stringify(review.draft, null, 2);
    const create = button("create-world", state.status === "creating" ? "Creating world…" : "Create world", "primary");
    create.disabled = state.status === "creating";
    editingStage.append(counts, serialized, createdWorld
      ? stageActions(...(coverError ? [button("retry-cover", "Retry cover")] : []), button("open-created-world", "Open world", "primary"))
      : stageActions(button("back-stage", "Back"), create));
  }

  function renderStage(): void {
    syncAuthoredDraft();
    canvas.dataset.creationStage = state.stage;
    if (state.stage !== "method") prompt.close();
    methodStage.hidden = state.stage !== "method";
    editingStage.hidden = state.stage === "method";
    renderStageIndex();
    if (state.stage === "foundation") renderFoundation();
    else if (state.stage === "canon" || state.stage === "mechanics") renderCollectionEditor();
    else if (state.stage === "cover") renderCover();
    else if (state.stage === "characters") renderCharacters();
    else if (state.stage === "review") renderReview();
    canvas.setAttribute("aria-labelledby", state.stage === "method" ? "method-heading" : `${state.stage}-heading`);
  }

  function updateMethod(method: "manual" | "ai" | "source"): void {
    if (generationController) cancelGeneration();
    state = selectCreationMethod(state, method);
    methodChoice.value = method;
    aiPrompt.hidden = method !== "ai";
    manualAction.hidden = method !== "manual";
    sourceAuthoringHost.hidden = method !== "source";
    authoringResume.hidden = !durableResumeAvailable;
    if (method === "source" && !sourceAuthoringPanel) {
      sourceAuthoringPanel = mountSourceAuthoringPanel(sourceAuthoringHost, {
        authoringJobs: authoringJobs ?? undefined,
        onJobAvailable(job) { beginAuthoringSession(job); }
      });
    }
    generationStatus.replaceChildren();
  }

  function clearPollTimer(): void {
    if (pollTimer !== null) clearTimeout(pollTimer);
    pollTimer = null;
  }

  function renderProgress(progress: WorldGenerationProgressResponse): void {
    generationStatus.replaceChildren();
    const meter = document.createElement("progress");
    meter.dataset.generationProgress = "";
    meter.max = 100;
    meter.value = Math.max(0, Math.min(100, progress.progressPercent));
    meter.setAttribute("aria-label", "World draft generation progress");
    const message = document.createElement("p");
    message.textContent = `${progress.message} · ${Math.round(meter.value)}%`;
    generationStatus.append(meter, message);
  }

  function scheduleProgressPoll(controller: AbortController, progressKey: string): void {
    clearPollTimer();
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      if (disposed || generationController !== controller || controller.signal.aborted) return;
      try {
        const progress = await loadWorldGenerationProgress(progressKey, controller.signal);
        if (disposed || generationController !== controller || controller.signal.aborted) return;
        if (progress.status === "failed") {
          generationSequence += 1;
          generationController = null;
          clearPollTimer();
          controller.abort(new DOMException("World generation failed", "AbortError"));
          generationStatus.textContent = progress.errorMessage?.trim() || progress.message ||
            "World generation failed. Your concept and local fields are unchanged; try again.";
          generateButton.disabled = !concept.trim();
          cancelButton.hidden = true;
          return;
        }
        renderProgress(progress);
        if (progress.status === "processing" || progress.status === "unknown") scheduleProgressPoll(controller, progressKey);
      } catch {
        if (!disposed && generationController === controller && !controller.signal.aborted) {
          scheduleProgressPoll(controller, progressKey);
        }
      }
    }, pollInterval);
  }

  function cancelGeneration(): void {
    const controller = generationController;
    if (!controller) return;
    generationSequence += 1;
    generationController = null;
    clearPollTimer();
    controller.abort(new DOMException("World generation cancelled", "AbortError"));
    generationStatus.textContent = "World generation cancelled. Your concept and local fields are unchanged.";
    generateButton.disabled = !concept.trim();
    cancelButton.hidden = true;
  }

  async function generate(): Promise<void> {
    if (!concept.trim() || generationController) return;
    if (hasLocalWorldCreationContent(state.draft) && !await confirmGeneratedReplacement()) return;
    if (disposed || generationController || !concept.trim()) return;
    const requestStart = {
      concept,
      draft: JSON.stringify(state.draft),
      method: state.method,
      stage: state.stage
    };
    const controller = new AbortController();
    generationController = controller;
    generationSequence += 1;
    const requestSequence = generationSequence;
    const progressKey = `world-gen:${Date.now()}-${requestSequence}`;
    generateButton.disabled = true;
    cancelButton.hidden = false;
    generationStatus.textContent = "Generating a structured world draft…";
    generationStatus.setAttribute("role", "status");
    try {
      let durable = false;
      if (authoringJobs) {
        try { await loadDurableCapability(); durable = durableEnabled; }
        catch {
          generationStatus.setAttribute("role", "alert");
          generationStatus.textContent = "AI Assist availability could not be checked. Your concept is safe; try again.";
          return;
        }
      }
      if (durable) {
        if (disposed || controller.signal.aborted) return;
        if (!pendingSubmission || pendingSubmission.prompt !== requestStart.concept) pendingSubmission = { kind: "world_concept", idempotencyKey: crypto.randomUUID(), target: { kind: "new_world" }, prompt: requestStart.concept };
        const job = await authoringJobs!.submitAuthoringJob(pendingSubmission, controller.signal);
        if (disposed || generationController !== controller || controller.signal.aborted) return;
        beginAuthoringSession(job);
        pendingSubmission = null;
        generationStatus.textContent = "AI Assist is working in the background. You can refresh and resume this proposal.";
        return;
      }
      scheduleProgressPoll(controller, progressKey);
      const preview = await generateWorldPreview({ title: "", prompt: concept, progressKey }, controller.signal);
      if (disposed || generationController !== controller || controller.signal.aborted || generationSequence !== requestSequence) return;
      const requestContextUnchanged = concept === requestStart.concept &&
        JSON.stringify(state.draft) === requestStart.draft &&
        state.method === requestStart.method && state.stage === requestStart.stage;
      if (!requestContextUnchanged) return;
      state = applyGeneratedPreview(state, preview);
      state = setCreationStage(state, "foundation");
      generationStatus.textContent = "World draft generated. Please review every field before continuing.";
      renderStage();
    } catch (error) {
      if (disposed || generationController !== controller || controller.signal.aborted) return;
      generationStatus.setAttribute("role", "alert");
      if (error instanceof WorldCreationApiError && error.kind === "unavailable") {
        generationStatus.replaceChildren();
        generationStatus.append(authoringFailureText(error.authoringFailure ?? {
          code: "authoring_provider_unavailable", stage: "world", retryable: true, issues: []
        }), " ");
        const setup = document.createElement("a");
        setup.dataset.generationProviderSetup = "";
        setup.href = "/app/settings?section=providers";
        setup.textContent = "Provider settings";
        generationStatus.append(setup, ", then try again.");
      } else if (error instanceof WorldCreationApiError && error.authoringFailure) {
        generationStatus.textContent = authoringFailureText(error.authoringFailure);
      } else {
        generationStatus.textContent = "The world draft could not be generated. Your concept and local fields are safe; try again.";
      }
    } finally {
      if (generationController === controller) {
        generationController = null;
        clearPollTimer();
        if (!disposed) {
          generateButton.disabled = !concept.trim();
          cancelButton.hidden = true;
        }
      }
    }
  }

  async function performCover(
    world: Pick<CreatedWorldResponse, "id">,
    intent: WorldCreationState["coverIntent"],
    controller: AbortController
  ): Promise<boolean> {
    try {
      if (intent.mode === "retained_asset") {
        await attachCreatedWorldCover(world.id, intent.assetId, controller.signal);
        if (disposed || creationController !== controller || controller.signal.aborted) return false;
        coverStatus = "The retained cover was attached successfully.";
        coverHandoff = "completed";
      } else if (intent.mode === "generated") {
        const result = await generateCreatedWorldCover(world.id, intent.prompt, controller.signal);
        if (disposed || creationController !== controller || controller.signal.aborted) return false;
        if (["recoverable", "failed", "cancelled", "expired"].includes(result.status)) {
          coverStatus = null;
          coverError = new Error(`Cover generation ended with status ${result.status}.`);
          renderReview();
          editingStage.querySelector<HTMLElement>("[data-cover-error]")?.focus();
          return false;
        }
        coverStatus = result.status === "completed"
          ? "Cover generation completed successfully."
          : result.status === "queued"
            ? "Cover generation was queued and will continue in the background."
            : "Cover generation is in progress and will continue in the background.";
        coverHandoff = result.status === "completed" ? "completed" : "pending";
      }
      if (disposed || creationController !== controller || controller.signal.aborted) return false;
      coverError = null;
      renderReview();
      return true;
    } catch (error) {
      if (disposed || creationController !== controller || controller.signal.aborted) return false;
      coverStatus = null;
      coverError = error instanceof Error ? error : new Error("Cover operation failed.");
      renderReview();
      editingStage.querySelector<HTMLElement>("[data-cover-error]")?.focus();
      return false;
    }
  }

  async function submitCreation(): Promise<void> {
    if (creationController || createdWorld) return;
    if (characterReturnPending && !authoringApply) {
      authoringResume.hidden = false;
      authoringResumeStatus.textContent = savedCharacterParent
        ? "Your local draft differs from the character's saved parent. Restore the reviewed parent draft before creating the world."
        : "The returned character has not been loaded. Reload this page to recover it before creating the world.";
      authoringResume.scrollIntoView?.({ block: "nearest" });
      return;
    }
    // A request that may have committed before its response was lost is a
    // frozen replay. It must not be replaced by current local edits, an
    // applied poll, validation, or a synchronous legacy creation fallback.
    const replay = authoringApply;
    if (!replay) {
      const validation = validateCreationStage(state, "review");
      if (validation.issues.length > 0) {
        renderReview();
        editingStage.querySelector<HTMLElement>("[data-review-errors]")?.focus();
        return;
      }
    }

    const snapshot = worldCreationSubmissionSnapshot(state.draft);
    const coverIntent = structuredClone(state.coverIntent);
    const controller = new AbortController();
    creationController = controller;
    state = beginCreation(state);
    renderReview();
    try {
      const durableSession = authoringSession;
      const durable = durableSession?.state();
      const hasDurableWorldProposal = durableSession && (durable?.job.kind === "world_concept" || durable?.job.kind === "story_source") && durable.job.target.kind === "new_world" && authoringJobs;
      const result = replay
        ? await (async () => {
          if (!authoringJobs) throw new Error("The frozen proposal cannot be retried without authoring service access.");
          const receipt = await authoringJobs.applyAuthoringJob(replay.jobId, replay.input, controller.signal);
          return { id: receipt.worldId };
        })()
        : hasDurableWorldProposal
          ? await (async () => {
          await durableSession.flush();
          const current = durableSession.state().job;
          const selectedStageIds = current.reviewedStageIds ?? [];
          if (!current.canApply || !current.reviewedContent || !selectedStageIds.length) {
            throw new Error("The reviewed proposal is not ready to apply.");
          }
          const frozen = {
            jobId: current.id,
            input: {
              expectedRevision: current.revision,
              idempotencyKey: crypto.randomUUID(),
              selectedStageIds: structuredClone(selectedStageIds),
              content: structuredClone(worldContentSchema.parse(current.reviewedContent))
            }
          };
          authoringApply = frozen;
          updateAuthoringResume();
          const receipt = await authoringJobs.applyAuthoringJob(frozen.jobId, frozen.input, controller.signal);
          return { id: receipt.worldId };
        })()
          : await createWorld(snapshot, controller.signal);
      if (disposed || creationController !== controller || controller.signal.aborted) return;
      createdWorld = result;
      state = completeCreation(state, result.id);
      setDirtyGuard(false);
      if (coverIntent.mode === "none") {
        navigate(createdWorldDestination(result.id, "none"));
      } else if (await performCover(result, coverIntent, controller) &&
        !disposed && creationController === controller && !controller.signal.aborted && coverHandoff) {
        navigate(createdWorldDestination(result.id, coverHandoff));
      }
    } catch (error) {
      if (disposed || creationController !== controller || controller.signal.aborted || createdWorld) return;
      const kind = error instanceof WorldCreationApiError ? error.kind : "request_failed";
      const message = error instanceof Error ? error.message : "World creation failed.";
      state = failCreation(state, kind, message);
      renderReview();
      editingStage.querySelector<HTMLElement>("[data-creation-error]")?.focus();
    } finally {
      if (creationController === controller) creationController = null;
      updateAuthoringResume();
    }
  }

  async function retryCover(): Promise<void> {
    if (!createdWorld || creationController || state.coverIntent.mode === "none") return;
    const controller = new AbortController();
    creationController = controller;
    coverError = null;
    coverStatus = null;
    renderReview();
    try {
      if (await performCover(createdWorld, structuredClone(state.coverIntent), controller) &&
        !disposed && creationController === controller && !controller.signal.aborted) {
        navigate(createdWorldDestination(createdWorld.id, coverHandoff ?? "completed"));
      }
    } finally {
      if (creationController === controller) creationController = null;
    }
  }

  function showCoverProblem(message: string): void {
    const problem = editingStage.querySelector<HTMLElement>("[data-cover-problem]");
    if (problem) problem.textContent = message;
  }

  function focusStageIssue(): boolean {
    if (state.stage === "cover" && assetsJsonInvalid) {
      editingStage.querySelector<HTMLElement>("[data-assets-json]")?.focus();
      return true;
    }
    const issue = validateCreationStage(state).issues[0];
    if (!issue) return false;
    const control = editingStage.querySelector<HTMLElement>(`[name="${issue.path}"]`);
    if (control?.matches(FIELD_SELECTOR)) setFieldError(control, issue.message);
    else showCoverProblem(issue.message);
    control?.focus();
    return true;
  }

  function validateAndContinue(): void {
    if (focusStageIssue()) return;
    const index = STAGE_ORDER.indexOf(state.stage);
    const next = STAGE_ORDER[index + 1];
    if (!next) return;
    state = setCreationStage(state, next);
    if (state.stage === "canon") activeCollection = "entities";
    if (state.stage === "mechanics") activeCollection = "rpgStats";
    renderStage();
  }

  function goBack(): void {
    const index = STAGE_ORDER.indexOf(state.stage);
    if (index <= 0) return;
    state = setCreationStage(state, STAGE_ORDER[index - 1]!);
    renderStage();
  }

  function updateStructuredField(target: FieldControl): void {
    if (state.stage !== "canon" && state.stage !== "mechanics") return;
    const index = selectedIndexes.get(activeCollection) ?? 0;
    const original = state.draft[activeCollection][index];
    if (original === undefined) return;
    const field = target.dataset.structuredField;
    if (!field) return;
    let value: unknown = target.value;
    if (COLLECTIONS[activeCollection].kind === "stat" && field === "value" &&
      typeof structuredFieldsFor("stat", original).value === "number") {
      const numeric = Number(target.value);
      if (Number.isFinite(numeric)) value = numeric;
    }
    const merged = mergeStructuredFields(COLLECTIONS[activeCollection].kind, original, { [field]: value });
    state = updateCreationCollectionItem(state, activeCollection, index, merged);
    const advanced = editingStage.querySelector<FieldControl>("[data-advanced-json]");
    if (advanced) advanced.value = serializeAdvancedJson(merged);
  }

  /** Reads the JSON in a field. What is wrong with it is shown at the field, which also gets the focus. */
  function readJson<T>(marker: string, shape: AdvancedJsonShape): { value: T } | null {
    const field = editingStage.querySelector<FieldControl>(marker);
    if (!field) return null;
    const parsed = parseAdvancedJson<T>(field.value, shape);
    setFieldError(field, parsed.error ?? "");
    if (!parsed.error) return { value: parsed.value as T };
    field.focus();
    return null;
  }

  function applyAdvancedJson(): void {
    const parsed = readJson("[data-advanced-json]", "object");
    if (!parsed) return;
    state = updateCreationCollectionItem(state, activeCollection, selectedIndexes.get(activeCollection) ?? 0, parsed.value);
    renderCollectionEditor();
  }

  function pendingAssetsJsonIsValid(): boolean {
    if (state.stage !== "cover") return true;
    assetsJsonInvalid = readJson<unknown[]>("[data-assets-json]", "array") === null;
    return !assetsJsonInvalid;
  }

  function applyAssetsJson(): void {
    const parsed = readJson<unknown[]>("[data-assets-json]", "array");
    assetsJsonInvalid = parsed === null;
    if (!parsed) return;
    state = editCreationDraft(state, ["assets"], parsed.value);
    renderCover();
  }

  function applyDefaultsJson(): void {
    const parsed = readJson<Record<string, unknown>>("[data-defaults-json]", "object");
    if (!parsed) return;
    state = editCreationDraft(state, ["defaults"], parsed.value);
    renderCollectionEditor();
  }

  function onInput(event: Event): void {
    if (!(event.target instanceof pageView.Element) || !event.target.matches(FIELD_SELECTOR)) return;
    const target = event.target as FieldControl, name = target.getAttribute("name") ?? "";
    if (target.dataset.collectionSearch !== undefined && (state.stage === "canon" || state.stage === "mechanics")) {
      searches.set(activeCollection, target.value);
      const master = target.closest<HTMLElement>(".collection-master");
      if (master) renderCollectionResults(master);
      return;
    }
    if (target.dataset.structuredField) {
      updateStructuredField(target);
      return;
    }
    if (name === "cover.prompt" && state.coverIntent.mode === "generated") {
      state = setCreationCoverIntent(state, { mode: "generated", prompt: target.value });
      setFieldError(target, "");
      return;
    }
    const field = /^world\.(.+)$/.exec(name)?.[1];
    if (!field) return;
    state = editCreationDraft(state, ["world", field], target.value);
    setFieldError(target, "");
  }

  function onChange(event: Event): void {
    if (event.target === methodChoice) {
      const method = methodChoice.value;
      if (method === "manual" || method === "ai" || method === "source") updateMethod(method);
      return;
    }
    const target = event.target as SelectControl;
    if (state.stage !== "cover" || target.getAttribute?.("name") !== "coverMode") return;
    if (target.value === "none") state = setCreationCoverIntent(state, { mode: "none" });
    else if (target.value === "retained_asset") state = setCreationCoverIntent(state, { mode: "retained_asset", assetId: "" });
    else if (target.value === "generated") state = setCreationCoverIntent(state, { mode: "generated", prompt: "" });
    renderCover();
    editingStage.querySelector<HTMLElement>('[name="coverMode"]')?.focus();
  }

  function onClick(event: Event): void {
    const target = event.target;
    if (!(target instanceof pageView.Element)) return;
    const stageButton = target.closest<ButtonControl>("[data-stage]");
    if (stageButton?.dataset.stage && !stageButton.disabled) {
      const previousStage = state.stage;
      const previousIndex = STAGE_ORDER.indexOf(previousStage);
      const targetStage = stageButton.dataset.stage as CreationStage;
      const targetIndex = STAGE_ORDER.indexOf(targetStage);
      if (targetIndex > previousIndex && !pendingAssetsJsonIsValid()) return;
      state = setCreationStage(state, targetStage);
      if (state.stage !== previousStage) {
        if (assetsJsonInvalid && previousStage === "cover") assetsJsonInvalid = false;
        if (state.stage === "canon") activeCollection = "entities";
        if (state.stage === "mechanics") activeCollection = "rpgStats";
        renderStage();
      } else if (STAGE_ORDER.indexOf(targetStage) > previousIndex) {
        focusStageIssue();
      }
      return;
    }
    const issueLink = target.closest<HTMLAnchorElement>("[data-review-issue-stage]");
    if (issueLink?.dataset.reviewIssueStage) {
      event.preventDefault();
      const issuePath = issueLink.dataset.reviewIssuePath ?? "";
      if (issuePath === "entities" || issuePath === "relationships" ||
          issuePath === "rpgStats" || issuePath === "defaultTriggers" || issuePath === "eventTriggers") {
        activeCollection = issuePath;
      }
      state = setCreationStage(state, issueLink.dataset.reviewIssueStage as CreationStage);
      renderStage();
      let focusTarget: HTMLElement | null = null;
      if (issuePath === "method") {
        focusTarget = methodChoice;
      } else if (issuePath === "world") {
        focusTarget = root.querySelector<HTMLElement>('[name="world.title"]');
      } else if (issuePath === "entities" || issuePath === "relationships" ||
          issuePath === "rpgStats" || issuePath === "defaultTriggers" || issuePath === "eventTriggers") {
        focusTarget = root.querySelector<HTMLElement>(`[data-collection-target="${issuePath}"]`);
      } else if (issuePath === "defaults") {
        focusTarget = root.querySelector<HTMLElement>("[data-defaults-json]");
      } else if (issuePath === "assets") {
        focusTarget = root.querySelector<HTMLElement>('[name="coverMode"]');
      } else if (issuePath) {
        focusTarget = root.querySelector<HTMLElement>(`[name="${issuePath}"]`);
      }
      (focusTarget ?? root.querySelector<HTMLElement>(`#${state.stage}-heading`))?.focus();
      return;
    }
    const actionButton = target.closest<ButtonControl>("[data-action]");
    const action = actionButton?.dataset.action;
    if (action === "generate-world") void generate();
    else if (action === "resume-authoring") void listAuthoringProposals(true);
    else if (action === "more-authoring") void listAuthoringProposals(false);
    else if (action === "select-authoring-job" && actionButton?.dataset.jobId && authoringJobs) void authoringJobs.loadAuthoringJob(actionButton.dataset.jobId, authoringController.signal).then(beginAuthoringSession).catch(() => { authoringResumeStatus.textContent = "This saved proposal is unavailable or expired."; });
    else if (action === "retry-authoring-stage" && actionButton?.dataset.stageId) void authoringSession?.retry(actionButton.dataset.stageId).catch(() => { authoringResumeStatus.textContent = "Retry could not be confirmed. Reload the proposal before trying again."; });
    else if (action === "adopt-authoring-result") adoptAuthoringResult();
    else if (action === "compare-authoring") void compareAuthoringResult().catch(() => { authoringResumeStatus.textContent = "Server review could not be loaded for comparison."; });
    else if (action === "dismiss-authoring-compare") authoringComparison.hidden = true;
    else if (action === "reload-authoring") void authoringSession?.reload().then(() => { if (!disposed && !authoringSession?.state().localDirty) adoptAuthoringResult(); }).catch(() => { authoringResumeStatus.textContent = "Server review could not be loaded."; });
    else if (action === "cancel-authoring") void authoringSession?.cancel().catch(() => { authoringResumeStatus.textContent = "Cancellation could not be confirmed. Reload the proposal."; });
    else if (action === "restore-reviewed-parent" && savedCharacterParent) {
      try {
        restoreReviewedCharacterParent(savedCharacterParent);
        actionButton?.remove();
      } catch { authoringResumeStatus.textContent = "The character no longer matches the saved parent draft."; }
    }
    else if (action === "cancel-generation") cancelGeneration();
    else if (action === "continue-manual") {
      if (generationController) cancelGeneration();
      state = setCreationStage(state, "foundation");
      renderStage();
    } else if (action === "continue-stage") validateAndContinue();
    else if (action === "back-stage") goBack();
    else if (action === "create-world" || action === "retry-authoring-apply") void submitCreation();
    else if (action === "retry-cover") void retryCover();
    else if (action === "open-created-world" && createdWorld) {
      navigate(createdWorldDestination(createdWorld.id, "recovery"));
    }
    else if (action === "switch-collection" && actionButton?.dataset.collectionTarget) {
      activeCollection = actionButton.dataset.collectionTarget as EditableCollection;
      renderCollectionEditor();
    } else if (action === "select-item" && actionButton?.dataset.itemIndex) {
      selectedIndexes.set(activeCollection, Number(actionButton.dataset.itemIndex));
      renderCollectionEditor();
    } else if (action === "add-item" && (state.stage === "canon" || state.stage === "mechanics")) {
      state = addCreationCollectionItem(state, activeCollection, {});
      selectedIndexes.set(activeCollection, state.draft[activeCollection].length - 1);
      renderCollectionEditor();
    } else if (action === "remove-item" && (state.stage === "canon" || state.stage === "mechanics")) {
      const index = selectedIndexes.get(activeCollection) ?? 0;
      state = removeCreationCollectionItem(state, activeCollection, index);
      selectedIndexes.set(activeCollection, Math.min(index, Math.max(state.draft[activeCollection].length - 1, 0)));
      renderCollectionEditor();
    } else if (action === "undo-removal" && actionButton?.dataset.removalId) {
      state = restoreCreationCollectionItem(state, actionButton.dataset.removalId);
      renderCollectionEditor();
    } else if (action === "choose-cover") chooseCover();
    else if (action === "apply-advanced-json") applyAdvancedJson();
    else if (action === "apply-assets-json") applyAssetsJson();
    else if (action === "apply-defaults-json") applyDefaultsJson();
  }

  function resetInvalidCharacterHandoff(): void {
    if (!activeCharacterHandoff || !characterSessionStore) return;
    const destination = characterWorkspacePath(activeCharacterHandoff.key);
    const reset = characterSessionStore.resetInvalidResult(
      activeCharacterHandoff.key,
      "world-creation",
      activeCharacterHandoff.workflowId
    );
    if (!reset) {
      characterHandoffError = "The invalid character result could not be safely removed. Your draft and handoff are unchanged; try again.";
      renderStage();
      return;
    }
    characterHandoffError = null;
    characterHandoffResultInvalid = false;
    navigate(destination);
  }

  function clearCharacterHandoffPointer(pointer: WorldCreationCharacterHandoffPointer): void {
    characterHandoffPointerStore?.clear(pointer);
  }

  function restoreReviewedCharacterParent(job: AuthoringJobView): void {
    const parent = reviewedCharacterParent(job);
    state = { ...state, draft: parent, stage: "characters", method: "ai", provenance: "ai", furthestStageIndex: Math.max(state.furthestStageIndex, STAGE_ORDER.indexOf("characters")), navigationDirty: true };
    // Retire the older local parent pointer so a reload cannot restore its
    // pre-character roster over this server-backed return.
    if (activeCharacterHandoff) clearCharacterHandoffPointer(activeCharacterHandoff);
    activeCharacterHandoff = null;
    savedCharacterParent = null;
    characterReturnPending = false;
    renderStage();
    setDirtyGuard(true);
    authoringResumeStatus.textContent = "Reviewed character added to this draft. Review the world before saving.";
  }

  function recoverCharacterHandoffPointer(): void {
    if (!characterSessionStore || !characterHandoffPointerStore) return;
    const pointer = characterHandoffPointerStore.read();
    if (!pointer) return;
    activeCharacterHandoff = pointer;
    const session = characterSessionStore.load(pointer.key);
    if (!session) {
      clearCharacterHandoffPointer(pointer);
      activeCharacterHandoff = null;
      return;
    }
    if (session.origin !== "world-creation" || session.workflowId !== pointer.workflowId ||
        session.parentRoute !== "/app/worlds/new" || session.expectedWorldRevision !== null) {
      clearCharacterHandoffPointer(pointer);
      activeCharacterHandoff = null;
      return;
    }
    const restoredMethod = state.method ?? "manual";
    state = {
      ...state,
      stage: "characters",
      furthestStageIndex: Math.max(state.furthestStageIndex, STAGE_ORDER.indexOf("characters")),
      method: restoredMethod,
      provenance: state.provenance ?? restoredMethod,
      navigationDirty: true,
      draft: structuredClone(session.parentDraft)
    };
    setDirtyGuard(true);
    consumeCharacterHandoff();
  }

  function consumeCharacterHandoff(useCurrentRoster = false): void {
    if (!activeCharacterHandoff || !characterSessionStore) return;
    const pending = characterSessionStore.peek(
      activeCharacterHandoff.key,
      "world-creation",
      activeCharacterHandoff.workflowId
    );
    if (!pending) return;
    if (pending.status === "invalid") {
      state = { ...state, stage: "characters" };
      characterHandoffResultInvalid = true;
      characterHandoffError = "The stored character result is invalid and could not be recovered. It was not applied or removed; return to the character workspace to review the handoff.";
      renderStage();
      setDirtyGuard(state.navigationDirty);
      return;
    }

    let nextState = state;
    if (pending.result.status === "accepted") {
      try {
        nextState = useCurrentRoster
          ? { ...state, stage: "characters" }
          : {
              ...state,
              stage: "characters",
              draft: structuredClone(pending.session.parentDraft)
            };
        nextState = pending.session.mode === "edit" && pending.session.candidate
          ? replaceCreationCharacter(nextState, pending.session.candidate.id, pending.result.candidate)
          : appendCreationCharacter(nextState, pending.result.candidate);
      } catch (error) {
        state = { ...state, stage: "characters" };
        characterHandoffResultInvalid = false;
        characterHandoffError = error instanceof Error && error.message.startsWith("Another character is already called")
          ? `${error.message}. The result is preserved; rename the character in the workspace and retry.`
          : pending.session.mode === "edit"
          ? "This character could not be updated because the roster changed. The result is preserved; retry it or return to the character workspace."
          : "This character could not be added because it is invalid, duplicated, or the roster is full. The result is preserved; adjust the roster and retry it, or return to the character workspace.";
        renderStage();
        setDirtyGuard(state.navigationDirty);
        return;
      }
    }

    const consumed = characterSessionStore.consume(
      activeCharacterHandoff.key,
      "world-creation",
      activeCharacterHandoff.workflowId
    );
    if (!consumed) {
      state = { ...state, stage: "characters" };
      characterHandoffResultInvalid = false;
      characterHandoffError = "The character result could not be applied. It may still be recoverable; retry it or return to the character workspace.";
      renderStage();
      setDirtyGuard(state.navigationDirty);
      return;
    }
    state = nextState;
    clearCharacterHandoffPointer(activeCharacterHandoff);
    activeCharacterHandoff = null;
    characterHandoffError = null;
    characterHandoffResultInvalid = false;
    renderStage();
    setDirtyGuard(state.navigationDirty);
  }

  const onPageShow = () => { consumeCharacterHandoff(); syncAuthoredDraft(); };
  const onRootInput = (event: Event) => {
    onInput(event);
    syncAuthoredDraft();
    setDirtyGuard(state.navigationDirty);
  };
  const onRootChange = (event: Event) => {
    onChange(event);
    syncAuthoredDraft();
    setDirtyGuard(state.navigationDirty);
  };
  const onRootClick = (event: Event) => {
    onClick(event);
    syncAuthoredDraft();
    setDirtyGuard(state.navigationDirty);
  };

  root.addEventListener("input", onRootInput);
  root.addEventListener("change", onRootChange);
  root.addEventListener("click", onRootClick);
  pageView.addEventListener("pageshow", onPageShow);
  recoverCharacterHandoffPointer();
  const pageHref = (pageView as Partial<Window>).location?.href;
  const authoringJobId = pageHref ? new URL(pageHref).searchParams.get("authoringJob") : null;
  const characterJobId = dependencies.resumeCharacterJobId ?? (pageHref ? new URL(pageHref).searchParams.get("authoringCharacter") : null);
  characterReturnPending = Boolean(characterJobId);
  void loadDurableCapability().then(async (enabled) => {
    if (!enabled || disposed || !authoringJobs) return;
    if (characterJobId) {
      const job = await authoringJobs.loadAuthoringJob(characterJobId, authoringController.signal);
      if (disposed) return;
      if (job.kind !== "character" || job.target.kind !== "new_world") throw new Error("Parent mismatch");
      reviewedCharacterParent(job);
      if (!hasLocalWorldCreationContent(state.draft) || JSON.stringify(worldCreationSubmissionSnapshot(state.draft)) === JSON.stringify(worldCreationSubmissionSnapshot(job.request!.content))) {
        restoreReviewedCharacterParent(job);
        return;
      }
      savedCharacterParent = job;
      showProposals.before(button("restore-reviewed-parent", "Restore reviewed parent draft", "primary")); authoringResumeStatus.textContent = "Your local draft differs from the character's saved parent. Restore the reviewed parent draft before creating the world.";
    } else if (authoringJobId) beginAuthoringSession(await authoringJobs.loadAuthoringJob(authoringJobId, authoringController.signal));
  }).catch((error) => {
    if (disposed) return;
    authoringResume.hidden = false;
    authoringResumeStatus.textContent = error instanceof Error && error.message.startsWith("Another character is already called")
      ? `${error.message}. The current draft was not changed.`
      : "Saved AI Assist proposal is unavailable, expired, or could not be loaded. Try again.";
  });
  renderStage();

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      authoringController.abort();
      clearPollTimer();
      generationController?.abort(new DOMException("World creation closed", "AbortError"));
      generationController = null;
      authoringSession?.dispose();
      authoringSession = null;
      sourceAuthoringPanel?.dispose();
      sourceAuthoringPanel = null;
      creationController?.abort(new DOMException("World creation closed", "AbortError"));
      creationController = null;
      setDirtyGuard(false);
      root.removeEventListener("input", onRootInput);
      root.removeEventListener("change", onRootChange);
      root.removeEventListener("click", onRootClick);
      prompt.dispose();
      pageView.removeEventListener("pageshow", onPageShow);
      shell.dispose();
    }
  };
}
