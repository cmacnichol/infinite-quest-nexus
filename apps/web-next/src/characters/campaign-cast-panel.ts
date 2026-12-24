import { buildCharacterPage, sheetFieldLimit } from "@infinite-quest/client-core";
import { castActivityText, campaignSubject, castComparisonFieldLabel, characterFilterChips, GENERATION_LOCK_REASON as GENERATION_LOCK, presetField, retractionRequest, sectionRequest, sectionRequests, startingSubject, type CampaignSubject, type CharacterPolicyContext, type PlayMode, type SheetRequest, type StartingProfile } from "@infinite-quest/client-core";
import { renderCastRoster } from "./cast-roster-view.js";
import { isGenerationRefusal, mountCharacterPage, type CharacterPageHandle } from "./character-page-view.js";
import { keepFocus } from "./keep-focus.js";
import { renderObservationReview } from "./observation-review.js";
import { createFleshOutPanel } from "./flesh-out-panel.js";
import { createPhotoControl } from "./photo-control.js";
import { canOrganize, organizeProfileAction } from "./profile-organize.js";
import { showLifecycle } from "./cast-lifecycle.js";
import { renderWorldCastPicker } from "./world-cast-picker.js";
import { CHARACTER_MATCHING_UPGRADE_NOTICE, EDITING_OFF_REASON, castNarratorNotice, characterMatchingLabel, matchingSettingView, trackingSettingView, presetFields, SUPPORTING_FIELDS } from "@infinite-quest/client-core";
import { renderCastReview } from "./cast-review-queue.js";
import { createReviewSource } from "./character-review-source.js";
import { choiceKey, isGenerationConflict, isReviewConflict, renderReviewGroups, type ReviewChoices, type ReviewOutcome } from "./review-groups-view.js";
import { renderSceneCharacters } from "./scene-characters.js";
import { matchUndoMessage, renderMatchFeed } from "./match-feed-view.js";
import { renderReviewCreateForm } from "./review-create-form.js";
import { buildCharacterSheet } from "@infinite-quest/client-core";
import { answerReviewGroup, buildReviewQueue, createCharactersWorkspaceSession, groupReviewIdentities, loadCastReview, undoReviewAnswer, type CampaignCastApi, type CastReview, type ReviewAnswerApi, type ReviewAnswerContext, type ReviewAnswerResult, type ReviewFence, type ReviewGroup } from "@infinite-quest/client-web";
import type { CampaignCharacterProfileUpdate, CampaignRuntimeState, CharacterProfileOrganizationRequest, CharacterProfileOrganizationResult, CharacterFilter, CastDetail, CastDiscoveryStatus, CastField, CastWriteResult, FleshOutReviewItem, EditStartingProfileResult, CharacterMatchingSetting, CharactersWorkspaceStatus } from "@infinite-quest/contracts";
import { editStartingProfileSchema, normalizeCastAlias } from "@infinite-quest/contracts";
import { castScanRecovery, castTrackingOffMessage, renderCastScan } from "./campaign-cast-scan-panel.js";
import { storyReading } from "./cast-story-reading.js";
import type { CHARACTER_ACTIONS, CurrentPointOfView } from "@infinite-quest/client-core";
import { FIELD_SELECTOR, BUTTON_SELECTOR, createButton, createCheckbox, createField, readCursor, restoreCursor, type ButtonControl, type ButtonKind } from "../ui/controls.js";

const fields = SUPPORTING_FIELDS.map(field => [field.path as CastField, field.label] as const);
const CAST_EDITING_OFF = "Character editing for other Cast members is turned off for this installation.";
const STALE_EVIDENCE = "The story or this character changed. Generate the values again.";
/** The actions that need the cast lifecycle API and capability. */
const LIFECYCLE_ACTIONS: readonly string[] = ["merge", "remove", "restore", "addToWorldDraft", "undoMerge"];
type List = Awaited<ReturnType<CampaignCastApi["list"]>>;
type Detail = CastDetail & { capabilities?: List["capabilities"]; fleshOut?: FleshOutReviewItem | undefined };
/** Where a character page's back button leads instead of the list. */
type PageBack = { label: string; action(): void };
/** A view that can hold edits the user has not saved. */
type UnsavedView = Pick<CharacterPageHandle, "dirty" | "confirmLeave">;
const reviewFence = ({ matches }: CastReview): ReviewFence => ({ revision: matches.revision, boundary: matches.boundary, reviewRevision: matches.candidates[0]?.reviewRevision ?? 0 });
/** What the Starting Character's page shows from the campaign's state. */
type StartingState = Pick<CampaignRuntimeState, "rpgStats">;
const statsOf = (state: StartingState) => state.rpgStats.map(stat => ({ name: stat.name, value: stat.value }));
const startingProfileOf = (detail: CastDetail): StartingProfile => {
  if (!detail.startingProfile) throw new Error("The Starting Character's profile could not be read.");
  const { name, profile, revision } = detail.startingProfile;
  return { name, profile, revision };
};
/** The organizer request for the Starting Character: its profile with the legacy character text. The server adds the campaign's stats and triggers. */
export function startingOrganizeRequest(detail: CastDetail): CharacterProfileOrganizationRequest {
  const { name, profile, revision } = startingProfileOf(detail), { origin } = detail.character;
  return { expectedRevision: revision, character: {
    // The world character the campaign started from; a campaign without one gets an opaque id, as the old door did.
    id: origin.kind === "protagonist" && origin.selectedCharacterId || crypto.randomUUID(), name, characterText: detail.startingProfile!.legacyCharacterText, profile,
    rpgStats: [], defaultTriggers: [], source: {},
    // The schema's defaults; the organizer does not read them.
    campaignUse: "playable", startingCastDefault: true, alwaysInContext: false
  } };
}

/** The untracked turn range from the first tracking gap: only that turn when later turns are tracked, otherwise through the active turn. */
export function untrackedRangeText(status: CastDiscoveryStatus | null): string | null {
  const gap = status?.firstGap;
  if (!status || !gap) return null;
  const from = gap.turnNumber;
  const through = status.trackedThroughTurn !== null && status.trackedThroughTurn >= from ? from : Math.max(from, status.activeTurnNumber);
  return from === through ? `Turn ${from} is not tracked` : `Turns ${from}–${through} are not tracked`;
}

/** The list asks this often how far the reading of earlier turns is. */
const READING_POLL_MS = 5000;

