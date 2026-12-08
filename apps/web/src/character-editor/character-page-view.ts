import { keepFocus } from "./keep-focus.js";
import { castPointOfViewEligible, type CastCharacter } from "@infinite-quest/contracts";
import { actionPolicy, isPointOfViewCharacter, type CHARACTER_ACTIONS, type CharacterAction } from "../../../../packages/client-core/src/characters/action-policy.js";
import { characterCard } from "../../../../packages/client-core/src/characters/character-cards.js";
import { buildCharacterPage, situationLine, type PageField, type PageSection } from "../../../../packages/client-core/src/characters/character-page.js";
import { POINT_OF_VIEW_PATH, STARTING_POINT_OF_VIEW_REASON, fieldPolicy, generationLockReason, type CharacterPolicyContext, type PlayMode } from "../../../../packages/client-core/src/characters/field-policy.js";
import { clearEditLabel, conflictChoices, sectionRequests, sectionUndoOperations, sheetFieldLimit, type SheetChange, type SheetRequest, type SheetUndo } from "../../../../packages/client-core/src/characters/sheet-changes.js";
import type { CampaignSubject } from "../../../../packages/client-core/src/characters/subject.js";
import { presetField } from "../../../../packages/client-core/src/characters/preset-editor.js";
import { conflictChoiceText, createFieldInput, fieldDisplayValue, fieldInputError, fieldInputText, hasFieldValue, provenanceNotes, readFieldInput, retractableChoiceObservation, retractableFieldObservation, retractionPreviewLines, setFieldInputValue, type RetractionPreview } from "./sheet-field-parts.js";

export type CharacterPageOptions = {
  subject: CampaignSubject; context: CharacterPolicyContext; playMode: PlayMode; stats: { name: string; value: number }[];
  /** Sends one request; rejects with `{ statusCode, domainCode?, message }` the way the API client does. */
  write(request: SheetRequest): Promise<{ subject: CampaignSubject }>;
  /** Re-reads the generation lock; resolves true while a generation is queued, active or recoverable. */
  checkLock(): Promise<boolean>;
  onAction(action: (typeof CHARACTER_ACTIONS)[number]): void;
  /** Whether the host can carry out an action at all (for example, the server has no cast lifecycle); policy decides the rest. */
  actionAvailable?(action: CharacterAction): boolean;
  /** Who the next turn follows when this character is no longer the point of view. */
  pointOfViewFallback?(): string | null;
  extraIdentity?: HTMLElement; headerActions?: HTMLElement[];
  /** Host regions opened by header actions (Organize with AI, Flesh out); shown right under the header. */
  headerRegions?: HTMLElement[];
  /** Loads the latest character for *Compare latest* after a 409; without it the page only reports the conflict. */
  reload?(): Promise<{ subject: CampaignSubject }>;
  /** *This is wrong* on a displayed or conflicting story fact. */
  retraction?: { preview(observationId: string): Promise<RetractionPreview>; apply(observationId: string): Promise<{ subject: CampaignSubject }> };
  /** *Remove* on a Learned alias. After a failed write the host reads the character before it sends this one; an alias that is gone by then counts as removed. */
  learnedAliases?: { forget(alias: string): Promise<{ subject: CampaignSubject }> };
};
export type CharacterPageHandle = { dirty(): boolean; /** Whether the page shows the generation lock. */ locked(): boolean; confirmLeave(): Promise<boolean>;
  /** Saves values chosen outside a section, with the page's one Undo. Resolves to null when saved, or to why it was not. `send` replaces the page's own requests with one. */
  apply(changes: { path: string; label: string; value: string | string[] }[], options?: { decorate?(request: SheetRequest): SheetRequest; send?(): Promise<{ subject: CampaignSubject }> }): Promise<string | null>;
  update(subject: CampaignSubject, context: CharacterPolicyContext): void; dispose(): void };

type SectionName = "Appearance" | "Story" | "Identity" | "Campaign stats" | "Notes";
type Group = { name: SectionName; fields: PageField[] };
type Notice = { /** Null shows it under the page header. */ section: SectionName | null; message: string; conflict?: boolean; undo?: { operations: SheetUndo[]; stamp: string } };

/** §7.3 page order; Campaign stats is the page's name for Mechanics. */
const ORDER: readonly SectionName[] = ["Appearance", "Story", "Identity", "Campaign stats", "Notes"];
const OVERFLOW: readonly CharacterAction[] = ["merge", "remove", "restore", "addToWorldDraft", "undoMerge", "ignore"];
const ACTION_LABELS: Partial<Record<CharacterAction, string>> = { merge: "Merge", remove: "Remove", restore: "Restore", addToWorldDraft: "Add to world draft", undoMerge: "Undo merge" };
const GENERATION_CODES = new Set(["generation_in_progress", "invalid_transition", "cast_generation_active"]);
/** The server refused a write because a generation is active. */
export function isGenerationRefusal(error: unknown): boolean {
  const problem = error as { statusCode?: number; domainCode?: string | null } | null;
  return problem?.statusCode === 409 && Boolean(problem.domainCode && GENERATION_CODES.has(problem.domainCode));
}
const CONFLICT_MESSAGE = "This character changed. Your edit is kept; compare the latest before saving.";
const UNDO_WINDOW_MS = 30_000;
const POINT_OF_VIEW_LABEL = "Available as point of view";

