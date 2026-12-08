import { joinCastFeatures, type CastDraftEvidenceFence, type FleshOutPath, type FleshOutProposal } from "@infinite-quest/contracts";
import { createFieldInput, fieldInputError, fieldInputText, readFieldInput, type FieldLimit } from "./sheet-field-parts.js";

export type FleshOutChoice = { path: FleshOutPath; value: string | string[]; fence: CastDraftEvidenceFence | null };
/** Proposals an automatic run left for review. The panel shows them instead of asking for new ones. */
export type FleshOutJobProposals = { jobId: string; proposals: readonly FleshOutProposal[] };
type Row = { path: FleshOutPath; proposal: FleshOutProposal; text: string; ticked: boolean };

/**
 * The Flesh out panel. Every proposal is its own choice: a checkbox, its tag, an editable value, and the quote of a story value.
 * Nothing is written until the player saves the ticked ones.
 */
export function createFleshOutPanel(doc: Document, options: {
  /** The field's value on the page now; a proposal for a filled field cannot be chosen. */
  value(path: string): string; label(path: string): string; limit(path: string): FieldLimit;
  locked(): boolean; /** The reason shown for a lock; it goes away with the lock. */ lockedNote: string; suggest(direction: string): Promise<readonly FleshOutProposal[]>;
  /** Each resolves to null when saved, or to why it was not. */
  save(choices: FleshOutChoice[], jobId: string | null): Promise<string | null>; dismiss(jobId: string): Promise<string | null>;
  /** The finished automatic run of this character, if one waits. */
  job(): FleshOutJobProposals | null;
  openTurn(turn: number): void; explain(error: unknown): string;
}) {
  let rows: Row[] = [], jobId: string | null = null, direction = "", note = "", busy = false, failed = false;
  let question: { promise: Promise<boolean>; resolve(discard: boolean): void } | null = null;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", name = "") => { const node = doc.createElement(tag); node.textContent = text; if (name) node.className = name; return node; };
  const button = (text: string, action: () => void, disabled = false) => { const node = el("button", text); node.type = "button"; node.disabled = disabled; node.addEventListener("click", action); return node; };
  const region = el("section", "", "cast-flesh-out"); region.hidden = true; region.id = "cast-flesh-out"; region.setAttribute("aria-label", "Flesh out");
  const action = button("Flesh out", () => { if (region.hidden) show(); else void close(); });
  action.setAttribute("aria-expanded", "false"); action.setAttribute("aria-controls", region.id);

  const filled = (row: Row) => options.value(row.path).trim().length > 0;
  const startsTicked = (proposal: FleshOutProposal) => proposal.tag === "story";
  const changed = (row: Row) => row.text !== fieldInputText(row.proposal.value);
  /** A choice or a text the player made here and has not saved. */
  const dirty = () => !region.hidden && rows.some(row => !filled(row) && (changed(row) || row.ticked !== startsTicked(row.proposal)));
  const chosen = () => rows.filter(row => row.ticked && !filled(row));
  function propose(proposals: readonly FleshOutProposal[]) { rows = proposals.map(proposal => ({ path: proposal.path, proposal, text: fieldInputText(proposal.value), ticked: startsTicked(proposal) })); }
  function setOpen(open: boolean) { region.hidden = !open; action.setAttribute("aria-expanded", String(open)); render(); }
  /** Opens under the page header; focus follows it so a narrow screen shows it. */
  function show() {
    const job = rows.length && !jobId ? null : options.job();
    if (job && job.jobId !== jobId) { jobId = job.jobId; propose(job.proposals); note = ""; }
    setOpen(true); region.tabIndex = -1; region.focus();
  }
  function confirmLeave(): Promise<boolean> {
    if (!dirty()) return Promise.resolve(true);
    if (question) return question.promise;
    let resolve!: (discard: boolean) => void; const promise = new Promise<boolean>(done => { resolve = done; });
    question = { promise, resolve }; render(); region.querySelector<HTMLElement>("[data-keep-editing]")?.focus();
    return promise;
  }
  function answer(discard: boolean) {
    const asked = question; question = null;
    if (discard) propose(rows.map(row => row.proposal));
    render(); asked?.resolve(discard);
  }
  async function close() { if (!busy && await confirmLeave()) { setOpen(false); action.focus(); } }
  async function run(message: string, work: () => Promise<void>) {
    if (busy || options.locked()) return;
    busy = true; note = message; failed = false; render();
    try { await work(); } catch (error) { failed = true; note = options.explain(error); } finally { busy = false; render(); }
  }
  async function suggest() {
    if (!await confirmLeave()) return;
    await run("Reading the character, the story and the world…", async () => {
      const proposals = await options.suggest(direction.trim());
      propose(proposals);
      note = proposals.length ? "Choose what to keep. Nothing is saved yet." : "There is nothing to suggest. Every field that Flesh out can fill has a value, or no suggestion fitted.";
    });
  }
  async function save() {
    const choices: FleshOutChoice[] = [];
    for (const row of chosen()) {
      const value = readFieldInput(row.path, row.text), label = options.label(row.path);
      if (value === undefined || !value.length) { note = `${label} is empty. Enter a value or clear its checkbox.`; render(); return; }
      const invalid = fieldInputError(label, value, options.limit(row.path));
      if (invalid) { note = invalid; render(); return; }
      // A story value that the player changed is the player's own text, so the quote no longer stands for it.
      const story = row.proposal.tag === "story" && !changed(row);
      choices.push({ path: row.path, value, fence: story ? { path: row.path, value: Array.isArray(row.proposal.value) ? joinCastFeatures(row.proposal.value) : row.proposal.value, evidence: row.proposal.evidence } : null });
    }
    if (!choices.length) return;
    await run("Saving…", async () => {
      const problem = await options.save(choices, jobId);
      if (problem) { note = problem; return; }
      rows = []; jobId = null; note = "";
      region.hidden = true; action.setAttribute("aria-expanded", "false");
    });
    if (region.hidden) action.focus();
  }
  async function dismiss() {
    const id = jobId; if (!id) return;
    await run("Dismissing…", async () => { const problem = await options.dismiss(id); if (problem) { note = problem; return; } rows = []; jobId = null; note = "The suggestions were dismissed."; });
  }
  function renderRow(row: Row, index: number, sync: () => void): HTMLElement {
    const group = el("fieldset", "", "flesh-out-row"), label = options.label(row.path), id = `flesh-out-${index}`, taken = filled(row), off = taken || busy || options.locked() || question !== null;
    group.dataset.path = row.path; group.setAttribute("aria-label", label);
    const choice = el("label", "", "cast-choice"), check = el("input"); check.type = "checkbox"; check.id = `${id}-use`; check.checked = row.ticked && !taken; check.disabled = off;
    check.addEventListener("change", () => { row.ticked = check.checked; sync(); });
    choice.append(check, el("span", label));
    const tag = el("span", row.proposal.tag === "story" ? "From the story" : "Suggested", "flesh-out-tag"); tag.dataset.tag = row.proposal.tag;
    group.append(choice, tag);
    if (taken) { group.append(el("p", "You have filled this in.")); return group; }
    const { label: caption, input } = createFieldInput(doc, { path: row.path, label: `${label} value`, value: row.proposal.value }, `${id}-value`, options.limit(row.path), row.text);
    input.disabled = off; input.addEventListener("input", () => { row.text = input.value; if (!row.ticked) { row.ticked = true; check.checked = true; } sync(); });
    group.append(caption, input);
    for (const span of row.proposal.evidence) group.append(el("blockquote", span.quote), button(`Turn ${span.turnNumber}`, () => options.openTurn(span.turnNumber)));
    return group;
  }
  function render() {
    region.replaceChildren(); action.textContent = jobId || options.job() ? "Review suggestions" : "Flesh out";
    if (region.hidden) return;
    if (note === options.lockedNote && !options.locked()) note = "";
    const off = busy || options.locked() || question !== null;
    region.append(el("h2", "Flesh out"), el("p", jobId ? "These suggestions were made when the character was added." : "Suggests values for blank fields, from the story and the world. Makes one provider call, and sometimes one more to repair the answer."));
    if (!jobId) {
      const caption = el("label", "Direction (optional)"), input = el("textarea"); input.id = "flesh-out-direction"; caption.htmlFor = input.id;
      input.value = direction; input.maxLength = 2000; input.disabled = off; input.addEventListener("input", () => { direction = input.value; });
      region.append(caption, input, button(failed ? "Try again" : rows.length ? "Suggest again" : "Suggest details", () => { void suggest(); }, off));
    }
    const status = el("p", note); status.setAttribute("role", "status"); region.append(status);
    const controls = el("div", "", "flesh-out-actions"), saving = button("Save selected", () => { void save(); });
    const sync = () => { saving.disabled = off || !chosen().length; }; sync();
    rows.forEach((row, index) => region.append(renderRow(row, index, sync)));
    if (rows.length) controls.append(saving);
    if (jobId) controls.append(button("Dismiss suggestions", () => { void dismiss(); }, off));
    controls.append(button("Close", () => { void close(); }, busy || question !== null)); region.append(controls);
    if (question) {
      const ask = el("div", "", "character-page-confirm"), text = "Discard your choices in Flesh out?"; ask.setAttribute("role", "alertdialog"); ask.setAttribute("aria-label", text);
      const keep = button("Keep editing", () => answer(false)); keep.dataset.keepEditing = "";
      ask.append(el("p", text), button("Discard", () => answer(true)), keep); region.append(ask);
    }
  }
  render();
  return { action, region, show, dirty, confirmLeave, refresh: render, dispose() { question?.resolve(false); question = null; } };
}
