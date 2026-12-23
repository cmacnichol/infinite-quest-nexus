import {
  cloneWorldDraft,
  type EditableWorldDraft,
  type WorldAggregate
} from "./world-editor-model";
import { MAX_CAMPAIGN_EVENT_RULES, TOO_MANY_EVENT_RULES_MESSAGE, campaignEventRuleLengthText, validateCampaignEventTriggers } from "../../../packages/contracts/src/campaign-event-triggers.js";

export type WorldEditorStatus = "saved" | "unsaved" | "saving" | "error";
export type DraftCollectionName =
  | "playableCharacters"
  | "entities"
  | "relationships"
  | "rpgStats"
  | "defaultTriggers"
  | "eventTriggers"
  | "assets";

export interface PendingRemoval {
  id: string;
  collection: DraftCollectionName;
  originalIndex: number;
  value: unknown;
  unlinkedEntities?: unknown[];
}

export interface DraftSaveError {
  kind: string;
  message: string;
}

export interface WorldEditorState {
  authoritativeWorld: WorldAggregate;
  draft: EditableWorldDraft;
  revision: number | null;
  status: WorldEditorStatus;
  pendingRemovals: PendingRemoval[];
  nextRemovalSequence: number;
  saveError: DraftSaveError | null;
}

export interface DraftValidationIssue {
  path: string;
  severity: "error" | "warning";
  message: string;
}

export interface DraftValidation {
  issues: DraftValidationIssue[];
}

export interface PreservedDataNotice {
  path: string;
  message: string;
}

export interface DraftReadiness {
  sections: Array<{
    section: "Overview" | "Characters" | "Canon" | "Mechanics" | "Assets";
    ready: boolean;
    issueCount: number;
  }>;
  warningCount: number;
  /** Problems that stop a campaign from starting. They do not stop a draft save. */
  campaignIssues: string[];
  notices: PreservedDataNotice[];
}

export interface CompletedDraftSave {
  title: string;
  revision: number;
  content: EditableWorldDraft;
}

const DRAFT_KEYS = new Set([
  "schemaVersion",
  "world",
  "playableCharacters",
  "entities",
  "relationships",
  "rpgStats",
  "defaultTriggers",
  "eventTriggers",
  "assets",
  "defaults"
]);
const WORLD_KEYS = new Set([
  "title",
  "genre",
  "tone",
  "premise",
  "backgroundStory",
  "firstAction",
  "rules"
]);
const ADVANCED_JSON_ROOTS = new Set([
  "playableCharacters",
  "entities",
  "relationships",
  "rpgStats",
  "defaultTriggers",
  "eventTriggers",
  "assets",
  "defaults"
]);

function originalCollectionIndex(
  pendingRemovals: readonly PendingRemoval[],
  collection: DraftCollectionName,
  currentIndex: number
): number {
  return pendingRemovals
    .filter((removal) => removal.collection === collection)
    .map((removal) => removal.originalIndex)
    .sort((left, right) => left - right)
    .reduce((originalIndex, removedIndex) => removedIndex <= originalIndex ? originalIndex + 1 : originalIndex, currentIndex);
}

function clone<T>(value: T): T {
  return typeof structuredClone === "function"
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value)) as T;
}

function advancedJsonValue(path: readonly string[], value: unknown): unknown {
  if (path.length !== 1 || typeof value !== "string" || !ADVANCED_JSON_ROOTS.has(path[0]!)) {
    return value;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error(`${path[0]} must contain valid JSON.`);
  }
  if (path[0] === "defaults") {
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("defaults must contain a JSON object.");
    }
  } else if (!Array.isArray(parsed)) {
    throw new Error(`${path[0]} must contain a JSON array.`);
  }
  return parsed;
}

function setAtPath(target: Record<string, unknown>, path: readonly string[], value: unknown): void {
  if (path.length === 0) throw new Error("A draft field path is required.");
  let parent = target;
  for (const segment of path.slice(0, -1)) {
    const child = parent[segment];
    if (typeof child !== "object" || child === null || Array.isArray(child)) {
      throw new Error(`Draft field path ${path.join(".")} is invalid.`);
    }
    parent = child as Record<string, unknown>;
  }
  parent[path[path.length - 1]!] = value;
}

function preservedDataNotices(draft: EditableWorldDraft): PreservedDataNotice[] {
  const message = "Preserved unknown data will be saved unchanged.";
  const worldNotices = Object.keys(draft.world)
    .filter((key) => !WORLD_KEYS.has(key))
    .map((key) => ({ path: `world.${key}`, message }));
  const rootNotices = Object.keys(draft)
    .filter((key) => !DRAFT_KEYS.has(key))
    .map((key) => ({ path: key, message }));
  return [...worldNotices, ...rootNotices];
}

