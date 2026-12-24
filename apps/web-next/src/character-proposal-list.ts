import type { AuthoringJobListItem } from "../../../packages/contracts/src/authoring";
import { authoringJobLabel } from "./authoring-job-label";
import { AuthoringJobsApiError, type AuthoringJobsApi } from "./authoring-jobs-api";
import { BUTTON_SELECTOR, createButton, drawn, type ButtonControl } from "./ui/controls.js";

export interface CharacterProposalList {
  readonly element: HTMLElement;
  load(): Promise<void>;
}

/** The editor opens a recovery link. Recovery itself selects a parent draft in place. */
export function mountCharacterProposalList(document: Document, api: AuthoringJobsApi, signal: AbortSignal, options: {
  select?: (id: string) => void;
  closesEditor?: (id: string) => boolean;
  removed: (id: string) => void;
}): CharacterProposalList {
  const element = document.createElement("div"), list = document.createElement("ol"), status = document.createElement("p");
  const show = createButton(document, "Show saved character proposals", { onClick: () => void load(true) });
  const more = createButton(document, "Load more character proposals", { onClick: () => void load(false) });
  element.className = "character-proposals";
  show.dataset.action = "list-character-jobs";
  more.dataset.action = "more-character-jobs";
  more.hidden = true;
  list.dataset.characterJobs = "";
  status.dataset.proposalStatus = "";
  status.setAttribute("role", "status");
  element.append(show, list, status, more);

  const listed = new Set<string>();
  let nextCursor: string | undefined;
  let busy = false;
  let closeConfirmation: (() => void) | undefined;

  function setBusy(value: boolean) {
    busy = value;
    for (const button of element.querySelectorAll<ButtonControl>(BUTTON_SELECTOR)) button.disabled = value;
  }

  /**
   * A browser takes the focus from a button that is switched off, so call this before `setBusy(true)`. After `setBusy(false)`,
   * the returned function focuses `next`. It does nothing when the focus was not in the list, or when the player has moved on.
   */
  function holdFocus(): (next: HTMLElement) => Promise<void> {
    const held = document.activeElement;
    if (!held || !element.contains(held)) return async () => {};
    return async next => {
      await drawn(next);
      const now = document.activeElement;
      if (!signal.aborted && (!now || now === held || now === document.body)) next.focus({ preventScroll: true });
    };
  }

  /** What the player presses to go on with the proposal. A finished one can only be deleted. */
  function choiceFor(job: AuthoringJobListItem, label: string): HTMLElement {
    if (job.status === "failed" || job.status === "cancelled") return Object.assign(document.createElement("span"), { textContent: label });
    if (options.select) return createButton(document, label, { kind: "quiet", onClick: () => options.select!(job.id) });
    return Object.assign(document.createElement("a"), { textContent: label, href: `/app/characters/resume?authoringJob=${encodeURIComponent(job.id)}` });
  }

  function append(job: AuthoringJobListItem) {
    if (job.kind !== "character" || listed.has(job.id) || job.status === "expired" || job.status === "applied") return;
    listed.add(job.id);
    const row = document.createElement("li"), label = authoringJobLabel(job), choice = choiceFor(job, label);
    choice.title = job.id;
    const remove = createButton(document, "Delete", { kind: "danger" });
    remove.dataset.deleteProposal = "";
    remove.setAttribute("aria-label", `Delete ${label}`);
    remove.addEventListener("click", () => {
      if (busy) return;
      closeConfirmation?.();
      const confirmation = document.createElement("div");
      confirmation.className = "proposal-confirm";
      const warning = document.createElement("p");
      warning.textContent = "Permanently delete this proposal? Saved characters and worlds will stay unchanged.";
      if (["queued", "running", "cancel_requested"].includes(job.status)) warning.append(" This also cancels generation.");
      if (options.closesEditor?.(job.id)) warning.append(" This closes the current editor and discards its unsaved edits.");
      const keep = createButton(document, "Keep proposal"), confirm = createButton(document, "Delete proposal", { kind: "danger" });
      closeConfirmation = () => { confirmation.remove(); remove.hidden = false; closeConfirmation = undefined; };
      keep.addEventListener("click", () => { closeConfirmation?.(); remove.focus(); });
      confirm.addEventListener("click", async () => {
        if (busy || signal.aborted) return;
        const focus = holdFocus();
        setBusy(true);
        status.textContent = "Deleting proposal…";
        try {
          await api.discardAuthoringJob(job.id, { expectedRevision: job.revision }, signal);
        } catch (error) {
          if (signal.aborted) return;
          setBusy(false);
          closeConfirmation?.();
          status.textContent = error instanceof AuthoringJobsApiError && ["conflict", "not_found"].includes(error.kind)
            ? "This proposal changed or is no longer available. Refresh the list before deleting."
            : "Could not confirm deletion. Refresh the list and try again.";
          void focus(show);
          return;
        }
        if (signal.aborted) return;
        const neighbor = row.nextElementSibling ?? row.previousElementSibling;
        closeConfirmation = undefined;
        row.remove();
        listed.delete(job.id);
        setBusy(false);
        status.textContent = listed.size || nextCursor ? "Proposal deleted." : "Proposal deleted. No saved character proposals remain.";
        void focus(neighbor?.querySelector<HTMLElement>("[data-delete-proposal]") ?? (more.hidden ? show : more));
        options.removed(job.id);
      });
      confirmation.append(warning, keep, confirm);
      remove.hidden = true;
      row.append(confirmation);
      keep.focus();
    });
    row.append(choice, remove);
    list.append(row);
  }

  async function load(reset: boolean) {
    if (signal.aborted || busy || (!reset && !nextCursor)) return;
    const focus = holdFocus();
    closeConfirmation?.();
    setBusy(true);
    try {
      const cursor = reset ? undefined : nextCursor;
      const page = await api.listAuthoringJobs(cursor, signal);
      if (signal.aborted) return;
      if (reset) { list.replaceChildren(); listed.clear(); }
      for (const job of page.jobs) append(job);
      nextCursor = page.nextCursor === cursor ? undefined : page.nextCursor;
      more.hidden = !nextCursor;
      show.textContent = "Refresh character proposals";
      status.textContent = listed.size ? "" : nextCursor ? "No character proposals on this page. Load more to continue." : "No saved character proposals were found.";
    } catch {
      if (!signal.aborted) status.textContent = "Saved character proposals could not be loaded. Try again.";
    } finally {
      if (!signal.aborted) {
        setBusy(false);
        void focus(reset || more.hidden ? show : more);
      }
    }
  }

  return { element, load: () => load(true) };
}