function sectionOf(section: PageSection["name"], path: string): SectionName {
  if (section === "Mechanics") return "Campaign stats";
  if (path === "unclassifiedNotes") return "Notes";
  return section === "Identity" || section === "Appearance" ? section : "Story";
}
const joinLabels = (labels: string[]) => labels.length <= 1 ? labels.join("") : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
/** Revisions a saved Undo is fenced to. */
const stampOf = (subject: CampaignSubject) => JSON.stringify([subject.origin === "starting" ? subject.profile.revision : null, subject.detail?.revision ?? null, subject.detail?.character.revision ?? null, subject.detail?.boundary ?? null]);
const sameValue = (path: string, a: string, b: string | string[] | null) => JSON.stringify(readFieldInput(path, a)) === JSON.stringify(readFieldInput(path, fieldInputText(b)));
const operationKey = () => globalThis.crypto.randomUUID();
/** The key a change's label and draft are kept under: its path, or the toggle's key. */
const changeKey = (change: SheetChange) => change.kind === "toggle" ? change.key : change.path;
/** The saved *Available as point of view*: always on for the Starting Character, false on a row written before the field. */
const savedPointOfView = (subject: CampaignSubject) => subject.origin === "starting" || (subject.detail ? castPointOfViewEligible(subject.detail.character) : false);

/** The card fields for the header; the Starting Character's name and role live on its profile. */
function headerCard(subject: CampaignSubject, context: CharacterPolicyContext, conflictCount: number) {
  const base = subject.detail?.character;
  const character: CastCharacter = subject.origin !== "starting" ? base! : {
    ...(base ?? { id: "", aliases: [], origin: { kind: "protagonist", selectedCharacterId: null }, revision: 0, pinned: false, ignored: false, firstObservedTurn: 0, lastObservedTurn: 0, lastMentionedTurn: null }),
    name: subject.profile.name, profile: { ...base?.profile, "story.role": subject.profile.profile.story.role }
  } as CastCharacter;
  const reviewCount = subject.detail?.unresolvedCandidateIds.length ?? 0;
  return characterCard(character, { ...(reviewCount ? { reviewCount } : {}), ...(conflictCount ? { conflictCount } : {}) }, context);
}

/** "Saved {fields}." or, after a failure at request `saved`, which fields were saved and which (that one and every later one) were not. */
export function saveOutcomeMessage(requestLabels: string[][], saved: number, reason: string): string {
  const done = requestLabels.slice(0, saved).flat(), rest = requestLabels.slice(saved).flat();
  if (!rest.length) return `Saved ${joinLabels(done)}.`;
  return done.length ? `Saved ${joinLabels(done)}. ${joinLabels(rest)} were not saved: ${reason}` : reason;
}

/** The sheet view's clear-edit action for a field in force by the user's edit, on the fields a null write can clear. */
function clearEditActionLabel(subject: CampaignSubject, field: PageField): string | null {
  if (!field.policy.editable || field.origin !== "user" || field.editTurn === null || field.path === "name" || field.path === "identity.aliases") return null;
  // The Starting Character's profile fields have no prior value to fall back to; only its cast State Edits clear.
  if (subject.origin === "starting" && field.policy.writeTarget !== "cast-edit") return null;
  return field.storyDiffers ? "Use story value" : clearEditLabel(field, field.override ? "plain" : "startingCast");
}

/** A Starting Cast Character's way back to its world-authored value: identity Reset to world, and Restore authored goals. */
function restoreAction(subject: CampaignSubject, field: PageField): { label: string; saved: string; change: Extract<SheetChange, { kind: "restore" }> } | null {
  if (subject.origin !== "startingCast" || !field.policy.editable || !subject.detail.character.originProfile) return null;
  if (field.path === "story.goals") return { label: "Restore authored goals", saved: field.label, change: { kind: "restore", path: "story.goals" } };
  if ((field.path === "name" || field.path === "identity.aliases") && presetField(subject.detail, field.path).badge === "Edited for this campaign")
    return { label: "Reset to world", saved: "Name and aliases", change: { kind: "restore", path: "name" } };
  return null;
}

