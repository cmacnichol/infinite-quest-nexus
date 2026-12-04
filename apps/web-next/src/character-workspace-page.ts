import { mountSectionRefine } from "../../web/src/character-editor/section-refine";
import { sectionRefineRequest, type RefineSection } from "../../../packages/client-core/src/characters/section-refine";
import { applyRosterPlacement, placementNotes, pointOfViewChoiceFromBox, pointOfViewChoiceOf, pointOfViewToWrite, rosterPlacement, shownPointOfView, type RosterPlacement } from "@infinite-quest/client-core";
import { authoringJobLabel } from "./authoring-job-label";
import { createNexusApiClient, createNoopSessionPort } from "@infinite-quest/client-web";
import { renderOrganizePanel } from "./character-organize-panel";
import { WORLD_EDITOR_FIELDS } from "../../../packages/client-core/src/characters/profile-fields";
import { MAX_CHARACTER_MECHANICS_ITEMS, playableCharacterSchema, worldContentSchema, type PlayableCharacter } from "../../../packages/contracts/src/world-library";
import type { AuthoringJobView, AuthoringSubmit } from "../../../packages/contracts/src/authoring";
import type { AuthoringJobsApi } from "./authoring-jobs-api";
import { createAuthoringJobSession, type AuthoringJobSession } from "./authoring-job-session";
import { renderAuthoringComparison } from "./authoring-comparison";
import { mountAppShell } from "./app-shell-lifecycle";
import {
  generateCharacterPreview as generateCharacterPreviewRequest,
  sanitizeCharacterGenerationContent,
  loadCharacterGenerationProgress as loadCharacterGenerationProgressRequest,
  CharacterWorkspaceApiError
} from "./character-workspace-api";
import { authoringFailureText } from "./authoring-errors";
import {
  applyGeneratedCharacter,
  characterHandoffCandidate,
  characterReview,
  createCharacterWorkspaceState,
  editCharacterCandidate,
  setCharacterStage,
  validateCharacterStage,
  type CharacterMethod,
  type CharacterStage
} from "./character-workspace-model";
import {
  createCharacterWorkspaceSessionStore,
  type CharacterWorkspaceSession,
  type CharacterWorkspaceSessionStore
} from "./character-workspace-session";
import { renderMechanicsTable } from "./character-mechanics-table";
import { structuredFieldsFor } from "./world-editor-fields";
import type { MountedPage } from "./world-library-page";

export interface CharacterWorkspacePageDependencies {
  organizeCharacter?: ReturnType<typeof createNexusApiClient>["worlds"]["organizeCharacter"];
  authoringJobsApi?: AuthoringJobsApi;
  resumeJobId?: string;
  recoveredSession?: CharacterWorkspaceSession;
  recoveredJob?: AuthoringJobView;
  sessionStore?: CharacterWorkspaceSessionStore;
  generateCharacterPreview?: typeof generateCharacterPreviewRequest;
  loadGenerationProgress?: typeof loadCharacterGenerationProgressRequest;
  readClipboardText?: () => Promise<string>;
  writeClipboardText?: (value: string) => Promise<void>;
  confirmGeneratedReplacement?: () => boolean;
  navigate?: (path: string) => void;
  generationPollIntervalMs?: number;
  generationCompletionTimeoutMs?: number;
}

const STAGES: readonly CharacterStage[] = ["method", "identity", "story", "appearance", "mechanics", "review"];
const STAGE_LABELS: Record<CharacterStage, string> = {
  method: "Method", identity: "Identity", story: "Story", appearance: "Appearance", mechanics: "Mechanics", review: "Review"
};
const STORY_FIELDS = [
  ["role", "Role"], ["background", "Background"], ["personality", "Personality"], ["motivations", "Motivations"],
  ["goals", "Goals"], ["fearsAndConflicts", "Fears and conflicts"], ["keyRelationships", "Key relationships"],
  ["narrativeHooks", "Narrative hooks"], ["voiceAndMannerisms", "Voice and mannerisms"], ["otherGuidance", "Other guidance"]
] as const;
const APPEARANCE_FIELDS = [
  ["ancestryOrSpecies", "Ancestry or species"], ["apparentAge", "Apparent age"], ["genderPresentation", "Gender presentation"],
  ["build", "Build"], ["skinOrComplexion", "Skin or complexion"], ["face", "Face"], ["eyes", "Eyes"], ["hair", "Hair"],
  ["clothing", "Clothing"], ["equipmentAndAccessories", "Equipment and accessories"], ["otherVisualDetails", "Other visual details"]
] as const;

const copyIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="11" height="11"/><path d="M16 8V5H5v11h3"/></svg>';
const pasteIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5h6M9 3h6v4H9zM7 5H5v16h14V5h-2"/></svg>';
const expandIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/></svg>';
const closeIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';

function required<T extends Element>(root: ParentNode, selector: string): T {
  const result = root.querySelector<T>(selector);
  if (!result) throw new Error(`The Character Workspace is missing ${selector}.`);
  return result;
}

function unavailableMarkup(returnPath: string | null): string {
  return `<main id="main-content" class="character-unavailable" data-page="character-workspace-unavailable">
    <section><h1>Character workspace unavailable</h1><p>This character workspace is unavailable or expired. No world data was changed. Return to the world and start again.</p>
    <a href="${returnPath ?? "/app/"}">Return to world</a></section></main>`;
}

function candidateMethod(session: ReturnType<CharacterWorkspaceSessionStore["load"]>): CharacterMethod | null {
  if (!session?.candidate) return null;
  const source = session.candidate.source;
  if (typeof source !== "object" || source === null || Array.isArray(source)) return "manual";
  const metadata = source as Record<string, unknown>;
  return metadata.generationApplied === true || metadata.method === "ai" ||
    typeof metadata.provider === "string" || typeof metadata.model === "string"
    ? "ai"
    : "manual";
}

function workspaceMarkup(returnPath: string): string {
  return `<main id="main-content" class="character-main" data-page="character-workspace">
    <header class="character-command-row"><div><a href="${returnPath}" data-character-return>Return to world</a><h1>Character workspace</h1><p>Build one reviewed character for this world draft.</p></div><button type="button" data-action="cancel-character">Cancel</button></header>
    <div class="character-workspace">
      <nav class="character-stage-index" aria-label="Character creation stages">${STAGES.map((stage) => `<button type="button" data-character-stage="${stage}">${STAGE_LABELS[stage]}</button>`).join("")}</nav>
      <section class="character-canvas" data-character-canvas></section>
    </div>
    <dialog class="character-prompt-dialog" role="dialog" aria-modal="true" aria-labelledby="character-dialog-title">
      <header><h2 id="character-dialog-title">Character concept</h2><button type="button" data-action="close-character-prompt" aria-label="Close expanded character concept">${closeIcon}</button></header>
      <label class="character-field"><span>Concept prompt</span><textarea rows="14" data-character-prompt="expanded"></textarea></label>
      <div class="character-prompt-tools"><button type="button" data-action="copy-character-prompt" aria-label="Copy character concept">${copyIcon}</button><button type="button" data-action="paste-character-prompt" aria-label="Paste character concept">${pasteIcon}</button></div>
      <p data-character-dialog-clipboard-status aria-live="polite"></p>
    </dialog>
  </main>`;
}

function textControl(document: Document, name: string, labelText: string, value: string, textarea = false, descriptorPath?: string): HTMLLabelElement {
  const label = document.createElement("label");
  label.className = "character-field";
  const caption = document.createElement("span");
  caption.textContent = labelText;
  const control: HTMLInputElement | HTMLTextAreaElement = textarea
    ? document.createElement("textarea")
    : document.createElement("input");
  control.name = name;
  control.value = value;
  if (control instanceof document.defaultView!.HTMLTextAreaElement) control.rows = 4;
  const error = document.createElement("small");
  error.className = "character-field-error";
  error.dataset.fieldError = name;
  error.id = `character-${name.replaceAll(".", "-")}-error`;
  const descriptor = WORLD_EDITOR_FIELDS.find((field) => field.path === descriptorPath)?.world;
  const hint = descriptor ? document.createElement("small") : null;
  if (hint && descriptor) {
    hint.className = "character-field-hint";
    hint.id = `character-${name.replaceAll(".", "-")}-hint`;
    hint.textContent = descriptor.title;
    control.placeholder = descriptor.placeholder;
  }
  control.setAttribute("aria-describedby", hint ? `${hint.id} ${error.id}` : error.id);
  label.append(caption, control);
  if (hint) label.append(hint);
  label.append(error);
  return label;
}