export function createCastPanel(options: {
  api: Omit<CampaignCastApi, "worldChoices" | "scans" | "sourceTurn" | "fromWorld" | "fromWorldPreview" | "editAuthoredProfile" | "fleshOutPreview" | "resolveFleshOut" | "setAutomation" | "photos" | "sceneSuggestions" | "createSceneCharacter" | "lifecycle" | "reviewDecision" | "dismissedReview"> & Partial<Pick<CampaignCastApi, "worldChoices" | "scans" | "sourceTurn" | "fromWorld" | "fromWorldPreview" | "editAuthoredProfile" | "fleshOutPreview" | "resolveFleshOut" | "setAutomation" | "photos" | "sceneSuggestions" | "createSceneCharacter" | "lifecycle" | "reviewDecision" | "dismissedReview">>; campaignId(): string | null; generationActive(): boolean;
  /** Resolves true while a generation is queued, active or recoverable. */
  checkLock?(campaign: string): Promise<boolean>;
  playMode(): PlayMode;
  /** The campaign's current state, for the Starting Character's stats. */
  loadState(campaign: string): Promise<StartingState>;
  /** Whether this installation edits Cast members; when off, only the Starting Character's page opens. */
  castEditing(): boolean;
  /** The Starting Character's profile as a save left it. */
  onProfileSaved?(campaign: string, profile: StartingProfile): void;
  /** Asks the organizer for evidence-backed profile assignments; without it the Starting Character page has no Organize action. */
  organizeCharacter?(campaign: string, request: CharacterProfileOrganizationRequest): Promise<CharacterProfileOrganizationResult>;
  navigateToTurn(turn: number): Promise<void>;
  /** The upgrade notice saved a matching setting, so the host can update what it has cached. */
  onMatchingChanged?(campaign: string, value: CharacterMatchingSetting): void;
  /** The list or a character page is shown, by any route. A list that `open` only passes on its way to a page does not count. */
  onShown?(): void;
  /** Who the next turn follows, read again whenever the panel loads. Without it the Starting Character is the current point of view. */
  pointOfView?(campaign: string): Promise<CurrentPointOfView | null>;
  /** The panel closed, so the host can read again what the user may have changed in it. */
  onClosed?(): void;
}) {
  const dialog = document.createElement("dialog");
  dialog.id = "campaignCastDialog"; dialog.className = "cast-dialog";
  dialog.setAttribute("aria-labelledby", "cast-title"); document.body.append(dialog);
  dialog.addEventListener("close", () => { if (dialog.isConnected) options.onClosed?.(); });
  let campaign = "", epoch = 0, openings = 0, list: List | null = null;
  let enabled = false, query = "", filter: CharacterFilter = "all", returnFocus: HTMLElement | null = null;
  let lockedByServer = false;
  let rosterView: ReturnType<typeof renderCastRoster> | null = null;
  let page: CharacterPageHandle | null = null;
  let reviewGroups: ReturnType<typeof renderReviewGroups> | null = null;
  /** Unsaved choices in Needs attention, kept until the panel opens again. */
  let reviewChoices: ReviewChoices = new Map();
  /** The open form, when leaving it can lose what the user typed. */
  let form: UnsavedView & { dispose(): void } | null = null;
  /** The one place that knows what is unsaved; leaving asks each of them first. */
  const unsaved = (): UnsavedView[] => [page, form, fleshOut].filter(view => view !== null).filter(view => view.dirty());
  let fleshOut: ReturnType<typeof createFleshOutPanel> | null = null;
  let photo: ReturnType<typeof createPhotoControl> | null = null;
  /** Writes the open page has in flight; navigation waits for them. */
  let writes = 0, leaving = false, startingOnlyMode = false;
  /** Shows a lock change on the open page. */
  let pushLock: (() => void) | null = null;
  let lockCheck = 0;
  /** Lock reads started, and those still waiting for an answer. The poll gives way to the others. */
  let lockReads = 0, lockReading = 0;
  let lockPoll: ReturnType<typeof setInterval> | undefined;
  const locked = () => lockedByServer || options.generationActive();
  async function askLock(): Promise<boolean> {
    lockReads++; lockReading++;
    try { return await options.checkLock!(campaign); } finally { lockReading--; }
  }
  /** Re-reads the lock for the page; true while locked. */
  async function readLock(): Promise<boolean> {
    if (options.checkLock) { try { lockedByServer = await askLock(); } catch { lockedByServer = true; } }
    return locked();
  }
  /** Re-reads the lock for the panel's own writes; true when a write may go ahead. */
  async function syncLock() {
    if (!options.checkLock) return !locked();
    const token = epoch, check = ++lockCheck;
    let active: boolean;
    try { active = await askLock(); } catch { active = true; }
    if (!current(token) || check !== lockCheck || !dialog.open) return false;
    lockedByServer = active;
    return !locked();
  }
  let pointOfView: CurrentPointOfView | null = null, pointOfViewReads = 0;
  /** A failed read keeps the last answer. */
  async function readPointOfView(): Promise<void> {
    if (!options.pointOfView) return;
    const read = ++pointOfViewReads;
    try { const next = await options.pointOfView(campaign); if (read === pointOfViewReads) pointOfView = next; } catch { /* Keeps the last answer. */ }
  }
  const characterContext = (editing = enabled): CharacterPolicyContext => ({ playMode: options.playMode(), editing, generationActive: locked(), pointOfViewCharacterId: pointOfView?.characterId ?? null, startingCharacterCastWrites: true });
  let discovery: CastDiscoveryStatus | null = null;
  let narratorState: import("@infinite-quest/contracts").CastNarratorState | undefined;
  let characterTracking: CharactersWorkspaceStatus["characterTracking"];
  let characterMatching: CharactersWorkspaceStatus["characterMatching"];
  /** The upgrade notice's answer for each campaign. It is kept here, so a roster drawn again while it is saved shows the same. */
  const matchingAnswers = new Map<string, { saving: boolean; problem: string; saved: CharacterMatchingSetting | null }>();
  let matchingNotice: { body: HTMLElement; result: HTMLElement; shown: boolean } | null = null;
  const matchingOf = (value: CharacterMatchingSetting) => ({ setting: value, effective: value, limitedBy: null });
  /** A saved choice never goes back to none, so a status without one was read before the notice was answered. */
  function knownMatching(next: typeof characterMatching): typeof characterMatching {
    const saved = matchingAnswers.get(campaign)?.saved;
    return saved && next?.setting === null ? matchingOf(saved) : next;
  }
  let recovery: Awaited<ReturnType<CampaignCastApi["workspaceStatus"]>>["recovery"];
  let rosterVisible = false;
  let attention: CharactersWorkspaceStatus["counts"] | null = null;
  function attentionSummary() {
    if (!attention) return "Attention counts are unavailable.";
    return `Attention — identity matches: ${attention.identities ?? "unavailable"} · details: ${attention.details ?? "unavailable"} · conflicts: ${attention.conflicts ?? "unavailable"}${attention.fleshOut ? ` · characters with suggestions: ${attention.fleshOut}` : ""}`;
  }
  const workspace = createCharactersWorkspaceSession({ api: options.api, onChange(next) {
    if (!dialog.open || next.campaignId !== campaign) return;
    attention = next.status?.counts ?? null; characterMatching = knownMatching(next.status?.characterMatching);
    if (matchingNotice?.body.isConnected && matchingNotice.shown !== upgradeNotice()) drawMatchingNotice();
    const notice = dialog.querySelector<HTMLElement>("[data-cast-attention]");
    if (notice) notice.textContent = attentionSummary();
    if (next.status?.characterTracking) {
      characterTracking = next.status.characterTracking;
      const line = dialog.querySelector<HTMLElement>("[data-character-tracking-status]");
      if (line) line.textContent = trackingSettingView(characterTracking, characterTracking.setting).statusLine;
    }
    if (rosterVisible && list && next.status && next.status.revision !== list.revision) void loadRoster();
  } });
  /** The player loaded more than the first page of the list. */
  let moreShown = false;
  let scanData: Awaited<ReturnType<CampaignCastApi["scans"]["latest"]>> | null = null;
  const operationKeys = new Map<string, string>();
  function operationKey(operation: string, payload: unknown) { const key = `${operation}:${JSON.stringify(payload)}`; let id = operationKeys.get(key); if (!id) { id = crypto.randomUUID(); operationKeys.set(key, id); } return id; }
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "") => {
    const result = document.createElement(tag); result.textContent = text; return result;
  };
  const button = (text: string, action: () => void, disabled = false, kind: ButtonKind = "secondary") => createButton(document, text, { onClick: action, disabled, kind });
  function disposeView() { rosterView?.dispose(); rosterView = null; page?.dispose(); page = null; reviewGroups?.dispose(); reviewGroups = null; form?.dispose(); form = null; fleshOut?.dispose(); fleshOut = null; photo?.dispose(); photo = null; pushLock = null; }
  function closePanel() {
    disposeView(); epoch++; clearInterval(lockPoll); workspace.close(); operationKeys.clear(); dialog.close(); returnFocus?.focus();
  }
  /** One question after the other. The first "keep editing" ends it. */
  async function confirmUnsaved(): Promise<boolean> {
    const asked = new Set<UnsavedView>();
    for (;;) {
      const view = unsaved().find(item => !asked.has(item));
      if (!view) return true;
      asked.add(view);
      if (!await view.confirmLeave()) return false;
    }
  }
  /** Leaving unsaved edits asks first; a write in flight finishes before anything moves. */
  function requestNavigation(action: () => void) {
    if (writes > 0 || leaving) return;
    if (!unsaved().length) { action(); return; }
    leaving = true;
    void confirmUnsaved().then(discard => { leaving = false; if (discard) action(); });
  }
  /** Makes leaving the form in `host` ask `question` while `dirty` is true. Until it is answered, the form cannot be used or submitted. */
  function guardForm(host: HTMLElement, dirty: () => boolean, question: string) {
    let settle: ((discard: boolean) => void) | null = null;
    host.addEventListener("submit", event => { if (settle) { event.preventDefault(); event.stopPropagation(); } }, true);
    // A view change drops the question without an answer, so what it would have led to does not happen.
    form = { dirty, dispose: () => settle?.(false), confirmLeave: () => new Promise(resolve => {
      const covered = [...host.children];
      settle = discard => { settle = null; for (const item of covered) item.removeAttribute("inert"); resolve(discard); };
      const ask = node("div"); ask.className = "character-page-confirm"; ask.setAttribute("role", "alertdialog"); ask.setAttribute("aria-label", question);
      const answer = (discard: boolean) => { ask.remove(); settle?.(discard); if (!discard) host.querySelector<HTMLElement>(FIELD_SELECTOR)?.focus(); };
      const keep = button("Keep editing", () => answer(false)); keep.dataset.keepEditing = "";
      ask.append(node("p", question), button("Discard", () => answer(true), false, "danger"), keep);
      for (const item of covered) item.setAttribute("inert", "");
      host.append(ask); keep.focus();
    }) };
  }
  function requestClose() { requestNavigation(closePanel); }
  function shell(title: string) {
    disposeView();
    dialog.classList.remove("cast-sheet-layout"); dialog.replaceChildren();
    const heading = node("header"); heading.className = "cast-heading";
    const h = node("h2", title); h.id = "cast-title";
    heading.append(h, button("Close", requestClose)); dialog.append(heading);
  }
  function focusTitle() { const heading = dialog.querySelector<HTMLElement>("#cast-title"); if (heading) { heading.tabIndex = -1; heading.focus(); } }
  function status(message: string) {
    const p = node("p", message); p.setAttribute("role", "status"); dialog.append(p); return p;
  }
  const current = (token: number) => token === epoch && campaign === options.campaignId();
  async function loadRoster(cursor?: string, notice?: string, keepControls = false, passing = false) {
    const token = ++epoch; list = cursor ? list : null; rosterVisible = true; moreShown = cursor !== undefined;
    if (!keepControls) { shell("Characters"); status("Loading characters…"); }
    try {
      const [rosterResult, discoveryResult, scanResult, workspaceResult] = await Promise.allSettled([
        options.api.list(campaign, { query, filter, ...(cursor ? { cursor } : {}) }), options.api.discoveryStatus(campaign),
        options.api.scans?.latest(campaign) ?? Promise.resolve(null), options.api.workspaceStatus(campaign), readPointOfView()
      ]);
      if (!current(token)) return;
      if (rosterResult.status === "rejected") throw rosterResult.reason;
      const response = rosterResult.value;
      discovery = discoveryResult.status === "fulfilled" ? discoveryResult.value : null;
      if (workspaceResult.status === "fulfilled") attention = workspaceResult.value.counts;
      narratorState = workspaceResult.status === "fulfilled" ? workspaceResult.value.narratorState : undefined;
      characterTracking = workspaceResult.status === "fulfilled" ? workspaceResult.value.characterTracking : undefined;
      characterMatching = workspaceResult.status === "fulfilled" ? knownMatching(workspaceResult.value.characterMatching) : undefined;
      recovery = workspaceResult.status === "fulfilled" ? workspaceResult.value.recovery : undefined;
      scanData = scanResult.status === "fulfilled" ? scanResult.value : null;
      list = cursor && list ? { ...response, characters: [...list.characters, ...response.characters] } : response;
      enabled = response.capabilities.castEditing;
      // The server turns Cast editing off: only the Starting Character's page opens.
      if (!enabled) { await openStartingOnly(); return; }
      renderRoster();
      if (notice) dialog.querySelector(".cast-heading")!.after(status(notice));
      if (!passing) options.onShown?.();
    } catch (error) {
      if (!current(token)) return;
      shell("Characters"); if (notice) status(notice); status(`Could not load characters: ${message(error)}`);
      dialog.append(button("Retry loading", () => { void loadRoster(); }));
    }
  }
  async function loadScan(scanId?: string) {
    rosterVisible = false;
    if (!options.api.scans) return;
    const token = ++epoch; shell("Scan earlier story"); status("Loading scan…");
    try {
      const [latestData, roster, tracking] = await Promise.all([options.api.scans.latest(campaign), options.api.list(campaign), options.api.discoveryStatus(campaign).catch(() => null)]);
      const data = scanId && scanId !== latestData.scan?.id ? { ...latestData, scan: await options.api.scans.get(campaign, scanId) } : latestData;
      if (!current(token)) return;
      scanData = data; list = roster; discovery = tracking;
      shell("Scan earlier story"); dialog.append(button("Back to characters", () => { void loadRoster(); }));
      renderCastScan(dialog, { api: options.api.scans, readDiscovery: () => options.api.discoveryStatus(campaign), campaignId: campaign, authority: roster, data, discovery: tracking,
        current: () => current(token), generationActive: options.generationActive, refresh: (id = scanId) => loadScan(id),
        dismissFailed: () => options.api.dismissFailedDiscovery(campaign) });
    } catch (error) {
      if (!current(token)) return;
      shell("Scan earlier story"); status(message(error));
      dialog.append(button("Refresh scan", () => { void loadScan(); }), button("Back to characters", () => { void loadRoster(); }));
    }
  }
  /** What the review answers write through: nothing is sent while a generation is active or after the view is gone. */
  const reviewContext = (live: () => boolean): ReviewAnswerContext => ({ api: options.api as ReviewAnswerApi, campaign, key: operationKey,
    canWrite: async () => live() && await syncLock() && live() });
  /** Needs attention. `outcome` is the write that led here: its message, its Undo and what to focus. Without one, the title is focused. */
  async function loadAttention(outcome?: ReviewOutcome) {
    rosterVisible = false; const token = ++epoch, live = () => current(token) && dialog.open; shell("Needs attention"); if (!outcome) focusTitle();
    dialog.append(button("Back to characters", () => { void loadRoster(); }),
      node("p", "Names you confirm can be matched automatically next time. You can remove them on the character's page."));
    const result = node("div"), message = node("p", outcome?.message ?? ""); result.className = "review-result"; message.setAttribute("role", "status"); result.append(message); dialog.append(result);
    const heading = (text: string) => { const item = node("h3", text); item.tabIndex = -1; return item; };
    const questions = heading("Identity questions"), identities = node("div"), withheld = heading("Withheld details"), details = node("div"), conflicting = heading(`Conflicts (${attention?.conflicts ?? "unavailable"})`);
    const undoButton = outcome?.undo ? button("Undo", () => { undoButton!.disabled = true; void undoAnswer(outcome); }) : null;
    if (undoButton) result.append(undoButton);
    const suggested = node("section"); suggested.hidden = true; suggested.setAttribute("aria-label", "Suggested details");
    dialog.append(questions, identities, withheld, details, button("Review identity questions and details", () => loadReview()), suggested, conflicting);
    identities.textContent = "Loading identity questions…"; details.textContent = "Loading withheld details…";
    // Undo is offered before the list is read. Once it runs, that read draws nothing; the undo loads the screen again.
    let undoing = false;
    const drawing = () => live() && !undoing;
    async function undoAnswer({ undo, fence, ...rest }: ReviewOutcome) {
      undoing = true; reviewGroups?.dispose(); reviewGroups = null; identities.replaceChildren(); message.textContent = "Undoing…";
      try {
        const saved = await undoReviewAnswer(reviewContext(live), undo!, fence);
        if (live()) await loadAttention({ message: "Undone. It is back in review.", undo: null, fence: saved, next: undo!.restore[0]?.candidateId ?? null });
      } catch (error) {
        if (!live()) return;
        // A repeated undo sends the same requests, so it is offered again unless the server has moved on.
        if (locked() || isGenerationConflict(error)) await loadAttention({ ...rest, undo, fence, message: GENERATION_LOCK });
        else if (isReviewConflict(error)) await loadAttention({ ...rest, undo: null, fence, message: "The story or characters changed, so this was not undone. You can undo it under Dismissed, in the review of one item at a time." });
        else await loadAttention({ ...rest, undo, fence, message: "Could not confirm the undo. Try it again." });
      }
    }
    void (async () => {
      try {
        const [review] = await Promise.all([loadCastReview(options.api, campaign, drawing), readLock()]);
        if (!review || !drawing()) return;
        const { matches, details: pending, people } = review, fence = reviewFence(review);
        const context = reviewContext(live);
        // A new answer moves the fence, so the last one can no longer be undone from here.
        const answers: ReviewAnswerContext = { ...context, canWrite: () => { undoButton?.remove(); return context.canWrite(); } };
        const groups = groupReviewIdentities(matches.candidates, new Set(people.map(person => person.id)));
        questions.textContent = `Identity questions (${matches.counts?.identities ?? matches.candidates.length})`;
        withheld.textContent = `Withheld details (${matches.counts?.details ?? pending.candidates.reduce((sum, candidate) => sum + (candidate.details?.length ?? 0), 0)})`;
        identities.replaceChildren(); details.replaceChildren();
        if (groups.length) reviewGroups = renderReviewGroups(identities, { groups, people, editing: enabled && !locked(), context: answers, fence, choices: reviewChoices,
          source: (candidate, quote) => createReviewSource(document, campaign, candidate.source, quote, options.api.sourceTurn, live, turn => requestNavigation(() => { closePanel(); void options.navigateToTurn(turn); })),
          onCreate: group => openCreateForm(group, fence), onOneAtATime: group => loadReview(`identity:${group.items[0]!.id}`),
          onChanged: next => { void loadAttention(next); } });
        else identities.textContent = "No identity questions.";
        if (locked()) {
          const lock = node("div"); lock.className = "character-page-lock";
          if (!message.textContent?.includes(GENERATION_LOCK)) { const reason = node("p", GENERATION_LOCK); reason.setAttribute("role", "status"); lock.append(reason); }
          lock.append(button("Check again", () => { void loadAttention(outcome && { ...outcome, message: outcome.message.replace(GENERATION_LOCK, "").trim() }); })); questions.after(lock);
        }
        for (const item of buildReviewQueue([], pending.candidates)) if (item.kind === "detail") for (const entry of item.entries) {
          details.append(button(`${entry.candidate.proposal.name} · ${fieldLabel(item.field)} · turn ${entry.candidate.source.turnNumber}`, () => loadReview(`detail:${item.characterId}:${item.field}:${entry.candidate.id}`)));
        }
        if (!details.children.length) details.textContent = "No withheld details.";
        // Accept all suggestions answers identities only, so these are reviewed on the character's page.
        const runs = matches.fleshOut ?? []; suggested.hidden = !runs.length;
        if (runs.length) suggested.replaceChildren(heading(`Suggested details (${runs.length})`), ...runs.map(item => button(`${item.name} · ${item.proposals.length} ${item.proposals.length === 1 ? "suggestion" : "suggestions"}`,
          () => { void openDetail(item.characterId, { label: "Back to review", action: () => { void loadAttention(); } }, "", true); })));
        if (outcome && !(outcome.next && reviewGroups?.focus(outcome.next))) questions.focus();
      } catch {
        if (!drawing()) return;
        identities.replaceChildren(node("p", "Could not load identity questions."), button("Reload", () => { void loadAttention(outcome); })); details.textContent = "Could not load withheld details.";
      }
    })();
    const results = node("div"); results.setAttribute("aria-live", "polite"); results.textContent = "Loading conflicts…"; dialog.append(results);
    try {
      const conflicts: CastDetail[] = []; let cursor: string | undefined; let revision: number | undefined; let boundary: string | undefined;
      do {
        const page = await options.api.list(campaign, { filter: "conflicts", limit: 50, ...(revision === undefined ? {} : { expectedRevision: revision }), ...(cursor ? { cursor } : {}) });
        if (!current(token)) return;
        if (revision !== undefined && (page.revision !== revision || JSON.stringify(page.boundary) !== boundary)) throw new Error("changed");
        revision = page.revision; boundary = JSON.stringify(page.boundary);
        for (const person of page.characters) {
          const detail = await options.api.detail(campaign, person.id);
          if (!current(token)) return;
          if (detail.revision !== revision || JSON.stringify(detail.boundary) !== boundary) throw new Error("changed");
          conflicts.push(detail);
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor && current(token));
      if (!current(token)) return; results.replaceChildren();
      for (const detail of conflicts) for (const section of buildCharacterSheet({ kind: "supporting", detail }).sections) for (const field of section.fields) {
        if (field.origin !== "conflicted") continue;
        results.append(button(`${detail.character.name} · ${field.label}`, () => { void openConflict(detail.character.id, field.path); }, !enabled || options.generationActive()));
      }
      conflicting.textContent = `Conflicts (${results.children.length})`;
      if (!results.children.length) results.textContent = "No conflicting fields.";
    } catch { if (current(token)) results.textContent = "Could not load conflicts. Refresh and try again."; }
  }
  /** Matched automatically: the matches that can be undone. Leaving waits for an undo in flight. */
  function loadMatches() {
    rosterVisible = false; const token = ++epoch; shell("Matched automatically");
    const host = node("div"); dialog.append(button("Back to characters", () => requestNavigation(() => { void loadRoster(); })), host);
    renderMatchFeed(host, { campaign, editing: enabled, canWrite: syncLock, key: operationKey, current: () => current(token) && dialog.open,
      api: { matches: options.api.matches, async detachAttachment(...input) { writes++; try { return await options.api.detachAttachment(...input); } finally { writes--; } } },
      openCharacter: id => { void openDetail(id, { label: "Back to Matched automatically", action: loadMatches }); },
      openTurn: turn => requestNavigation(() => { closePanel(); void options.navigateToTurn(turn); }),
      openReview: () => { void loadAttention(); } });
    focusTitle();
  }
  async function openConflict(id: string, field: string) {
    const token = await openDetail(id);
    if (token === undefined || !current(token)) return;
    const row = [...dialog.querySelectorAll<HTMLElement>(".character-page [data-path]")].find(item => item.dataset.path === field);
    if (row) { row.tabIndex = -1; row.focus(); }
  }
  /** New character: confirms the name, then creates the character from the group and opens its page. */
  function openCreateForm(initial: ReviewGroup, initialFence: ReviewFence) {
    rosterVisible = false; const token = ++epoch, live = () => current(token) && dialog.open; shell("New character");
    let group = initial, fence = initialFence, stale = false;
    const context = reviewContext(live), host = node("div"), label = `“${initial.names[0]}”`; dialog.append(host);
    const toReview = (message = "") => { void loadAttention({ message, undo: null, fence, next: initial.items[0]!.id }); };
    const view = renderReviewCreateForm(host, { group, fieldLabel, cancel: () => requestNavigation(toReview), async submit(name) {
      let leave: () => void;
      writes++;
      try { leave = await create(name); } finally { writes--; }
      if (live()) leave();
    } });
    guardForm(host, view.dirty, "Discard the new name?");
    /** After a failed or stopped run, reads the group again; false when part of it has left the review. */
    async function reread(): Promise<boolean> {
      const review = await loadCastReview(options.api, campaign, live);
      if (!review) throw new Error("The form is closed.");
      const ids = new Set(group.items.map(candidate => candidate.id)), items = review.matches.candidates.filter(candidate => ids.has(candidate.id));
      if (items.length < ids.size) return false;
      group = { ...group, items }; fence = reviewFence(review); stale = false; return true;
    }
    /** Resolves to where to go next. Rejects with what to show when the form stays open. */
    async function create(name: string): Promise<() => void> {
      const partlySaved = () => toReview(`${label} may already be in the cast. Passages that were not saved are still here.`);
      let result: ReviewAnswerResult;
      try {
        if (stale && !await reread()) return partlySaved;
        result = await answerReviewGroup(context, group, { kind: "new_character" }, fence);
      } catch (error) {
        stale = true;
        // Creating again is safe only while every item is still in review. Unread, the next attempt reads first.
        try { if (!await reread()) return partlySaved; } catch { /* `stale` stays set. */ }
        throw new Error(isGenerationConflict(error) ? GENERATION_LOCK : isReviewConflict(error) ? "The story or characters changed. Check the details and create the character again." : "The character could not be created. Try again.");
      }
      fence = result.fence; stale = result.stopped;
      if (!result.character) throw new Error(result.stopped ? GENERATION_LOCK : `${result.note} You can dismiss it, or add the character yourself.`);
      reviewChoices.delete(choiceKey(initial));
      const { id, name: created } = result.character, notes = [result.note, result.stopped ? "Some passages are still in review." : null];
      if (name !== initial.names[0]!.trim() && name !== created) {
        try { await rename(id, name); } catch { notes.unshift(`The character was created as “${created}”. The new name was not saved.`); }
      }
      return () => { form = null; void openDetail(id, { label: "Back to review", action: () => { void loadAttention(); } }, notes.filter(Boolean).join(" ")); };
    }
    async function rename(id: string, name: string) {
      const detail = await options.api.detail(campaign, id);
      const planned = sectionRequest(campaignSubject(detail), [{ kind: "field", path: "name", value: name }], characterContext(), operationKey("review-rename", [campaign, id, name, detail.revision]));
      if (!planned.ok) throw new Error(planned.reason);
      if (!await context.canWrite()) throw new Error(GENERATION_LOCK);
      await sendSheetRequest(id, planned.request);
    }
  }
  function loadReview(initialItem?: string) {
    rosterVisible = false; const token = ++epoch; shell("Character review");
    renderCastReview({ document, container: dialog, api: options.api, campaign, current: () => current(token),
      checkWrite: syncLock,
      reviewReadVersion: list?.capabilities.castReviewDecisionReadVersion, reviewWrites: list?.capabilities.castReviewDecisions,
      matching: characterMatching?.effective, ...(initialItem ? { initialItem } : {}), editing: () => enabled && !options.generationActive(), navigate: turn => { requestClose(); void options.navigateToTurn(turn); },
      back: () => { void loadAttention(); }, key: operationKey, clearKeys: () => operationKeys.clear() });
  }
  function previewContext() {
    rosterVisible = false; const token = ++epoch; shell("Likely included for this input"); dialog.append(button("Back to characters", () => { void loadRoster(); }));
    const input = createField(document, "Story input", { rows: 3 }), result = node("section");
    dialog.append(input, button("Refresh estimate", async () => { try { const data = await options.api.contextPreview(campaign, { query: input.value }); if (!current(token)) return; result.replaceChildren(node("p", `Estimate at turn ${data.boundary.turnNumber}, cast revision ${data.castRevision}. Refresh after your story or characters change.`)); result.append(node("p", `Estimated usage: ${data.usedTokens.toLocaleString()} of ${data.budgetTokens.toLocaleString()} tokens.`));
      if (data.note) result.append(node("p", data.note)); if (data.disabledReason) result.append(node("p", data.disabledReason));
      if (!data.selected.length && !data.omitted.length && !data.disabledReason) result.append(node("p", "No characters are likely to be included for this input."));
      for (const item of data.selected) result.append(node("p", `Included: ${item.name} · ${item.reason.replaceAll("_", " ")}`));
      if (data.omitted.length) {
        const names = new Map<string, string>(); let cursor: string | undefined;
        try { do { const page = await options.api.list(campaign, { limit: 50, ...(cursor ? { cursor, expectedRevision: data.castRevision } : {}) }); if (page.revision !== data.castRevision) break; for (const person of page.characters) names.set(person.id, person.name); cursor = page.nextCursor ?? undefined; } while (cursor); } catch { /* The estimate is still useful if names cannot be loaded. */ }
        if (!(current(token))) return;
        for (const item of data.omitted) result.append(node("p", `Omitted: ${names.get(item.characterId) ?? "Character unavailable"} · ${item.reason.replaceAll("_", " ")}`));
      } } catch { result.replaceChildren(node("p", "Estimate unavailable.")); } }), result);
  }
  /** What the reading of earlier turns does by itself. Empty when it needs no word: all is read, it is off, or the player cancelled it. */
  function readingAlert(): HTMLElement[] {
    const state = scanData?.automatic?.state, view = storyReading(scanData?.automatic, scanData?.scan ?? null);
    if (!view || !state || state === "up_to_date" || state === "stopped") return [];
    const token = epoch, line = node("p", view.text); line.dataset.storyReading = state; line.setAttribute("aria-live", "polite");
    if (view.moving) watchReading(token, line);
    if (!view.action) return [line];
    const feedback = node("p"); feedback.setAttribute("role", "status");
    const start = button(view.action, async () => {
      start.disabled = true;
      try {
        await options.api.scans!.readEarlier(campaign);
        if (current(token)) await loadRoster(undefined, undefined, true, true);
      } catch (error) {
        if (!current(token)) return;
        feedback.textContent = castTrackingOffMessage(error) ?? message(error); start.disabled = false;
      }
    });
    return [line, start, feedback];
  }
  /** Draws the list again under the player's hands: the focused control and the open tools stay as they are. */
  async function redrawRoster(token: number) {
    const active = document.activeElement, focused = active && active.id !== "cast-search" && dialog.contains(active) ? { tag: active.localName, id: active.id, text: active.textContent } : null;
    const toolsOpen = dialog.querySelector<HTMLDetailsElement>(".cast-roster-tools")?.open === true;
    await loadRoster(undefined, undefined, true, true);
    if (epoch !== token + 1 || !rosterVisible) return;
    const tools = dialog.querySelector<HTMLDetailsElement>(".cast-roster-tools");
    if (tools && toolsOpen) tools.open = true;
    if (!focused || (document.activeElement && document.activeElement !== document.body)) return;
    if (focused.id === "cast-title") { focusTitle(); return; }
    [...dialog.querySelectorAll<HTMLElement>(focused.tag)].find(item => item.id === focused.id && item.textContent === focused.text)?.focus({ preventScroll: true });
  }
  /** Keeps the reading sentence current, and draws the list again when characters may have been found. */
  function watchReading(token: number, line: HTMLElement) {
    const live = () => current(token) && rosterVisible && line.isConnected;
    setTimeout(async () => {
      if (!live()) return;
      const before = scanData, latest = document.hidden ? null : await options.api.scans!.latest(campaign).catch(() => null);
      if (!live()) return;
      if (!latest) { watchReading(token, line); return; }
      const changed = latest.automatic?.state !== before?.automatic?.state || latest.scan?.id !== before?.scan?.id
        || latest.scan?.completeTurns !== before?.scan?.completeTurns || latest.automatic?.problem !== before?.automatic?.problem;
      // A list that is drawn again closes a choice the player is making and goes back to its first page, so it waits then.
      const active = document.activeElement, choosing = active?.id !== "cast-search" && dialog.contains(active) && active!.matches("input, select, textarea, wa-input, wa-select, wa-checkbox, wa-textarea");
      if (changed && !choosing && !moreShown) { await redrawRoster(token); return; }
      const text = storyReading(latest.automatic, latest.scan)?.text;
      if (text && line.textContent !== text) line.textContent = text;
      watchReading(token, line);
    }, READING_POLL_MS);
  }
  /** The untracked range, its diagnostic, recovery and Retry character tracking; both hosts show them. */
  function trackingAlerts(toolStatus: (text: string) => HTMLElement): HTMLElement[] {
    const reading = readingAlert();
    if (reading.length) return reading;
    const alerts: HTMLElement[] = [];
    if (!discovery?.firstGap) return alerts;
    const range = untrackedRangeText(discovery);
    if (range) { const line = node("p", range); line.dataset.untrackedRange = ""; alerts.push(line); }
    const reason = castScanRecovery(discovery, list!.boundary.turnNumber).diagnostic;
    toolStatus(`First tracking gap: turn ${discovery.firstGap.turnNumber} (${discovery.firstGap.status.replaceAll("_", " ")}).${reason ? ` ${reason}` : ""}`);
    if (recovery?.kind === "scan" && recovery.scanId && recovery.scanStatus !== "cancelled") alerts.push(button("Open tracking recovery", () => { void loadScan(recovery!.scanId!); }));
    if (discovery.state === "failed" && discovery.firstGap.diagnosticCode === "source_requires_manual_scan") {
      toolStatus("This turn exceeds automatic tracking limits. Review or add its characters manually.");
    } else if (discovery.enabled && discovery.state === "failed" && discovery.firstGap.jobId && recovery?.kind === "forward" && recovery.jobId === discovery.firstGap.jobId) {
      const jobId = discovery.firstGap.jobId, token = epoch;
      const request = { expectedCastRevision: list!.revision, expectedBoundary: list!.boundary, idempotencyKey: crypto.randomUUID() };
      const feedback = node("p"); feedback.setAttribute("role", "status");
      const retry = button("Retry character tracking", () => { void submitRetry(); }, !enabled || options.generationActive());
      async function submitRetry() {
        if (!current(token) || !enabled || options.generationActive() || retry.disabled) return;
        retry.disabled = true; feedback.textContent = "Preparing character tracking retry…";
        try {
          await options.api.retryDiscovery(campaign, jobId, request);
          if (current(token)) await loadRoster();
        } catch (error) {
          if (!current(token)) return;
          const code = (error as { statusCode?: number }).statusCode;
          feedback.textContent = castTrackingOffMessage(error) ?? (code === 409
            ? "The story or cast changed, or generation is active. Refresh characters before retrying."
            : code === 503 ? "Character tracking could not restart. Check the text provider settings and tracking availability, then try again. Your story is saved."
              : "Could not confirm the character tracking retry. Try again to check the same request. Your story is saved.");
          retry.disabled = code === 409 || !enabled || options.generationActive();
        }
      }
      alerts.push(retry, feedback);
    }
    return alerts;
  }
  const upgradeNotice = () => matchingSettingView(characterMatching, characterMatching?.setting ?? null).upgradeNotice;
  /** Draws the upgrade notice, or takes it away; `saved` then says what was chosen. Focus that was in it moves to `focus`, or to the title. */
  function drawMatchingNotice(saved = "", focus?: CharacterMatchingSetting) {
    if (!matchingNotice?.body.isConnected) return;
    const { body, result } = matchingNotice, answer = matchingAnswers.get(campaign), active = document.activeElement;
    const focusHere = focus !== undefined && (!active || active === document.body || active === dialog) || body.contains(active), shown = matchingNotice.shown = upgradeNotice();
    const choices = ([["Keep automatic", "confident_v3"], ["Always ask", "strict"]] as const).map(([text, value]) => ({ value, control: button(text, () => { void answerMatching(value); }, answer?.saving) }));
    body.replaceChildren(...(shown ? [node("p", CHARACTER_MATCHING_UPGRADE_NOTICE), ...choices.map(choice => choice.control)] : []));
    // An error no longer matters once the campaign has a choice.
    result.textContent = answer?.saving ? "Saving…" : answer?.problem && !characterMatching?.setting ? answer.problem : saved;
    if (!focusHere || answer?.saving) return;
    const target = shown ? choices.find(choice => choice.value === focus)?.control : undefined;
    if (target) target.focus(); else if (!shown) focusTitle();
  }
  async function answerMatching(value: CharacterMatchingSetting) {
    const id = campaign, answer = matchingAnswers.get(id) ?? { saving: false, problem: "", saved: null };
    if (answer.saving) return;
    matchingAnswers.set(id, answer); answer.saving = true; answer.problem = ""; drawMatchingNotice();
    try {
      if (await syncLock()) { await options.api.setCharacterMatching(id, value); answer.saved = value; }
      else answer.problem = locked() ? GENERATION_LOCK : "Your choice was not saved. Try again.";
    } catch (error) { answer.problem = isGenerationConflict(error) ? GENERATION_LOCK : `Your choice was not saved: ${message(error)}`; }
    answer.saving = false;
    if (answer.saved && campaign === id) characterMatching = matchingOf(value);
    if (answer.saved) options.onMatchingChanged?.(id, value);
    if (campaign === id) drawMatchingNotice(answer.saved ? `Saved: ${characterMatchingLabel(value)}. You can change this in the campaign settings.` : "", value);
  }
  /** Leaves the list for a screen that adds someone; true when it may be drawn. The list goes first, so a search that is still waiting cannot run and take the screen away. */
  async function leaveListToAdd(title: string): Promise<boolean> {
    rosterVisible = false; const token = ++epoch; shell(title); dialog.append(button("Back to characters", () => { void loadRoster(); }));
    const line = status("Loading…"); focusTitle();
    await syncLock();
    if (!current(token)) return false;
    if (locked()) { line.textContent = GENERATION_LOCK; return false; }
    line.remove(); return true;
  }
  function renderRoster() {
    const activeSearch = dialog.querySelector<HTMLElement>("#cast-search");
    const searching = activeSearch !== null && document.activeElement === activeSearch, cursor = searching ? readCursor(activeSearch) : null;
    shell("Characters");
    const tools = node("div");
    const toolStatus = (text: string) => { const p = node("p", text); p.setAttribute("role", "status"); tools.append(p); return p; };
    const trackingLine = trackingSettingView(characterTracking, characterTracking?.setting ?? null).statusLine;
    if (trackingLine) toolStatus(trackingLine).dataset.characterTrackingStatus = "";
    const narrator = castNarratorNotice(narratorState, campaign);
    if (narrator) {
      const note = toolStatus(narrator.text);
      if (narrator.href) { const link = node("a", narrator.label); link.href = narrator.href; note.append(" ", link); }
    }
    const alerts = trackingAlerts(toolStatus);
    tools.append(button("Refresh characters", () => { void loadRoster(); }), button("Likely included for this input", previewContext));
    if (scanData && (scanData.capabilities.castBackfill || scanData.scan)) tools.append(button("Scan earlier story", () => { void loadScan(); }));
    toolStatus(attentionSummary()).dataset.castAttention = "";
    const secondaryActions: HTMLElement[] = [button("Matched automatically", loadMatches)];
    if (list?.capabilities.castPresets && options.api.worldChoices && options.api.fromWorldPreview && options.api.fromWorld) {
      secondaryActions.push(button("Add from world", async () => {
        if (!await leaveListToAdd("Add from world")) return;
        const host = node("section"); dialog.append(host);
        await renderWorldCastPicker(host, { worldChoices: options.api.worldChoices!, fromWorldPreview: options.api.fromWorldPreview!, fromWorld: options.api.fromWorld! },
          campaign, syncLock, id => void openDetail(id));
      }, !enabled));
    }
    if (options.api.sceneSuggestions && options.api.createSceneCharacter) secondaryActions.push(button("New character for this scene", () => { void openScene(); }, !enabled));
    const filters = characterFilterChips(list?.recentWindow, list?.capabilities.castLifecycle !== undefined).map(chip => [chip.value, chip.label] as [CharacterFilter, string]);
    const notice = node("div"), result = node("p"), host = node("div"); notice.className = "cast-matching-notice"; result.setAttribute("role", "status");
    matchingNotice = { body: node("div"), result, shown: false }; notice.append(matchingNotice.body, result); dialog.append(notice, host); drawMatchingNotice();
    const counts = attention && Object.values(attention).every(value => value !== null) ? Object.values(attention).reduce<number>((sum, value) => sum + (value ?? 0), 0) : null;
    rosterView = renderCastRoster(host, { characters: list!.characters, attention: Object.fromEntries((list!.attention ?? []).map(item => [item.characterId, { review: item.review, conflict: item.conflict, ...(item.reviewCount === undefined ? {} : { reviewCount: item.reviewCount }), ...(item.conflictCount === undefined ? {} : { conflictCount: item.conflictCount }) }])),
      tracking: discovery, attentionTotal: counts, filters, filter, query, secondaryActions, tools: [tools], alerts, cards: { context: characterContext() },
      // The list does not read the server's lock again, so only the host's own lock turns Add off. The click reads the lock.
      canAdd: enabled && !options.generationActive(),
      addDisabledReason: !enabled ? EDITING_OFF_REASON : GENERATION_LOCK,
      onInput(typed) { epoch++; query = typed; },
      onQuery(nextQuery, nextFilter) { query = nextQuery; filter = nextFilter; workspace.setQuery(query, filter); void loadRoster(undefined, undefined, true); },
      onOpen(id) { void openDetail(id); }, onAttention() { void loadAttention(); },
      onAdd() { void leaveListToAdd("Add character").then(open => { if (open) renderAddForm(); }); }
    });
    const { search } = rosterView; search.id = "cast-search";
    if (searching) { search.focus({ preventScroll: true }); restoreCursor(search, cursor); }
    // The cursor belongs to the search that was shown. Text typed since then starts a new list.
    const shown = query;
    if (list!.nextCursor) dialog.append(button("Load more characters", () => { void loadRoster(query === shown && list?.nextCursor || undefined); }));
  }
  async function openScene() {
    if (!await leaveListToAdd("New character for this scene")) return;
    const token = epoch, host = node("section"); dialog.append(host);
    const changed = (error: unknown) => (error as { statusCode?: number })?.statusCode === 409 && !isGenerationRefusal(error);
    renderSceneCharacters(host, {
      async blocked() { return await syncLock() ? null : GENERATION_LOCK; },
      async suggest(direction) {
        const { revision, boundary } = await options.api.list(campaign);
        return options.api.sceneSuggestions!(campaign, { expectedCastRevision: revision, expectedBoundary: boundary, ...(direction ? { direction } : {}) });
      },
      async add(suggestion, fence) {
        writes++; let created: string;
        try { created = (await options.api.createSceneCharacter!(campaign, { ...fence, idempotencyKey: operationKey("scene-character", [suggestion, fence]), suggestion })).character.id; } finally { writes--; }
        if (!current(token)) return;
        operationKeys.clear(); await openDetail(created, toRoster, `${suggestion.name} was added. They stay pinned until the story mentions them.`);
      },
      explain: error => changed(error) ? "The cast or the story changed. Suggest again." : message(error)
    });
  }
  /** Only a name is needed to add someone; the rest is edited on their page. */
  function renderAddForm() {
    rosterVisible = false; const token = ++epoch; shell("Add character");
    const host = node("div"), entry = node("form"); entry.className = "cast-add"; dialog.append(host);
    const input = createField(document, "Name", { maxLength: 200, required: true }); input.id = "cast-name";
    const warning = node("p"), problem = node("p"); warning.setAttribute("role", "status"); problem.setAttribute("role", "alert"); problem.tabIndex = -1;
    const save = createButton(document, "Save character", { kind: "primary", submit: true, disabled: true }); save.id = "cast-save";
    let busy = false;
    const show = () => { save.disabled = busy || !input.value.trim(); input.readonly = busy; };
    /** Shows whether the name is taken, and returns it. */
    const checkName = () => {
      const name = normalizeCastAlias(input.value);
      const taken = Boolean(name) && (list?.characters ?? []).some(person => [person.name, ...person.aliases].some(value => normalizeCastAlias(value) === name));
      warning.textContent = taken ? "A character with this name already exists. You can still save." : ""; return taken;
    };
    input.addEventListener("input", () => { checkName(); show(); });
    /** The list that a search left unread when the form opened. Save waits for it, and reads again after a failure. */
    let reading: Promise<List> | null = null;
    const readList = () => reading ??= options.api.list(campaign).then(latest => { if (current(token)) { list = latest; checkName(); } return latest; }).finally(() => { reading = null; });
    if (!list) readList().catch(() => { /* Save reads it again and reports the problem. */ });
    entry.append(node("p", "Only a name is required. Add details on the character's page."), input, warning, problem, save);
    entry.addEventListener("submit", event => { event.preventDefault(); void submit(); });
    host.append(button("Back to characters", () => requestNavigation(() => { void loadRoster(); })), entry); input.focus({ preventScroll: true });
    guardForm(host, () => Boolean(input.value.trim()), "Discard the new name?");
    async function submit() {
      const name = input.value.trim();
      if (!name || busy) return;
      let created: string | null = null;
      busy = true; writes++; show(); problem.textContent = "";
      try {
        if (!await syncLock()) { if (current(token)) problem.textContent = GENERATION_LOCK; return; }
        if (!current(token)) return;
        if (!list) {
          await readList();
          // The name could not be checked while it was typed, so a taken one is shown before it is saved.
          if (!current(token) || checkName()) return;
        }
        const { revision, boundary } = list!, fence = { expectedCastRevision: revision, expectedBoundary: boundary };
        const result = await options.api.create(campaign, { ...fence, idempotencyKey: operationKey("create", [name, fence]), name, aliases: [], profile: {} });
        if (!current(token)) return;
        operationKeys.clear(); created = result.character.id;
      } catch (error) {
        if (!current(token)) return;
        const { statusCode: code, domainCode } = error as { statusCode?: number; domainCode?: string | null };
        // A removed character keeps its name, so saving the same name again can never work.
        problem.textContent = domainCode === "cast_character_removed"
          ? `A removed character already has this name. Use another name${options.api.lifecycle && list?.capabilities.castLifecycle ? ", or restore that character from the Removed filter" : ""}.`
          : code === 409 ? "The cast changed, or generation is active. Your name is kept; save again to add the character." : message(error);
        if (code === 409) { try { const latest = await options.api.list(campaign); if (current(token)) list = latest; } catch { /* The next save reports it. */ } }
        problem.focus({ preventScroll: true });
      } finally { busy = false; writes--; show(); }
      if (created) { form = null; await openDetail(created); }
    }
  }
  const toRoster: PageBack = { label: "Back to characters", action: () => { void loadRoster(); } };
  /** `notice` says what led here. It shows on the page, or beside the error when the character cannot be read. */
  async function openDetail(id: string, back: PageBack = toRoster, notice = "", suggestions = false): Promise<number | undefined> {
    if (writes > 0 || leaving) return;
    if (unsaved().length) { requestNavigation(() => { void openDetail(id, back, notice, suggestions); }); return; }
    rosterVisible = false; workspace.select(id);
    const token = ++epoch; shell("Character"); status("Loading character…");
    try {
      const [detail] = await Promise.all([options.api.detail(campaign, id) as Promise<Detail>, readLock(), readPointOfView()]);
      if (!current(token)) return;
      enabled = detail.capabilities?.castEditing ?? enabled;
      const state = detail.character.origin.kind === "protagonist" ? await options.loadState(campaign) : null;
      if (!current(token)) return;
      renderPage(campaignSubject(detail), state ? statsOf(state) : [], null, back);
      focusTitle(); dialog.querySelector(".cast-page-feedback")!.textContent = notice;
      if (suggestions) fleshOut?.show();
      options.onShown?.();
      return token;
    } catch (error) {
      if (!current(token)) return;
      shell("Character"); if (notice) status(notice); status(`Could not load this character: ${message(error)}`);
      dialog.append(button(back.label, back.action)); focusTitle();
    }
  }
  /** Cast editing off: the Starting Character's own page, where only its profile can be saved. */
  async function openStartingOnly() {
    startingOnlyMode = true; workspace.close(); rosterVisible = false; const token = ++epoch; shell("Characters"); status("Loading character…");
    try {
      const [detail, state] = await Promise.all([findStarting().then(id => options.api.detail(campaign, id)), options.loadState(campaign), readLock()]);
      if (!current(token)) return;
      renderPage(startingSubject(startingProfileOf(detail)), statsOf(state), detail);
      options.onShown?.();
    } catch (error) {
      if (!current(token)) return;
      shell("Characters"); status(`Could not load this character: ${message(error)}`);
      dialog.append(button("Retry loading", () => { void openStartingOnly(); }));
    }
  }
  async function findStarting(): Promise<string> {
    const starting = (await options.api.list(campaign, { filter: "main", limit: 1 })).characters.find(person => person.origin.kind === "protagonist");
    if (!starting) throw new Error("This campaign has no Starting Character.");
    return starting.id;
  }
  /** Opens the Starting Character's page. The loaded list may not hold its entry. */
  async function openStarting() {
    const entry = list?.characters.find(person => person.origin.kind === "protagonist");
    if (entry) { await openDetail(entry.id); return; }
    rosterVisible = false; const token = ++epoch; shell("Character"); status("Loading character…");
    try {
      const id = await findStarting();
      if (current(token)) await openDetail(id);
    } catch (error) {
      if (!current(token)) return;
      shell("Character"); status(`Could not load this character: ${message(error)}`);
      dialog.append(button("Back to characters", () => { void loadRoster(); }));
    }
  }
  /** A change of the profile alone, as the one save the server has for it. */
  function profileSave(at: CastDetail, { expectedRevision, ...profile }: CampaignCharacterProfileUpdate): Extract<SheetRequest, { endpoint: "startingProfile" }> {
    const fence = { expectedCastRevision: at.revision, expectedBoundary: at.boundary, expectedProfileRevision: expectedRevision };
    return { endpoint: "startingProfile", body: editStartingProfileSchema.parse({ ...fence, ...profile, idempotencyKey: operationKey("starting-profile", [campaign, fence, profile]) }) };
  }
  async function sendSheetRequest(characterId: string | null, request: SheetRequest) {
    if (!characterId || request.endpoint === "profile") throw new Error("Character editing is unavailable.");
    if (request.endpoint === "startingProfile") {
      if (!options.api.editStartingProfile) throw new Error("Character editing is unavailable.");
      return await options.api.editStartingProfile(campaign, characterId, request.body);
    }
    if (request.endpoint === "editAuthoredProfile") {
      if (!options.api.editAuthoredProfile) throw new Error("Character editing is unavailable.");
      return await options.api.editAuthoredProfile(campaign, characterId, request.body);
    }
    return await options.api.edit(campaign, characterId, request.body);
  }
  /** `startingOnly` is the Starting Character's cast record when cast editing is off. The page does not show it: it only fences the profile saves. */
  function renderPage(initial: CampaignSubject, initialStats: { name: string; value: number }[], startingOnly: CastDetail | null, back = toRoster) {
    let subject = initial, record = startingOnly, refreshes = 0;
    /** Failed writes from the page, and how many of them `subject` was read after. Until it has caught up, Remove on an alias and the match rows read before they write. */
    let failedWrites = 0, readAfter = 0, lastWriteError: unknown = null;
    const unread = () => readAfter < failedWrites;
    const detail = subject.detail as Detail | null, characterId = detail?.character.id ?? null;
    const nameOf = (value: CampaignSubject) => value.origin === "starting" ? value.profile.name : value.detail.character.name;
    shell(nameOf(subject)); dialog.classList.add("cast-sheet-layout");
    const token = epoch, stillCurrent = () => current(token) && dialog.open;
    let organizer: ReturnType<typeof organizeProfileAction> | null = null;
    /** What the page is drawn with. Organize with AI always shows the same lock as the page. */
    const pageContext = () => { const next = characterContext(startingOnly ? true : enabled); organizer?.setLocked(next.generationActive); return next; };
    const capabilities = detail?.capabilities ?? list?.capabilities;
    if (startingOnly) status(CAST_EDITING_OFF);
    else {
      const sidebar = node("nav"); sidebar.className = "cast-sheet-roster"; sidebar.setAttribute("aria-label", "Characters");
      const switcher = node("details");
      switcher.open = window.matchMedia?.("(min-width: 900px)").matches ?? true;
      switcher.append(node("summary", "Switch character"));
      sidebar.append(switcher);
      const visible = list?.characters ?? [];
      const people = !detail || visible.some(person => person.id === detail.character.id) ? visible : [...visible, detail.character];
      for (const person of people) {
        const entry = button(person.name, () => requestNavigation(() => { void openDetail(person.id); }));
        if (person.id === characterId) entry.setAttribute("aria-current", "true");
        switcher.append(entry);
      }
      dialog.append(sidebar, button(back.label, () => requestNavigation(back.action)));
      if (detail) dialog.append(node("p", castActivityText(detail.character)));
    }
    const feedback = node("p"); feedback.setAttribute("role", "status"); feedback.className = "cast-page-feedback";
    const host = node("div"); dialog.append(feedback, host);
    const title = (value: CampaignSubject) => { const heading = dialog.querySelector<HTMLElement>("#cast-title"); if (heading) heading.textContent = nameOf(value); };
    async function load(): Promise<{ subject: CampaignSubject; record: CastDetail | null }> {
      if (record) { const latest = await options.api.detail(campaign, record.character.id); return { subject: startingSubject(startingProfileOf(latest)), record: latest }; }
      if (!characterId) return { subject, record };
      const [next] = await Promise.all([options.api.detail(campaign, characterId) as Promise<Detail>, readPointOfView()]);
      enabled = next.capabilities?.castEditing ?? enabled;
      return { subject: campaignSubject(next), record };
    }
    /** Loads the character and makes it the page's subject, unless `wanted` says no by then. A read that started before a failed write does not count as read after it. */
    async function reread(wanted = () => true): Promise<boolean> {
      const seen = failedWrites, fresh = await load();
      if (!wanted()) return false;
      ({ subject, record } = fresh); readAfter = seen; if (stillCurrent()) title(subject); return true;
    }
    /** The subject as the write left it, so Undo is fenced to the write's own revisions; a later refresh fills in the rest. */
    function written(request: SheetRequest, result: unknown): CampaignSubject {
      if (record) { record = { ...record, ...result as EditStartingProfileResult }; return startingSubject(startingProfileOf(record)); }
      const next = castWritten(result as CastWriteResult | undefined);
      if (request.endpoint !== "startingProfile" || next.origin !== "starting" || !next.detail) return next;
      const { startingProfile } = result as EditStartingProfileResult;
      return campaignSubject({ ...next.detail, startingProfile });
    }
    function castWritten(saved: CastWriteResult | undefined): CampaignSubject {
      if (!subject.detail || !saved?.character) return subject;
      return { ...subject, detail: { ...subject.detail, revision: saved.revision, boundary: saved.boundary, character: saved.character } } as CampaignSubject;
    }
    /** Refreshes after a successful write unless a newer write or reload has started; a failed write keeps its fence for Compare latest. */
    function refreshLater() {
      const sequence = ++refreshes;
      void reread(() => sequence === refreshes && stillCurrent()).then(read => { if (read) { const restoreFocus = keepFocus(dialog); page?.update(subject, pageContext()); fleshOut?.refresh(); automation?.refresh(); void photo?.refresh(); restoreFocus(); } }).catch(() => { /* The page keeps what the write returned. */ });
    }
    /** Every failed write from the page. One refused for a generation shows the lock at once. */
    function writeFailed(error: unknown) {
      failedWrites++; lastWriteError = error;
      if (isGenerationRefusal(error)) { lockedByServer = true; if (stillCurrent()) pushLock?.(); }
    }
    async function write(sheetRequest: SheetRequest): Promise<{ subject: CampaignSubject }> {
      writes++; refreshes++; feedback.textContent = "";
      try {
        const request = sheetRequest.endpoint === "profile" ? profileSave((record ?? subject.detail)!, sheetRequest.body) : sheetRequest;
        const result = await sendSheetRequest(record?.character.id ?? characterId, request);
        subject = written(request, result); title(subject);
        if (subject.origin === "starting" && request.endpoint === "startingProfile") options.onProfileSaved?.(campaign, subject.profile);
        if (stillCurrent() && writes === 1) refreshLater();
        return { subject };
      } catch (error) { writeFailed(error); throw error; } finally { writes--; }
    }
    /** A write of the character that is not a sheet request. `saved` adjusts the character before it is read again. */
    async function castWrite(send: () => Promise<CastWriteResult>, saved?: (next: Detail) => Detail): Promise<{ subject: CampaignSubject }> {
      writes++; refreshes++; feedback.textContent = "";
      try {
        subject = castWritten(await send());
        if (saved && subject.detail) subject = { ...subject, detail: saved(subject.detail as Detail) } as CampaignSubject;
        title(subject); if (stillCurrent() && writes === 1) refreshLater();
        return { subject };
      } catch (error) { writeFailed(error); throw error; } finally { writes--; }
    }
    /** The fences and the key of such a write. The same request sent again has the same key. */
    const castFence = (operation: string, payload: unknown) => { const { revision, boundary } = subject.detail!; return { expectedCastRevision: revision, expectedBoundary: boundary, idempotencyKey: operationKey(operation, [campaign, characterId, payload, revision, boundary]) }; };
    const lifecycle = options.api.lifecycle, lifecycleAvailable = Boolean(lifecycle && capabilities?.castLifecycle);
    function launch(action: Parameters<typeof showLifecycle>[0], target: CastDetail, mergeEventId?: string) {
      if (!lifecycle || !lifecycleAvailable) return;
      requestNavigation(() => showLifecycle(action, {
        api: lifecycle, campaign, detail: target, list: options.api.list, lock: syncLock, ...(mergeEventId ? { mergeEventId } : {}),
        finished(id, notice) {
          if (!id) void loadRoster(undefined, notice);
          else void openDetail(id, back).then(() => { if (dialog.open) status(notice); });
        }
      }));
    }
    /** A merged character's Undo merge runs on the character it was merged into. */
    async function undoMerge(source: CastDetail) {
      const targetId = source.character.mergedIntoCharacterId;
      if (!targetId) return;
      try {
        const target = await options.api.detail(campaign, targetId);
        if (!stillCurrent()) return;
        const merge = target.character.activeMerges?.find(item => item.sourceCharacterId === source.character.id);
        if (!merge?.canUndo) { feedback.textContent = "This merge can no longer be undone."; return; }
        launch("unmerge", target, merge.mergeEventId);
      } catch (error) { if (stillCurrent()) feedback.textContent = message(error); }
    }
    async function toggle(key: "pinned" | "ignored") {
      if (!subject.detail || writes > 0) return;
      if (await readLock()) { if (stillCurrent()) pushLock?.(); return; }
      if (!stillCurrent()) return;
      const planned = sectionRequest(subject, [{ kind: "toggle", key, value: !subject.detail.character[key] }], pageContext(), crypto.randomUUID());
      if (!planned.ok) { feedback.textContent = planned.reason; return; }
      try { const result = await write(planned.request); if (stillCurrent()) page?.update(result.subject, pageContext()); }
      // The page itself shows a refusal for a generation.
      catch (error) { if (stillCurrent() && !isGenerationRefusal(error)) feedback.textContent = (error as { statusCode?: number }).statusCode === 409 ? "This character changed. Review the latest values and try again." : message(error); }
    }
    function onAction(action: (typeof CHARACTER_ACTIONS)[number]) {
      const current = subject.detail;
      if (!current) return;
      if (action === "pin") void toggle("pinned");
      else if (action === "ignore") void toggle("ignored");
      else if (action === "undoMerge") void undoMerge(current);
      else launch(action === "addToWorldDraft" ? "promote" : action, current);
    }
    const retraction = characterId && subject.origin !== "starting" && capabilities?.castObservationDecisions ? {
      async preview(id: string) {
        const shown = subject.detail!, request = retractionRequest(shown, id, operationKey("retract", [characterId, id, shown.revision]));
        const result = await options.api.previewObservationDecision(campaign, characterId, id, request);
        const observation = shown.observations.find(item => item.id === id);
        return { currentValue: result.currentValue, projectedValue: result.projectedValue, quote: observation?.evidence.kind === "turn" ? observation.evidence.quote : "", turn: observation?.evidence.kind === "turn" ? observation.evidence.turnNumber : 0 };
      },
      async apply(id: string) {
        const shown = subject.detail!;
        writes++; refreshes++;
        try {
          await options.api.applyObservationDecision(campaign, characterId, id, retractionRequest(shown, id, operationKey("retract", [characterId, id, shown.revision])));
          await reread(); return { subject };
        } catch (error) { writeFailed(error); throw error; } finally { writes--; }
      }
    } : null;
    const learnedAliases = characterId ? {
      async forget(alias: string) {
        if (writes > 0) throw new Error("Another change is being saved.");
        writes++; refreshes++;
        try {
          if (unread()) {
            await reread();
            if (!subject.detail!.character.learnedAliases?.some(entry => entry.alias === alias)) return { subject };
          }
          const { revision, boundary, character } = subject.detail!;
          subject = castWritten(await options.api.forgetAlias(campaign, characterId, { expectedCastRevision: revision, expectedBoundary: boundary, expectedCharacterRevision: character.revision, alias,
            idempotencyKey: operationKey("forget-alias", [campaign, characterId, alias, revision, boundary, character.revision]) }));
          try { await reread(); } catch { /* The page keeps what the write returned. */ }
          return { subject };
        } catch (error) { writeFailed(error); throw error; } finally { writes--; }
      }
    } : null;
    /** Not this person on one of the page's matches. Once the request was sent, saved or not, the character is read again. */
    async function undoMatch(eventId: string) {
      let notice: string, left = false;
      writes++; host.setAttribute("inert", ""); feedback.textContent = "Undoing…"; for (const item of matchButtons) item.disabled = true;
      try {
        if (!await syncLock()) {
          host.removeAttribute("inert"); feedback.textContent = "";
          if (stillCurrent()) { pushLock?.(); host.querySelector<HTMLElement>(`.character-page-lock ${BUTTON_SELECTOR}`)?.focus(); }
          return;
        }
        refreshes++;
        if (unread()) await reread();
        const { revision, boundary, character } = subject.detail!, name = nameOf(subject);
        const result = await options.api.detachAttachment(campaign, character.id, eventId, { expectedCastRevision: revision, expectedBoundary: boundary, expectedCharacterRevision: character.revision,
          idempotencyKey: operationKey("detach", [campaign, character.id, eventId, revision, boundary, character.revision]) });
        operationKeys.clear();
        const kept = new Set(result.character.learnedAliases?.map(entry => entry.alias));
        left = result.character.removed === true && !character.removed;
        notice = matchUndoMessage(name, character.learnedAliases?.find(entry => !kept.has(entry.alias))?.alias ?? null, left);
      } catch (error) {
        notice = isGenerationConflict(error) ? GENERATION_LOCK : isReviewConflict(error) ? "The story or characters changed, so this match was not undone. Check it and try again." : "Could not confirm the undo. Check the match and try again.";
      } finally { writes--; }
      if (!stillCurrent()) return;
      if (!left) { await openDetail(characterId!, back, notice); return; }
      await loadRoster(undefined, notice);
      if (rosterVisible && dialog.open) focusTitle();
    }
    const matchButtons: ButtonControl[] = [];
    const mergeButtons: { item: ButtonControl; canUndo: boolean }[] = [];
    let refreshFacts: ((editable: boolean) => void) | null = null;
    /** The match rows, Undo merge and the facts under Sources follow the generation lock. */
    const refreshRows = () => {
      for (const item of matchButtons) item.disabled = !enabled || locked();
      for (const { item, canUndo } of mergeButtons) item.disabled = locked() || !canUndo;
      refreshFacts?.(enabled && !locked());
    };
    /** Flesh out: suggestions for blank fields. The chosen ones are saved as ordinary edits, with one Undo. */
    function renderFleshOut(): ReturnType<typeof createFleshOutPanel> | null {
      const shown = subject.detail;
      if (!shown || !characterId || !options.api.fleshOutPreview || shown.character.removed || shown.character.mergedIntoCharacterId) return null;
      const pageFields = () => buildCharacterPage(subject, pageContext()).sections.flatMap(section => section.fields);
      const labelOf = (path: string) => pageFields().find(field => field.path === path)?.label ?? fieldLabel(path);
      /** A refusal leaves the shown character stale; read it again so the next attempt is fenced to the latest. */
      const explain = async (error: unknown, fallback: string) => {
        const problem = error as { statusCode?: number; domainCode?: string };
        if (problem?.statusCode === 409 && !isGenerationRefusal(error) && stillCurrent()) {
          try { if (await reread(stillCurrent)) page?.update(subject, pageContext()); } catch { /* The next attempt reports the problem. */ }
        }
        if (problem?.domainCode === "cast_model_unverified") return message(error);
        return problem?.domainCode === "cast_draft_evidence_changed" ? STALE_EVIDENCE : problem?.statusCode === 409 && !isGenerationRefusal(error) ? "This character changed. Generate the values again." : fallback;
      };
      const withoutRun = ({ fleshOut: _answered, ...next }: Detail): Detail => next;
      return createFleshOutPanel(document, {
        value: path => { const value = pageFields().find(field => field.path === path)?.value ?? ""; return Array.isArray(value) ? value.join("\n") : value; },
        label: labelOf, limit: path => sheetFieldLimit(subject.origin === "starting" ? { kind: "main", profile: subject.profile, detail: subject.detail } : { kind: "cast", detail: subject.detail }, path),
        locked: () => locked() || !enabled || writes > 0, lockedNote: GENERATION_LOCK, openTurn: turn => requestNavigation(() => { closePanel(); void options.navigateToTurn(turn); }),
        explain: error => message(error),
        async suggest(direction) {
          if (await readLock()) { pushLock?.(); throw new Error(GENERATION_LOCK); }
          const { revision, boundary } = subject.detail!;
          try { return await options.api.fleshOutPreview!(campaign, characterId, { expectedCastRevision: revision, expectedBoundary: boundary, ...(direction ? { direction } : {}) }); }
          catch (error) { throw new Error(await explain(error, "Suggestions are unavailable. Check the campaign's text provider, then try again.")); }
        },
        job: () => options.api.resolveFleshOut ? (subject.detail as Detail | null)?.fleshOut ?? null : null,
        async save(choices, jobId) {
          if (jobId) {
            const accept = choices.map(({ path, value }) => ({ path, value }));
            const problem = await page!.apply(choices.map(({ path, value }) => ({ path, label: labelOf(path), value })), { send: () => castWrite(() => options.api.resolveFleshOut!(campaign, jobId, { ...castFence("flesh-out-save", [jobId, accept]), accept }), withoutRun) });
            return problem ? explain(lastWriteError, problem) : null;
          }
          const fences = choices.flatMap(choice => choice.fence ? [choice.fence] : []);
          const problem = await page!.apply(choices.map(({ path, value }) => ({ path, label: labelOf(path), value })), { decorate(request) {
            const body = request.body as { set?: object; setOverrides?: object }, paths = new Set(Object.keys({ ...body.set, ...body.setOverrides }));
            const own = request.endpoint === "startingProfile" ? fences : fences.filter(fence => paths.has(fence.path));
            return own.length ? { ...request, body: { ...request.body, draftEvidenceFences: own } } as SheetRequest : request;
          } });
          return problem ? explain(lastWriteError, problem) : null;
        },
        async dismiss(jobId) {
          if (await readLock()) { pushLock?.(); return GENERATION_LOCK; }
          try {
            await castWrite(() => options.api.resolveFleshOut!(campaign, jobId, { ...castFence("flesh-out-dismiss", jobId), accept: [] }), withoutRun);
            page?.update(subject, pageContext()); return null;
          } catch (error) { return explain(error, "Could not dismiss the suggestions. Please try again."); }
        }
      });
    }
    /** The reference photo. It is not part of the cast journal, so the generation lock does not apply. */
    function renderPhoto(): ReturnType<typeof createPhotoControl> | null {
      const shown = subject.detail?.character;
      if (!shown || !characterId || !options.api.photos || startingOnly || shown.removed || shown.mergedIntoCharacterId) return null;
      return createPhotoControl(document, { port: options.api.photos(campaign, characterId), name: () => nameOf(subject), editable: () => enabled, changed: () => { if (stillCurrent() && writes === 0) refreshLater(); } });
    }
    /** **Auto flesh out**, for a character that the story or the player added, and **Auto photo**. The first makes one call at most, the second two. */
    function renderAutomation(): { region: HTMLElement; refresh(): void } | null {
      const shown = subject.detail?.character;
      if (!shown || !characterId || !options.api.setAutomation || shown.removed || shown.mergedIntoCharacterId) return null;
      const region = node("div"), result = node("p"); region.className = "cast-automation"; result.setAttribute("role", "status");
      const added = !shown.originProfile && (shown.origin.kind === "discovered" || shown.origin.kind === "manual");
      const kinds = [...(added ? [["autoFleshOut", "Auto flesh out", "Suggests details once, for you to review. Makes one provider call."] as const] : []),
        ...(options.api.photos ? [["autoPhoto", "Auto photo", "Makes a portrait if there is no photo. It is made again once, when the story or you describe the appearance later."] as const] : [])];
      if (!kinds.length) return null;
      const inputs = kinds.map(([key, text, about]) => {
        const input = createCheckbox(document, text, false, about); region.append(input);
        input.addEventListener("change", async () => {
          const value = input.checked; for (const item of inputs) item.input.disabled = true; result.textContent = "Saving…";
          try {
            if (await readLock()) { pushLock?.(); throw new Error(GENERATION_LOCK); }
            const expectedCharacterRevision = subject.detail!.character.revision;
            await castWrite(() => options.api.setAutomation!(campaign, characterId, { ...castFence(`automation:${key}`, value), expectedCharacterRevision, [key]: value }));
            if (stillCurrent()) page?.update(subject, pageContext());
            result.textContent = `${text} is ${value ? "on" : "off"}.`;
          } catch (error) {
            if ((error as { statusCode?: number })?.statusCode === 409 && !isGenerationRefusal(error)) { result.textContent = "This character changed. Try again."; refreshLater(); } else result.textContent = message(error);
          }
          if (stillCurrent()) { refresh(); input.focus(); }
        });
        return { key, input };
      });
      region.append(result);
      const refresh = () => { for (const { key, input } of inputs) { input.checked = subject.detail?.character.automation?.[key] === true; input.disabled = !enabled || locked() || writes > 0; } };
      refresh(); return { region, refresh };
    }
    /** Organize with AI, on the Starting Character's page only; the organized profile is saved through the profile authority. */
    function renderOrganize(): { action: HTMLElement; region: HTMLElement } | null {
      if (subject.origin !== "starting" || !options.organizeCharacter || !options.api.editStartingProfile) return null;
      const startingId = (record ?? subject.detail)!.character.id;
      const region = node("section"); region.className = "cast-organize"; region.setAttribute("aria-label", "Organize with AI");
      organizer = organizeProfileAction({ host: region,
        async checkLock() { const held = await readLock(); if (stillCurrent() && page?.locked() !== held) pushLock?.(); return held; },
        async organize() {
          const latest = await options.api.detail(campaign, startingId), { name, profile, revision } = startingProfileOf(latest);
          if (!canOrganize(profile, latest.startingProfile!.legacyCharacterText)) throw new Error("Add notes or story details to this character before organizing it.");
          const result = await options.organizeCharacter!(campaign, startingOrganizeRequest(latest));
          return { ...result, name, current: profile, revision };
        },
        async apply(profile, revision, result) {
          try {
            // The review takes time. Only a change of the profile makes it out of date, not a new story fact.
            const latest = await options.api.detail(campaign, startingId);
            const saved = await write(profileSave(latest, { name: result.name, profile, expectedRevision: revision, editSource: "ai_organized", organizerProtocolVersion: result.protocolVersion }));
            if (stillCurrent()) page?.update(saved.subject, pageContext());
          } catch (error) {
            if (isGenerationRefusal(error)) throw new Error(GENERATION_LOCK);
            throw (error as { statusCode?: number })?.statusCode === 409 ? new Error("This character changed. Organize again to review the latest profile.") : error;
          }
        } });
      return { action: organizer.action, region };
    }
    /** Each header action's region shows right under the page header rather than at the end of the dialog. */
    fleshOut = renderFleshOut(); photo = renderPhoto();
    const tools = [fleshOut, renderOrganize()].filter(item => item !== null);
    const headerActions = tools.map(item => item.action), automation = renderAutomation(), headerRegions = [...(photo ? [photo.element] : []), ...tools.map(item => item.region), ...(automation ? [automation.region] : [])];
    /** The page's lock re-read (Check again, Save) also refreshes Organize with AI, Flesh out and the rows below the page. */
    const checkPageLock = async () => { const held = await readLock(); organizer?.setLocked(held); fleshOut?.refresh(); automation?.refresh(); refreshRows(); return held; };
    page = mountCharacterPage(host, { subject, context: pageContext(), playMode: options.playMode(), stats: initialStats, write, checkLock: checkPageLock, onAction,
      pointOfViewFallback: () => pointOfView?.fallbackName ?? null,
      actionAvailable: action => lifecycleAvailable || !LIFECYCLE_ACTIONS.includes(action),
      ...(headerActions.length || headerRegions.length ? { headerActions, headerRegions } : {}),
      async reload() { refreshes++; await reread(); return { subject }; },
      ...(retraction ? { retraction } : {}), ...(learnedAliases ? { learnedAliases } : {}) });
    pushLock = () => {
      const restoreFocus = keepFocus(dialog);
      page?.update(subject, pageContext()); fleshOut?.refresh(); automation?.refresh(); refreshRows(); restoreFocus();
    };
    if (startingOnly || !detail) return;
    if (lifecycleAvailable) for (const merge of detail.character.activeMerges ?? []) {
      const item = button("Undo merge", () => launch("unmerge", detail, merge.mergeEventId));
      mergeButtons.push({ item, canUndo: merge.canUndo }); dialog.append(node("p", "Merged from " + merge.sourceName), item);
    }
    for (const match of detail.autoMatches) {
      const row = node("section"); row.append(node("p", `${match.confirmed ? "Confirmed by you" : match.basis === "unique_world_name" ? "Unique world name" : "Unique campaign name"} · turn ${match.turnNumber}: “${match.quote}”`));
      const undo = button("Not this person", () => requestNavigation(() => { void undoMatch(match.eventId); }));
      matchButtons.push(undo); row.append(undo); dialog.append(row);
    }
    refreshRows();
    refreshFacts = renderEvidence(detail, capabilities, token, back);
  }
  function fieldLabel(path: string) { return fields.find(([field]) => field === path)?.[1] ?? castComparisonFieldLabel(path); }
  function renderEvidence(detail: CastDetail, capabilities: List["capabilities"] | undefined, token: number, back: PageBack) {
    const details = node("details"), summary = node("summary", "Sources and edit history"); details.id = "cast-sources"; details.append(summary);
    for (const item of [...detail.identityEvents.map((event) => ({ label: `Name: ${event.name}`, evidence: event.evidence })),
      ...detail.overrides.map((override) => ({ label: `Your override: ${fieldLabel(override.field)} — ${override.value || "(blank)"}`, evidence: override.evidence }))]) {
      const row = node("p", item.label); const evidence = item.evidence;
      if (evidence.kind === "turn") {
        row.append(node("span", ` — “${evidence.quote}” `));
        row.append(button(`Turn ${evidence.turnNumber}${evidence.invalidated ? " (replaced)" : ""}`, () => {
          requestNavigation(() => { closePanel(); void options.navigateToTurn(evidence.turnNumber); });
        }, evidence.invalidated === true));
      } else row.append(node("span", evidence.kind === "user" ? ` — Your edit at turn ${evidence.effectiveTurnNumber}` : " — World source"));
      details.append(row);
    }
    const refreshFacts = renderObservationReview({ document, container: details, detail,
      supported: Boolean(capabilities?.castObservationDecisions),
      editing: () => enabled && !locked() && !page?.dirty() && writes === 0, current: () => dialog.open && current(token),
      lock: syncLock,
      preview: (id, request) => options.api.previewObservationDecision!(campaign, detail.character.id, id, request),
      apply: (id, request) => options.api.applyObservationDecision!(campaign, detail.character.id, id, request),
      refresh: async () => { await openDetail(detail.character.id, back); const sources = dialog.querySelector<HTMLDetailsElement>("#cast-sources"); if (sources) { sources.open = true; sources.querySelector<HTMLElement>("summary")?.focus(); } },
      navigate: turn => requestNavigation(() => { closePanel(); void options.navigateToTurn(turn); }) });
    for (const edit of detail.authoredHistory ?? []) {
      for (const [path, value] of Object.entries(edit.set)) details.append(node("p", `Campaign edit at turn ${edit.effectiveTurnNumber}: ${presetFields.find(field => field.path === path)?.label ?? path} — ${Array.isArray(value) ? value.join(", ") : value}`));
      for (const path of edit.reset) details.append(node("p", `Reset at turn ${edit.effectiveTurnNumber}: ${presetFields.find(field => field.path === path)?.label ?? path}`));
    }
    if (detail.unresolvedCandidateIds.length) details.append(node("p", `${detail.unresolvedCandidateIds.length} identity decisions pending.`));
    dialog.append(details);
    return refreshFacts;
  }
  function message(error: unknown) { return error instanceof Error ? error.message : "The request failed. Please try again."; }
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); const keep = dialog.querySelector<HTMLElement>("[data-keep-editing]"); if (keep) keep.click(); else requestClose(); });
  const guardUnload = (event: BeforeUnloadEvent) => { if (unsaved().length) { event.preventDefault(); event.returnValue = ""; } };
  window.addEventListener("beforeunload", guardUnload);
  /** The host is going away (a single-page route change): nothing of the panel outlives it, and unsaved edits are not asked about. */
  function dispose() {
    disposeView(); epoch++; clearInterval(lockPoll); lockPoll = undefined;
    workspace.dispose(); operationKeys.clear();
    if (dialog.open) dialog.close();
    window.removeEventListener("beforeunload", guardUnload); dialog.remove();
  }
  /** `"starting"` opens the Starting Character's page; any other string opens that character. `onShown` reports what is shown. */
  return { requestClose, dispose, async open(target?: string | "starting" | HTMLElement | null, opener?: HTMLElement | null, show: { fleshOut?: boolean } = {}): Promise<void> {
    const id = options.campaignId(); if (!id || dialog.open) return;
    const opening = ++openings;
    const characterId = typeof target === "string" ? target : null;
    const focusTarget = typeof target === "string" ? opener : target;
    if (campaign !== id) { pointOfView = null; pointOfViewReads++; }
    campaign = id; query = ""; filter = "all"; startingOnlyMode = false; reviewChoices = new Map(); returnFocus = focusTarget ?? document.activeElement as HTMLElement | null;
    const answer = matchingAnswers.get(id); if (answer && !answer.saving) answer.problem = "";
    shell("Characters"); dialog.showModal();
    clearInterval(lockPoll); if (options.checkLock) lockPoll = setInterval(() => { void pollLock(); }, 2000);
    if (!options.castEditing()) { await openStartingOnly(); return; }
    workspace.open(campaign); await loadRoster(undefined, undefined, false, characterId !== null);
    if (!dialog.open || opening !== openings || startingOnlyMode || !characterId) return;
    if (characterId === "starting") await openStarting(); else await openDetail(characterId, undefined, "", show.fleshOut === true);
  } };
  /** Story and web-next poll the lock while a character page is open, so a generation that starts shows on it. The poll compares
   * with what the page shows, not with the lock before the read: the host's own `generationActive` can turn on between polls.
   * An answer that comes after the page was left or after a newer read is dropped, and a failed poll keeps the last answer. */
  async function pollLock() {
    if (!page || !dialog.open || writes > 0 || lockReading > 0) return;
    const token = epoch, answer = askLock(), read = lockReads;
    const active = await answer.catch(() => lockedByServer);
    if (!current(token) || !dialog.open || read !== lockReads || writes > 0) return;
    lockedByServer = active;
    if (page?.locked() !== locked()) pushLock?.();
  }
}
