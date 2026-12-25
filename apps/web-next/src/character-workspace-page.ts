import "./worlds/world-editor.css";
import "./characters/character-workspace.css";
import "./characters/character-mechanics.css";
import { mountSectionRefine } from "./characters/section-refine.js";
import { sectionRefineRequest, type RefineSection } from "../../../packages/client-core/src/characters/section-refine";
import { applyRosterPlacement, placementNotes, pointOfViewAfterMove, pointOfViewToWrite, rosterPlacement, type RosterPlacement } from "@infinite-quest/client-core";
import { mountCharacterProposalList } from "./character-proposal-list";
import { createNexusApiClient, createNoopSessionPort } from "@infinite-quest/client-web";
import { renderOrganizePanel } from "./character-organize-panel";
import { WORLD_EDITOR_FIELDS } from "../../../packages/client-core/src/characters/profile-fields";
import { isImportedWorldCharacter, MAX_CHARACTER_MECHANICS_ITEMS, playableCharacterSchema, worldContentSchema, worldPointOfViewEligible, type PlayableCharacter } from "../../../packages/contracts/src/world-library";
import type { AuthoringJobView, AuthoringSubmit } from "../../../packages/contracts/src/authoring";
import { AuthoringJobsApiError, type AuthoringJobsApi } from "./authoring-jobs-api";
import { createAuthoringJobSession, type AuthoringJobSession } from "./authoring-job-session";
import { renderAuthoringComparison } from "./authoring-comparison";
import { mountAppShell } from "./app-shell-lifecycle";
import {
  generateCharacterPreview as generateCharacterPreviewRequest,
  sanitizeCharacterGenerationContent,
  loadCharacterGenerationProgress as loadCharacterGenerationProgressRequest,
  CharacterWorkspaceApiError
} from "./character-workspace-api";
import { showAuthoringCommands, stillFailed, type AuthoringCommand, type FailedCommand } from "./authoring-commands";
import { authoringFailureText, stoppedJobText, stoppedStages } from "./authoring-errors";
import { keepFocus } from "./characters/keep-focus.js";
import {
  applyGeneratedCharacter,
  changedCharacterStages,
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
import { confirmAction } from "./ui/confirm-dialog.js";
import { createButton, createCheckbox, createField, createRadioGroup, FIELD_SELECTOR, setFieldError, setRadioOption, BUTTON_SELECTOR, type ButtonControl, type ButtonKind, type FieldControl } from "./ui/controls.js";
import { sameJson } from "./same-json";
import type { MountedPage } from "./world-library-page";
import { mountPromptField } from "./worlds/prompt-field.js";
import { showStageState } from "./worlds/stage-index.js";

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
  confirmGeneratedReplacement?: () => boolean | Promise<boolean>;
  navigate?: (path: string) => void;
  generationPollIntervalMs?: number;
  generationCompletionTimeoutMs?: number;
}

