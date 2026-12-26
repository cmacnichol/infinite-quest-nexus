import { isPointOfViewContextProtocol, isStatusContextProtocol, usesYieldingStateEdits } from "../../contracts/src/story-prompt.js";
import { castContextStatusFictionFieldSchema, castGenerationSnapshotSchema, type CastGenerationSnapshot } from "../../contracts/src/campaign-cast-context.js";
import { castFieldSchema, stateEditReplacement, type CastEvidence, type CastField } from "../../contracts/src/campaign-cast.js";
import type { CastWireRevision } from "../../contracts/src/generation.js";
import { castEvidenceOrder, projectCastProfile, validateCastFiction } from "./campaign-cast.js";
import { buildScopedEntityCatalog, findEntityReferences } from "./entity-references.js";
import { estimateTokens } from "./text.js";

export type CastContextField = { field: CastField; value: string; authority: "user" | "observation";
  evidenceId: string; evidence: CastEvidence };
export type CastV2ContextField = { field: string; value: string; authority: "user" | "authored" | "observation"; evidenceId: string;
  source: { kind: string; effectiveTurnNumber?: number; turnNumber?: number } };
/** `content` is what the provider gets. `fields` always name their evidence, also when `content` leaves the ID out. */
export type CastContextRecord = { characterId: string; revision: number; content: string; fields: (CastContextField | CastV2ContextField)[] };
export type CastContextReason = "direct_reference" | "open_thread" | "pinned" | "recent_observation" | "recent_mention";
export type CastContextExplanation = { selected: { characterId: string; name: string; reason: CastContextReason }[]; omitted: { characterId: string; reason: "budget" | "ignored" | "ambiguous" | "not_relevant" | "status" }[]; omittedFields?: { characterId: string; field: string; reason: "budget" }[] };
export function castContextNotice(contextVersion: string, status: CastGenerationSnapshot["discoveryStatus"]): string {
  if (usesYieldingStateEdits(contextVersion)) {
    return status === "current" ? "User corrections are portrayal authority from their effective turn. User state edits are authority until later story evidence. Older conflicting facts remain historical evidence."
      : status === "off" ? "Character discovery is off. User corrections guide portrayal; state edits yield to later recorded story evidence. Observations are dated last-known state; use accepted history for later events."
        : "Tracking is incomplete. User corrections remain portrayal authority; user state edits are authority until later recorded story evidence. Other observations are dated, lower-authority last-known state; use accepted history for intervening events.";
  }
  return status === "current" ? "Authored and user-edited fields guide portrayal. Observations are lower-authority evidence."
    : status === "off" ? "Character discovery is off. Observations are dated, lower-authority last-known state; use accepted history for later events."
      : "Character tracking is incomplete. Observations are dated, lower-authority last-known state; use accepted history for later events.";
}
export function castContextTokenBudget(contextHeadroom: number, requestHeadroom = contextHeadroom): number {
  return Math.min(3000, Math.floor(0.10 * Math.max(0, Math.min(contextHeadroom, requestHeadroom))));
}
export type CastContextSelection = { records: CastContextRecord[]; content: string; estimatedTokens: number;
  omittedCharacterIds: string[]; omittedFieldCount: number; explanation: CastContextExplanation;
  coverage: { fromTurn: number | null; throughTurn: number | null; baseTurn: number; current: boolean } };
type CapturedReadonly<T> = T extends readonly (infer U)[] ? readonly CapturedReadonly<U>[]
  : T extends object ? { readonly [K in keyof T]: CapturedReadonly<T[K]> } : T;

function usable(evidence: CastEvidence, baseTurn: number) {
  return !(evidence.kind === "turn" && evidence.invalidated) && castEvidenceOrder(evidence)[0] <= baseTurn;
}

/**
 * Matches the Point-of-View Character: the character with `pointOfViewCharacterId` when given,
 * otherwise the protagonist-origin (Starting Character) row.
 */
