import { GENERATION_LOCK_REASON } from "@infinite-quest/client-core";
import { acceptAllSuggestions, answerReviewGroup, type ReviewAnswer, type ReviewAnswerContext, type ReviewAnswerResult, type ReviewCandidate, type ReviewFence, type ReviewGroup, type ReviewUndo } from "@infinite-quest/client-web";
import type { CastCharacter } from "@infinite-quest/contracts";

/** What a write left behind. `next` is the review item to focus once the list is read again; null is the list heading. */
export type ReviewOutcome = { message: string; undo: ReviewUndo | null; fence: ReviewFence; next: string | null };
/** What the user chose on the cards and has not saved. The caller keeps it, so a list that is read again shows it. */
export type ReviewChoices = Map<string, { kind: ReviewAnswer["kind"] | null; targetId: string }>;
export type ReviewGroupsOptions = {
  groups: ReviewGroup[]; people: CastCharacter[]; editing: boolean; context: ReviewAnswerContext; fence: ReviewFence; choices: ReviewChoices;
  source(candidate: ReviewCandidate, quote: string): HTMLElement;
  /** Opens the create form; nothing has been written. */
  onCreate(group: ReviewGroup): void;
  onOneAtATime(group: ReviewGroup): void;
  /** A run ended, saved or not. The caller reads the review again before any further write. */
  onChanged(outcome: ReviewOutcome): void;
};

const QUOTES_SHOWN = 3;
export const RULE_MAY_BE_SAVED = "A phrase may have been added to the campaign's \"Not characters\" list.";
const sentences = (...parts: (string | null | false | undefined)[]) => parts.filter(Boolean).join(" ");
/** A choice belongs to the suggestion and the passages it was made for. With others the key differs, and the choice is not used. */
export const choiceKey = ({ suggested, targetIds, items }: ReviewGroup) => JSON.stringify([suggested, targetIds, items.map(({ id, source }) => [id, source.turnId, source.narrationRevision, source.sourceHash])]);
const quoted = (group: ReviewGroup) => group.names.map(name => `“${name}”`).join(", ");
export const isReviewConflict = (error: unknown) => (error as { statusCode?: number } | null)?.statusCode === 409;
export const isGenerationConflict = (error: unknown) => (error as { domainCode?: string | null } | null)?.domainCode === "cast_generation_active";

/** A label per character with its names, role and last turn; characters that would read the same also show their id. */
export function characterChoiceLabels(people: readonly CastCharacter[]): Map<string, string> {
  const label = (person: CastCharacter) => `${person.name}${person.aliases.length ? ` (${person.aliases.join(", ")})` : ""}${person.profile["story.role"] ? ` · ${person.profile["story.role"]}` : ""} · last observed turn ${person.lastObservedTurn}`;
  const counts = new Map<string, number>();
  for (const person of people) counts.set(label(person), (counts.get(label(person)) ?? 0) + 1);
  return new Map(people.map(person => [person.id, counts.get(label(person))! > 1 ? `${label(person)} · ${person.id}` : label(person)]));
}

/** What to tell the user after `answer` was saved for every item the server took. */
export function reviewAnswerMessage(group: ReviewGroup, answer: ReviewAnswer, result: ReviewAnswerResult, characterName: string): string {
  if (answer.kind === "dismiss") return `Dismissed ${quoted(group)}.`;
  // The note says what happened to the item when its rule was refused.
  if (answer.kind === "not_a_character") return result.note ?? `Not a character: ${quoted(group)}. Saved to the campaign's "Not characters" list.`;
  const total = group.items.length, saved = total - result.refused;
  return sentences(!result.refused ? `Saved ${quoted(group)} as ${characterName}.` : saved > 0 && `Saved ${saved} of ${total} passages as ${characterName}.`, result.note);
}

