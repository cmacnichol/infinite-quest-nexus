import type { ReviewGroup } from "@infinite-quest/client-web";

/**
 * Creates a character from a review group: its name, and the details the story gives. `submit` leaves the form when it
 * succeeds; when it rejects, its message is shown and the name is kept.
 */
export function renderReviewCreateForm(host: HTMLElement, options: { group: ReviewGroup; fieldLabel(path: string): string; submit(name: string): Promise<void>; cancel(): void }): { dirty(): boolean } {
  const doc = host.ownerDocument, proposed = options.group.names[0]!.trim();
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "") => { const result = doc.createElement(tag); result.textContent = text; return result; };
  const back = node("button", "Back to review"); back.type = "button"; back.addEventListener("click", options.cancel);
  const form = node("form"); form.className = "cast-add review-create";
  const label = node("label", "Name"), input = node("input"); input.id = "review-create-name"; input.maxLength = 200; input.required = true; input.value = proposed; label.append(input);
  const problem = node("p"); problem.setAttribute("role", "alert"); problem.tabIndex = -1;
  const save = node("button", "Create character"); save.type = "submit"; save.className = "primary";
  let busy = false;
  const name = () => input.value.trim(), show = () => { save.disabled = busy || !name(); input.readOnly = busy; };
  input.addEventListener("input", show);
  form.append(label, problem);
  const details = new Map<string, HTMLElement>();
  for (const candidate of options.group.items) for (const observation of candidate.reviewDetails?.map(detail => detail.observation) ?? candidate.proposal.observations) {
    const key = JSON.stringify([observation.field, observation.value, observation.quote]);
    if (details.has(key)) continue;
    const entry = node("li"); entry.append(node("p", `${options.fieldLabel(observation.field)}: ${observation.value}`), node("blockquote", observation.quote)); details.set(key, entry);
  }
  if (details.size) { const list = node("ul"); list.append(...details.values()); form.append(node("h3", "From the story"), list); }
  form.append(node("p", "You can edit everything else on the character's page."), save);
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (busy || !name()) return;
    busy = true; problem.textContent = ""; show();
    options.submit(name()).catch((error: unknown) => {
      problem.textContent = error instanceof Error ? error.message : "The character could not be created. Try again."; problem.focus();
    }).finally(() => { busy = false; show(); });
  });
  host.append(back, form); input.focus();
  return { dirty: () => name() !== proposed };
}