function isPointOfViewCharacter(pointOfViewCharacterId: string | undefined) {
  return (person: { id: string; origin: { kind: string } }) => pointOfViewCharacterId === undefined
    ? person.origin.kind === "protagonist" : person.id === pointOfViewCharacterId;
}

/**
 * Characters never ranked as Supporting Characters: the Point-of-View Character, and the Starting
 * Character, which the scoped entity catalog never lists as a campaign character.
 */
function isUnranked(pointOfViewCharacterId: string | undefined) {
  const pointOfView = isPointOfViewCharacter(pointOfViewCharacterId);
  return (person: { id: string; origin: { kind: string } }) => person.origin.kind === "protagonist" || pointOfView(person);
}

/** Pure selection over captured authority; this function performs no discovery or mutable reads. */
export function selectCastContext(input: {
  snapshot: CapturedReadonly<CastGenerationSnapshot>; direction: string; currentScene: string; openThreads: readonly string[]; budgetTokens: number; contextProtocol?: string; retractedObservationIds?: ReadonlySet<string>;
  pointOfViewCharacterId?: string;
  /** Who led the base turn and the two before it, newest first. Read only under the point-of-view context protocols. */
  recentLeaderIds?: readonly string[];
  /** Frozen on the job. Read only for snapshots from `cast-context-v2` on; an older one is replayed as it was. */
  castWireRevision?: CastWireRevision;
}): CastContextSelection {
  const snapshot = castGenerationSnapshotSchema.parse(input.snapshot);
  if (snapshot.version !== "cast-context-v1") return selectCastContextV2(snapshot, input);
  const retractedObservationIds = snapshot.retractedObservationIds ? new Set(snapshot.retractedObservationIds) : input.retractedObservationIds;
  const budget = Number.isFinite(input.budgetTokens) ? Math.max(0, Math.floor(input.budgetTokens)) : 0;
  const baseTurn = snapshot.boundary.turnNumber;
  const current = snapshot.discoveryStatus === "current" && snapshot.trackedThroughTurn === baseTurn;
  const coverage = { fromTurn: snapshot.coverageStartTurn, throughTurn: snapshot.trackedThroughTurn, baseTurn, current };
  const unranked = isUnranked(input.pointOfViewCharacterId);
  const viewpoint = snapshot.characters.find(isPointOfViewCharacter(input.pointOfViewCharacterId));
  const catalog = buildScopedEntityCatalog({ campaignCharacters: snapshot.characters,
    ...(viewpoint ? { characterSnapshot: { id: viewpoint.id, name: viewpoint.name, aliases: viewpoint.aliases } } : {}) });
  const direct = `${input.direction}\n${input.currentScene}`;
  const threads = input.openThreads.join("\n");
  const matched = (text: string) => new Set(findEntityReferences(text, catalog).map((entry) => entry.id));
  const directIds = matched(direct), threadIds = matched(threads);
  const omitted: CastContextExplanation["omitted"] = snapshot.characters.filter((person) => person.ignored && !unranked(person)).map((person) => ({ characterId: person.id, reason: "ignored" }));
  const ranked = snapshot.characters.filter((person) => !unranked(person) && !person.ignored && !person.removed && !person.mergedIntoCharacterId).map((person) => {
    const key = `campaign:${person.id}`;
    const reference = catalog.find((entry) => entry.id === key)!;
    const ambiguousOnly = !directIds.has(key) && !threadIds.has(key)
      && findEntityReferences(`${direct}\n${threads}`, [reference]).length > 0;
    const rank = directIds.has(key) ? 0 : threadIds.has(key) ? 1 : person.pinned ? 2
      : !ambiguousOnly && Math.max(person.lastObservedTurn, person.lastMentionedTurn ?? 0) > 0 && Math.max(person.lastObservedTurn, person.lastMentionedTurn ?? 0) >= baseTurn - 2 ? 3 : 4;
    if (rank === 4) omitted.push({ characterId: person.id, reason: ambiguousOnly ? "ambiguous" : "not_relevant" });
    return { person, rank };
  }).filter(({ rank }) => rank < 4).sort((a, b) => a.rank - b.rank
    || Math.max(b.person.lastObservedTurn, b.person.lastMentionedTurn ?? 0) - Math.max(a.person.lastObservedTurn, a.person.lastMentionedTurn ?? 0) || a.person.id.localeCompare(b.person.id, "en"));
  const records: CastContextRecord[] = [];
  let omittedFieldCount = 0;
  const notice = input.contextProtocol !== undefined && usesYieldingStateEdits(input.contextProtocol) ? castContextNotice(input.contextProtocol, current ? "current" : snapshot.discoveryStatus === "off" ? "off" : "pending") : current
    ? "User field overrides are current portrayal authority from their effective turn. Older conflicting facts remain historical evidence."
    : "Tracking is incomplete. User field overrides remain portrayal authority; stable observations are dated historical evidence. Dynamic observations are omitted. Use accepted history for intervening events.";
  const envelope = () => JSON.stringify({ coverage, notice, characters: records.map((record) => JSON.parse(record.content) as unknown) });
  for (const { person } of ranked) {
    validateCastFiction(person.name); person.aliases.forEach(validateCastFiction);
    const detail = snapshot.details.find((entry) => entry.characterId === person.id)!;
    const overrides = detail.overrides.filter((entry) => usable(entry.evidence, baseTurn));
    const observations = detail.observations.filter((entry) => usable(entry.evidence, baseTurn));
    const ids = new Set(observations.map((entry) => entry.id));
    for (let changed = true; changed;) {
      changed = false;
      for (const entry of observations) if (ids.has(entry.id) && entry.supersedesObservationId && !ids.has(entry.supersedesObservationId)) {
        ids.delete(entry.id); changed = true;
      }
    }
    const supported = observations.filter((entry) => ids.has(entry.id));
    const superseded = new Set(supported.flatMap((entry) => entry.supersedesObservationId ? [entry.supersedesObservationId] : []));
    const v3 = usesYieldingStateEdits(input.contextProtocol);
    const profile = projectCastProfile({ observations: supported, overrides, stateEditPrecedence: v3 ? "yield" : "locked", ...(retractedObservationIds ? { retractedObservationIds } : {}) });
    // New captures retain the already-resolved seeded appearance policy; older v1 captures replay unchanged.
    if (snapshot.retractedObservationIds && person.campaignProfile && person.fieldSources?.["appearance.description"] === "observation") {
      const value = person.profile["appearance.description"];
      if (value !== undefined) profile["appearance.description"] = value;
    }
    const fields: CastContextField[] = [];
    for (const field of castFieldSchema.options) {
      const value = profile[field];
      if (value === undefined) continue;
      const override = overrides.find((entry) => entry.field === field);
      const replacement = v3 && override ? stateEditReplacement(override, supported, retractedObservationIds) : null;
      const observation = replacement ?? supported.filter((entry) => !superseded.has(entry.id) && !retractedObservationIds?.has(entry.id) && entry.field === field && entry.mode === "fact" && entry.value === value)
        .sort((a, b) => castEvidenceOrder(b.evidence)[0] - castEvidenceOrder(a.evidence)[0]
          || castEvidenceOrder(b.evidence)[1] - castEvidenceOrder(a.evidence)[1]).at(0);
      if (!override && !(v3 && snapshot.discoveryStatus === "off") && (!current || observation?.evidence.kind === "historical_world")
        && (field.startsWith("state.") || field === "story.goals")) { omittedFieldCount++; continue; }
      if (override?.evidence.kind === "user" && (!v3 || !replacement)) fields.push({ field, value, authority: "user", evidenceId: override.evidence.editId, evidence: override.evidence });
      else if (observation) fields.push({ field, value, authority: "observation", evidenceId: observation.id, evidence: observation.evidence });
    }
    fields.sort((a, b) => Number(b.authority === "user") - Number(a.authority === "user"));
    const record: CastContextRecord = { characterId: person.id, revision: person.revision, content: "", fields: [] };
    const serialize = () => JSON.stringify({ characterId: person.id, revision: person.revision, name: person.name, aliases: person.aliases,
      origin: person.origin, firstObservedTurn: person.firstObservedTurn, lastObservedTurn: person.lastObservedTurn,
      fields: record.fields.map((item) => {
        if (!("evidence" in item)) return item;
        const { evidence, ...field } = item; return ({ ...field,
        source: evidence.kind === "turn" ? { kind: "turn", turnId: evidence.turnId, turnNumber: evidence.turnNumber, narrationRevision: evidence.narrationRevision }
          : evidence }); }) });
    record.content = serialize(); records.push(record);
    if (estimateTokens(envelope()) > budget) { records.pop(); omittedFieldCount += fields.length; continue; }
    for (const field of fields) {
      record.fields.push(field); record.content = serialize();
      if (estimateTokens(envelope()) > budget) { record.fields.pop(); record.content = serialize(); omittedFieldCount++; }
    }
  }
  const content = records.length ? envelope() : "";
  const selected = new Set(records.map((record) => record.characterId));
  const reasons: CastContextReason[] = ["direct_reference", "open_thread", "pinned", "recent_observation"];
  const explanation: CastContextExplanation = { selected: ranked.filter(({ person }) => selected.has(person.id)).map(({ person, rank }) => ({ characterId: person.id, name: person.name, reason: reasons[rank]! })),
    omitted: [...omitted, ...ranked.filter(({ person }) => !selected.has(person.id)).map(({ person }) => ({ characterId: person.id, reason: "budget" as const }))] };
  return { records, content, estimatedTokens: estimateTokens(content), coverage, omittedFieldCount, explanation,
    omittedCharacterIds: ranked.filter(({ person }) => !selected.has(person.id)).map(({ person }) => person.id) };
}