function sectionForPath(path: string): DraftReadiness["sections"][number]["section"] {
  if (path.startsWith("playableCharacters")) return "Characters";
  if (path.startsWith("entities") || path.startsWith("relationships")) return "Canon";
  if (["rpgStats", "defaultTriggers", "eventTriggers", "defaults"].some((root) => path.startsWith(root))) {
    return "Mechanics";
  }
  if (path.startsWith("assets")) return "Assets";
  return "Overview";
}

export function createWorldEditorState(world: WorldAggregate): WorldEditorState {
  return {
    authoritativeWorld: world,
    draft: cloneWorldDraft(world),
    revision: world.draftRevision,
    status: "saved",
    pendingRemovals: [],
    nextRemovalSequence: 1,
    saveError: null
  };
}

export function editWorldDraft(
  state: WorldEditorState,
  path: readonly string[],
  value: unknown
): WorldEditorState {
  const draft = clone(state.draft);
  setAtPath(draft, path, advancedJsonValue(path, value));
  return { ...state, draft, status: "unsaved", saveError: null };
}

export function replaceWorldDraft(
  state: WorldEditorState,
  draft: EditableWorldDraft
): WorldEditorState {
  return { ...state, draft: clone(draft), status: "unsaved", saveError: null };
}

export function addCollectionItem(
  state: WorldEditorState,
  collection: DraftCollectionName,
  value: unknown = {}
): WorldEditorState {
  const draft = clone(state.draft);
  draft[collection].push(clone(value));
  return { ...state, draft, status: "unsaved", saveError: null };
}

export function updateCollectionItem(
  state: WorldEditorState,
  collection: DraftCollectionName,
  index: number,
  value: unknown
): WorldEditorState {
  const current = state.draft[collection];
  if (!Number.isInteger(index) || index < 0 || index >= current.length) {
    throw new RangeError(`No ${collection} item exists at index ${index}.`);
  }
  const draft = clone(state.draft);
  draft[collection][index] = clone(value);
  return { ...state, draft, status: "unsaved", saveError: null };
}

/** A photo is saved by its own request, which makes a new revision. The other edits stay as they are. */
export function setWorldCharacterPhoto(
  state: WorldEditorState,
  characterId: string,
  photoAssetId: string | null,
  revision: number
): WorldEditorState {
  const follow = (value: unknown): unknown => {
    if (typeof value !== "object" || value === null || (value as { id?: unknown }).id !== characterId) return value;
    const { photoAssetId: _before, ...entry } = value as Record<string, unknown>;
    return photoAssetId ? { ...entry, photoAssetId } : entry;
  };
  return {
    ...state,
    revision,
    draft: { ...state.draft, playableCharacters: state.draft.playableCharacters.map(follow) },
    pendingRemovals: state.pendingRemovals.map((removal) =>
      removal.collection === "playableCharacters" ? { ...removal, value: follow(removal.value) } : removal)
  };
}

export function removeCollectionItem(
  state: WorldEditorState,
  collection: DraftCollectionName,
  index: number
): WorldEditorState {
  const current = state.draft[collection];
  if (!Number.isInteger(index) || index < 0 || index >= current.length) {
    throw new RangeError(`No ${collection} item exists at index ${index}.`);
  }
  const draft = clone(state.draft);
  const [value] = draft[collection].splice(index, 1);
  const removedCharacterId = collection === "playableCharacters" ? (value as { id?: unknown }).id : undefined;
  const unlinkedEntities: unknown[] = [];
  if (typeof removedCharacterId === "string") {
    for (const entity of draft.entities as Array<Record<string, unknown>>) {
      if (entity?.linkedCharacterId === removedCharacterId) { unlinkedEntities.push(entity.id); delete entity.linkedCharacterId; }
    }
  }
  const removal: PendingRemoval = {
    id: `draft-removal-${state.nextRemovalSequence}`,
    collection,
    originalIndex: originalCollectionIndex(state.pendingRemovals, collection, index),
    value: clone(value),
    ...(unlinkedEntities.length ? { unlinkedEntities } : {})
  };
  return {
    ...state,
    draft,
    status: "unsaved",
    pendingRemovals: [...state.pendingRemovals, removal],
    nextRemovalSequence: state.nextRemovalSequence + 1,
    saveError: null
  };
}