export function mountCharacterWorkspacePage(
  root: HTMLElement,
  sessionKey: string,
  dependencies: CharacterWorkspacePageDependencies = {}
): MountedPage {
  const document = root.ownerDocument;
  const view = document.defaultView;
  if (!view) throw new Error("The Character Workspace could not be initialized.");
  const pageView = view;
  let defaultStore: CharacterWorkspaceSessionStore | null = null;
  if (!dependencies.sessionStore) {
    try { defaultStore = createCharacterWorkspaceSessionStore(pageView.sessionStorage); } catch { defaultStore = null; }
  }
  const sessionStore = dependencies.sessionStore ?? defaultStore;
  const session = dependencies.recoveredSession ?? sessionStore?.load(sessionKey) ?? null;
  const resumeJobId = dependencies.resumeJobId ?? (pageView.location?.href ? new URL(pageView.location.href).searchParams.get("authoringJob") : null);
  const returnPath = sessionStore?.returnPath(sessionKey) ?? session?.parentRoute ?? null;
  if (!session) {
    if (dependencies.authoringJobsApi) return mountCharacterRecovery(root, sessionKey, resumeJobId, dependencies);
    const shell = mountAppShell(root, unavailableMarkup(returnPath), "world-library");
    return { dispose: () => shell.dispose() };
  }

  const activeSession = session;
  const shell = mountAppShell(root, workspaceMarkup(activeSession.parentRoute), "world-library");
  const canvas = required<HTMLElement>(root, "[data-character-canvas]");
  const stageButtons = [...root.querySelectorAll<HTMLButtonElement>("[data-character-stage]")];
  const dialog = required<HTMLDialogElement>(root, ".character-prompt-dialog");
  const expandedPrompt = required<HTMLTextAreaElement>(root, '[data-character-prompt="expanded"]');
  const expandButtonSelector = '[data-action="expand-character-prompt"]';
  const generatePreview = dependencies.generateCharacterPreview ?? generateCharacterPreviewRequest;
  const loadProgress = dependencies.loadGenerationProgress ?? loadCharacterGenerationProgressRequest;
  const navigate = dependencies.navigate ?? ((path: string) => pageView.location.assign(path));
  const confirmReplacement = dependencies.confirmGeneratedReplacement ?? (() => pageView.confirm("Replace fields already entered with this generated character?"));
  const readClipboard = dependencies.readClipboardText ?? (() => pageView.navigator.clipboard.readText());
  const writeClipboard = dependencies.writeClipboardText ?? ((value: string) => pageView.navigator.clipboard.writeText(value));
  const pollInterval = Math.max(1, dependencies.generationPollIntervalMs ?? 500);
  const completionTimeout = Math.max(1, dependencies.generationCompletionTimeoutMs ?? 30_000);
  const roster = activeSession.worldContext.playableCharacters.flatMap((value) => {
    const parsed = playableCharacterSchema.safeParse(value);
    if (!parsed.success) return [];
    if (activeSession.mode === "edit" && parsed.data.id === activeSession.candidate?.id) return [];
    return [parsed.data];
  });
  let state = createCharacterWorkspaceState({
    roster,
    candidate: activeSession.candidate ?? undefined,
    mode: activeSession.mode,
    method: candidateMethod(activeSession) ?? activeSession.method ?? "ai",
    ...(activeSession.preset ? { preset: activeSession.preset } : {})
  });
  let prompt = "";
  let dirty = false;
  let candidateDirty = activeSession.candidate !== null;
  let candidateEdited = false;
  let placementBaseline: RosterPlacement | null = null;
  // The Available as point of view value the candidate held when Identity first rendered, taken as the stored value; a session
  // restored after an earlier edit therefore treats that edit as stored. The key is written only for a box that differs from the shown value.
  let pointOfViewStored: { value: boolean | undefined } | null = null;
  let disposed = false;
  let refinePanel: { dispose(): void } | null = null;
  let organizePanel: { dispose(): void } | null = null;
  let completed = false;
  let generationSequence = 0;
  let generationController: AbortController | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let completionTimer: ReturnType<typeof setTimeout> | null = null;
  let dialogOpen = false;
  let fallbackModal = false;
  let fallbackInertStates: Array<{ element: HTMLElement; value: string | null }> = [];
  const authoringApi = dependencies.authoringJobsApi;
  const durableController = new AbortController();
  let characterListCursor: string | undefined;
  let characterListBusy = false;
  const listedCharacterIds = new Set<string>();
  async function listCharacterProposals(reset: boolean): Promise<void> {
    if (!authoringApi || disposed || characterListBusy || (!reset && !characterListCursor)) return;
    characterListBusy = true;
    const more = required<HTMLButtonElement>(resumePanel, '[data-action="more-character-jobs"]');
    const show = required<HTMLButtonElement>(resumePanel, '[data-action="list-character-jobs"]');
    const list = required<HTMLElement>(resumePanel, "[data-character-jobs]");
    more.disabled = true; show.disabled = true;
    try {
      const cursor = reset ? undefined : characterListCursor;
      const page = await authoringApi.listAuthoringJobs(cursor, durableController.signal);
      if (disposed) return;
      if (reset) { list.replaceChildren(); listedCharacterIds.clear(); }
      for (const job of page.jobs.filter(job => job.kind === "character" && !listedCharacterIds.has(job.id))) {
        listedCharacterIds.add(job.id);
        const item = document.createElement("li"); const link = document.createElement("a"); link.href = `/app/characters/resume?authoringJob=${encodeURIComponent(job.id)}`; link.textContent = authoringJobLabel(job); link.title = job.id; item.append(link); list.append(item);
      }
      characterListCursor = page.nextCursor === cursor ? undefined : page.nextCursor;
      more.hidden = !characterListCursor;
    } catch { if (!disposed) durableStatus("Saved character proposals could not be loaded. Try again."); }
    finally { characterListBusy = false; if (!disposed) { more.disabled = false; show.disabled = false; } }
  }

  let durableSession: AuthoringJobSession | null = null;
  let capability: Promise<boolean> | null = null;
  let pendingSubmission: Extract<AuthoringSubmit, { kind: "character" }> | null = null;
  let acceptancePending = false;
  const resumePanel = document.createElement("section");
  resumePanel.dataset.characterAuthoringResume = "";
  resumePanel.className = "authoring-actions";
  resumePanel.hidden = true;
  resumePanel.innerHTML = '<h2>Resume AI Assist</h2><p data-authoring-status role="status"></p><button type="button" data-action="list-character-jobs">Show saved character proposals</button><ol data-character-jobs></ol><button type="button" data-action="more-character-jobs" hidden>Load more character proposals</button><div data-character-job-controls></div><div data-character-comparison></div>';
  required<HTMLElement>(root, ".character-command-row").after(resumePanel);

  function durableCapability(): Promise<boolean> {
    if (!authoringApi) return Promise.resolve(false);
    capability ??= authoringApi.loadAuthoringCapabilities(durableController.signal).then(result => {
      const enabled = result.enabled && result.supportedKinds.includes("character");
      if (!disposed) resumePanel.hidden = !enabled;
      return enabled;
    }).catch(error => { capability = null; throw error; });
    return capability;
  }
  function durableStatus(message: string): void {
    if (!disposed) required<HTMLElement>(resumePanel, "[data-authoring-status]").textContent = message;
  }
  function renderDurable(): void {
    if (disposed || !durableSession) return;
    const snapshot = durableSession.state();
    durableStatus(snapshot.unavailable ? "This proposal is unavailable or expired. Your local character is preserved." : snapshot.saveState === "conflict" ? "This proposal changed in another tab. Compare or reload server review." : `Proposal ${snapshot.jobId}: ${snapshot.job.status.replaceAll("_", " ")} · ${snapshot.saveState}`);
    const controls = required<HTMLElement>(resumePanel, "[data-character-job-controls]");
    controls.replaceChildren();
    function button(action: string, label: string, stageId?: string): void {
      const element = document.createElement("button"); element.type = "button"; element.dataset.action = action;
      if (stageId) element.dataset.stageId = stageId;
      element.textContent = label; element.disabled = snapshot.commandPending; controls.append(element);
    }
    const terminal = snapshot.unavailable || ["cancelled", "expired", "failed", "applied"].includes(snapshot.job.status);
    if (!terminal && durableSession.currentCandidate()) button("review-character-job", "Review available results");
    if (!terminal && (snapshot.pendingGeneratedResult || snapshot.saveState === "conflict")) button("compare-character-job", "Compare local and server review");
    if (!terminal && snapshot.saveState === "conflict") button("reload-character-job", "Reload server review");
    if (!terminal) {
      for (const stage of snapshot.job.stages.filter(stage => ["recoverable", "failed"].includes(stage.status) && !snapshot.job.stages.some(other => other.key === stage.key && other.generation > stage.generation))) button("retry-character-job", `Retry ${stage.key}`, stage.id);
      button("cancel-character-job", "Cancel proposal");
    }
  }
  function beginDurable(job: AuthoringJobView): void {
    if (disposed || job.kind !== "character") return;
    if (state.candidate.campaignUse === "supporting") {
      durableStatus("Saved proposals remain available. Supporting generation uses a local preview.");
      return;
    }
    if (!characterJobMatchesSession(job, activeSession)) { durableStatus("This proposal belongs to a different parent draft. Open it from saved proposals to restore its parent."); return; }
    durableSession?.dispose();
    durableSession = createAuthoringJobSession({ job, loadAuthoringJob: authoringApi!.loadAuthoringJob, saveReview: authoringApi!.saveAuthoringReview, retryStage: authoringApi!.retryAuthoringStage, cancel: authoringApi!.cancelAuthoringJob, isHidden: () => document.hidden, onChange: renderDurable });
    if (candidateEdited) { durableSession.edit(state.candidate); durableSession.receive(job); }
    prompt = job.request?.prompt ?? prompt;
    if (pageView.location?.href) { const url = new URL(pageView.location.href); url.searchParams.set("authoringJob", job.id); pageView.history.replaceState(null, "", `${url.pathname}${url.search}`); }
    resumePanel.hidden = false; durableSession.startPolling(); renderDurable();
    if (refinePanel) render();
  }
  function reviewDurable(): void {
    const snapshot = durableSession?.state();
    if (!snapshot || ["cancelled", "expired", "failed", "applied"].includes(snapshot.job.status)) return;
    const result = durableSession?.adoptPendingResult();
    const parsed = playableCharacterSchema.safeParse(result);
    if (!parsed.success) return;
    if (activeSession.mode === "create") state = { ...state, candidate: { ...state.candidate, id: parsed.data.id } };
    state = applyGeneratedCharacter(state, parsed.data);
    state = { ...state, stage: "review", furthestStageIndex: STAGES.length - 1 }; candidateDirty = true; markDirty(); render();
  }

  function beforeUnload(event: Event): void { event.preventDefault(); }
  function markDirty(): void {
    if (disposed || dirty) return;
    dirty = true;
    pageView.addEventListener("beforeunload", beforeUnload);
  }
  function clearDirty(): void {
    dirty = false;
    pageView.removeEventListener("beforeunload", beforeUnload);
  }

  function stopGeneration(): void {
    generationSequence += 1;
    generationController?.abort();
    generationController = null;
    if (pollTimer !== null) clearTimeout(pollTimer);
    pollTimer = null;
    if (completionTimer !== null) clearTimeout(completionTimer);
    completionTimer = null;
  }

  function updateStageIndex(): void {
    stageButtons.forEach((button, index) => {
      const stage = button.dataset.characterStage as CharacterStage;
      const current = stage === state.stage;
      button.hidden = stage === "mechanics" && state.candidate.campaignUse === "supporting";
      button.style.display = button.hidden ? "none" : "";
      if (current) button.setAttribute("aria-current", "step"); else button.removeAttribute("aria-current");
      const unavailable = index > state.furthestStageIndex;
      const stageState = current ? "current" : index < state.furthestStageIndex ? "completed" : unavailable ? "upcoming" : "revisitable";
      button.disabled = unavailable;
      button.dataset.stageState = stageState;
      button.querySelector("[data-stage-completion]")?.remove();
      if (stageState === "completed") {
        const completion = document.createElement("span");
        completion.className = "visually-hidden";
        completion.dataset.stageCompletion = "";
        completion.textContent = "Completed: ";
        button.prepend(completion);
      }
      if (unavailable) button.setAttribute("aria-disabled", "true"); else button.removeAttribute("aria-disabled");
    });
  }

  function fieldChanged(path: string[], value: unknown): void {
    if (disposed) return;
    state = editCharacterCandidate(state, path, value);
    if (organizePanel) { organizePanel.dispose(); organizePanel = null; const host = canvas.querySelector<HTMLElement>("[data-organize-panel]"); if (host) mountOrganize(host); }
    candidateEdited = true;
    durableSession?.edit(state.candidate);
    candidateDirty = true;
    markDirty();
  }

  function bindCandidateInputs(): void {
    canvas.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("[name]").forEach((control) => {
      function onCandidateInput(): void {
        if (disposed) return;
        const path = control.name.split(".");
        if (path[0] !== "candidate") return;
        fieldChanged(path.slice(1), control.value);
      }
      control.addEventListener("input", onCandidateInput);
    });
  }

  function actions(final = false): HTMLElement {
    const ledger = document.createElement("div");
    ledger.className = "character-progress-ledger";
    const progress = document.createElement("p");
    const visibleStages = state.candidate.campaignUse === "supporting" ? STAGES.filter((stage) => stage !== "mechanics") : STAGES;
    progress.textContent = `${visibleStages.indexOf(state.stage) + 1} of ${visibleStages.length} · ${STAGE_LABELS[state.stage]}`;
    const back = document.createElement("button");
    back.type = "button"; back.dataset.action = "back-character"; back.textContent = "Back";
    const next = document.createElement("button");
    next.type = "button"; next.dataset.action = final ? "accept-character" : "continue-character";
    next.textContent = final ? (activeSession.mode === "edit" ? "Update world draft" : "Add to world draft") : "Continue";
    if (!final && state.stage !== "method" && state.stage !== "identity") {
      const review = document.createElement("button");
      review.type = "button"; review.dataset.action = "review-character";
      review.textContent = state.stage === "mechanics" && !state.candidate.rpgStats.length && !state.candidate.defaultTriggers.length ? "Skip mechanics and review" : "Review character";
      ledger.append(review);
    }
    ledger.append(progress, back, next);
    return ledger;
  }

  function renderMethod(): void {
    canvas.innerHTML = `<div class="character-stage character-method-stage"><header><h2>${activeSession.mode === "edit" ? "Regenerate with AI" : "Start with a character idea"}</h2><p>${activeSession.mode === "edit" ? "Describe changes and generate a replacement draft for review, or return to Review." : "Describe your character and generate an editable draft, or choose Manual to write it yourself."}</p></header>
      <fieldset class="character-method-controls"><legend>Character method</legend><label class="character-method-control"><input type="radio" name="characterMethod" value="manual"><span>Manual</span></label><label class="character-method-control"><input type="radio" name="characterMethod" value="ai"><span>AI-assisted</span></label></fieldset>
      <section class="character-prompt-authoring" data-character-ai-prompt hidden><div class="character-prompt-heading"><div><h3>Character concept</h3><p>Describe this character's role, personality, history, and visual identity.</p></div><div class="character-prompt-tools"><button type="button" data-action="copy-character-prompt" aria-label="Copy character concept">${copyIcon}</button><button type="button" data-action="paste-character-prompt" aria-label="Paste character concept">${pasteIcon}</button><button type="button" data-action="expand-character-prompt">${expandIcon}<span>Expand</span></button></div></div>
      <label class="character-field"><span>Concept prompt</span><textarea rows="7" data-character-prompt="compact"></textarea></label><p data-character-clipboard-status aria-live="polite"></p><div data-character-generation-status role="status" aria-live="polite"></div><div class="character-generation-actions"><button type="button" data-action="generate-character" disabled>Generate character</button><button type="button" data-action="cancel-character-generation" hidden>Cancel generation</button></div></section>
      <div data-character-manual hidden><p>Start with a name and one story detail. Appearance and mechanics are optional.</p></div></div>`;
    const aiSection = required<HTMLElement>(canvas, "[data-character-ai-prompt]");
    const manual = required<HTMLElement>(canvas, "[data-character-manual]");
    const compact = required<HTMLTextAreaElement>(canvas, '[data-character-prompt="compact"]');
    const generate = required<HTMLButtonElement>(canvas, '[data-action="generate-character"]');
    compact.value = prompt;
    expandedPrompt.value = prompt;
    canvas.querySelectorAll<HTMLInputElement>('[name="characterMethod"]').forEach((radio) => {
      radio.checked = state.method === radio.value;
      function onMethodChange(): void {
        if (disposed || !radio.checked) return;
        const wasGenerating = generationController !== null;
        stopGeneration();
        if (wasGenerating) {
          const status = canvas.querySelector<HTMLElement>("[data-character-generation-status]");
          if (status) status.textContent = "Character generation cancelled because the creation method changed.";
          restoreGenerationActions();
        }
        state = { ...state, method: radio.value as CharacterMethod };
        markDirty();
        aiSection.hidden = state.method !== "ai";
        manual.hidden = state.method !== "manual";
        generate.disabled = !prompt.trim();
        if (!canvas.querySelector(".character-progress-ledger")) canvas.append(actions());
      }
      radio.addEventListener("change", onMethodChange);
    });
    aiSection.hidden = state.method !== "ai";
    manual.hidden = state.method !== "manual";
    generate.disabled = !prompt.trim();
    if (state.method !== null) canvas.append(actions());
  }

  function mountRefine(stage: HTMLElement, section: RefineSection): void {
    const host = document.createElement("div"); host.dataset.refinePanel = "";
    stage.querySelector("header")!.append(host);
    refinePanel = mountSectionRefine(host, {
      section, current: () => state.candidate,
      available: !durableSession && !generationController,
      unavailableText: "Finish or cancel the current AI proposal to refine a section.",
      generate: async (current, instruction, signal) => {
        const progressKey = `${activeSession.key}:refine:${Date.now()}`.slice(0, 512);
        return (await generatePreview(sectionRefineRequest(sanitizeCharacterGenerationContent(activeSession.worldContext), current, section, instruction, progressKey), signal)).character;
      },
      onApply: next => {
        if (disposed) return;
        state = { ...state, candidate: next }; candidateEdited = true; candidateDirty = true; markDirty(); render();
      }
    });
  }

  function renderIdentity(): void {
    const stage = document.createElement("div"); stage.className = "character-stage";
    stage.innerHTML = "<header><h2>Identity</h2><p>Name the character and record the identity readers will recognize.</p></header>";
    mountRefine(stage, "identity");
    const form = document.createElement("div"); form.className = "character-fields";
    const id = textControl(document, "candidate.id", "Character ID", state.candidate.id);
    required<HTMLInputElement>(id, "input").readOnly = true;
    const technical = document.createElement("details");
    const summary = document.createElement("summary"); summary.textContent = "Technical details";
    technical.append(summary, id);
    form.append(textControl(document, "candidate.name", "Name", state.candidate.name, false, "name"),
      textControl(document, "candidate.profile.identity.pronouns", "Pronouns", state.candidate.profile?.identity.pronouns ?? "", false, "identity.pronouns"),
      textControl(document, "candidate.profile.identity.aliases", "Aliases (one per line)", state.candidate.profile?.identity.aliases.join("\n") ?? "", true, "identity.aliases"));
    const placement = document.createElement("fieldset"); placement.className = "character-placement"; placement.dataset.characterPlacement = "";
    placement.innerHTML = `<legend>Lists</legend>
      <label><input type="checkbox" data-character-can-start-as> Can start as</label>
      <fieldset class="character-story-placement"><legend>In the story</legend>
        <label><input type="radio" name="character-story" value="starts" data-character-story> Starts in the story</label>
        <label><input type="radio" name="character-story" value="available" data-character-story> Available to the story</label>
        <label><input type="radio" name="character-story" value="none" data-character-story> Not in the story</label>
      </fieldset>
      <label data-character-always-label><input type="checkbox" data-character-always-context> Always include in narrator context</label>
      <div class="field-note" data-character-placement-notes role="status" aria-live="polite"></div>`;
    const canStartAs = required<HTMLInputElement>(placement, "[data-character-can-start-as]");
    const storyRadios = [...placement.querySelectorAll<HTMLInputElement>("[data-character-story]")];
    const alwaysLabel = required<HTMLElement>(placement, "[data-character-always-label]");
    const context = required<HTMLInputElement>(placement, "[data-character-always-context]");
    const placementNotesHost = required<HTMLElement>(placement, "[data-character-placement-notes]");
    placementBaseline ??= rosterPlacement(state.candidate);
    const initialPlacement = rosterPlacement(state.candidate);
    canStartAs.checked = initialPlacement.canStartAs;
    for (const radio of storyRadios) radio.checked = radio.value === initialPlacement.story;
    context.checked = state.candidate.alwaysInContext;
    const readPlacement = (): RosterPlacement => ({ canStartAs: canStartAs.checked, story: (storyRadios.find((radio) => radio.checked)?.value ?? "none") as RosterPlacement["story"] });
    // A character in no list is never offered: the last list it is in cannot be left.
    function syncPlacement(): void {
      const current = readPlacement();
      canStartAs.disabled = current.story === "none";
      storyRadios.find((radio) => radio.value === "none")!.disabled = !current.canStartAs;
      alwaysLabel.hidden = current.story === "none";
      placementNotesHost.replaceChildren(...placementNotes(placementBaseline!, current).map((text) => { const line = document.createElement("p"); line.textContent = text; return line; }));
    }
    syncPlacement();
    context.addEventListener("change", () => fieldChanged(["alwaysInContext"], context.checked));
    form.append(placement);
    pointOfViewStored ??= { value: state.candidate.pointOfViewEligible };
    const pointOfViewLabel = document.createElement("label"); pointOfViewLabel.dataset.characterPointOfView = "";
    const pointOfView = document.createElement("input"); pointOfView.type = "checkbox"; pointOfView.dataset.characterPointOfViewEligible = "";
    pointOfViewLabel.append(pointOfView, " Available as point of view");
    // The draft field holds the written value, so the author's choice survives re-renders and Undo; a move never changes it.
    const pointOfViewChoice = () => pointOfViewChoiceOf(pointOfViewStored!.value, state.candidate.pointOfViewEligible);
    pointOfView.checked = shownPointOfView(pointOfViewStored.value, state.candidate.campaignUse, pointOfViewChoice());
    pointOfView.addEventListener("change", () => {
      const write = pointOfViewToWrite(pointOfViewStored!.value, pointOfViewChoiceFromBox(pointOfViewStored!.value, pointOfView.checked, state.candidate.campaignUse));
      fieldChanged(["pointOfViewEligible"], write === "omit" ? undefined : write);
    });
    form.append(pointOfViewLabel);
    stage.append(form, technical); canvas.replaceChildren(stage, actions()); bindCandidateInputs();
    placement.addEventListener("change", (event) => {
      if (event.target === context) return;
      const fields = applyRosterPlacement(state.candidate, readPlacement());
      stopGeneration();
      restoreGenerationActions();
      if (fields.campaignUse === "supporting" && durableSession) {
        durableSession.dispose();
        durableSession = null;
        if (pageView.location?.href) {
          const url = new URL(pageView.location.href);
          url.searchParams.delete("authoringJob");
          pageView.history.replaceState(null, "", `${url.pathname}${url.search}`);
        }
        durableStatus("Saved proposals remain available. Supporting generation uses a local preview.");
      }
      fieldChanged(["campaignUse"], fields.campaignUse);
      fieldChanged(["startingCastDefault"], fields.startingCastDefault);
      pointOfView.checked = shownPointOfView(pointOfViewStored!.value, fields.campaignUse, pointOfViewChoice());
      syncPlacement();
      canvas.querySelector(".character-progress-ledger")?.replaceWith(actions());
      updateStageIndex();
    });
    const aliases = required<HTMLTextAreaElement>(canvas, '[name="candidate.profile.identity.aliases"]');
    function onAliasesInput(): void {
      fieldChanged(["profile", "identity", "aliases"], aliases.value.split("\n").map((v) => v.trim()).filter(Boolean));
    }
    aliases.addEventListener("input", onAliasesInput);
  }

  function mountOrganize(host: HTMLElement): void {
    if (activeSession.origin === "world-creation") { host.textContent = "Organize is available after the world is saved."; return; }
    const worldId = decodeURIComponent(new URL(activeSession.parentRoute, "https://local.invalid").pathname.split("/").at(-1)!);
    const organize = dependencies.organizeCharacter ?? createNexusApiClient({ basePath: "/api/v1", session: createNoopSessionPort() }).worlds.organizeCharacter;
    const current = state.candidate;
    organizePanel = renderOrganizePanel(host, { current, organize: (signal) => organize(worldId, { expectedRevision: activeSession.expectedWorldRevision!, character: current }, signal), onApply: (next) => {
      if (disposed) return;
      state = { ...state, candidate: next }; candidateEdited = true; candidateDirty = true; durableSession?.edit(next); markDirty(); render();
    } });
  }

  function renderStory(): void {
    const stage = document.createElement("div"); stage.className = "character-stage";
    stage.innerHTML = "<header><h2>Story</h2><p>Add at least one story detail. You can leave the rest blank.</p></header>";
    mountRefine(stage, "story");
    const form = document.createElement("div"); form.className = "character-fields";
    const optional = document.createElement("details");
    const summary = document.createElement("summary"); summary.textContent = "More story details (optional)";
    optional.append(summary);
    for (const [index, [name, label]] of STORY_FIELDS.entries()) {
      const field = textControl(document, `candidate.profile.story.${name}`, label, state.candidate.profile?.story[name] ?? "", true, `story.${name}`);
      (index < 3 ? form : optional).append(field);
    }
    optional.append(textControl(document, "candidate.profile.unclassifiedNotes", "Additional notes", state.candidate.profile?.unclassifiedNotes ?? "", true, "unclassifiedNotes"));
    form.append(optional);
    if (state.candidate.characterText.trim()) {
      const source = document.createElement("details"); source.dataset.characterSource = "";
      const label = document.createElement("summary"); label.textContent = "Retained guidance (source only)";
      const guidance = document.createElement("p"); guidance.textContent = "This text is preserved as source material. Add any facts you want to use to the structured story fields above; it is not promoted automatically.";
      const text = document.createElement("p"); text.textContent = state.candidate.characterText;
      source.append(label, guidance, text); form.append(source);
    }
    // Organize works on the whole profile (notes, retained guidance and world lore), so Story always offers it.
    const organizeHost = document.createElement("div"); organizeHost.dataset.organizePanel = "";
    form.append(organizeHost); mountOrganize(organizeHost);
    stage.append(form); canvas.replaceChildren(stage, actions()); bindCandidateInputs();
  }

  function renderAppearance(): void {
    const stage = document.createElement("div"); stage.className = "character-stage";
    stage.innerHTML = "<header><h2>Appearance</h2><p>Record concrete visual facts without requiring a portrait.</p></header>";
    const form = document.createElement("div"); form.className = "character-fields";
    mountRefine(stage, "appearance");
    for (const [name, label] of APPEARANCE_FIELDS) form.append(textControl(document, `candidate.profile.appearance.${name}`, label, state.candidate.profile?.appearance[name] ?? "", true, `appearance.${name}`));
    form.append(textControl(document, "candidate.profile.appearance.distinguishingFeatures", "Distinguishing features (one per line)", state.candidate.profile?.appearance.distinguishingFeatures.join("\n") ?? "", true, "appearance.distinguishingFeatures"));
    stage.append(form); canvas.replaceChildren(stage, actions()); bindCandidateInputs();
    const features = required<HTMLTextAreaElement>(canvas, '[name="candidate.profile.appearance.distinguishingFeatures"]');
    function onFeaturesInput(): void {
      fieldChanged(["profile", "appearance", "distinguishingFeatures"], features.value.split("\n").map((v) => v.trim()).filter(Boolean));
    }
    features.addEventListener("input", onFeaturesInput);
  }

  function renderMechanics(): void {
    const stage = document.createElement("div"); stage.className = "character-stage";
    stage.innerHTML = `<header><h2>Mechanics</h2><p>Statistics and trackers are optional. You can review your character without adding them.</p></header><div class="character-mechanics"><section><h3>Statistics</h3><small class="character-field-error" id="character-rpgStats-error" data-field-error="candidate.rpgStats"></small><div data-mechanics-table="rpgStats"></div></section><section><h3>Trackers</h3><small class="character-field-error" id="character-defaultTriggers-error" data-field-error="candidate.defaultTriggers"></small><div data-mechanics-table="defaultTriggers"></div></section></div>`;
    canvas.replaceChildren(stage, actions());
    for (const [collection, kind] of [["rpgStats", "stat"], ["defaultTriggers", "trigger"]] as const) {
      const host = required<HTMLElement>(stage, `[data-mechanics-table="${collection}"]`);
      host.setAttribute("aria-describedby", `character-${collection}-error`);
      renderMechanicsTable(host, { kind, items: state.candidate[collection], max: MAX_CHARACTER_MECHANICS_ITEMS, onChange: (items) => fieldChanged([collection], items) });
    }
  }

  function renderReview(): void {
    const review = characterReview(state);
    const provenance = review.provenance === "ai" ? "AI-assisted" : "Manual";
    const plural = (count: number, singular: string) => `${count} ${singular}${count === 1 ? "" : "s"}`;
    const stage = document.createElement("div");
    stage.className = "character-stage character-review";
    stage.dataset.characterReview = "";
    stage.innerHTML = "<header><h2>Review character</h2><p>Confirm the facts that will return to the world draft.</p></header>";
    const facts = document.createElement("dl");
    const values = [
      ["Name", state.candidate.name || "Not provided"],
      ["Method", provenance],
      ["Target world draft", activeSession.worldContext.world.title || "Untitled world"],
      ["Aliases", String(review.counts.aliases)],
      ["Story fields", String(review.counts.completedStoryFields)],
      ["Appearance facts", String(review.counts.completedAppearanceFields)],
      ["Mechanics", `${plural(review.counts.stats, "stat")} · ${plural(review.counts.triggers, "tracker")}`],
      ["Warnings", String(review.warningCount)]
    ];
    for (const [label, value] of values) {
      const row = document.createElement("div");
      const term = document.createElement("dt"); term.textContent = label;
      const description = document.createElement("dd"); description.textContent = value;
      row.append(term, description); facts.append(row);
    }
    const readiness = document.createElement("ul");
    readiness.dataset.characterReviewReadiness = "";
    for (const item of review.readiness) {
      const row = document.createElement("li");
      row.textContent = `${STAGE_LABELS[item.stage]}: ${item.ready ? "ready" : `needs attention · ${item.issueCount} issue${item.issueCount === 1 ? "" : "s"}`}`;
      readiness.append(row);
    }
    const unsaved = document.createElement("p");
    unsaved.textContent = "This character remains unsaved world-draft content until the parent world action is completed.";
    const errors = validateCharacterStage(state, "review").issues.filter(({ severity }) => severity === "error");
    let errorSummary: HTMLElement | null = null;
    if (errors.length > 0) {
      errorSummary = document.createElement("nav");
      errorSummary.dataset.characterReviewErrors = "";
      errorSummary.setAttribute("aria-label", "Character errors");
      const list = document.createElement("ul");
      for (const issue of errors) {
        const item = document.createElement("li");
        const link = document.createElement("a");
        link.href = `#character-${issue.path.replaceAll(".", "-")}-error`;
        link.dataset.characterReviewErrorStage = issue.stage;
        link.dataset.characterReviewErrorPath = issue.path;
        link.textContent = issue.message;
        item.append(link); list.append(item);
      }
      errorSummary.append(list);
    }
    const returnLink = document.createElement("a");
    returnLink.href = activeSession.parentRoute;
    returnLink.textContent = "Return without using this character";
    const status = document.createElement("p");
    status.dataset.characterAcceptanceStatus = "";
    status.setAttribute("aria-live", "polite");
    const technical = document.createElement("details");
    const technicalLabel = document.createElement("summary"); technicalLabel.textContent = "Technical details";
    const identifier = document.createElement("p"); identifier.textContent = `Character ID: ${state.candidate.id}`;
    technical.append(technicalLabel, identifier, facts, readiness);
    const destination = document.createElement("p"); destination.className = "character-review-destination";
    destination.textContent = `${provenance} draft for ${activeSession.worldContext.world.title || "Untitled world"}. Review the details below, then add it to your world draft.`;
    stage.append(destination);
    function reviewSection(title: string, destination: CharacterStage, rows: Array<readonly [string, unknown]>): void {
      const section = document.createElement("section");
      section.className = "character-review-section";
      const heading = document.createElement("h3"); heading.textContent = title;
      const edit = document.createElement("button"); edit.type = "button"; edit.dataset.characterEditStage = destination; edit.textContent = `Edit ${title.toLowerCase()}`;
      const header = document.createElement("header"); header.append(heading, edit); section.append(header);
      const fields = document.createElement("dl");
      for (const [label, raw] of rows) {
        const value = Array.isArray(raw) ? raw.join(", ") : typeof raw === "string" || typeof raw === "number" ? String(raw) : "";
        if (!value.trim()) continue;
        const term = document.createElement("dt"); term.textContent = label;
        const description = document.createElement("dd"); description.textContent = value; description.style.whiteSpace = "pre-wrap";
        const row = document.createElement("div"); row.append(term, description); fields.append(row);
      }
      if (!fields.childElementCount) { const empty = document.createElement("p"); empty.textContent = "No details added."; section.append(empty); }
      section.append(fields); stage.append(section);
    }
    reviewSection("Identity", "identity", [["Name", state.candidate.name], ["Pronouns", state.candidate.profile?.identity.pronouns], ["Aliases", state.candidate.profile?.identity.aliases]]);
    reviewSection("Story", "story", [...STORY_FIELDS.map(([name, label]) => [label, state.candidate.profile?.story[name]] as const), ["Additional notes", state.candidate.profile?.unclassifiedNotes]]);
    reviewSection("Appearance", "appearance", [...APPEARANCE_FIELDS.map(([name, label]) => [label, state.candidate.profile?.appearance[name]] as const), ["Distinguishing features", state.candidate.profile?.appearance.distinguishingFeatures]]);
    if (state.candidate.campaignUse !== "supporting") reviewSection("Mechanics", "mechanics", [
      ...state.candidate.rpgStats.map(item => { const fields = structuredFieldsFor("stat", item); return [`Statistic: ${fields.name || "Unnamed"}`, [fields.value, fields.note].filter(value => value !== undefined && value !== "").join(" · ") || "No value or note added."] as const; }),
      ...state.candidate.defaultTriggers.map(item => { const fields = structuredFieldsFor("trigger", item); return [`Tracker: ${fields.name || "Unnamed"}`, [fields.condition, fields.effect].filter(Boolean).join(" → ") || "No condition or effect added."] as const; })
    ]);
    if (state.candidate.characterText.trim()) {
      const source = document.createElement("details"); const label = document.createElement("summary"); label.textContent = "Retained guidance (source only)";
      const text = document.createElement("p"); text.textContent = state.candidate.characterText; source.append(label, text); stage.append(source);
    }
    stage.append(technical, unsaved);
    if (errorSummary) stage.append(errorSummary);
    if (review.warnings.length) {
      const warningList = document.createElement("ul");
      warningList.dataset.characterReviewWarnings = "";
      for (const warning of review.warnings) {
        const item = document.createElement("li");
        item.textContent = warning.message;
        warningList.append(item);
      }
      stage.append(warningList);
    }
    stage.append(returnLink, status);
    canvas.replaceChildren(stage, actions(true));
  }

  function render(): void {
    refinePanel?.dispose(); refinePanel = null;
    organizePanel?.dispose(); organizePanel = null;
    canvas.dataset.characterCanvas = state.stage;
    if (state.stage === "method") renderMethod();
    if (state.stage === "identity") renderIdentity();
    if (state.stage === "story") renderStory();
    if (state.stage === "appearance") renderAppearance();
    if (state.stage === "mechanics") renderMechanics();
    if (state.stage === "review") renderReview();
    updateStageIndex();
  }

  function showValidation(): boolean {
    const issues = validateCharacterStage(state).issues.filter((issue) => issue.severity === "error");
    canvas.querySelectorAll<HTMLElement>("[aria-invalid]").forEach((element) => element.removeAttribute("aria-invalid"));
    canvas.querySelectorAll<HTMLElement>("[data-field-error]").forEach((element) => { element.textContent = ""; });
    function issueControl(path: string): HTMLElement | null {
      if (path === "method") return canvas.querySelector<HTMLElement>('[name="characterMethod"]');
      const mechanic = path.match(/^candidate\.(rpgStats|defaultTriggers)$/)?.[1];
      if (mechanic) return canvas.querySelector<HTMLElement>(`[data-mechanics-table="${mechanic}"] input, [data-mechanics-table="${mechanic}"] button`);
      return canvas.querySelector<HTMLElement>(`[name="${path}"]`) ??
        canvas.querySelector<HTMLElement>("input[name], textarea[name], button[data-action]");
    }
    for (const issue of issues) {
      const control = issueControl(issue.path);
      control?.closest("details")?.setAttribute("open", "");
      control?.setAttribute("aria-invalid", "true");
      const error = canvas.querySelector<HTMLElement>(`[data-field-error="${issue.path}"]`);
      if (error) error.textContent = issue.message;
    }
    if (issues.length > 0) {
      const control = issueControl(issues[0]!.path);
      control?.focus();
      (control?.closest(".character-field") ?? control)?.scrollIntoView?.({ block: "center" });
    }
    return issues.length === 0;
  }

  async function clipboard(action: "copy" | "paste", trigger: HTMLElement): Promise<void> {
    const active = dialog.hasAttribute("open") ? expandedPrompt : required<HTMLTextAreaElement>(canvas, '[data-character-prompt="compact"]');
    const start = active.selectionStart; const end = active.selectionEnd;
    const status = dialog.hasAttribute("open") ? required<HTMLElement>(dialog, "[data-character-dialog-clipboard-status]") : required<HTMLElement>(canvas, "[data-character-clipboard-status]");
    try {
      if (action === "copy") { await writeClipboard(active.value); status.textContent = "Character concept copied."; }
      else {
        prompt = await readClipboard();
        active.value = prompt;
        expandedPrompt.value = prompt;
        const compact = canvas.querySelector<HTMLTextAreaElement>('[data-character-prompt="compact"]');
        if (compact) compact.value = prompt;
        status.textContent = "Character concept pasted.";
        const generate = canvas.querySelector<HTMLButtonElement>('[data-action="generate-character"]');
        if (generate) generate.disabled = generationController !== null || !prompt.trim();
        markDirty();
      }
    } catch { status.textContent = action === "copy" ? "Copy unavailable. Select the text and copy it manually." : "Paste unavailable. Paste into the field manually."; }
    if (!disposed) { active.focus(); if (action === "copy") active.setSelectionRange(start, end); }
    void trigger;
  }

  function isolateFallbackDialog(): void {
    let branch: HTMLElement = dialog;
    while (branch.parentElement) {
      const parent = branch.parentElement;
      for (const sibling of parent.children) {
        if (sibling === branch || !(sibling instanceof pageView.HTMLElement)) continue;
        fallbackInertStates.push({ element: sibling, value: sibling.getAttribute("inert") });
        sibling.setAttribute("inert", "");
      }
      if (parent === document.body) break;
      branch = parent;
    }
  }

  function restoreFallbackBackground(): void {
    for (const { element, value } of fallbackInertStates) {
      if (value === null) element.removeAttribute("inert");
      else element.setAttribute("inert", value);
    }
    fallbackInertStates = [];
  }

  function openDialog(): void {
    if (disposed || dialogOpen) return;
    expandedPrompt.value = prompt;
    dialogOpen = true;
    if (typeof dialog.showModal === "function") {
      dialog.showModal();
    } else {
      fallbackModal = true;
      dialog.setAttribute("open", "");
      isolateFallbackDialog();
    }
    expandedPrompt.focus();
  }

  function closeDialog(restoreFocus = true): void {
    if (!dialogOpen) return;
    dialogOpen = false;
    if (typeof dialog.close === "function" && dialog.hasAttribute("open")) dialog.close();
    else dialog.removeAttribute("open");
    restoreFallbackBackground();
    fallbackModal = false;
    if (restoreFocus && !disposed) canvas.querySelector<HTMLButtonElement>(expandButtonSelector)?.focus();
  }

  function restoreGenerationActions(): void {
    const generate = canvas.querySelector<HTMLButtonElement>('[data-action="generate-character"]');
    const cancel = canvas.querySelector<HTMLButtonElement>('[data-action="cancel-character-generation"]');
    if (generate) generate.disabled = !prompt.trim();
    if (cancel) cancel.hidden = true;
  }

  function settleGenerationWithoutPreview(sequence: number): void {
    if (disposed || sequence !== generationSequence) return;
    generationSequence += 1;
    generationController?.abort();
    generationController = null;
    if (pollTimer !== null) clearTimeout(pollTimer);
    pollTimer = null;
    if (completionTimer !== null) clearTimeout(completionTimer);
    completionTimer = null;
    const status = canvas.querySelector<HTMLElement>("[data-character-generation-status]");
    if (status) status.textContent = "Character generation completed, but its preview did not arrive. Generate again to retry.";
    restoreGenerationActions();
  }

  function failGeneration(sequence: number): void {
    if (disposed || sequence !== generationSequence) return;
    generationSequence += 1;
    generationController?.abort();
    generationController = null;
    if (pollTimer !== null) clearTimeout(pollTimer);
    pollTimer = null;
    if (completionTimer !== null) clearTimeout(completionTimer);
    completionTimer = null;
    const status = canvas.querySelector<HTMLElement>("[data-character-generation-status]");
    if (status) status.textContent = "Character generation failed. Review the prompt and retry.";
    restoreGenerationActions();
  }

  function renderGenerationProgress(progress: Awaited<ReturnType<typeof loadProgress>>): void {
    const status = canvas.querySelector<HTMLElement>("[data-character-generation-status]");
    if (!status) return;
    status.setAttribute("role", "status");
    status.replaceChildren();
    const meter = document.createElement("progress");
    meter.dataset.characterGenerationProgress = "";
    meter.max = 100;
    meter.value = progress.status === "completed"
      ? 100
      : Math.max(0, Math.min(100, progress.progressPercent));
    meter.setAttribute("aria-label", "Character generation progress");
    const message = document.createElement("p");
    message.textContent = progress.status === "completed"
      ? `Finalizing generated character · ${Math.round(meter.value)}%`
      : `${progress.message} · ${Math.round(meter.value)}%`;
    status.append(meter, message);
  }

  function poll(progressKey: string, sequence: number, signal: AbortSignal): void {
    if (disposed || sequence !== generationSequence || signal.aborted) return;
    void loadProgress(progressKey, signal).then((progress) => {
      if (disposed || sequence !== generationSequence || signal.aborted) return;
      if (progress.status === "failed") { failGeneration(sequence); return; }
      renderGenerationProgress(progress);
      if (progress.status === "completed") {
        if (pollTimer !== null) clearTimeout(pollTimer);
        pollTimer = null;
        completionTimer = setTimeout(() => settleGenerationWithoutPreview(sequence), completionTimeout);
        return;
      }
      if (progress.status === "processing" || progress.status === "unknown") pollTimer = setTimeout(() => poll(progressKey, sequence, signal), pollInterval);
    }).catch(function onProgressError(error: unknown) {
      if (disposed || sequence !== generationSequence || signal.aborted) return;
      if (!(error instanceof Error && error.name === "AbortError")) {
        const status = canvas.querySelector<HTMLElement>("[data-character-generation-status]");
        if (status) status.textContent = "Progress is temporarily unavailable.";
      }
    });
  }

  function startGeneration(): void {
    const compact = required<HTMLTextAreaElement>(canvas, '[data-character-prompt="compact"]');
    prompt = compact.value;
    if (!prompt.trim() || generationController !== null) return;
    stopGeneration();
    const sequence = generationSequence;
    const controller = new AbortController(); generationController = controller;
    const progressKey = `${activeSession.key}:${sequence}:${Date.now()}`.slice(0, 512);
    const generate = required<HTMLButtonElement>(canvas, '[data-action="generate-character"]');
    const cancel = required<HTMLButtonElement>(canvas, '[data-action="cancel-character-generation"]');
    generate.disabled = true; cancel.hidden = false;
    const submittedPrompt = prompt;
    void (async () => {
      if (state.candidate.campaignUse !== "supporting" && authoringApi && await durableCapability()) {
        if (disposed || controller.signal.aborted) return null;
        const target = activeSession.origin === "world-creation" ? { kind: "new_world" as const } : { kind: "world_draft" as const, worldId: decodeURIComponent(new URL(activeSession.parentRoute, "https://local.invalid").pathname.split("/").at(-1)!), expectedRevision: activeSession.expectedWorldRevision!, ...(activeSession.mode === "edit" ? { characterId: activeSession.candidate!.id } : {}) };
        if (!pendingSubmission || pendingSubmission.prompt !== submittedPrompt) pendingSubmission = { kind: "character", idempotencyKey: crypto.randomUUID(), target, prompt: submittedPrompt, content: worldContentSchema.parse(activeSession.worldContext), ...(activeSession.mode === "edit" ? { characterId: activeSession.candidate!.id } : {}) };
        const job = await authoringApi.submitAuthoringJob(pendingSubmission, controller.signal);
        if (disposed || controller.signal.aborted) return null;
        pendingSubmission = null; beginDurable(job); return null;
      }
      if (disposed || controller.signal.aborted) return null;
      poll(progressKey, sequence, controller.signal);
      return generatePreview({ content: activeSession.worldContext, prompt: submittedPrompt, campaignUse: state.candidate.campaignUse, ...(activeSession.mode === "edit" ? { characterId: state.candidate.id } : {}), progressKey }, controller.signal);
    })()
      .then((preview) => {
        if (!preview) return;
        const { character } = preview;
        if (disposed || sequence !== generationSequence || controller.signal.aborted) return;
        if (candidateDirty && !confirmReplacement()) return;
        if (completionTimer !== null) clearTimeout(completionTimer);
        completionTimer = null;
        state = applyGeneratedCharacter(state, character);
        candidateDirty = true;
        state = { ...state, stage: "review", furthestStageIndex: STAGES.length - 1 };
        markDirty(); render();
      })
      .catch((error: unknown) => {
        if (disposed || sequence !== generationSequence || (error instanceof Error && error.name === "AbortError")) return;
        const status = canvas.querySelector<HTMLElement>("[data-character-generation-status]");
        if (!status) return;
        status.setAttribute("role", "alert");
        if (error instanceof CharacterWorkspaceApiError && error.kind === "unavailable") {
          status.replaceChildren();
          status.append(authoringFailureText(error.authoringFailure ?? {
            code: "authoring_provider_unavailable", stage: "character", retryable: true, issues: []
          }), " ");
          const setup = document.createElement("a");
          setup.href = "/app/settings?section=providers";
          setup.textContent = "Provider Setup";
          status.append(setup, ", then try again.");
        } else if (error instanceof CharacterWorkspaceApiError && error.authoringFailure) {
          status.textContent = authoringFailureText(error.authoringFailure);
        } else status.textContent = "Character generation failed. Review the prompt and retry.";
        // A delayed progress response must not replace the more useful preview failure.
        stopGeneration();
        restoreGenerationActions();
      })
      .finally(() => {
        if (sequence !== generationSequence) return;
        generationController = null;
        if (pollTimer !== null) clearTimeout(pollTimer);
        pollTimer = null;
        if (completionTimer !== null) clearTimeout(completionTimer);
        completionTimer = null;
        if (canvas.contains(generate)) { generate.disabled = !prompt.trim(); cancel.hidden = true; }
      });
  }

  function onRootInput(event: Event): void {
    if (disposed) return;
    const source = event.target;
    if (!(source instanceof pageView.HTMLTextAreaElement) || !source.matches("[data-character-prompt]")) return;
    prompt = source.value;
    expandedPrompt.value = prompt;
    const compact = canvas.querySelector<HTMLTextAreaElement>('[data-character-prompt="compact"]');
    if (compact && compact !== source) compact.value = prompt;
    const generate = canvas.querySelector<HTMLButtonElement>('[data-action="generate-character"]');
    if (generate) generate.disabled = generationController !== null || !prompt.trim();
    markDirty();
  }

  function onRootClick(event: Event): void {
    if (disposed) return;
    const eventElement = event.target instanceof pageView.Element ? event.target : null;
    if (fallbackModal && eventElement && !dialog.contains(eventElement)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      expandedPrompt.focus();
      return;
    }
    const target = eventElement?.closest<HTMLElement>("button, a");
    if (!target) return;
    const reviewErrorStage = target.dataset.characterReviewErrorStage as CharacterStage | undefined;
    const reviewErrorPath = target.dataset.characterReviewErrorPath;
    if (reviewErrorStage && reviewErrorPath) {
      event.preventDefault();
      state = { ...state, stage: reviewErrorStage };
      render();
      showValidation();
      return;
    }
    const editStage = target.dataset.characterEditStage as CharacterStage | undefined;
    if (editStage) { state = { ...state, stage: editStage }; render(); return; }
    const action = target.dataset.action;
    if (action === "review-character") { state = { ...state, stage: "review", furthestStageIndex: STAGES.length - 1 }; render(); return; }
    if (action === "list-character-jobs") void listCharacterProposals(true);
    if (action === "more-character-jobs") void listCharacterProposals(false);
    if (action === "review-character-job") reviewDurable();
    if (action === "retry-character-job" && target.dataset.stageId) void durableSession?.retry(target.dataset.stageId).catch(() => durableStatus("The retry could not be confirmed. Reload the proposal before trying again."));
    if (action === "cancel-character-job") void durableSession?.cancel().catch(() => durableStatus("Cancellation could not be confirmed. Reload the proposal."));
    if (action === "reload-character-job") void durableSession?.reload().then(() => { if (!disposed && !durableSession?.state().localDirty) reviewDurable(); }).catch(() => durableStatus("Server review could not be loaded."));
    if (action === "compare-character-job" && authoringApi && durableSession) {
      const selectedSession = durableSession;
      void authoringApi.loadAuthoringJob(selectedSession.state().jobId, durableController.signal).then(job => {
        if (disposed || selectedSession !== durableSession) return;
        const comparison = required<HTMLElement>(resumePanel, "[data-character-comparison]");
        comparison.replaceChildren(...renderAuthoringComparison(document, state.candidate, selectedSession.state().saveState === "conflict" ? job.reviewedContent ?? job.result : selectedSession.state().remoteCandidate ?? job.reviewedContent ?? job.result, ["Local character", "Server review"]));
      }).catch(() => durableStatus("Server review could not be loaded for comparison."));
    }
    if (target.dataset.characterStage) {
      const destination = target.dataset.characterStage as CharacterStage;
      if (state.stage === "method" && destination !== "method") stopGeneration();
      state = destination === "review" && state.furthestStageIndex === STAGES.length - 1
        ? { ...state, stage: "review" }
        : setCharacterStage(state, destination);
      render();
      return;
    }
    if (action === "continue-character") { if (!showValidation()) return; const index = STAGES.indexOf(state.stage); if (index < STAGES.length - 1) { if (state.stage === "method") stopGeneration(); state = setCharacterStage(state, state.candidate.campaignUse === "supporting" && state.stage === "appearance" ? "review" : STAGES[index + 1]!); render(); } }
    if (action === "back-character") { const index = STAGES.indexOf(state.stage); if (index > 0) { state = setCharacterStage(state, state.candidate.campaignUse === "supporting" && state.stage === "review" ? "appearance" : STAGES[index - 1]!); render(); } }
    if (action === "generate-character") startGeneration();
    if (action === "cancel-character-generation") { stopGeneration(); render(); }
    if (action === "expand-character-prompt") openDialog();
    if (action === "close-character-prompt") closeDialog();
    if (action === "copy-character-prompt") void clipboard("copy", target);
    if (action === "paste-character-prompt") void clipboard("paste", target);
    if (action === "accept-character" && !completed) {
      const candidate = characterHandoffCandidate(state);
      const status = canvas.querySelector<HTMLElement>("[data-character-acceptance-status]");
      if (!candidate) {
        const firstIssue = validateCharacterStage(state, "review").issues.find(({ severity }) => severity === "error");
        if (firstIssue) {
          state = { ...state, stage: firstIssue.stage };
          render();
          showValidation();
        } else if (status) status.textContent = "This character could not be accepted. Return to the world and try again.";
        return;
      }
      if (durableSession && authoringApi) {
        if (acceptancePending) return;
        if (durableSession.state().saveState === "conflict") { if (status) status.textContent = "Resolve the review conflict before returning to the parent draft."; return; }
        acceptancePending = true;
        const snapshot = durableSession.state();
        durableSession.edit(candidate);
        void durableSession.flush().then(() => {
          if (disposed) return;
          completed = true; clearDirty();
          const parent = new URL(activeSession.parentRoute, "https://local.invalid"); parent.searchParams.set("authoringCharacter", snapshot.jobId);
          navigate(`${parent.pathname}${parent.search}`);
        }).catch(() => { if (status && !disposed) status.textContent = "The reviewed character could not be saved. Reload or compare the proposal before retrying."; }).finally(() => { acceptancePending = false; });
        return;
      }
      if (!sessionStore?.complete(activeSession.key, activeSession.workflowId, { status: "accepted", candidate })) { if (status) status.textContent = "This character could not be accepted. Return to the world and try again."; return; }
      completed = true; clearDirty(); navigate(activeSession.parentRoute);
    }
    if (action === "cancel-character") { refinePanel?.dispose(); refinePanel = null; }
    if (action === "cancel-character" && !completed && (dependencies.recoveredSession || sessionStore?.complete(activeSession.key, activeSession.workflowId, { status: "cancelled" }))) { completed = true; clearDirty(); navigate(activeSession.parentRoute); }
  }

  function onDialogKeydown(event: KeyboardEvent): void {
    if (disposed || !dialogOpen) return;
    if (event.key === "Escape") { event.preventDefault(); closeDialog(); return; }
    if (event.key !== "Tab") return;
    const controls = [...dialog.querySelectorAll<HTMLElement>("button, textarea")].filter((control) => !control.hasAttribute("disabled"));
    const first = controls[0]; const last = controls.at(-1);
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }

  function onDocumentFocusIn(event: Event): void {
    if (disposed || !fallbackModal || dialog.contains(event.target as Node)) return;
    expandedPrompt.focus();
  }

  root.addEventListener("input", onRootInput);
  root.addEventListener("click", onRootClick);
  dialog.addEventListener("keydown", onDialogKeydown);
  document.addEventListener("focusin", onDocumentFocusIn);

  render();
  if (dependencies.recoveredJob) beginDurable(dependencies.recoveredJob);
  else if (authoringApi) void durableCapability().then(async enabled => {
    if (enabled && resumeJobId && !disposed) beginDurable(await authoringApi.loadAuthoringJob(resumeJobId, durableController.signal));
  }).catch(() => { if (!disposed) { resumePanel.hidden = false; durableStatus("AI Assist availability could not be checked. Try generation again to retry."); } });
  return {
    dispose() {
      if (disposed) return;
      closeDialog(false);
      disposed = true;
      refinePanel?.dispose(); refinePanel = null;
      organizePanel?.dispose(); organizePanel = null;
      durableController.abort(); durableSession?.dispose();
      root.removeEventListener("input", onRootInput);
      root.removeEventListener("click", onRootClick);
      dialog.removeEventListener("keydown", onDialogKeydown);
      document.removeEventListener("focusin", onDocumentFocusIn);
      stopGeneration();
      clearDirty();
      shell.dispose();
    }
  };
}

