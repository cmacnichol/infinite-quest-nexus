import type { AuthoringJobListItem } from "../../../packages/contracts/src/authoring";
import { authoringJobLabel } from "./authoring-job-label";
import { AuthoringJobsApiError, type AuthoringJobsApi } from "./authoring-jobs-api";

/** The editor opens a recovery link. Recovery itself selects a parent draft in place. */
export function mountCharacterProposalList(host: HTMLElement, api: AuthoringJobsApi, signal: AbortSignal, options: {
  select?: (id: string) => void;
  closesEditor?: (id: string) => boolean;
  removed: (id: string) => void;
}) {
  const document = host.ownerDocument;
  const list = host.querySelector<HTMLOListElement>("[data-character-jobs], [data-recovery-list]")!;
  const more = host.querySelector<HTMLButtonElement>('[data-action="more-character-jobs"]')!;
  const show = host.querySelector<HTMLButtonElement>('[data-action="list-character-jobs"]')!;
  const status = host.querySelector<HTMLElement>("[data-proposal-status]")!;
  const listed = new Set<string>();
  let nextCursor: string | undefined;
  let busy = false;
  let closeConfirmation: (() => void) | undefined;

  function setBusy(value: boolean) {
    busy = value;
    more.disabled = show.disabled = value;
    for (const button of list.querySelectorAll("button")) button.disabled = value;
  }

  function append(job: AuthoringJobListItem) {
    if (job.kind !== "character" || listed.has(job.id) || job.status === "expired" || job.status === "applied") return;
    listed.add(job.id);
    const row = document.createElement("li");
    const label = authoringJobLabel(job);
    const resumable = job.status !== "failed" && job.status !== "cancelled";
    const choice = document.createElement(resumable ? options.select ? "button" : "a" : "span");
    choice.textContent = label;
    choice.title = job.id;
    if (resumable && options.select) choice.addEventListener("click", () => options.select?.(job.id));
    else if (resumable) choice.setAttribute("href", `/app/characters/resume?authoringJob=${encodeURIComponent(job.id)}`);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "proposal-delete";
    remove.textContent = "Delete";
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
      const keep = document.createElement("button");
      keep.type = "button";
      keep.textContent = "Keep proposal";
      const confirm = document.createElement("button");
      confirm.type = "button";
      confirm.className = "proposal-delete";
      confirm.textContent = "Delete proposal";
      closeConfirmation = () => { confirmation.remove(); remove.hidden = false; closeConfirmation = undefined; };
      keep.addEventListener("click", () => { closeConfirmation?.(); remove.focus(); });
      confirm.addEventListener("click", async () => {
        if (busy || signal.aborted) return;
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
          show.focus();
          return;
        }
        if (signal.aborted) return;
        const neighbor = row.nextElementSibling ?? row.previousElementSibling;
        closeConfirmation = undefined;
        row.remove();
        listed.delete(job.id);
        setBusy(false);
        status.textContent = listed.size || nextCursor ? "Proposal deleted." : "Proposal deleted. No saved character proposals remain.";
        (neighbor?.querySelector<HTMLElement>(".proposal-delete") ?? (more.hidden ? show : more)).focus();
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
      if (!signal.aborted) setBusy(false);
    }
  }

  show.addEventListener("click", () => void load(true));
  more.addEventListener("click", () => void load(false));
  return () => load(true);
}