const STAGES: readonly CharacterStage[] = ["method", "identity", "story", "appearance", "mechanics", "review"];
const STAGE_LABELS: Record<CharacterStage, string> = {
  method: "Method", identity: "Identity", story: "Story", appearance: "Appearance", mechanics: "Mechanics", review: "Review"
};
const METHOD_LABELS: Record<CharacterMethod, string> = { manual: "Manual", ai: "AI-assisted", import: "Imported" };
const IMPORT_REQUEST = "Create the complete character from its imported data.";
const GENERATION_NOTES: Partial<Record<AuthoringJobView["status"], string>> = {
  queued: "Generating the character. This can take a minute or two.",
  running: "Generating the character. This can take a minute or two.",
  awaiting_review: "The character is ready. Choose Review available results above.",
  recoverable: "The character could not be generated. Retry or cancel the proposal above.",
  failed: "The character could not be generated. Generate again to retry."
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

function required<T extends Element>(root: ParentNode, selector: string): T {
  const result = root.querySelector<T>(selector);
  if (!result) throw new Error(`The Character Workspace is missing ${selector}.`);
  return result;
}

function unavailableMarkup(returnPath: string | null): string {
  return `<main id="main-content" class="character-unavailable" data-page="character-workspace-unavailable">
    <section><h1>Character workspace unavailable</h1><p>This character workspace is unavailable or expired. No world data was changed. Return to the world and start again.</p>
    <a href="${returnPath ?? "/app/worlds"}">Return to world</a></section></main>`;
}

function candidateMethod(session: ReturnType<CharacterWorkspaceSessionStore["load"]>): CharacterMethod | null {
  if (!session?.candidate) return null;
  const source = session.candidate.source;
  if (typeof source !== "object" || source === null || Array.isArray(source)) return "manual";
  const metadata = source as Record<string, unknown>;
  return metadata.generationApplied === true || metadata.method === "ai" ||
    typeof metadata.provider === "string" || typeof metadata.model === "string"
    ? "ai"
    : isImportedWorldCharacter(session.candidate) ? "import" : "manual";
}

function workspaceMarkup(returnPath: string): string {
  return `<main id="main-content" class="editor-main" data-page="character-workspace">
    <header class="character-command-row"><div><a href="${returnPath}" data-character-return>Return to world</a><h1>Character workspace</h1><p>Build one reviewed character for this world draft.</p></div></header>
    <div class="editor-workspace">
      <nav class="editor-section-index" aria-label="Character creation stages"></nav>
      <section class="editor-canvas" data-character-canvas></section>
    </div>
  </main>`;
}

function textControl(document: Document, name: string, label: string, value: string, multiline = false, descriptorPath?: string): FieldControl {
  const descriptor = WORLD_EDITOR_FIELDS.find((field) => field.path === descriptorPath)?.world;
  const field = createField(document, label, { value, ...(multiline ? { rows: 3 } : {}), ...(descriptor ? { hint: descriptor.title, placeholder: descriptor.placeholder } : {}) });
  field.className = "character-field";
  field.setAttribute("name", name);
  return field;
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
  function button(action: string, label: string, kind?: ButtonKind): ButtonControl {
    const result = createButton(document, label, kind ? { kind } : {});
    result.dataset.action = action;
    return result;
  }
  const stageButtons = STAGES.map((stage) => {
    const open = createButton(document, STAGE_LABELS[stage], { kind: "quiet" });
    open.dataset.characterStage = stage;
    return open;
  });
  required<HTMLElement>(root, ".editor-section-index").append(...stageButtons);
  required<HTMLElement>(root, ".character-command-row").append(button("cancel-character", "Cancel"));
  const generatePreview = dependencies.generateCharacterPreview ?? generateCharacterPreviewRequest;
  const loadProgress = dependencies.loadGenerationProgress ?? loadCharacterGenerationProgressRequest;
  const navigate = dependencies.navigate ?? ((path: string) => pageView.location.assign(path));
  const confirmReplacement = dependencies.confirmGeneratedReplacement ?? (() => confirmAction(document, {
    title: "Replace what you entered?", message: "The generated character replaces the fields that are already filled in.", confirm: "Use the generated character"
  }));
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
  const imported = activeSession.candidate !== null && isImportedWorldCharacter(activeSession.candidate);
  const openedMethod = candidateMethod(activeSession);
  let state = createCharacterWorkspaceState({
    roster,
    candidate: activeSession.candidate ?? undefined,
    mode: activeSession.mode,
    method: openedMethod === "import" ? openedMethod : activeSession.method ?? openedMethod ?? "ai",
    ...(activeSession.preset ? { preset: activeSession.preset } : {})
  });
  const opened = state.candidate;
  const keepLabel = activeSession.mode === "edit" ? "Keep changes" : "Add to world draft";
  const forNewWorld = activeSession.origin === "world-creation";
  let prompt = "", generationNote = "", generating = false;
  // A second request while a saved proposal is running would pay for another character.
  const canGenerate = () => !generating && (state.method === "import" || Boolean(prompt.trim()));
  const generationFailed = () => `Character generation failed. ${state.method === "import" ? "Try again." : "Review the prompt and retry."}`;
  const concept = mountPromptField(document, {
    title: "Character concept", help: "Describe this character's role, personality, history, and visual identity.", placeholder: "Describe your character",
    onInput(value) {
      if (disposed) return;
      prompt = value;
      const generate = canvas.querySelector<ButtonControl>('[data-action="generate-character"]');
      if (generate) generate.disabled = generationController !== null || !canGenerate();
      markDirty();
    },
    read: () => readClipboard(), write: (value) => writeClipboard(value)
  });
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
  const authoringApi = dependencies.authoringJobsApi;
  const durableController = new AbortController();

  let durableSession: AuthoringJobSession | null = null;
  // The generated character of the open proposal that this page took over. Until then it shows an older one.
  let takenResult: unknown = null;
  let failedCommand: FailedCommand | null = null;
  let capability: Promise<boolean> | null = null;
  let pendingSubmission: Extract<AuthoringSubmit, { kind: "character" }> | null = null;
  let acceptancePending = false;
  const resumePanel = document.createElement("section");
  resumePanel.dataset.characterAuthoringResume = "";
  resumePanel.className = "authoring-actions";
  resumePanel.hidden = true;
  resumePanel.innerHTML = '<h2>Resume AI Assist</h2><p data-authoring-status role="status"></p><div class="authoring-commands" data-character-job-controls></div><div data-character-comparison></div>';
  required<HTMLElement>(root, ".character-command-row").after(resumePanel);
  if (authoringApi) {
    const proposals = mountCharacterProposalList(document, authoringApi, durableController.signal, {
      closesEditor: id => dependencies.recoveredJob?.id === id,
      removed(id) {
        if (durableSession?.state().jobId !== id) return;
        detachProposal();
        if (dependencies.recoveredJob?.id === id) {
          clearDirty();
          navigate("/app/characters/resume");
        }
      }
    });
    required<HTMLElement>(resumePanel, "[data-authoring-status]").after(proposals.element);
  }

  function detachProposal() {
    durableSession?.dispose();
    durableSession = null;
    takenResult = null;
    failedCommand = null;
    renderGenerationNote();
    required<HTMLElement>(resumePanel, "[data-character-job-controls]").replaceChildren();
    required<HTMLElement>(resumePanel, "[data-character-comparison]").replaceChildren();
    durableStatus("");
    if (pageView.location?.href) {
      const url = new URL(pageView.location.href);
      url.searchParams.delete("authoringJob");
      pageView.history.replaceState(null, "", url.pathname + url.search);
    }
  }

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
    if (disposed) return;
    const status = required<HTMLElement>(resumePanel, "[data-authoring-status]");
    // The same text is not written again: it would be read aloud at every poll.
    if (status.textContent !== message) status.textContent = message;
  }
  /** Runs a command for the open proposal. Every poll writes the status line, so a failure is kept there until the proposal changes. */
  function runDurableCommand(command: Promise<unknown> | undefined, failure: string): void {
    const selected = durableSession;
    void command?.catch(() => {
      if (!selected || selected !== durableSession) return;
      failedCommand = { message: failure, proposal: selected.state() };
      durableStatus(failure);
    });
  }
  // The saved proposal is shown above the method, so the place of the button says how far it is too.
  function renderGenerationNote(): void {
    const status = canvas.querySelector<HTMLElement>("[data-character-generation-status]");
    const job = durableSession?.state();
    const shown = job?.job.status === "awaiting_review" && waitingCharacter() !== "ready";
    const note = !job || job.unavailable || shown ? "" : GENERATION_NOTES[job.job.status] ?? "";
    // The same note is not written again: it would be read aloud at every poll, and could hide a newer failure.
    if (status && (note !== generationNote || !status.textContent)) {
      status.setAttribute("role", "status");
      status.textContent = note;
    }
    generationNote = note;
    const running = Boolean(job && !job.unavailable && ["queued", "running", "cancel_requested"].includes(job.job.status));
    if (running === generating) return;
    generating = running;
    const generate = canvas.querySelector<ButtonControl>('[data-action="generate-character"]');
    if (generate) generate.disabled = generationController !== null || !canGenerate();
  }
  function renderDurable(): void {
    if (disposed || !durableSession) return;
    renderGenerationNote();
    const snapshot = durableSession.state(), reason = stoppedJobText(snapshot.job);
    failedCommand = stillFailed(failedCommand, snapshot);
    durableStatus(failedCommand ? failedCommand.message : snapshot.unavailable ? "This proposal is unavailable or expired. Your local character is preserved." : snapshot.saveState === "conflict" ? "This proposal changed in another tab. Compare or reload server review." : `Proposal ${snapshot.jobId}: ${snapshot.job.status.replaceAll("_", " ")}${snapshot.saveState === "error" ? " · your last changes could not be stored with it" : ""}.${reason ? ` ${reason}` : ""}${snapshot.job.status === "awaiting_review" ? " Its character is not in the world draft yet." : ""}`);
    const commands: AuthoringCommand[] = [];
    function command(action: string, label: string, stageId?: string): void {
      commands.push({ action, label, disabled: snapshot.commandPending, ...(stageId ? { stageId } : {}) });
    }
    const terminal = snapshot.unavailable || ["cancelled", "expired", "failed", "applied"].includes(snapshot.job.status);
    if (!terminal && generatedResult(snapshot.job)) command("review-character-job", "Review available results");
    if (!terminal && (snapshot.pendingGeneratedResult || snapshot.saveState === "conflict")) command("compare-character-job", "Compare local and server review");
    if (!terminal && snapshot.saveState === "conflict") command("reload-character-job", "Reload server review");
    if (!terminal) {
      for (const stage of stoppedStages(snapshot.job)) command("retry-character-job", `Retry ${stage.key}`, stage.id);
      command("cancel-character-job", "Cancel proposal");
    }
    const restoreFocus = keepFocus(resumePanel);
    showAuthoringCommands(required<HTMLElement>(resumePanel, "[data-character-job-controls]"), commands);
    restoreFocus();
    // Nothing the author wrote is lost, so the finished character opens by itself. Otherwise the Review step would
    // go on to show, and the world draft would get, the character from before.
    if (!candidateEdited && !snapshot.pendingGeneratedResult && snapshot.saveState !== "conflict" && waitingCharacter() === "ready") reviewDurable();
    renderWaitingNote();
  }
  function generatedResult(job: AuthoringJobView): unknown { return job.result ?? job.reviewedContent ?? null; }
  /** Whether the open proposal has, or is about to have, a character that this page does not show. */
  function waitingCharacter(): "running" | "ready" | null {
    const proposal = durableSession?.state();
    if (!proposal || proposal.unavailable) return null;
    if (["queued", "running"].includes(proposal.job.status)) return "running";
    const result = generatedResult(proposal.job);
    return proposal.job.status === "awaiting_review" && result && !sameJson(result, takenResult) ? "ready" : null;
  }
  /** Says in the Review step that the details there are not those of the generated character. */
  function renderWaitingNote(): void {
    const note = canvas.querySelector<HTMLElement>("[data-character-waiting]");
    if (!note) return;
    const waiting = waitingCharacter(), said = waiting ?? "";
    if (note.dataset.characterWaiting === said) return;
    note.dataset.characterWaiting = said;
    note.hidden = !waiting;
    required<HTMLElement>(canvas, ".character-review-destination").hidden = Boolean(waiting);
    const text = document.createElement("p");
    text.textContent = waiting === "running"
      ? "The character is still being generated. The details below are the ones from before."
      : "The generated character is ready. The details below are the ones from before, not the generated ones.";
    note.replaceChildren(...(waiting ? [text] : []), ...(waiting === "ready" ? [button("review-character-job", "Show the generated character")] : []));
  }
  function beginDurable(job: AuthoringJobView): void {
    if (disposed || job.kind !== "character") return;
    if (state.candidate.campaignUse === "supporting") {
      durableStatus("Saved proposals remain available. Supporting generation uses a local preview.");
      return;
    }
    if (!characterJobMatchesSession(job, activeSession)) { durableStatus("This proposal belongs to a different parent draft. Open it from saved proposals to restore its parent."); return; }
    durableSession?.dispose();
    failedCommand = null;
    takenResult = null;
    durableSession = createAuthoringJobSession({ job, loadAuthoringJob: authoringApi!.loadAuthoringJob, saveReview: authoringApi!.saveAuthoringReview, retryStage: authoringApi!.retryAuthoringStage, cancel: authoringApi!.cancelAuthoringJob, isHidden: () => document.hidden, onChange: renderDurable });
    if (candidateEdited) { durableSession.edit(state.candidate); durableSession.receive(job); }
    if (!job.request?.completeImport) prompt = job.request?.prompt ?? prompt;
    if (pageView.location?.href) { const url = new URL(pageView.location.href); url.searchParams.set("authoringJob", job.id); pageView.history.replaceState(null, "", `${url.pathname}${url.search}`); }
    resumePanel.hidden = false; durableSession.startPolling(); renderDurable();
    if (refinePanel) render();
  }
  function reviewDurable(): void {
    const snapshot = durableSession?.state();
    if (!snapshot || ["cancelled", "expired", "failed", "applied"].includes(snapshot.job.status)) return;
    const taken = takenResult;
    // Known before the result is taken over, because that reports a change of the proposal at once.
    takenResult = generatedResult(snapshot.job);
    const result = durableSession?.adoptPendingResult();
    const parsed = playableCharacterSchema.safeParse(result);
    if (!parsed.success) { takenResult = taken; return; }
    candidateEdited = false;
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
  /** The parent's unsaved changes go back with the author, so a link to the parent asks only about changes made here. */
  function returnUnchanged(): void { if (!dirty) clearDirty(); }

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
    for (const [index, stage] of STAGES.entries()) {
      const item = stageButtons[index]!;
      item.hidden = stage === "mechanics" && state.candidate.campaignUse === "supporting";
      // No step is shown as completed: a tick reads as "saved", and nothing is saved here.
      showStageState(item, stage === state.stage ? "current" : index > state.furthestStageIndex ? "upcoming" : "revisitable");
    }
    renderSaveState();
  }

  function hasChanges(): boolean { return !sameJson(state.candidate, opened); }

  /** Marks the steps with changes and says in every step how the changes are saved. The controls stay, and so does the focus. */
  function renderSaveState(): void {
    const changed = changedCharacterStages(opened, state.candidate);
    for (const [index, stage] of STAGES.entries()) {
      const item = stageButtons[index]!, mark = item.querySelector("[data-stage-unsaved]");
      if (!changed.includes(stage)) { mark?.remove(); continue; }
      if (mark) continue;
      const added = document.createElement("span");
      added.className = "character-stage-unsaved";
      added.dataset.stageUnsaved = "";
      added.setAttribute("slot", "end");
      added.textContent = "Not saved";
      item.append(added);
    }
    const unsaved = hasChanges(), line = canvas.querySelector<HTMLElement>("[data-character-save-state]"), text = unsaved ? unsavedText() : "No changes yet";
    // The same text is not written again: it would be read aloud at every key.
    if (line && line.textContent !== text) { line.textContent = text; line.classList.toggle("character-unsaved-text", unsaved); }
    const keep = canvas.querySelector<HTMLElement>('.stage-actions [data-action="accept-character"]');
    if (keep) keep.hidden = !unsaved && state.stage !== "review";
  }

  function unsavedText(): string {
    return `Not saved yet. ${activeSession.mode === "edit" ? "Keep changes" : "Add it to the world draft"}, then ${forNewWorld ? "create the world" : "save the world draft"}.`;
  }

  function fieldChanged(path: string[], value: unknown): void {
    if (disposed) return;
    state = editCharacterCandidate(state, path, value);
    if (organizePanel) { organizePanel.dispose(); organizePanel = null; const host = canvas.querySelector<HTMLElement>("[data-organize-panel]"); if (host) mountOrganize(host); }
    candidateEdited = true;
    durableSession?.edit(state.candidate);
    candidateDirty = true;
    markDirty();
    renderSaveState();
  }

  function bindCandidateInputs(): void {
    for (const control of canvas.querySelectorAll<FieldControl>(FIELD_SELECTOR)) {
      const [root, ...path] = (control.getAttribute("name") ?? "").split(".");
      if (root === "candidate") control.addEventListener("input", () => { if (!disposed) fieldChanged(path, control.value); });
    }
  }

  function actions(final = false): HTMLElement {
    const ledger = document.createElement("div");
    ledger.className = "stage-actions";
    const progress = document.createElement("p");
    const visibleStages = state.candidate.campaignUse === "supporting" ? STAGES.filter((stage) => stage !== "mechanics") : STAGES;
    progress.textContent = `${visibleStages.indexOf(state.stage) + 1} of ${visibleStages.length} · ${STAGE_LABELS[state.stage]}`;
    const saveState = document.createElement("p");
    saveState.dataset.characterSaveState = "";
    saveState.setAttribute("role", "status");
    const refusal = document.createElement("p");
    refusal.className = "character-field-error";
    refusal.dataset.characterAcceptanceStatus = "";
    refusal.setAttribute("aria-live", "polite");
    const where = document.createElement("div");
    where.className = "character-stage-place";
    where.append(progress, saveState, refusal);
    ledger.append(where);
    const keep = button("accept-character", keepLabel, final ? "primary" : "secondary");
    if (!final && state.stage !== "method" && state.stage !== "identity") {
      ledger.append(button("review-character", state.stage === "mechanics" && !state.candidate.rpgStats.length && !state.candidate.defaultTriggers.length ? "Skip mechanics and review" : "Review character"));
    }
    if (state.stage !== "method") ledger.append(button("back-character", "Back"));
    ledger.append(keep, ...(final ? [] : [button("continue-character", "Continue", "primary")]));
    return ledger;
  }

  function renderMethod(): void {
    const [title, introduction] = imported
      ? ["Complete this imported character", "Generate every section from the imported data, describe your own changes, or open any section to edit it yourself."]
      : activeSession.mode === "edit"
        ? ["Choose how to edit this character", "Describe changes and generate a replacement draft for review, or open any section to edit it yourself."]
        : ["Start with a character idea", "Describe your character and generate an editable draft, or choose Manual to write it yourself."];
    canvas.innerHTML = `<div class="character-stage character-method-stage"><header><h2>${title}</h2><p>${introduction}</p></header>
      <div data-method-choice></div>
      <section class="character-prompt-authoring" data-character-ai-prompt hidden><p data-character-import hidden>The imported text, statistics, and trackers are sent with this world's details. Imported facts, statistics, and trackers are kept, and the empty identity, story, and appearance fields are filled in. You review the result before it changes the world draft.</p><div data-character-generation-status role="status" aria-live="polite"></div><div class="character-generation-actions"></div></section>
      <div data-character-manual hidden><p>${activeSession.mode === "edit" ? "Open the section that you want to change. Changed sections are marked until you keep them." : "Start with a name and one story detail. Appearance and mechanics are optional."}</p></div></div>`;
    const aiSection = required<HTMLElement>(canvas, "[data-character-ai-prompt]");
    const manual = required<HTMLElement>(canvas, "[data-character-manual]");
    const importNote = required<HTMLElement>(canvas, "[data-character-import]");
    const generate = button("generate-character", "Generate character", "primary"), cancel = button("cancel-character-generation", "Cancel generation");
    cancel.hidden = true;
    concept.value = prompt;
    aiSection.prepend(concept.element);
    required<HTMLElement>(aiSection, ".character-generation-actions").append(generate, cancel);
    function showMethod(): void {
      const fromImport = state.method === "import";
      aiSection.hidden = state.method !== "ai" && !fromImport;
      importNote.hidden = !fromImport;
      concept.close();
      concept.element.hidden = fromImport;
      manual.hidden = state.method !== "manual";
      generate.textContent = fromImport ? "Generate complete character" : "Generate character";
      generate.disabled = !canGenerate();
    }
    const method = createRadioGroup(document, "Character method", (imported ? ["import", "manual", "ai"] as const : ["manual", "ai"] as const)
      .map(value => ({ value, label: value === "import" ? "Use imported data" : METHOD_LABELS[value] })), state.method ?? "");
    method.setAttribute("name", "characterMethod");
    method.addEventListener("change", () => {
      const chosen = method.value;
      if (disposed || (chosen !== "manual" && chosen !== "ai" && !(imported && chosen === "import"))) return;
      const wasGenerating = generationController !== null;
      stopGeneration();
      if (wasGenerating) {
        required<HTMLElement>(canvas, "[data-character-generation-status]").textContent = "Character generation cancelled because the creation method changed.";
        restoreGenerationActions();
      }
      state = { ...state, method: chosen };
      markDirty();
      showMethod();
      if (!canvas.querySelector(".stage-actions")) { canvas.append(actions()); renderSaveState(); }
    });
    required<HTMLElement>(canvas, "[data-method-choice]").append(method);
    showMethod();
    if (durableSession) renderGenerationNote();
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
    id.readonly = true;
    const technical = document.createElement("details");
    const summary = document.createElement("summary"); summary.textContent = "Technical details";
    technical.append(summary, id);
    form.append(textControl(document, "candidate.name", "Name", state.candidate.name, false, "name"),
      textControl(document, "candidate.profile.identity.pronouns", "Pronouns", state.candidate.profile?.identity.pronouns ?? "", false, "identity.pronouns"),
      textControl(document, "candidate.profile.identity.aliases", "Aliases (one per line)", state.candidate.profile?.identity.aliases.join("\n") ?? "", true, "identity.aliases"));
    placementBaseline ??= rosterPlacement(state.candidate);
    const initialPlacement = rosterPlacement(state.candidate);
    const placement = document.createElement("fieldset"), placementTitle = document.createElement("legend"), placementNotesHost = document.createElement("div");
    placement.className = "character-placement"; placement.dataset.characterPlacement = "";
    placementTitle.textContent = "Lists";
    placementNotesHost.className = "field-note"; placementNotesHost.dataset.characterPlacementNotes = "";
    placementNotesHost.setAttribute("role", "status");
    const canStartAs = createCheckbox(document, "Can start as", initialPlacement.canStartAs); canStartAs.dataset.characterCanStartAs = "";
    const story = createRadioGroup(document, "In the story", [
      { value: "starts", label: "Starts in the story" }, { value: "available", label: "Available to the story" }, { value: "none", label: "Not in the story" }
    ], initialPlacement.story); story.dataset.characterStory = "";
    const context = createCheckbox(document, "Always include in narrator context", state.candidate.alwaysInContext); context.dataset.characterAlwaysContext = "";
    placement.append(placementTitle, canStartAs, story, context, placementNotesHost);
    const readPlacement = (): RosterPlacement => ({ canStartAs: canStartAs.checked, story: (story.value ?? "none") as RosterPlacement["story"] });
    // A character in no list is never offered: the last list it is in cannot be left.
    function syncPlacement(): void {
      const current = readPlacement();
      canStartAs.disabled = current.story === "none";
      setRadioOption(story, "none", { disabled: !current.canStartAs });
      context.hidden = current.story === "none";
      placementNotesHost.replaceChildren(...placementNotes(placementBaseline!, current).map((text) => { const line = document.createElement("p"); line.textContent = text; return line; }));
    }
    syncPlacement();
    context.addEventListener("change", () => fieldChanged(["alwaysInContext"], context.checked));
    form.append(placement);
    pointOfViewStored ??= { value: state.candidate.pointOfViewEligible };
    const pointOfView = createCheckbox(document, "Available as point of view", worldPointOfViewEligible(state.candidate)); pointOfView.dataset.characterPointOfViewEligible = "";
    // The key is written when the author's choice differs from the value shown without it; otherwise the stored value (or none) stands.
    const writePointOfView = (campaignUse: PlayableCharacter["campaignUse"]) => {
      const write = pointOfViewToWrite(pointOfViewStored!.value, pointOfView.checked, campaignUse);
      fieldChanged(["pointOfViewEligible"], write === "omit" ? undefined : write);
    };
    pointOfView.addEventListener("change", () => writePointOfView(state.candidate.campaignUse));
    form.append(pointOfView);
    stage.append(form, technical); canvas.replaceChildren(stage, actions()); bindCandidateInputs();
    placement.addEventListener("change", (event) => {
      if (event.target === context) return;
      const fields = applyRosterPlacement(state.candidate, readPlacement());
      stopGeneration();
      restoreGenerationActions();
      if (fields.campaignUse === "supporting" && durableSession) {
        detachProposal();
        durableStatus("Saved proposals remain available. Supporting generation uses a local preview.");
      }
      const previousUse = state.candidate.campaignUse;
      fieldChanged(["campaignUse"], fields.campaignUse);
      fieldChanged(["startingCastDefault"], fields.startingCastDefault);
      pointOfView.checked = pointOfViewAfterMove(pointOfViewStored!.value, pointOfView.checked, previousUse, fields.campaignUse);
      writePointOfView(fields.campaignUse);
      syncPlacement();
      canvas.querySelector(".stage-actions")?.replaceWith(actions());
      updateStageIndex();
    });
    const aliases = required<FieldControl>(canvas, '[name="candidate.profile.identity.aliases"]');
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
    const features = required<FieldControl>(canvas, '[name="candidate.profile.appearance.distinguishingFeatures"]');
    function onFeaturesInput(): void {
      fieldChanged(["profile", "appearance", "distinguishingFeatures"], features.value.split("\n").map((v) => v.trim()).filter(Boolean));
    }
    features.addEventListener("input", onFeaturesInput);
  }

  function renderMechanics(): void {
    const stage = document.createElement("div"); stage.className = "character-stage";
    stage.innerHTML = `<header><h2>Mechanics</h2><p>Statistics and trackers are optional. You can review your character without adding them.</p></header><div class="character-mechanics"><section><h3>Statistics</h3><p class="character-field-error" role="alert" data-mechanics-error="candidate.rpgStats"></p><div data-mechanics-table="rpgStats"></div></section><section><h3>Trackers</h3><p class="character-field-error" role="alert" data-mechanics-error="candidate.defaultTriggers"></p><div data-mechanics-table="defaultTriggers"></div></section></div>`;
    canvas.replaceChildren(stage, actions());
    for (const [collection, kind] of [["rpgStats", "stat"], ["defaultTriggers", "tracker"]] as const) {
      const host = required<HTMLElement>(stage, `[data-mechanics-table="${collection}"]`);
      renderMechanicsTable(host, { kind, items: state.candidate[collection], max: MAX_CHARACTER_MECHANICS_ITEMS, onChange: (items) => fieldChanged([collection], items) });
    }
  }

  function renderReview(): void {
    const review = characterReview(state);
    const provenance = METHOD_LABELS[review.provenance ?? "manual"];
    const plural = (count: number, singular: string) => `${count} ${singular}${count === 1 ? "" : "s"}`;
    const stage = document.createElement("div");
    stage.className = "character-stage character-review";
    stage.dataset.characterReview = "";
    stage.innerHTML = "<header><h2>Review character</h2></header>";
    const facts = document.createElement("dl"); facts.dataset.characterReviewFacts = "";
    const values: Array<[label: string, value: string]> = [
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
        link.href = "#main-content";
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
    returnLink.addEventListener("click", returnUnchanged);
    const technical = document.createElement("details");
    const technicalLabel = document.createElement("summary"); technicalLabel.textContent = "Technical details";
    const identifier = document.createElement("p"); identifier.textContent = `Character ID: ${state.candidate.id}`;
    technical.append(technicalLabel, identifier, facts, readiness);
    const destination = document.createElement("p"); destination.className = "character-review-destination";
    destination.textContent = `${provenance} draft for ${activeSession.worldContext.world.title || "Untitled world"}. ${!hasChanges() ? "You have not changed this character yet."
      : `This character is not saved yet. Check the details below, then press ${keepLabel}. ${forNewWorld ? "It is saved when you create the world." : "It then waits on the world page, where Save draft saves all your changes as one revision."}`}`;
    const waitingNote = document.createElement("div");
    waitingNote.className = "character-review-waiting";
    waitingNote.dataset.characterWaiting = "";
    waitingNote.setAttribute("role", "status");
    waitingNote.hidden = true;
    stage.append(destination, waitingNote);
    function reviewSection(title: string, destination: CharacterStage, rows: Array<readonly [string, unknown]>): void {
      const section = document.createElement("section");
      section.className = "character-review-section";
      const heading = document.createElement("h3"); heading.textContent = title;
      const edit = createButton(document, `Edit ${title.toLowerCase()}`, { kind: "quiet" }); edit.dataset.characterEditStage = destination;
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
      ...state.candidate.defaultTriggers.map(item => { const fields = structuredFieldsFor("tracker", item); return [`Tracker: ${fields.name || "Unnamed"}`, [fields.value, fields.rules].filter(value => value !== undefined && value !== "").join("\n") || "No starting value or update rules added."] as const; })
    ]);
    if (state.candidate.characterText.trim()) {
      const source = document.createElement("details"); const label = document.createElement("summary"); label.textContent = "Retained guidance (source only)";
      const text = document.createElement("p"); text.textContent = state.candidate.characterText; source.append(label, text); stage.append(source);
    }
    stage.append(technical);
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
    stage.append(returnLink);
    canvas.replaceChildren(stage, actions(true));
    renderWaitingNote();
  }

  function render(): void {
    concept.close();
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
    for (const field of canvas.querySelectorAll<HTMLElement>(FIELD_SELECTOR)) setFieldError(field, "");
    for (const line of canvas.querySelectorAll<HTMLElement>("[data-mechanics-error]")) line.textContent = "";
    function issueControl(path: string): HTMLElement | null {
      if (path === "method") return canvas.querySelector<HTMLElement>('[name="characterMethod"]');
      const mechanic = path.match(/^candidate\.(rpgStats|defaultTriggers)$/)?.[1];
      if (mechanic) return canvas.querySelector<HTMLElement>(`[data-mechanics-table="${mechanic}"] :is(wa-input, wa-button)`);
      return canvas.querySelector<HTMLElement>(`[name="${path}"]`) ?? canvas.querySelector<HTMLElement>(FIELD_SELECTOR);
    }
    for (const issue of issues) {
      const control = issueControl(issue.path), line = canvas.querySelector<HTMLElement>(`[data-mechanics-error="${issue.path}"]`);
      control?.closest("details")?.setAttribute("open", "");
      if (line) line.textContent = issue.message;
      else if (control?.matches(FIELD_SELECTOR)) setFieldError(control, issue.message);
    }
    if (issues.length > 0) {
      const control = issueControl(issues[0]!.path);
      control?.focus();
      control?.scrollIntoView?.({ block: "center" });
    }
    return issues.length === 0;
  }

  function restoreGenerationActions(): void {
    const generate = canvas.querySelector<ButtonControl>('[data-action="generate-character"]');
    const cancel = canvas.querySelector<ButtonControl>('[data-action="cancel-character-generation"]');
    if (generate) generate.disabled = !canGenerate();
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
    if (status) status.textContent = generationFailed();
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
    if (!canGenerate() || generationController !== null) return;
    stopGeneration();
    const sequence = generationSequence;
    const controller = new AbortController(); generationController = controller;
    const progressKey = `${activeSession.key}:${sequence}:${Date.now()}`.slice(0, 512);
    const generate = required<ButtonControl>(canvas, '[data-action="generate-character"]');
    const cancel = required<ButtonControl>(canvas, '[data-action="cancel-character-generation"]');
    generate.disabled = true; cancel.hidden = false;
    const completeImport = state.method === "import" ? { completeImport: true as const } : {};
    const submittedPrompt = completeImport.completeImport ? IMPORT_REQUEST : prompt, polling = new AbortController();
    controller.signal.addEventListener("abort", () => polling.abort());
    void (async () => {
      if (state.candidate.campaignUse !== "supporting" && authoringApi && await durableCapability()) {
        if (disposed || controller.signal.aborted) return null;
        const target = activeSession.origin === "world-creation" ? { kind: "new_world" as const } : { kind: "world_draft" as const, worldId: decodeURIComponent(new URL(activeSession.parentRoute, "https://local.invalid").pathname.split("/").at(-1)!), expectedRevision: activeSession.expectedWorldRevision!, ...(activeSession.mode === "edit" ? { characterId: activeSession.candidate!.id } : {}) };
        if (!pendingSubmission || pendingSubmission.prompt !== submittedPrompt || pendingSubmission.completeImport !== completeImport.completeImport) pendingSubmission = { kind: "character", idempotencyKey: crypto.randomUUID(), target, prompt: submittedPrompt, content: worldContentSchema.parse(activeSession.worldContext), ...(activeSession.mode === "edit" ? { characterId: activeSession.candidate!.id } : {}), ...completeImport };
        let job: AuthoringJobView | null = null;
        try {
          job = await authoringApi.submitAuthoringJob(pendingSubmission, controller.signal);
        } catch (error) {
          // The saved draft has no such character yet or has moved on, or too many proposals are open.
          // What this page holds is enough to write the character without a saved proposal.
          if (!(error instanceof AuthoringJobsApiError) || !(error.kind === "not_found" || error.kind === "conflict" || error.status === 429)) throw error;
        }
        if (disposed || controller.signal.aborted) return null;
        pendingSubmission = null;
        if (job) { beginDurable(job); return null; }
      }
      if (disposed || controller.signal.aborted) return null;
      poll(progressKey, sequence, polling.signal);
      return generatePreview({ content: activeSession.worldContext, prompt: submittedPrompt, ...(completeImport.completeImport ? completeImport : { campaignUse: state.candidate.campaignUse }), ...(activeSession.mode === "edit" ? { characterId: state.candidate.id } : {}), progressKey }, controller.signal);
    })()
      .then(async (preview) => {
        if (!preview) return;
        const { character } = preview;
        if (disposed || sequence !== generationSequence || controller.signal.aborted) return;
        // The character is here. Progress that goes on while the question is open would give it up as lost.
        polling.abort();
        if (pollTimer !== null) clearTimeout(pollTimer);
        if (completionTimer !== null) clearTimeout(completionTimer);
        pollTimer = completionTimer = null;
        // Completing an import keeps its facts, so only what changed in this workspace needs the question.
        if ((completeImport.completeImport ? hasChanges() : candidateDirty) && !await confirmReplacement()) {
          const status = canvas.querySelector<HTMLElement>("[data-character-generation-status]");
          if (status) status.textContent = "The generated character was not used. What you entered is unchanged.";
          return;
        }
        if (disposed || sequence !== generationSequence || controller.signal.aborted) return;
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
          setup.textContent = "Provider settings";
          status.append(setup, ", then try again.");
        } else if (error instanceof CharacterWorkspaceApiError && error.authoringFailure) {
          status.textContent = authoringFailureText(error.authoringFailure);
        } else status.textContent = generationFailed();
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
        if (canvas.contains(generate)) { generate.disabled = !canGenerate(); cancel.hidden = true; }
      });
  }

  function onRootClick(event: Event): void {
    if (disposed) return;
    const target = event.target instanceof pageView.Element ? event.target.closest<HTMLElement>(`${BUTTON_SELECTOR}, a`) : null;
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
    if (failedCommand && resumePanel.contains(target)) {
      failedCommand = null;
      renderDurable();
    }
    if (action === "review-character") { state = { ...state, stage: "review", furthestStageIndex: STAGES.length - 1 }; render(); return; }
    if (action === "review-character-job") reviewDurable();
    if (action === "retry-character-job" && target.dataset.stageId) runDurableCommand(durableSession?.retry(target.dataset.stageId), "The retry could not be confirmed. Reload the proposal before trying again.");
    if (action === "cancel-character-job") runDurableCommand(durableSession?.cancel(), "Cancellation could not be confirmed. Reload the proposal.");
    if (action === "reload-character-job") runDurableCommand(durableSession?.reload().then(() => { if (!disposed && !durableSession?.state().localDirty) reviewDurable(); }), "Server review could not be loaded.");
    if (action === "compare-character-job" && authoringApi && durableSession) {
      const selectedSession = durableSession;
      runDurableCommand(authoringApi.loadAuthoringJob(selectedSession.state().jobId, durableController.signal).then(job => {
        if (disposed || selectedSession !== durableSession) return;
        const comparison = required<HTMLElement>(resumePanel, "[data-character-comparison]");
        comparison.replaceChildren(...renderAuthoringComparison(document, state.candidate, selectedSession.state().saveState === "conflict" ? job.reviewedContent ?? job.result : selectedSession.state().remoteCandidate ?? job.reviewedContent ?? job.result, ["Local character", "Server review"]));
      }), "Server review could not be loaded for comparison.");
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
    if (action === "accept-character" && !completed) {
      // Review says that this is not the generated character, so nobody keeps the older one by mistake.
      if (state.stage !== "review" && waitingCharacter()) { state = { ...state, stage: "review", furthestStageIndex: STAGES.length - 1 }; render(); return; }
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
      // A proposal that ended, or whose result the author did not use, does not hold this character.
      const proposal = durableSession?.state();
      const proposed = proposal && !proposal.unavailable && !["cancelled", "expired", "failed", "applied"].includes(proposal.job.status)
        ? (proposal.job.reviewedContent ?? proposal.job.result) as Partial<PlayableCharacter> | undefined : undefined;
      if (durableSession && authoringApi && proposed?.id === candidate.id) {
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
    if (action === "cancel-character" && !completed) {
      // The author leaves even when the session is gone. The world page then says so.
      if (!dependencies.recoveredSession) sessionStore?.complete(activeSession.key, activeSession.workflowId, { status: "cancelled" });
      completed = true; clearDirty(); navigate(activeSession.parentRoute);
    }
  }

  root.addEventListener("click", onRootClick);
  // The parent's unsaved changes are only in this tab. The browser asks before it closes, also when nothing changed here.
  if (!activeSession.parentSaved && !dependencies.recoveredSession) {
    pageView.addEventListener("beforeunload", beforeUnload);
    required<HTMLElement>(root, "[data-character-return]").addEventListener("click", returnUnchanged);
  }

  render();
  if (dependencies.recoveredJob) beginDurable(dependencies.recoveredJob);
  else if (authoringApi) void durableCapability().then(async enabled => {
    if (enabled && resumeJobId && !disposed) beginDurable(await authoringApi.loadAuthoringJob(resumeJobId, durableController.signal));
  }).catch(() => { if (!disposed) { resumePanel.hidden = false; durableStatus("AI Assist availability could not be checked. Try generation again to retry."); } });
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      concept.dispose();
      refinePanel?.dispose(); refinePanel = null;
      organizePanel?.dispose(); organizePanel = null;
      durableController.abort(); durableSession?.dispose();
      root.removeEventListener("click", onRootClick);
      stopGeneration();
      clearDirty();
      shell.dispose();
    }
  };
}