function characterJobMatchesSession(job: AuthoringJobView, session: CharacterWorkspaceSession): boolean {
  if (job.kind !== "character" || !job.request) return false;
  const selectedId = job.request.characterId ?? (job.target.kind === "world_draft" ? job.target.characterId : undefined);
  if (selectedId !== (session.mode === "edit" ? session.candidate?.id : undefined)) return false;
  if (job.target.kind === "new_world") return session.origin === "world-creation" && session.expectedWorldRevision === null && JSON.stringify(job.request.content) === JSON.stringify(session.worldContext);
  const route = new URL(session.parentRoute, "https://local.invalid");
  return session.origin === "world-editor" && route.pathname === `/app/worlds/${encodeURIComponent(job.target.worldId)}` && session.expectedWorldRevision === job.target.expectedRevision;
}

function mountCharacterRecovery(root: HTMLElement, sessionKey: string, resumeJobId: string | null, dependencies: CharacterWorkspacePageDependencies): MountedPage {
  const document = root.ownerDocument;
  const api = dependencies.authoringJobsApi!;
  const controller = new AbortController();
  let disposed = false;
  let child: MountedPage | null = null;
  let selected: AuthoringJobView | null = null;
  const shell = mountAppShell(root, '<main id="main-content" class="authoring-actions" data-page="character-workspace-recovery"><h1>Resume AI Assist</h1><p data-recovery-status role="status">Loading saved character proposals…</p><ol data-recovery-list></ol><button type="button" data-action="more-character-jobs" hidden>Load more character proposals</button><button type="button" data-action="restore-authoring-parent" hidden>Restore parent draft</button><a href="/app/worlds/new">Return to world creation</a></main>', "world-library");
  const status = required<HTMLElement>(root, "[data-recovery-status]");
  const restore = required<HTMLButtonElement>(root, '[data-action="restore-authoring-parent"]');
  async function load(id: string): Promise<void> {
    const job = await api.loadAuthoringJob(id, controller.signal);
    if (disposed) return;
    if (job.kind !== "character" || !job.request || ["expired", "applied", "cancelled", "failed"].includes(job.status)) { status.textContent = "This character proposal is unavailable or expired."; return; }
    selected = job;
    status.textContent = `Saved character proposal for ${job.request.content.world.title}. Restore its parent draft to review the character. No world data will be saved.`;
    restore.hidden = false;
  }
  const more = required<HTMLButtonElement>(root, '[data-action="more-character-jobs"]');
  let nextCursor: string | undefined;
  let listBusy = false;
  const listedIds = new Set<string>();
  async function listProposals(): Promise<void> {
    if (disposed || listBusy) return;
    listBusy = true; more.disabled = true;
    try {
      const cursor = nextCursor;
      const page = await api.listAuthoringJobs(cursor, controller.signal);
      if (disposed) return;
      const list = required<HTMLElement>(root, "[data-recovery-list]");
      for (const job of page.jobs.filter(job => job.kind === "character" && !listedIds.has(job.id))) {
        listedIds.add(job.id);
        const button = document.createElement("button"); button.textContent = authoringJobLabel(job); button.title = job.id;
        button.addEventListener("click", () => { void load(job.id).catch(failed); });
        const item = document.createElement("li"); item.append(button); list.append(item);
      }
      nextCursor = page.nextCursor === cursor ? undefined : page.nextCursor;
      more.hidden = !nextCursor;
      status.textContent = listedIds.size ? "Choose a saved character proposal to restore its parent draft." : nextCursor ? "No character proposals on this page. Load more to continue." : "No saved character proposals were found.";
    } finally { listBusy = false; if (!disposed) more.disabled = false; }
  }
  function loadMore(): void { if (nextCursor) void listProposals().catch(failed); }
  more.addEventListener("click", loadMore);
  async function initialize(): Promise<void> {
    const capabilities = await api.loadAuthoringCapabilities(controller.signal);
    if (disposed) return;
    if (!capabilities.enabled || !capabilities.supportedKinds.includes("character")) { status.textContent = "This character workspace is unavailable or expired. Return to the world and start again."; return; }
    if (resumeJobId) { await load(resumeJobId); return; }
    await listProposals();
  }
  function failed(): void { if (!disposed) status.textContent = "Saved proposals could not be loaded. Refresh to try again."; }
  function restoreParent(): void {
    if (disposed || selected?.kind !== "character" || !selected.request) return;
    const job = selected;
    const request = selected.request;
    const target = job.target;
    const selectedId = request.characterId ?? (target.kind === "world_draft" ? target.characterId : undefined);
    const original = selectedId ? request.content.playableCharacters.find(character => character.id === selectedId) : null;
    if (selectedId && !original) { status.textContent = "The selected character is missing from the saved parent draft."; return; }
    const recoveredSession: CharacterWorkspaceSession = { version: 1, key: sessionKey, workflowId: job.id, origin: target.kind === "new_world" ? "world-creation" : "world-editor", mode: selectedId ? "edit" : "create", parentRoute: target.kind === "new_world" ? "/app/worlds/new" : `/app/worlds/${encodeURIComponent(target.worldId)}?tab=characters`, expectedWorldRevision: target.kind === "new_world" ? null : target.expectedRevision, parentDraft: request.content, worldContext: request.content, rosterSummaries: request.content.playableCharacters.map(({ id, name }) => ({ id, name })), candidate: original ?? null, expiresAt: new Date(job.expiresAt).getTime() };
    shell.dispose();
    child = mountCharacterWorkspacePage(root, sessionKey, { ...dependencies, recoveredSession, recoveredJob: job });
  }
  restore.addEventListener("click", restoreParent);
  void initialize().catch(failed);
  return { dispose() { disposed = true; controller.abort(); more.removeEventListener("click", loadMore); restore.removeEventListener("click", restoreParent); child?.dispose(); shell.dispose(); } };
}