export function restoreCollectionItem(state: WorldEditorState, removalId: string): WorldEditorState {
  const removal = state.pendingRemovals.find((candidate) => candidate.id === removalId);
  if (!removal) return state;
  const draft = clone(state.draft);
  const earlierPendingCount = state.pendingRemovals.filter((candidate) =>
    candidate.collection === removal.collection && candidate.originalIndex < removal.originalIndex
  ).length;
  const restorationIndex = removal.originalIndex - earlierPendingCount;
  draft[removal.collection].splice(restorationIndex, 0, clone(removal.value));
  for (const entity of draft.entities as Array<Record<string, unknown>>) {
    if (removal.unlinkedEntities?.includes(entity?.id) && !entity.linkedCharacterId) entity.linkedCharacterId = (removal.value as { id: string }).id;
  }
  return {
    ...state,
    draft,
    status: "unsaved",
    pendingRemovals: state.pendingRemovals.filter((candidate) => candidate.id !== removalId),
    saveError: null
  };
}

export function validateWorldDraft(state: WorldEditorState): DraftValidation {
  const issues: DraftValidationIssue[] = [];
  if (!state.draft.world.title.trim()) {
    issues.push({ path: "world.title", severity: "error", message: "World title is required." });
  }
  if (!state.draft.world.premise.trim()) {
    issues.push({ path: "world.premise", severity: "warning", message: "A world premise is recommended." });
  }
  return { issues };
}

const EVENT_RULE_FIELD_LABELS: Readonly<Record<string, string>> = { label: "name", condition: "condition", effect: "effect" };

/** One message for the list limit and one for each invalid rule, with the field names that the editor shows.
 * Each rule is checked alone because the shared checker stops after a few issues.
 */
function eventRuleIssues(rules: readonly unknown[]): string[] {
  const listIssues = rules.length > MAX_CAMPAIGN_EVENT_RULES ? [TOO_MANY_EVENT_RULES_MESSAGE] : [];
  return [...listIssues, ...rules.flatMap((rule, index) => {
    const issues = validateCampaignEventTriggers([rule]).issues;
    if (!issues.length) return [];
    const tooLong = issues.flatMap(({ field, length, maximum }) => field && length !== undefined && maximum !== undefined
      ? [`${EVENT_RULE_FIELD_LABELS[field] ?? field} ${campaignEventRuleLengthText(length, maximum)}.`] : []);
    const fields = issues.filter(({ length }) => length === undefined).map(({ field }) => field ?? "");
    const editable = fields.flatMap((field) => EVENT_RULE_FIELD_LABELS[field] ?? []);
    const named = editable.length ? editable.join(", ") : fields[0];
    const needs = fields.length ? [`Event rule ${index + 1} ${named ? `needs a valid ${named}` : "is invalid"}.`] : [];
    return [[...needs, ...tooLong.map((text, position) => `${position || needs.length ? "Its" : `Event rule ${index + 1}'s`} ${text}`)].join(" ")];
  })];
}

export function draftReadiness(state: WorldEditorState): DraftReadiness {
  const issues = validateWorldDraft(state).issues;
  const campaignIssues = eventRuleIssues(state.draft.eventTriggers);
  const sectionNames: DraftReadiness["sections"][number]["section"][] = [
    "Overview",
    "Characters",
    "Canon",
    "Mechanics",
    "Assets"
  ];
  const sections = sectionNames.map((section) => {
    const sectionIssues = issues.filter((issue) => sectionForPath(issue.path) === section);
    const ruleIssueCount = section === "Mechanics" ? campaignIssues.length : 0;
    return {
      section,
      ready: ruleIssueCount === 0 && sectionIssues.every((issue) => issue.severity !== "error"),
      issueCount: sectionIssues.length + ruleIssueCount
    };
  });
  const notices = preservedDataNotices(state.draft);
  return { sections, warningCount: issues.filter((issue) => issue.severity === "warning").length + notices.length, campaignIssues, notices };
}

export function beginDraftSave(state: WorldEditorState): WorldEditorState {
  return { ...state, status: "saving", saveError: null };
}

export function completeDraftSave(state: WorldEditorState, result: CompletedDraftSave): WorldEditorState {
  return {
    ...state,
    authoritativeWorld: { ...state.authoritativeWorld, title: result.title },
    draft: clone(result.content),
    revision: result.revision,
    status: "saved",
    pendingRemovals: [],
    saveError: null
  };
}

export function failDraftSave(
  state: WorldEditorState,
  kind: string,
  message: string
): WorldEditorState {
  return { ...state, status: "error", saveError: { kind, message } };
}
