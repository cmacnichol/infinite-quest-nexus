import { castEvidenceOrder } from "@infinite-quest/contracts";
import { SHEET_FIELD_DESCRIPTORS } from "../../../../packages/client-core/src/characters/profile-fields.js";
import type { ConflictChoice } from "../../../../packages/client-core/src/characters/sheet-changes.js";
import type { CharacterField } from "../../../../packages/client-core/src/characters/sheet.js";
import { createField, createSelect } from "../ui/controls.js";

/** Field parts the character sheet and the character page share: display, provenance, inputs, conflicts and retraction copy. */
export type RetractionPreview = { currentValue: string | null; projectedValue: string | null; quote: string; turn: number };
export type FieldLimit = { maxLength: number; maxItems?: number };
type Descriptor = (typeof SHEET_FIELD_DESCRIPTORS)[number];

export const descriptorFor = (path: string): Descriptor | undefined => SHEET_FIELD_DESCRIPTORS.find(item => item.path === path);

/** The shown value, with a select option's label in place of its stored value; null when empty. */
export function fieldDisplayValue(field: Pick<CharacterField, "path" | "value">): string | null {
  const shown = Array.isArray(field.value) ? field.value.join(", ") : field.value;
  return (shown && descriptorFor(field.path)?.options?.find(option => option.value === shown)?.label) || shown || null;
}

export function hasFieldValue(field: Pick<CharacterField, "value">): boolean {
  return field.value !== null && (Array.isArray(field.value) ? field.value.length > 0 : field.value.trim().length > 0);
}

/** Where a value came from: a badge, then any replaced edit and any story disagreement. */
export function provenanceNotes(field: CharacterField): { badge: string; notes: string[] } {
  const badge = field.origin === "user" && field.editTurn !== null ? `Your edit · turn ${field.editTurn}` : field.origin === "observed" && field.observedTurn !== null ? `From story · turn ${field.observedTurn}` : field.origin === "claim" ? "Unverified claim" : field.origin === "conflicted" ? "Conflict" : "";
  const notes: string[] = [];
  if (field.replacedEditTurn !== null) notes.push(`Replaced your edit from turn ${field.replacedEditTurn}`);
  if (field.quote) notes.push(`“${field.quote}”`);
  if (field.storyDiffers) notes.push(`Story differs: ${field.storyDiffers.value} · turn ${field.storyDiffers.turn}`);
  return { badge, notes };
}

export function defaultFieldLimit(path: string): FieldLimit {
  const descriptor = descriptorFor(path);
  return { maxLength: descriptor?.maxLength ?? 20000, ...(descriptor?.maxItems ? { maxItems: descriptor.maxItems } : {}) };
}

/** A field's control. A select on Unknown has no value. */
export type SheetInput = HTMLElement & { value: string | null; disabled: boolean };

/** The labelled control the registry names for a field, holding `text` (lists one entry per line). */
export function createFieldInput(doc: Document, field: Pick<CharacterField, "path" | "label" | "value">, id: string, limit: FieldLimit, text = fieldInputText(field.value)): SheetInput {
  const descriptor = descriptorFor(field.path), known = descriptor?.options?.some(option => option.value === text);
  const input: SheetInput = descriptor?.input === "select"
    ? createSelect(doc, field.label, [...(known ? [] : [{ value: "", label: "Unknown", disabled: true }]), ...descriptor.options ?? []], known ? text : "")
    : createField(doc, field.label, { value: text, ...(descriptor?.input === "text" ? {} : { rows: 2 }), ...(descriptor?.input === "list" ? {} : { maxLength: limit.maxLength }) });
  input.id = id;
  return input;
}

export function fieldInputText(value: string | string[] | null): string {
  return Array.isArray(value) ? value.join("\n") : value ?? "";
}

/** The value an input holds, trimmed; undefined for a select left on Unknown. */
export function readFieldInput(path: string, raw: string): string | string[] | undefined {
  const input = descriptorFor(path)?.input;
  if (input === "select" && !raw) return undefined;
  return input === "list" ? raw.split(/\r?\n/).map(item => item.trim()).filter(Boolean) : raw.trim();
}

export function fieldInputError(label: string, value: string | string[], limit: FieldLimit): string | null {
  if (!Array.isArray(value)) return null;
  if (limit.maxItems !== undefined && value.length > limit.maxItems) return `${label} can have at most ${limit.maxItems} entries.`;
  return value.some(item => item.length > limit.maxLength) ? `Each ${label} entry can be at most ${limit.maxLength} characters.` : null;
}

export function conflictChoiceText(choice: ConflictChoice): string {
  return `${choice.value}${choice.latestTurn === null ? "" : ` · turn ${choice.latestTurn}`}${choice.quote === null ? "" : ` · “${choice.quote}”`}`;
}

/** The observation a conflict choice's *This is wrong* retracts: only its newest evidence, and only while eligible. */
export function retractableChoiceObservation(field: CharacterField, choice: ConflictChoice): string | null {
  const candidates = field.observations.filter(obs => choice.observationIds.includes(obs.id)).sort((a, b) => { const x = castEvidenceOrder(a.evidence), y = castEvidenceOrder(b.evidence); return y[0] - x[0] || y[1] - x[1]; });
  const id = choice.retractableObservationId;
  return id && candidates[0]?.id === id && field.retractableObservationIds.includes(id) ? id : null;
}

/** The displayed fact's *This is wrong* target, when it may be retracted. */
export function retractableFieldObservation(field: CharacterField): string | null {
  return field.retractable && field.retractableObservationIds.includes(field.retractable.id) ? field.retractable.id : null;
}

export function retractionPreviewLines(label: string, data: RetractionPreview): string[] {
  return [`${label} now reads: ${data.currentValue || "Unknown"}`, `After this, ${label} will read: ${data.projectedValue || "Unknown"}`, `“${data.quote}” · turn ${data.turn}`];
}