/** The server fills in what a draft leaves out, so both drafts are compared in their complete form. */
function sameWorldContent(left: unknown, right: unknown): boolean {
  const first = worldContentSchema.safeParse(left), second = worldContentSchema.safeParse(right);
  return first.success && second.success && sameJson(first.data, second.data);
}

function characterJobMatchesSession(job: AuthoringJobView, session: CharacterWorkspaceSession): boolean {
  if (job.kind !== "character" || !job.request) return false;
  const selectedId = job.request.characterId ?? (job.target.kind === "world_draft" ? job.target.characterId : undefined);
  if (selectedId !== (session.mode === "edit" ? session.candidate?.id : undefined)) return false;
  if (job.target.kind === "new_world") return session.origin === "world-creation" && session.expectedWorldRevision === null && sameWorldContent(job.request.content, session.worldContext);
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
  const shell = mountAppShell(root, '<main id="main-content" class="authoring-actions" data-page="character-workspace-recovery"><h1>Resume AI Assist</h1><p data-recovery-status role="status">Loading saved character proposals…</p><a href="/app/worlds/new">Return to world creation</a></main>', "world-library");
  const status = required<HTMLElement>(root, "[data-recovery-status]");
  const restore = createButton(document, "Restore parent draft", { kind: "primary", onClick: () => restoreParent() });
  restore.dataset.action = "restore-authoring-parent";
  restore.hidden = true;
  let selectionId: string | null = null;
  async function load(id: string): Promise<void> {
    selectionId = id;
    selected = null;
    restore.hidden = true;
    const job = await api.loadAuthoringJob(id, controller.signal);
    if (disposed || selectionId !== id) return;
    if (job.kind !== "character" || !job.request || ["expired", "applied", "cancelled", "failed"].includes(job.status)) { status.textContent = "This character proposal is unavailable or expired."; return; }
    selected = job;
    status.textContent = `Saved character proposal for ${job.request.content.world.title}. Restore its parent draft to review the character. No world data will be saved.`;
    restore.hidden = false;
  }
  const proposals = mountCharacterProposalList(document, api, controller.signal, {
    select: id => { void load(id).catch(failed); },
    removed(id) {
      if (selectionId !== id) return;
      selectionId = null;
      selected = null;
      restore.hidden = true;
      status.textContent = "";
    }
  });
  proposals.element.hidden = true;
  status.after(proposals.element, restore);
  async function initialize(): Promise<void> {
    const capabilities = await api.loadAuthoringCapabilities(controller.signal);
    if (disposed) return;
    if (!capabilities.enabled || !capabilities.supportedKinds.includes("character")) { status.textContent = "This character workspace is unavailable or expired. Return to the world and start again."; return; }
    if (resumeJobId) { await load(resumeJobId); return; }
    status.textContent = "";
    proposals.element.hidden = false;
    await proposals.load();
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
    controller.abort();
    shell.dispose();
    child = mountCharacterWorkspacePage(root, sessionKey, { ...dependencies, recoveredSession, recoveredJob: job });
  }
  void initialize().catch(failed);
  return { dispose() { disposed = true; controller.abort(); child?.dispose(); shell.dispose(); } };
}
