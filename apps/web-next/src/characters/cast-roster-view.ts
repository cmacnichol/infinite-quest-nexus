import { characterAvatar } from "./character-avatar.js";
import { characterCard, trackingSummary, type CastAttention, type CharacterPolicyContext } from "@infinite-quest/client-core";
import type { CastCharacter, CastDiscoveryStatus, CharacterFilter } from "@infinite-quest/contracts";
import { createButton, createField, type FieldControl } from "../ui/controls.js";

export type CastRosterViewOptions = {
  characters: CastCharacter[]; attention: Record<string, CastAttention | undefined>;
  tracking: CastDiscoveryStatus | null; attentionTotal: number | null;
  filters: Array<[CharacterFilter, string]>; filter: CharacterFilter; query: string;
  canAdd: boolean; addDisabledReason?: string; secondaryActions: HTMLElement[]; tools: HTMLElement[];
  /** Tracking actions that need attention, shown beside the headline rather than inside the collapsed tools. */
  alerts?: HTMLElement[];
  /** The text as typed, before the search delay; `onQuery` follows it. */
  onInput?(query: string): void; onQuery(query: string, filter: CharacterFilter): void; onOpen(id: string): void; onAdd(): void; onAttention(): void;
  debounceMs?: number; schedule?: (fn: () => void, ms: number) => () => void;
  /** The context decides the card badges. */
  cards: { context: CharacterPolicyContext };
};

const searchable = (person: CastCharacter) => [person.name, ...person.aliases].map(value => value.toLocaleLowerCase());

export function renderCastRoster(host: HTMLElement, options: CastRosterViewOptions): { search: FieldControl; dispose(): void } {
  const doc = host.ownerDocument;
  const root = doc.createElement("section"); root.className = "cast-roster-view";
  const status = doc.createElement("section"); status.className = "cast-roster-status";
  const summary = trackingSummary(options.tracking); status.dataset.tone = summary.tone;
  const headline = doc.createElement("p"); headline.textContent = summary.headline; status.append(headline);
  if (options.alerts?.length) { const alerts = doc.createElement("div"); alerts.className = "cast-roster-alerts"; alerts.append(...options.alerts); status.append(alerts); }
  const tools = doc.createElement("details"); tools.className = "cast-roster-tools";
  const toolsTitle = doc.createElement("summary"); toolsTitle.textContent = "Tracking and tools"; tools.append(toolsTitle);
  for (const detail of summary.details) { const line = doc.createElement("p"); line.textContent = detail; tools.append(line); }
  tools.append(...options.tools); status.append(tools);
  const toolbar = doc.createElement("section"); toolbar.className = "cast-roster-toolbar";
  const button = (text: string, action: () => void) => createButton(doc, text, { onClick: action });
  const form = doc.createElement("form"); form.className = "cast-roster-search";
  const search = createField(doc, "Search characters", { type: "search", value: options.query, maxLength: 200 });
  const chips = doc.createElement("div");
  let chosen = options.filter;
  chips.className = "cast-roster-chips"; chips.setAttribute("role", "group"); chips.setAttribute("aria-label", "Filter characters");
  for (const [value, label] of options.filters) {
    const chip = button(label, () => { chosen = value; run(); }); chip.className = "cast-roster-chip"; chip.dataset.filter = value;
    chip.setAttribute("aria-pressed", String(value === options.filter)); chips.append(chip);
  }
  form.append(search, createButton(doc, "Search", { submit: true }));
  const actions = doc.createElement("div"); actions.className = "cast-roster-actions";
  const attention = button(options.attentionTotal === null ? "Needs attention" : `Needs attention (${options.attentionTotal})`, options.onAttention);
  const add = button("Add character", options.onAdd); add.disabled = !options.canAdd;
  actions.append(attention, ...options.secondaryActions, add);
  if (!options.canAdd && options.addDisabledReason) { const reason = doc.createElement("p"); reason.className = "cast-roster-add-reason"; reason.textContent = options.addDisabledReason; actions.append(reason); }
  toolbar.append(form, chips, actions);
  const list = doc.createElement("section"); list.className = "cast-roster-list";
  const characters = [...options.characters.filter(person => person.origin.kind === "protagonist"), ...options.characters.filter(person => person.origin.kind !== "protagonist")];
  if (!characters.length) { const empty = doc.createElement("p"); empty.textContent = options.query.trim() || options.filter !== "all" ? "No characters match this search." : "No supporting characters yet. Add someone from your story."; list.append(empty); }
  const cards = new Map<HTMLElement, CastCharacter>();
  for (const person of characters) {
    const item = renderCard(person); cards.set(item, person); list.append(item);
  }
  /** A list, so assistive technology reads each badge on its own rather than as one run of text. */
  function badgeList(items: readonly { kind: string; label: string }[]): HTMLElement {
    const badges = doc.createElement("ul"); badges.className = "cast-roster-badges";
    for (const badge of items) { const el = doc.createElement("li"); el.className = "cast-badge"; el.dataset.kind = badge.kind; el.textContent = badge.label; badges.append(el); }
    return badges;
  }
  function renderCard(person: CastCharacter): HTMLElement {
    const card = characterCard(person, options.attention[person.id], options.cards.context);
    const item = doc.createElement("article"); item.className = "cast-roster-row cast-roster-card"; item.dataset.characterId = card.id;
    const picture = characterAvatar(doc, "cast-card-initials", card);
    const role = doc.createElement("p"); role.className = "cast-card-role"; role.textContent = card.role;
    const badges = badgeList(card.badges);
    const seen = doc.createElement("p"); seen.className = "cast-roster-last-seen"; seen.textContent = card.lastSeen;
    item.append(picture.element, button(card.name, () => options.onOpen(card.id)), role, badges, seen);
    return item;
  }
  /** Narrows the loaded cards at once; the debounced query then asks the server. */
  function narrow() {
    const term = search.value.trim().toLocaleLowerCase();
    for (const [item, person] of cards) item.hidden = Boolean(term) && !searchable(person).some(value => value.includes(term));
  }
  root.append(status, toolbar, list); host.replaceChildren(root);
  const schedule = options.schedule ?? ((fn: () => void, ms: number) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); });
  let cancel: (() => void) | undefined; let disposed = false;
  function run() { cancel?.(); cancel = undefined; if (!disposed) options.onQuery(search.value, chosen); }
  search.addEventListener("input", () => { options.onInput?.(search.value); narrow(); cancel?.(); cancel = schedule(() => { cancel = undefined; if (!disposed) options.onQuery(search.value, chosen); }, options.debounceMs ?? 250); });
  form.addEventListener("submit", event => { event.preventDefault(); run(); });
  return { search, dispose: () => { disposed = true; cancel?.(); cancel = undefined; } };
}