/** A v2 provider projection, already ranked by relevance and stripped of non-fiction. */
export type CastFictionCandidate = { characterId: string; name: string; revision?: number; fields: readonly { field: string; value: string; source: string; evidenceKind?: "turn" | "user" | "world" | "historical_world" | undefined; evidenceId?: string | undefined; effectiveTurn?: number | undefined }[] };
const CAST_FICTION_FIELD_ORDER = castContextStatusFictionFieldSchema.options;
type CastFictionRecord = { characterId: string; name: string; revision: number; fields: CastV2ContextField[] };
/** The record as the provider reads it. From revision 2 on, no field shows its internal evidence ID. */
function castWireRecord(record: CastFictionRecord, revision: CastWireRevision) {
  return revision === 1 ? record : { ...record, fields: record.fields.map(({ evidenceId: _internal, ...field }) => field) };
}
/** Admit the smallest identities first, then allocate one field per character per round. */
export function allocateCastFictionContext(candidates: readonly CastFictionCandidate[], headroom: number, notice = "", coverage: CastContextSelection["coverage"] = { fromTurn: null, throughTurn: null, baseTurn: 0, current: false }, overridesFirst = false, castWireRevision: CastWireRevision = 1): {
  content: string; records: CastFictionRecord[]; estimatedTokens: number; omittedCharacterIds: string[]; omittedFieldCount: number; omittedFields: { characterId: string; field: string; reason: "budget" }[];
} {
  const budget = Number.isFinite(headroom) ? Math.min(3000, Math.max(0, Math.floor(headroom))) : 0;
  const records: CastFictionRecord[] = [];
  const omittedCharacterIds: string[] = [];
  let omittedFieldCount = 0;
  const omittedFields: { characterId: string; field: string; reason: "budget" }[] = [];
  const serialize = () => JSON.stringify({ coverage, notice, characters: records.map(record => castWireRecord(record, castWireRevision)) });
  for (const candidate of candidates) {
    const record: CastFictionRecord = { characterId: candidate.characterId, name: candidate.name, revision: candidate.revision ?? 0, fields: [] };
    records.push(record);
    if (estimateTokens(serialize()) > budget) { records.pop(); omittedCharacterIds.push(candidate.characterId); omittedFieldCount += candidate.fields.length; }
  }
  const isUserField = (field: CastFictionCandidate["fields"][number]) => field.source !== "observation" && field.source !== "authored";
  for (const pass of overridesFirst ? ["user", "rest"] as const : ["all"] as const) for (const fieldName of CAST_FICTION_FIELD_ORDER) {
    for (const record of records) {
      const candidate = candidates.find(item => item.characterId === record.characterId)!;
      const field = candidate.fields.find(item => item.field === fieldName && item.value);
      if (!field || pass === "user" && !isUserField(field) || pass === "rest" && isUserField(field)) continue;
      const isObservation = field.source === "observation";
      const kind = field.evidenceKind ?? (isObservation ? "turn" : field.source === "authored" ? "world" : "user");
      record.fields.push({ field: field.field, value: field.value, authority: isObservation ? "observation" : field.source === "authored" ? "authored" : "user", evidenceId: field.evidenceId ?? record.characterId,
        source: { kind, ...(field.effectiveTurn !== undefined ? { [kind === "turn" ? "turnNumber" : "effectiveTurnNumber"]: field.effectiveTurn } : {}) } });
      if (estimateTokens(serialize()) > budget) { record.fields.pop(); omittedFieldCount++; omittedFields.push({ characterId: record.characterId, field: field.field, reason: "budget" }); }
    }
  }
  const content = records.length ? serialize() : "";
  return { content, records, estimatedTokens: estimateTokens(content), omittedCharacterIds, omittedFieldCount, omittedFields };
}