let pageSequence = 0;
export function mountCharacterPage(root: HTMLElement, options: CharacterPageOptions): CharacterPageHandle {
  const doc = root.ownerDocument, idPrefix = `character-page-${++pageSequence}`;
  let subject = options.subject, context = options.context, generationLocked = context.generationActive;
  /** `edited` holds only paths the user changed; `shown` is the text each input was last rendered with. */
  let open: { name: SectionName; paths: string[]; edited: Map<string, string>; shown: Map<string, string>; latest: boolean } | null = null;
  let notice: Notice | null = null, pending = false, disposed = false, menuOpen = false;
  /** The open question. `discard` answers yes by dropping the section's edits; the other question keeps them, to be saved. */
  let confirmation: { promise: Promise<boolean>; resolve(value: boolean): void; discard: boolean; question: string; yes: string } | null = null;
  let retraction: { path: string; id: string; data: RetractionPreview } | null = null;
  let undoTimer: ReturnType<typeof setTimeout> | undefined;
  const inputs = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();
  const lockReason = () => generationLockReason({ ...context, generationActive: true })!;
  /** The host's context, with the generation lock as last read by this page. */
  const effectiveContext = (): CharacterPolicyContext => ({ ...context, generationActive: generationLocked });
  const page = () => buildCharacterPage(subject, effectiveContext());

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] => { const node = doc.createElement(tag); if (text !== undefined) node.textContent = text; return node; };
  const button = (text: string, action: () => void, disabled = pending) => { const node = el("button", text); node.type = "button"; node.disabled = disabled; node.addEventListener("click", action); return node; };

  function groups(): Group[] {
    const built = page(), result = new Map<SectionName, PageField[]>();
    for (const section of built.sections) {
      if (section.name === "Mechanics") { if (options.playMode === "game") result.set("Campaign stats", []); continue; }
      for (const field of section.fields) { const name = sectionOf(section.name, field.path); result.set(name, [...result.get(name) ?? [], field]); }
    }
    return ORDER.filter(name => result.has(name)).map(name => ({ name, fields: result.get(name)! }));
  }
  const fieldAt = (path: string) => groups().flatMap(group => group.fields).find(field => field.path === path);
  /** Picks up an input changed without an input event; an untouched input is never recorded, so story updates show through. */
  function syncDraft() { if (open) for (const [path, input] of inputs) if (open.paths.includes(path) && input.value !== open.shown.get(path)) open.edited.set(path, input.value); }
  function collect(): { changes: SheetChange[]; labels: Map<string, string>; invalid: string | null } {
    syncDraft();
    const changes: SheetChange[] = [], labels = new Map<string, string>();
    for (const path of open?.paths ?? []) {
      const field = fieldAt(path), raw = open!.edited.get(path);
      if (!field || raw === undefined || sameValue(path, raw, field.value)) continue;
      const value = readFieldInput(path, raw);
      if (value === undefined) continue;
      const invalid = fieldInputError(field.label, value, sheetFieldLimit(target(), path));
      if (invalid) return { changes, labels, invalid };
      changes.push({ kind: "field", path, value }); labels.set(path, field.label);
    }
    // Available as point of view is drafted as "true" or "false" while Identity is open; only a changed value is sent.
    const pointOfView = open?.name === "Identity" ? open.edited.get(POINT_OF_VIEW_PATH) : undefined;
    if (pointOfView !== undefined && pointOfViewPolicy().editable && (pointOfView === "true") !== savedPointOfView(subject)) {
      changes.push({ kind: "toggle", key: "pointOfViewEligible", value: pointOfView === "true" }); labels.set(POINT_OF_VIEW_PATH, POINT_OF_VIEW_LABEL);
    }
    return { changes, labels, invalid: null };
  }
  const pointOfViewPolicy = () => fieldPolicy(subject, POINT_OF_VIEW_PATH, effectiveContext());
  const target = () => subject.origin === "starting" ? { kind: "main" as const, profile: subject.profile, detail: subject.detail } : { kind: "cast" as const, detail: subject.detail };
  /** An edit that fails validation is still unsaved text the user typed, so it counts as dirty. */
  const dirty = () => { if (!open) return false; const { changes, invalid } = collect(); return changes.length > 0 || invalid !== null; };
  const current = () => !disposed;
  const setOpen = (next: typeof open) => { open = next; inputs.clear(); };

  /** A failed write's reason; a generation refusal also locks the page. */
  function failureOf(error: unknown): { message: string; conflict: boolean } {
    const problem = error as { statusCode?: number; message?: string } | null;
    if (isGenerationRefusal(error)) { generationLocked = true; return { message: lockReason(), conflict: false }; }
    if (problem?.statusCode === 409) return { message: CONFLICT_MESSAGE, conflict: true };
    return { message: problem?.message || "Could not save. Please try again.", conflict: false };
  }
  /** Re-reads the lock before a write; false when the write must not go ahead. */
  async function lockAllows(): Promise<boolean> {
    let locked: boolean;
    try { locked = await options.checkLock(); } catch { locked = true; }
    if (!current()) return false;
    generationLocked = locked;
    return !locked;
  }
  const finish = (next: Notice | null) => { pending = false; notice = next; render(); };

  async function save() {
    if (!open || pending || confirmation) return;
    const name = open.name, { changes, labels, invalid } = collect();
    if (invalid) return finish({ section: name, message: invalid });
    if (!changes.length) { setOpen(null); return finish(null); }
    const fallback = options.pointOfViewFallback?.();
    if (fallback && isPointOfViewCharacter(subject, effectiveContext()) && changes.some(change => change.kind === "toggle" && change.key === POINT_OF_VIEW_PATH && !change.value)) {
      const character = subject.detail?.character.name ?? "This character";
      if (!await ask({ discard: false, question: `${character} is the current point of view. The next turn will follow ${fallback} instead.`, yes: "Save anyway" }) || !current() || !open || pending) return;
      // The section stayed open meanwhile, so what it holds now is saved.
      const latest = collect();
      if (latest.invalid) return finish({ section: name, message: latest.invalid });
      if (!latest.changes.length) { setOpen(null); return finish(null); }
      return await run(name, latest.changes, latest.labels, true);
    }
    await run(name, changes, labels, true);
  }
  /** A clear-edit action saves its one field at once; the rest of the open section stays as typed. */
  async function clearEdit(field: PageField) {
    if (!open || pending || generationLocked) return;
    await run(open.name, [{ kind: "field", path: field.path, value: null }], new Map([[field.path, field.label]]), false);
  }
  /** Saves a restore at once; the fields it replaces drop their typed values, the rest of the section stays as typed. */
  async function restore(action: NonNullable<ReturnType<typeof restoreAction>>) {
    if (!open || pending || generationLocked) return;
    for (const path of action.change.path === "name" ? ["name", "identity.aliases"] : [action.change.path]) {
      const input = inputs.get(path); if (input) open.shown.set(path, input.value);
      open.edited.delete(path);
    }
    await run(open.name, [action.change], new Map([[action.change.path, action.saved]]), false);
  }
  /** Writes the ordered requests, stopping at the first failure; each saved request's fields return to the story's value. */
  async function run(name: SectionName | null, changes: SheetChange[], labels: Map<string, string>, close: boolean, outside: Parameters<CharacterPageHandle["apply"]>[1] = {}) {
    pending = true; notice = null; render();
    if (!await lockAllows()) { if (current()) finish(null); return; }
    const key = operationKey(), before = subject, ctx = effectiveContext(), plan = sectionRequests(before, changes, ctx, key);
    if (!plan.ok) return finish({ section: name, message: plan.reason });
    const planned = outside.send ? plan.requests.slice(0, 1) : plan.requests;
    // Each change belongs to the one request its own route builds; the plan keeps that order.
    const endpointOf = (change: SheetChange) => { const probe = sectionRequests(before, [change], ctx, "probe"); return probe.ok ? probe.requests[0]!.endpoint : null; };
    const requestChanges = planned.length === 1 ? [changes] : plan.requests.map(request => changes.filter(change => endpointOf(change) === request.endpoint));
    const requestPaths = requestChanges.map(group => group.map(changeKey));
    const requestLabels = requestPaths.map(paths => paths.map(path => labels.get(path)!));
    let saved = 0;
    for (const next of planned) {
      const request = saved ? refenced(next, requestChanges[saved]!, ctx, key) : next;
      try {
        const result = outside.send ? await outside.send() : await options.write(outside.decorate?.(request) ?? request); if (!current()) return;
        subject = result.subject;
        // Text typed into a section stays when the value came from elsewhere.
        if (name) for (const path of requestPaths[saved]!) open?.edited.delete(path);
        saved++;
      } catch (error) {
        if (!current()) return;
        const failure = failureOf(error);
        return finish({ section: name, message: saveOutcomeMessage(requestLabels, saved, failure.message), conflict: failure.conflict });
      }
    }
    const operations = sectionUndoOperations(before, changes, ctx);
    if (close) setOpen(null);
    const savedNotice: Notice = { section: name, message: saveOutcomeMessage(requestLabels, saved, ""), ...(operations.length ? { undo: { operations, stamp: stampOf(subject) } } : {}) };
    finish(savedNotice);
    clearTimeout(undoTimer);
    undoTimer = setTimeout(() => { if (current() && notice === savedNotice && savedNotice.undo) { delete savedNotice.undo; render(); } }, UNDO_WINDOW_MS);
  }

  /** A later request of a split save, fenced to what the earlier ones wrote (an authored-profile write moves the character
   * revision the cast edit is fenced to). The derived idempotency key is the same as in the original plan. */
  function refenced(planned: SheetRequest, group: SheetChange[], ctx: CharacterPolicyContext, key: string): SheetRequest {
    const again = sectionRequests(subject, group, ctx, key);
    return again.ok && again.requests.length === 1 ? again.requests[0]! : planned;
  }

  async function undo() {
    const saved = notice; if (!saved?.undo || pending) return;
    if (stampOf(subject) !== saved.undo.stamp) return finish({ section: saved.section, message: "Undo expired: the character was updated after your save." });
    pending = true; render();
    if (!await lockAllows()) { if (current()) { pending = false; render(); } return; }
    const changes = saved.undo.operations.map((operation): SheetChange => operation.kind === "toggle" ? operation : { kind: "field", path: operation.path, value: operation.value });
    const key = operationKey(), ctx = effectiveContext(), plan = sectionRequests(subject, changes, ctx, key);
    if (!plan.ok) return finish({ section: saved.section, message: plan.reason });
    const endpointOf = (change: SheetChange) => { const probe = sectionRequests(subject, [change], ctx, "probe"); return probe.ok ? probe.requests[0]!.endpoint : null; };
    const groups = plan.requests.length === 1 ? [changes] : plan.requests.map(request => changes.filter(change => endpointOf(change) === request.endpoint));
    for (const [index, planned] of plan.requests.entries()) {
      const request = index ? refenced(planned, groups[index]!, ctx, key) : planned;
      try { const result = await options.write(request); if (!current()) return; subject = result.subject; }
      catch (error) {
        if (!current()) return;
        const failure = failureOf(error);
        return finish({ section: saved.section, message: failure.conflict ? "Could not undo. The character changed; review the latest values." : failure.message });
      }
    }
    finish({ section: saved.section, message: "Undone." });
  }

  async function compareLatest() {
    if (!options.reload || pending || !open) return;
    syncDraft(); pending = true; render();
    try {
      const result = await options.reload(); if (!current()) return;
      subject = result.subject; if (open) open.latest = true;
      finish(null);
    } catch { if (current()) finish({ section: open?.name ?? "Story", message: "Could not load the latest version. Please try again.", conflict: true }); }
  }

  async function checkAgain() {
    if (pending) return;
    const restoreFocus = keepFocus(root);
    syncDraft(); pending = true; render();
    const allowed = await lockAllows(); if (!current()) return;
    finish(allowed && notice?.message === lockReason() ? null : notice); restoreFocus();
  }

  function askDiscard(): Promise<boolean> {
    if (!dirty()) return Promise.resolve(true);
    if (confirmation?.discard) return confirmation.promise;
    // Leaving replaces the question about the point of view: that save does not go ahead.
    confirmation?.resolve(false);
    return ask({ discard: true, question: `Discard unsaved changes to ${open!.name}?`, yes: "Discard changes" });
  }
  function ask(question: { discard: boolean; question: string; yes: string }): Promise<boolean> {
    let resolve!: (value: boolean) => void;
    const promise = new Promise<boolean>(done => { resolve = done; });
    confirmation = { promise, resolve, ...question }; render();
    root.querySelector<HTMLElement>("[data-keep-editing]")?.focus();
    return promise;
  }
  function answer(yes: boolean) {
    const asked = confirmation; confirmation = null;
    if (yes && asked?.discard) { setOpen(null); notice = null; } else syncDraft();
    render(); asked?.resolve(yes);
  }
  function startEdit(group: Group) {
    if (pending || generationLocked || open?.name === group.name) return;
    const begin = () => {
      setOpen({ name: group.name, paths: group.fields.filter(field => field.policy.editable && !field.policy.removeOnly).map(field => field.path), edited: new Map(), shown: new Map(), latest: false });
      notice = null; retraction = null; render();
      root.querySelector<HTMLElement>(`[data-section="${group.name}"] [data-path] input, [data-section="${group.name}"] [data-path] textarea, [data-section="${group.name}"] [data-path] select`)?.focus();
    };
    // Only a dirty section needs the asynchronous question; a clean one switches at once.
    if (!dirty()) begin(); else void askDiscard().then(ok => { if (ok && current()) begin(); });
  }
  function cancel() {
    if (pending) return;
    const close = () => { setOpen(null); notice = null; render(); };
    if (!dirty()) close(); else void askDiscard().then(ok => { if (ok && current()) close(); });
  }

  async function startRetraction(path: string, id: string) {
    if (!options.retraction || pending || open) return;
    pending = true; render();
    try { const data = await options.retraction.preview(id); if (!current()) return; retraction = { path, id, data }; finish(null); }
    catch { if (current()) finish({ section: sectionFor(path), message: "Could not preview this change. Please try again." }); }
  }
  async function applyRetraction() {
    const chosen = retraction; if (!chosen || !options.retraction || pending) return;
    pending = true; render();
    if (!await lockAllows()) { if (current()) { pending = false; render(); } return; }
    try { const result = await options.retraction.apply(chosen.id); if (!current()) return; subject = result.subject; retraction = null; finish(null); }
    catch (error) { if (current()) finish({ section: sectionFor(chosen.path), message: failureOf(error).message }); }
  }
  /** Remove on a Learned alias is off while anything on the page is unsaved. */
  const aliasesLocked = () => { const character = subject.detail?.character; return pending || generationLocked || !context.editing || Boolean(character?.removed || character?.mergedIntoCharacterId) || dirty(); };
  const aliasButtons = () => root.querySelectorAll<HTMLButtonElement>("[data-learned-alias] button");
  function syncAliasButtons() { const buttons = aliasButtons(); if (!buttons.length) return; const locked = aliasesLocked(); for (const remove of buttons) remove.disabled = locked; }
  async function forgetAlias(alias: string, index: number) {
    if (!options.learnedAliases || aliasesLocked()) return;
    const done = (message: string | null) => {
      finish(message === null ? null : { section: "Identity", message });
      // The same place in the list, or the section's heading; a lock leaves only Check again to use.
      const left = aliasButtons(), heading = root.querySelector<HTMLElement>('[data-section="Identity"] h2')!; heading.tabIndex = -1;
      (generationLocked ? root.querySelector<HTMLElement>(".character-page-lock button")! : left[Math.min(index, left.length - 1)] ?? heading).focus();
    };
    const removed = `“${alias}” was removed. It affects future turns only.`;
    pending = true; notice = null; render();
    if (!await lockAllows()) { if (current()) done(null); return; }
    try { const result = await options.learnedAliases.forget(alias); if (!current()) return; subject = result.subject; done(removed); }
    catch (error) {
      if (!current()) return;
      const { conflict } = failureOf(error);
      try { const result = await options.reload?.(); if (result && current()) { subject = result.subject; if (open) open.latest = true; } } catch { /* The host reads again before the next Remove. */ }
      if (!current()) return;
      // The removal may have been saved although its answer was lost.
      if (!subject.detail?.character.learnedAliases?.some(entry => entry.alias === alias)) return done(removed);
      done(generationLocked ? null : conflict ? `The story or characters changed, so “${alias}” was not removed. Check the name and try again.` : `“${alias}” could not be removed. Try again.`);
    }
  }
  const sectionFor = (path: string): SectionName => groups().find(group => group.fields.some(field => field.path === path))?.name ?? "Story";

  /** More actions is a menu button: it opens on the first item, Escape closes only the menu (never the host dialog) and
   * returns to the button, the arrow keys, Home and End move between items, and a click outside closes it. */
  const menuItems = () => Array.from(root.querySelectorAll<HTMLButtonElement>('.character-page-menu [role="menuitem"]')).filter(item => !item.disabled);
  function setMenu(next: boolean, focus: "first" | "trigger" | null) {
    menuOpen = next; render();
    if (next) doc.addEventListener("pointerdown", outsideMenu, true); else doc.removeEventListener("pointerdown", outsideMenu, true);
    if (focus === "first") menuItems()[0]?.focus();
    if (focus === "trigger") root.querySelector<HTMLElement>("[data-menu-trigger]")?.focus();
  }
  function outsideMenu(event: Event) {
    const target = event.target as Node | null, menu = root.querySelector(".character-page-menu"), trigger = root.querySelector("[data-menu-trigger]");
    if (target && (menu?.contains(target) || trigger?.contains(target))) return;
    // Closed in place rather than re-rendered, so the press that closed it still reaches the control under the pointer.
    menuOpen = false; doc.removeEventListener("pointerdown", outsideMenu, true);
    menu?.remove(); trigger?.setAttribute("aria-expanded", "false");
  }
  function menuKey(event: KeyboardEvent) {
    if (!menuOpen) return;
    const items = menuItems(), index = items.indexOf(event.target as HTMLButtonElement);
    const move = (to: number) => { event.preventDefault(); items[(to + items.length) % items.length]?.focus(); };
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setMenu(false, "trigger"); }
    else if (event.key === "ArrowDown") move(index + 1);
    else if (event.key === "ArrowUp") move(index < 0 ? -1 : index - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(-1);
  }

  function renderHeader(fields: PageField[]): HTMLElement {
    const header = el("header"); header.className = "character-page-header";
    const built = page(), card = headerCard(subject, context, fields.filter(field => field.origin === "conflicted").length);
    const initials = el("span", card.initials); initials.className = "character-page-initials"; initials.setAttribute("aria-hidden", "true");
    const identity = el("div"); identity.className = "character-page-identity";
    const role = el("p", card.role); role.className = "character-page-role";
    identity.append(el("h1", card.name), role);
    // A list, so assistive technology reads each badge on its own rather than as one run of text.
    const badges = el("ul"); badges.className = "character-page-badges";
    const labels = [...card.badges.map(badge => badge.label), ...built.summary.badges.filter(badge => badge.kind === "ignored" || badge.kind === "removed").map(badge => badge.label)];
    for (const label of labels) { const badge = el("li", label); badge.className = "character-page-badge"; badges.append(badge); }
    identity.append(badges);
    const situation = situationLine(subject);
    if (situation) { const asOf = el("p", situation); asOf.className = "character-page-as-of"; identity.append(asOf); }
    header.append(initials, identity);
    const actions = el("div"); actions.className = "character-page-actions";
    const ctx = effectiveContext(), character = subject.detail?.character;
    const available = (action: CharacterAction) => options.actionAvailable?.(action) ?? true;
    const pin = actionPolicy(subject, "pin", ctx);
    if (pin.visible && available("pin")) { const toggle = button(character?.pinned ? "Unpin" : "Pin", () => options.onAction("pin"), pending || !pin.enabled); toggle.setAttribute("aria-pressed", String(Boolean(character?.pinned))); if (pin.reason) toggle.title = pin.reason; actions.append(toggle); }
    const overflow = OVERFLOW.filter(available).map(action => actionPolicy(subject, action, ctx)).filter(policy => policy.visible);
    if (overflow.length) {
      const more = button("More actions", () => setMenu(!menuOpen, menuOpen ? null : "first"), false);
      more.setAttribute("aria-haspopup", "menu"); more.setAttribute("aria-expanded", String(menuOpen)); more.dataset.menuTrigger = "";
      more.addEventListener("keydown", menuKey); actions.append(more);
      if (menuOpen) {
        const menu = el("div"); menu.setAttribute("role", "menu"); menu.className = "character-page-menu"; menu.setAttribute("aria-label", "More actions");
        menu.addEventListener("keydown", menuKey);
        for (const policy of overflow) {
          const label = policy.action === "ignore" ? (character?.ignored ? "Stop ignoring" : "Ignore") : ACTION_LABELS[policy.action]!;
          const item = button(label, () => { setMenu(false, null); options.onAction(policy.action); }, pending || !policy.enabled);
          item.setAttribute("role", "menuitem"); item.tabIndex = -1; if (policy.reason) item.title = policy.reason; menu.append(item);
        }
        actions.append(menu);
      }
    }
    for (const action of options.headerActions ?? []) actions.append(action);
    header.append(actions);
    return header;
  }

  function renderNotice(section: SectionName | null): HTMLElement | null {
    if (!notice || notice.section !== section) return null;
    const region = el("div"); region.className = "character-page-notice"; region.setAttribute("role", notice.conflict ? "alert" : "status");
    region.append(el("span", notice.message));
    if (notice.undo) region.append(button("Undo", () => { void undo(); }, pending || generationLocked));
    if (notice.conflict && options.reload && open?.name === section) region.append(button("Compare latest", () => { void compareLatest(); }));
    return region;
  }

  /** Saves the removal of older text at once. An empty correction also hides what the story recorded. */
  async function removeText(field: PageField) {
    const section = sectionFor(field.path);
    if (pending || generationLocked) return;
    await run(section, [{ kind: "field", path: field.path, value: "" }], new Map([[field.path, field.label]]), false);
  }

  function renderReadField(field: PageField): HTMLElement | null {
    if (!hasFieldValue(field) && field.origin !== "conflicted" && field.origin !== "claim") return null;
    const row = el("div"); row.className = "character-page-field"; row.dataset.path = field.path;
    row.append(el("strong", field.label), el("p", fieldDisplayValue(field) ?? "Unknown"));
    const { badge, notes } = provenanceNotes(field);
    if (badge) row.append(el("span", badge));
    for (const note of notes) row.append(el("p", note));
    if (field.origin === "conflicted") for (const choice of conflictChoices(field)) {
      const item = el("div"); item.className = "character-page-choice"; item.append(el("span", conflictChoiceText(choice)));
      const observationId = options.retraction ? retractableChoiceObservation(field, choice) : null;
      if (observationId) item.append(button("This is wrong", () => { void startRetraction(field.path, observationId); }, pending || generationLocked));
      row.append(item);
    }
    if (field.policy.removeOnly && field.policy.editable && open) row.append(button("Remove this text", () => { void removeText(field); }, pending || generationLocked));
    const retractable = options.retraction ? retractableFieldObservation(field) : null;
    if (retractable) row.append(button("This is wrong", () => { void startRetraction(field.path, retractable); }, pending || generationLocked));
    if (retraction?.path === field.path) {
      const region = el("div"); region.className = "character-page-confirm";
      region.append(...retractionPreviewLines(field.label, retraction.data).map(line => el("p", line)),
        button("Confirm", () => { void applyRetraction(); }, pending || generationLocked), button("Cancel", () => { retraction = null; render(); }));
      row.append(region);
    }
    return row;
  }

  function renderEditField(field: PageField): HTMLElement {
    const row = el("div"); row.className = "character-page-field"; row.dataset.path = field.path;
    const edited = open!.edited.get(field.path), text = edited ?? fieldInputText(field.value);
    const { label, input } = createFieldInput(doc, field, `${idPrefix}-${field.path.replace(/[^a-zA-Z0-9_-]/g, "-")}`, sheetFieldLimit(target(), field.path), text);
    input.addEventListener("input", () => { open?.edited.set(field.path, input.value); syncAliasButtons(); });
    open!.shown.set(field.path, text); inputs.set(field.path, input); row.append(label, input);
    const { badge, notes } = provenanceNotes(field);
    if (badge) row.append(el("span", badge));
    for (const note of notes) row.append(el("p", note));
    const clearLabel = clearEditActionLabel(subject, field);
    if (clearLabel) row.append(button(clearLabel, () => { void clearEdit(field); }, pending || generationLocked));
    const restoring = restoreAction(subject, field);
    if (restoring) row.append(button(restoring.label, () => { void restore(restoring); }, pending || generationLocked));
    if (field.origin === "conflicted") for (const choice of conflictChoices(field)) {
      const item = el("div"); item.className = "character-page-choice"; item.append(el("span", conflictChoiceText(choice)));
      item.append(button("Use this", () => { setFieldInputValue(input, choice.value); open?.edited.set(field.path, choice.value); syncAliasButtons(); input.focus(); }));
      row.append(item);
    }
    if (open!.latest && edited !== undefined && !sameValue(field.path, edited, field.value)) row.append(el("p", `Latest: ${fieldDisplayValue(field) ?? "Unknown"}`));
    return row;
  }

  /** Identity's *Available as point of view* (§7.6): read-only outside Edit, a section field inside it. Its own field policy
   * hides it in Game campaigns (stored values kept) and locks it on for the Starting Character, with or without its cast record. */
  function renderPointOfView(): HTMLElement | null {
    const policy = pointOfViewPolicy();
    if (!policy.visible) return null;
    const saved = savedPointOfView(subject), editing = open?.name === "Identity" && policy.editable;
    const drafted = editing ? open!.edited.get(POINT_OF_VIEW_PATH) : undefined;
    const row = el("div"); row.className = "character-page-field character-page-point-of-view"; row.dataset.pointOfView = "";
    const label = el("label"), input = el("input"); input.type = "checkbox"; input.id = `${idPrefix}-point-of-view`;
    input.checked = drafted === undefined ? saved : drafted === "true";
    input.disabled = !editing || pending || generationLocked;
    if (editing) input.addEventListener("change", () => { open?.edited.set(POINT_OF_VIEW_PATH, String(input.checked)); syncAliasButtons(); });
    label.append(input, ` ${POINT_OF_VIEW_LABEL}`); row.append(label);
    if (subject.origin === "starting" && policy.lockedReason === STARTING_POINT_OF_VIEW_REASON) row.append(el("p", policy.lockedReason));
    if (editing && open!.latest && drafted !== undefined && (drafted === "true") !== saved) row.append(el("p", `Latest: ${saved ? "checked" : "not checked"}`));
    return row;
  }

  /** The names that confirmed matches taught; nothing without any. */
  function renderLearnedAliases(): HTMLElement | null {
    const learned = subject.detail?.character.learnedAliases ?? [];
    if (!learned.length) return null;
    const region = el("div"), items = el("ul"); region.className = "character-page-field character-page-learned"; region.append(el("strong", "Learned aliases"), items);
    learned.forEach(({ alias, learnedFromTurn }, index) => {
      const item = el("li"); item.dataset.learnedAlias = ""; item.append(el("span", alias), el("span", `Learned from turn ${learnedFromTurn}`));
      if (options.learnedAliases) { const remove = button("Remove", () => { void forgetAlias(alias, index); }, aliasesLocked()); remove.setAttribute("aria-label", `Remove “${alias}”`); item.append(remove); }
      items.append(item);
    });
    return region;
  }

  function renderSection(group: Group): HTMLElement {
    const section = el("section"); section.className = "character-page-section"; section.dataset.section = group.name;
    section.append(el("h2", group.name));
    if (group.name === "Campaign stats") {
      if (!options.stats.length) section.append(el("p", "No campaign stats yet."));
      else { const table = el("table"), body = el("tbody"); for (const stat of options.stats) { const row = el("tr"); row.append(el("th", stat.name), el("td", String(stat.value))); body.append(row); } table.append(body); section.append(table); }
      return section;
    }
    const editing = open?.name === group.name, editable = group.fields.some(field => field.policy.editable) || (group.name === "Identity" && pointOfViewPolicy().editable);
    if (!editing) section.append(button("Edit", () => startEdit(group), pending || generationLocked || !editable));
    const lockedReason = group.fields.find(field => field.policy.lockedReason)?.policy.lockedReason;
    if (!editable && lockedReason && lockedReason !== lockReason()) section.append(el("p", lockedReason));
    const status = renderNotice(group.name); if (status) section.append(status);
    if (editing) {
      for (const field of group.fields) section.append(open!.paths.includes(field.path) ? renderEditField(field) : renderReadField(field) ?? el("span"));
      const controls = el("div"); controls.className = "character-page-section-actions";
      controls.append(button("Save", () => { void save(); }, pending || generationLocked), button("Cancel", cancel));
      section.append(controls);
      if (confirmation) {
        const ask = el("div"); ask.className = "character-page-confirm"; ask.setAttribute("role", "alertdialog");
        const keep = button("Keep editing", () => answer(false), false); keep.dataset.keepEditing = "";
        ask.setAttribute("aria-label", confirmation.question);
        ask.append(el("p", confirmation.question), button(confirmation.yes, () => answer(true), false), keep);
        section.append(ask);
      }
    } else {
      const rows = group.fields.map(renderReadField).filter((row): row is HTMLElement => row !== null);
      section.append(...(rows.length ? rows : [el("p", "Nothing recorded yet.")]));
    }
    if (group.name === "Identity") section.append(...[renderLearnedAliases(), renderPointOfView()].filter(item => item !== null));
    if (group.name === "Identity" && options.extraIdentity) section.append(options.extraIdentity);
    return section;
  }

  function render() {
    if (!current()) return;
    syncDraft(); inputs.clear();
    const all = groups(), container = el("div"); container.className = "character-page";
    container.append(renderHeader(all.flatMap(group => group.fields)));
    for (const region of options.headerRegions ?? []) { region.classList.add("character-page-header-region"); container.append(region); }
    const headerNotice = renderNotice(null); if (headerNotice) container.append(headerNotice);
    if (generationLocked) {
      const lock = el("div"); lock.className = "character-page-lock"; lock.setAttribute("role", "status");
      lock.append(el("p", lockReason()), button("Check again", () => { void checkAgain(); }));
      container.append(lock);
    }
    for (const group of all) container.append(renderSection(group));
    root.replaceChildren(container);
  }

  render();
  return {
    dirty,
    locked: () => generationLocked,
    confirmLeave: askDiscard,
    async apply(values, outside) {
      if (pending || generationLocked || confirmation) return generationLocked ? lockReason() : "Finish the current change first.";
      await run(null, values.map(({ path, value }) => ({ kind: "field", path, value })), new Map(values.map(item => [item.path, item.label])), false, outside);
      if (!current()) return null;
      const result = notice as Notice | null;
      if (result?.undo) return null;
      // The caller shows the reason next to the values.
      notice = null; render(); return result?.message ?? (generationLocked ? lockReason() : "Could not save. Please try again.");
    },
    update(next, nextContext) {
      if (!current()) return;
      syncDraft();
      subject = next; context = nextContext; generationLocked = nextContext.generationActive;
      if (!generationLocked && notice?.message === lockReason()) notice = null;
      if (notice?.undo && stampOf(next) !== notice.undo.stamp) delete notice.undo;
      render();
    },
    dispose() { disposed = true; clearTimeout(undoTimer); doc.removeEventListener("pointerdown", outsideMenu, true); confirmation?.resolve(true); confirmation = null; root.replaceChildren(); }
  };
}
