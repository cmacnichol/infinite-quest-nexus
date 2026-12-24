import { structuredFieldsFor } from "../world-editor-fields.js";
import type { EditableWorldDraft } from "../world-editor-model.js";

const shown = (value: unknown): string => typeof value === "string" ? value.trim() : typeof value === "number" || typeof value === "boolean" ? String(value) : "";
const field = (record: unknown, key: string): string => typeof record === "object" && record !== null ? shown((record as Record<string, unknown>)[key]) : "";
const line = (name: string, more: string, text = "") => [name || "Without a name", more && ` (${more})`, text && ` — ${text}`].join("");

/** What each collection of a draft holds, one line for each entry. A relationship names its two entities, not their IDs. */
function collections({ entities, relationships, rpgStats, defaultTriggers, eventTriggers, playableCharacters, assets, defaults }: EditableWorldDraft): readonly (readonly [label: string, lines: readonly string[]])[] {
  const names = new Map(entities.map((entity) => [field(entity, "id"), shown(structuredFieldsFor("entity", entity).name)]));
  const end = (value: unknown) => names.get(shown(value)) || shown(value) || "?";
  const trigger = (value: unknown) => {
    const { name, condition, effect } = structuredFieldsFor("trigger", value);
    return line(shown(name), "", [shown(condition), shown(effect)].filter(Boolean).join(" → "));
  };
  return [
    ["Characters", playableCharacters.map((character) => shown(structuredFieldsFor("character", character).name) || "Without a name")],
    ["Entities", entities.map((entity) => { const { name, type, description } = structuredFieldsFor("entity", entity); return line(shown(name), shown(type), shown(description)); })],
    ["Relationships", relationships.map((item) => { const { source, target, type, description } = structuredFieldsFor("relationship", item); return line(`${end(source)} → ${end(target)}`, shown(type), shown(description)); })],
    ["Stats", rpgStats.map((stat) => { const { name, value, note } = structuredFieldsFor("stat", stat); return line(shown(name), shown(value), shown(note)); })],
    ["Default trackers", defaultTriggers.map((tracker) => { const { name, value, rules } = structuredFieldsFor("tracker", tracker); return line(shown(name), shown(value), shown(rules)); })],
    ["Event triggers", eventTriggers.map(trigger)],
    ["Assets", assets.map((asset) => field(asset, "filename") || field(asset, "id") || "Without a name")],
    ["Defaults", Object.entries(defaults).map(([key, value]) => `${key}: ${shown(value) || "set"}`)]
  ];
}

/** A draft to read: its texts and its cover, then every collection that holds something, folded away. */
export function draftSummary(document: Document, draft: EditableWorldDraft, texts: readonly (readonly [key: string, label: string])[], cover: string): HTMLElement {
  const element = document.createElement("section"), list = document.createElement("dl");
  element.className = "draft-summary";
  element.setAttribute("aria-label", "What is in it");
  for (const [label, text] of [...texts.map(([key, label]) => [label, field(draft.world, key)] as const), ["Cover", cover] as const]) {
    if (!text) continue;
    const term = document.createElement("dt"), value = document.createElement("dd");
    term.textContent = label;
    value.textContent = text;
    list.append(term, value);
  }
  element.append(list);
  const empty: string[] = [];
  for (const [label, lines] of collections(draft)) {
    if (!lines.length) {
      empty.push(label.toLowerCase());
      continue;
    }
    const part = document.createElement("details"), summary = document.createElement("summary"), entries = document.createElement("ul");
    summary.textContent = `${label} (${lines.length})`;
    entries.append(...lines.map((text) => { const item = document.createElement("li"); item.textContent = text; return item; }));
    part.append(summary, entries);
    element.append(part);
  }
  if (empty.length) {
    const note = document.createElement("p");
    note.textContent = `Without ${new Intl.ListFormat("en", { type: "disjunction" }).format(empty)}.`;
    element.append(note);
  }
  return element;
}