/** New captures use their frozen, fiction-only values. Legacy captures continue through v1 above. */
function selectCastContextV2(snapshot: CastGenerationSnapshot, input: { direction: string; currentScene: string; openThreads: readonly string[]; budgetTokens: number; contextProtocol?: string; pointOfViewCharacterId?: string; recentLeaderIds?: readonly string[]; castWireRevision?: CastWireRevision }): CastContextSelection {
  const baseTurn = snapshot.boundary.turnNumber;
  const current = snapshot.discoveryStatus === "current" && snapshot.trackedThroughTurn === baseTurn;
  const coverage = { fromTurn: snapshot.coverageStartTurn, throughTurn: snapshot.trackedThroughTurn, baseTurn, current };
  const switched = isPointOfViewContextProtocol(input.contextProtocol);
  const holdsPointOfView = isPointOfViewCharacter(input.pointOfViewCharacterId);
  // After a switch the Starting Character is a Supporting Character like any other.
  const unranked = switched ? holdsPointOfView : isUnranked(input.pointOfViewCharacterId);
  const viewpoint = snapshot.characters.find(holdsPointOfView);
  // A character who led a turn was "you" in it, so their name is neither in the scene nor among the mentions.
  const leaders = switched ? input.recentLeaderIds ?? [] : [];
  const catalog = buildScopedEntityCatalog({ campaignCharacters: switched ? snapshot.characters.filter(person => !holdsPointOfView(person)) : snapshot.characters,
    ...(switched ? { includeStartingCharacter: true } : {}),
    ...(viewpoint ? { characterSnapshot: { id: viewpoint.id, name: viewpoint.name, aliases: viewpoint.aliases } } : {}) });
  const directText = `${input.direction}\n${input.currentScene}`;
  const threadText = input.openThreads.join("\n");
  const matches = (text: string) => new Set(findEntityReferences(text, catalog).map(item => item.id));
  const direct = matches(directText), threads = matches(threadText);
  const omitted: CastContextExplanation["omitted"] = [];
  // Campaigns without an active seed keep the ordering they had before presets.
  // The Starting Character's and the viewpoint's authored fields do not decide how the others are ordered.
  const presetOwners = new Set(snapshot.characters.filter(person => !switched || (person.origin.kind !== "protagonist" && !unranked(person))).map(person => person.id));
  const usesPresets = snapshot.fiction!.some(item => presetOwners.has(item.characterId) && item.fields.some(field => field.source === "authored" || field.source === "campaign_edit"));
  // Dead or departed: sent only when the direction, the scene or an open thread names them. A pin or recency is not enough.
  const gone = new Set(isStatusContextProtocol(input.contextProtocol) ? snapshot.fiction!.filter(item => item.fields.some(field =>
    field.field === "state.status" && (field.value === "dead" || field.value === "departed"))).map(item => item.characterId) : []);
  const ranked = snapshot.characters.filter(person => {
    if (unranked(person) || person.removed || person.mergedIntoCharacterId) return false;
    if (person.ignored) { omitted.push({ characterId: person.id, reason: "ignored" }); return false; }
    return true;
  }).map(person => {
    const key = `campaign:${person.id}`;
    const reference = catalog.find(item => item.id === key)!;
    const ambiguous = !direct.has(key) && !threads.has(key) && findEntityReferences(`${directText}\n${threadText}`, [reference]).length > 0;
    const led = leaders.indexOf(person.id);
    const recent = Math.max(person.lastObservedTurn, person.lastMentionedTurn ?? 0, led < 0 ? 0 : baseTurn - led);
    const active = (!ambiguous || led >= 0) && recent > 0 && recent >= baseTurn - 2;
    const rank = direct.has(key) || led === 0 ? 0 : threads.has(key) ? 1 : usesPresets ? (active ? 2 : person.pinned ? 3 : 4) : (person.pinned ? 2 : active ? 3 : 4);
    if (rank === 4) omitted.push({ characterId: person.id, reason: ambiguous ? "ambiguous" : "not_relevant" });
    else if (rank > 1 && gone.has(person.id)) { omitted.push({ characterId: person.id, reason: "status" }); return { person, rank: 4, recent }; }
    return { person, rank, recent };
  }).filter(item => item.rank < 4).sort((a, b) => a.rank - b.rank || b.recent - a.recent || a.person.id.localeCompare(b.person.id, "en"));
  const notice = castContextNotice(input.contextProtocol ?? "", current ? "current" : snapshot.discoveryStatus === "off" ? "off" : "pending");
  const candidates = ranked.map(({ person }) => ({ characterId: person.id, revision: person.revision, name: person.name,
    fields: snapshot.fiction!.find(item => item.characterId === person.id)!.fields }));
  const castWireRevision = input.castWireRevision ?? 1;
  const allocated = allocateCastFictionContext(candidates, input.budgetTokens, notice, coverage, !usesPresets, castWireRevision);
  const admitted = new Set(allocated.records.map(item => item.characterId));
  const reasons: CastContextReason[] = usesPresets ? ["direct_reference", "open_thread", "recent_observation", "pinned"] : ["direct_reference", "open_thread", "pinned", "recent_observation"];
  return { content: allocated.content, estimatedTokens: allocated.estimatedTokens, coverage, omittedFieldCount: allocated.omittedFieldCount,
    omittedCharacterIds: allocated.omittedCharacterIds,
    records: allocated.records.map(record => ({ characterId: record.characterId, revision: record.revision, content: JSON.stringify(castWireRecord(record, castWireRevision)), fields: record.fields })),
    explanation: { selected: ranked.filter(item => admitted.has(item.person.id)).map(item => ({ characterId: item.person.id, name: item.person.name, reason: reasons[item.rank]! })),
      omitted: [...omitted, ...allocated.omittedCharacterIds.map(characterId => ({ characterId, reason: "budget" as const }))], omittedFields: allocated.omittedFields } };
}