/** Needs attention: one card per group, each settled by one answer, and one button that accepts every suggestion its card still shows. */
export function renderReviewGroups(host: HTMLElement, options: ReviewGroupsOptions): { focus(candidateId: string): boolean; dispose(): void } {
  const doc = host.ownerDocument, { groups, people, fence, choices } = options;
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") => { const result = doc.createElement(tag); result.textContent = text; if (className) result.className = className; return result; };
  const button = (text: string, action: () => void, disabled = false) => { const result = node("button", text); result.type = "button"; result.disabled = disabled; result.addEventListener("click", action); return result; };
  const labels = characterChoiceLabels(people), byName = [...people].sort((a, b) => a.name.localeCompare(b.name));
  let disposed = false, busy = false;
  const context: ReviewAnswerContext = { ...options.context, canWrite: async () => !disposed && await options.context.canWrite() && !disposed };
  const status = node("p"); status.setAttribute("role", "status");
  const root = node("div", "", "review-groups"), headings: HTMLElement[] = [];
  /** Groups whose card shows something else than its suggestion. Accept all leaves them. */
  const changed = new Set<ReviewGroup>();
  const unchanged = () => groups.filter(group => group.suggested && !changed.has(group));

  async function run(progress: string, work: () => Promise<ReviewOutcome>) {
    if (busy || disposed || !options.editing) return;
    busy = true; status.textContent = progress;
    for (const control of root.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>("button,input,select")) control.disabled = true;
    const outcome = await work();
    if (!disposed) options.onChanged(outcome);
  }
  async function save(group: ReviewGroup, answer: ReviewAnswer): Promise<ReviewOutcome> {
    const here = group.items[0]!.id;
    try {
      const result = await answerReviewGroup(context, group, answer, fence);
      if (result.stopped) return { message: sentences(GENERATION_LOCK_REASON, result.note, Boolean(result.undo?.rules.length) && RULE_MAY_BE_SAVED), undo: result.undo, fence: result.fence, next: here };
      // Once saved, the choice is used up. An Undo brings the card back with its suggestion.
      choices.delete(choiceKey(group));
      const name = answer.kind === "same_as" ? people.find(person => person.id === answer.characterId)?.name ?? "" : "";
      return { message: reviewAnswerMessage(group, answer, result, name), undo: result.undo, fence: result.fence, next: groups[groups.indexOf(group) + 1]?.items[0]!.id ?? null };
    } catch (error) {
      const reason = isGenerationConflict(error) ? GENERATION_LOCK_REASON
        : isReviewConflict(error) ? `The story or characters changed, so ${quoted(group)} was not fully saved.` : `${quoted(group)} could not be fully saved. What is left is still here.`;
      return { message: sentences(reason, answer.kind === "not_a_character" && RULE_MAY_BE_SAVED), undo: null, fence, next: here };
    }
  }
  async function saveAll(): Promise<ReviewOutcome> {
    const accepting = unchanged();
    let finished = 0;
    const result = await acceptAllSuggestions(context, accepting, fence, (done, total) => { finished = done; if (!disposed) status.textContent = `Saving ${Math.min(done + 1, total)} of ${total}…`; });
    const { accepted, total, error, stopped, notes } = result, unfinished = stopped || error !== null;
    const reason = !unfinished ? null : stopped || isGenerationConflict(error) ? GENERATION_LOCK_REASON
      : isReviewConflict(error) ? "The story or characters changed, so the rest are still here." : "The rest could not be saved and are still here.";
    const ruleMayBeSaved = unfinished && accepting[finished]?.suggested?.kind === "not_a_character";
    // Only a finished run knows what is left.
    const left = changed.size && !unfinished ? groups.length - accepted : 0;
    return { message: sentences(accepted < total ? `Saved ${accepted} of ${total} groups.` : total === 1 ? "Saved 1 group." : changed.size ? `Saved ${total} groups.` : `Saved all ${total} groups.`,
      reason, ruleMayBeSaved && RULE_MAY_BE_SAVED, ...notes, left > 0 && (left === 1 ? "1 group is left to answer." : `${left} groups are left to answer.`)),
      undo: null, fence: result.fence, next: null };
  }

  function renderPassages(group: ReviewGroup): HTMLElement[] {
    const passages = new Map<string, HTMLElement>();
    for (const candidate of group.items) for (const { quote } of candidate.proposal.identityEvidence) {
      const key = JSON.stringify([candidate.source.turnId, quote]);
      if (passages.has(key)) continue;
      const passage = node("div", "", "review-passage"); passage.append(node("blockquote", quote), options.source(candidate, quote)); passages.set(key, passage);
    }
    const all = [...passages.values()], rest = all.slice(QUOTES_SHOWN);
    const result: HTMLElement[] = [node("p", `${all.length} ${all.length === 1 ? "passage" : "passages"}`), ...all.slice(0, QUOTES_SHOWN)];
    if (rest.length) { const more = node("details"); more.append(node("summary", `${rest.length} more`), ...rest); result.push(more); }
    return result;
  }
  function renderGroup(group: ReviewGroup, index: number): HTMLElement {
    const card = node("section", "", "review-group"), heading = node("h4", group.names.join(", "));
    heading.id = `review-group-${index}`; heading.tabIndex = -1; headings.push(heading); card.setAttribute("aria-labelledby", heading.id);
    // A dismissal names the passage's source; a server that does not send it cannot take one.
    const dismissable = options.editing && group.items.every(candidate => candidate.source.sourceHash);
    const likely = group.targetIds.flatMap(id => people.find(person => person.id === id) ?? []);
    let kind = group.suggested?.kind ?? null, targetId = group.suggested?.kind === "same_as" ? group.suggested.characterId : likely[0]?.id ?? "";
    const initial = kind, key = choiceKey(group), kept = choices.get(key);
    if (kept && (!kept.targetId || people.some(person => person.id === kept.targetId))) ({ kind, targetId } = kept);
    const answers = node("fieldset"); answers.append(node("legend", "Who is this?"));
    const radios = new Map<ReviewAnswer["kind"], HTMLInputElement>();
    function choice(value: ReviewAnswer["kind"], text: string, enabled: boolean) {
      const label = node("label", "", "cast-choice"), input = node("input"), caption = node("span", text);
      input.type = "radio"; input.name = `review-answer-${index}`; input.value = value; input.disabled = !enabled;
      input.addEventListener("change", () => { kind = value; choose(); });
      radios.set(value, input); label.append(input, caption); answers.append(label); return caption;
    }
    const sameAs = choice("same_as", "", options.editing && people.length > 0);
    const select = node("select"), preview = node("div", "", "review-preview"); select.setAttribute("aria-label", "Existing character"); select.disabled = !options.editing || !people.length;
    const option = (value: string, text: string) => { const entry = node("option", text); entry.value = value; entry.selected = value === targetId; select.append(entry); };
    if (!targetId) option("", "Choose a character");
    for (const person of [...likely, ...byName.filter(person => !likely.includes(person))]) option(person.id, labels.get(person.id)!);
    select.addEventListener("change", () => { targetId = select.value; if (targetId) kind = "same_as"; choose(); });
    answers.append(select, preview);
    choice("new_character", "New character", options.editing); choice("not_a_character", "Not a character", dismissable);
    const accept = button("Accept", () => {
      if (kind === "new_character") { if (!busy) options.onCreate(group); return; }
      const answer: ReviewAnswer | null = kind === "same_as" ? targetId ? { kind, characterId: targetId } : null : kind ? { kind } : null;
      if (answer) void run("Saving…", () => save(group, answer));
    });
    accept.className = "primary";
    function choose() { choices.set(key, { kind, targetId }); show(); showAcceptAll(); }
    function show() {
      const target = people.find(person => person.id === targetId), role = target?.profile["story.role"];
      sameAs.textContent = target ? `Same as ${target.name}` : "Same as…";
      preview.replaceChildren(...(target ? [...(role ? [node("p", `Role: ${role}`)] : []), node("p", `Last observed turn ${target.lastObservedTurn}`)] : []));
      for (const [value, input] of radios) input.checked = value === kind;
      accept.disabled = !options.editing || !kind || radios.get(kind)!.disabled || kind === "same_as" && !target;
      if (kind !== initial || group.suggested?.kind === "same_as" && targetId !== group.suggested.characterId) changed.add(group); else changed.delete(group);
    }
    show();
    const actions = node("div", "", "review-group-actions");
    actions.append(accept, button("Dismiss", () => { void run("Saving…", () => save(group, { kind: "dismiss" })); }, !dismissable), button("One at a time", () => options.onOneAtATime(group)));
    card.append(heading, ...renderPassages(group), answers, actions);
    return card;
  }

  const acceptAll = button("", () => { void run("Saving…", saveAll); }), summary = node("span"); acceptAll.className = "primary";
  function showAcceptAll() {
    const accepting = unchanged();
    const count = (kind: ReviewAnswer["kind"], text: string) => { const total = accepting.filter(group => group.suggested!.kind === kind).length; return total ? [`${total} ${text}`] : []; };
    acceptAll.textContent = `Accept all suggestions (${accepting.length})`; acceptAll.disabled = !options.editing || !accepting.length;
    summary.textContent = [...count("same_as", "same as"), ...count("new_character", "new"), ...count("not_a_character", "not a character")].join(" · ");
  }
  if (groups.some(group => group.suggested)) { const all = node("div", "", "review-accept-all"); all.append(acceptAll, summary); root.append(all); }
  root.append(status, ...groups.map(renderGroup)); showAcceptAll(); host.replaceChildren(root);
  return {
    /** Focuses the group that holds this item; false when it is gone. */
    focus(candidateId) {
      const heading = headings[groups.findIndex(group => group.items.some(candidate => candidate.id === candidateId))];
      heading?.focus(); return Boolean(heading);
    },
    dispose() { disposed = true; }
  };
}
