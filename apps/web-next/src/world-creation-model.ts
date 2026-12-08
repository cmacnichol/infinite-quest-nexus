import { duplicateNameMessage, duplicateNameOf } from "@infinite-quest/client-core";
import {
  MAX_PLAYABLE_CHARACTERS,
  playableCharacterSchema,
  type PlayableCharacter
} from "../../../packages/contracts/src/world-library.js";
import { sanitizeCharacterWorkspaceValue } from "./character-workspace-sanitizer.js";
import {
  createEmptyWorldDraft,
  parseEditableWorldDraft,
  type EditableWorldDraft
} from "./world-editor-model";

export const WORLD_CREATION_PATH = "/app/worlds/new";

export type CreationMethod = "manual" | "ai" | "source";
export type CreationStage = "method" | "foundation" | "canon" | "mechanics" | "cover" | "characters" | "review";
export type CreationStatus = "pristine" | "unsaved" | "creating" | "created" | "error";
export type CreationCoverIntent =
  | { mode: "none" }
  | { mode: "retained_asset"; assetId: string }
  | { mode: "generated"; prompt: string };
export type CreationCollectionName =
  | "entities"
  | "relationships"
  | "rpgStats"
  | "defaultTriggers"
  | "eventTriggers"
  | "assets";

export interface CreationValidationIssue {
  path: string;
  message: string;
}

export interface CreationValidation {
  issues: CreationValidationIssue[];
}

export interface CreationPendingRemoval {
  id: string;
  collection: CreationCollectionName | "playableCharacters";
  originalIndex: number;
  value: unknown;
}

export interface GenerationReplacement {
  replacedLocalDraft: boolean;
  previousTitle: string;
  generatedTitle: string;
}

export interface CreationError {
  kind: string;
  message: string;
}

export interface WorldCreationState {
  stage: CreationStage;
  furthestStageIndex: number;
  method: CreationMethod | null;
  draft: EditableWorldDraft;
  provenance: CreationMethod | null;
  coverIntent: CreationCoverIntent;
  status: CreationStatus;
  navigationDirty: boolean;
  pendingRemovals: CreationPendingRemoval[];
  nextRemovalSequence: number;
  generationReplacement: GenerationReplacement | null;
  creationError: CreationError | null;
  createdWorldId: string | null;
}

export interface GeneratedWorldPreview {
  title: string;
  content: unknown;
}

export interface CreationReadiness {
  stages: Array<{
    stage: CreationStage;
    ready: boolean;
    issueCount: number;
  }>;
}

export interface CreationStageProgress {
  stage: CreationStage;
  state: "completed" | "current" | "revisitable" | "upcoming";
}

export interface CreationReview {
  provenance: CreationMethod | null;
  ready: boolean;
  warnings: string[];
  warningCount: number;
  readiness: CreationReadiness["stages"];
  coverIntent: CreationCoverIntent;
  counts: {
    entities: number;
    relationships: number;
    stats: number;
    triggers: number;
    assets: number;
    characters: number;
  };
  draft: EditableWorldDraft;
}

const CREATION_STAGES: readonly CreationStage[] = [
  "method",
  "foundation",
  "canon",
  "mechanics",
  "cover",
  "characters",
  "review"
];

function clone<T>(value: T): T {
  return typeof structuredClone === "function"
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value)) as T;
}

function canonicalCharacter(candidate: unknown): PlayableCharacter {
  const parsed = playableCharacterSchema.safeParse(sanitizeCharacterWorkspaceValue(candidate));
  if (!parsed.success) throw new Error("Reviewed character does not satisfy the playable-character contract.");
  return parsed.data;
}

function canonicalRoster(value: readonly unknown[]): PlayableCharacter[] {
  if (value.length > MAX_PLAYABLE_CHARACTERS) {
    throw new Error(`A world draft cannot contain more than ${MAX_PLAYABLE_CHARACTERS} playable characters.`);
  }
  const roster = value.map(canonicalCharacter);
  const ids = new Set<string>();
  for (const character of roster) {
    if (ids.has(character.id)) throw new Error("Reviewed character IDs must be unique in a world draft.");
    ids.add(character.id);
  }
  return roster;
}

export function canonicalizeWorldCreationDraft(draft: EditableWorldDraft): EditableWorldDraft {
  const result = clone(draft);
  result.schemaVersion = 5;
  result.playableCharacters = canonicalRoster(result.playableCharacters);
  return result;
}

export function canonicalizeGeneratedWorldCreationDraft(draft: EditableWorldDraft): EditableWorldDraft {
  return canonicalizeWorldCreationDraft({ ...draft, playableCharacters: [] });
}

export function worldCreationSubmissionSnapshot(draft: EditableWorldDraft): EditableWorldDraft {
  const forbidden = new Set(["user_id", "userId", "owner_user_id", "ownerUserId"]);
  const safe = Object.fromEntries(Object.entries(draft).filter(([key]) => !forbidden.has(key)));
  return canonicalizeWorldCreationDraft(safe as unknown as EditableWorldDraft);
}

const canonicalDraft = canonicalizeWorldCreationDraft;

function setAtPath(target: Record<string, unknown>, path: readonly string[], value: unknown): void {
  if (path.length === 0) throw new Error("A creation draft field path is required.");
  let parent = target;
  for (const segment of path.slice(0, -1)) {
    const child = parent[segment];
    if (typeof child !== "object" || child === null || Array.isArray(child)) {
      throw new Error(`Creation draft field path ${path.join(".")} is invalid.`);
    }
    parent = child as Record<string, unknown>;
  }
  parent[path[path.length - 1]!] = clone(value);
}

export function hasLocalWorldCreationContent(draft: EditableWorldDraft): boolean {
  const empty = createEmptyWorldDraft();
  return JSON.stringify(canonicalDraft(draft)) !== JSON.stringify(empty);
}

function structuralIssues(draft: EditableWorldDraft): CreationValidationIssue[] {
  const issues: CreationValidationIssue[] = [];
  if (typeof draft.world !== "object" || draft.world === null || Array.isArray(draft.world)) {
    issues.push({ path: "world", message: "World details must be an object." });
  }
  for (const field of ["entities", "relationships", "rpgStats", "defaultTriggers", "eventTriggers", "assets"] as const) {
    if (!Array.isArray(draft[field])) issues.push({ path: field, message: `${field} must be an array.` });
  }
  if (typeof draft.defaults !== "object" || draft.defaults === null || Array.isArray(draft.defaults)) {
    issues.push({ path: "defaults", message: "defaults must be an object." });
  }
  return issues;
}

function originalCollectionIndex(
  removals: readonly CreationPendingRemoval[],
  collection: CreationPendingRemoval["collection"],
  currentIndex: number
): number {
  return removals
    .filter((removal) => removal.collection === collection)
    .map((removal) => removal.originalIndex)
    .sort((left, right) => left - right)
    .reduce((index, removedIndex) => removedIndex <= index ? index + 1 : index, currentIndex);
}

export function worldCreationPath(): string {
  return WORLD_CREATION_PATH;
}

export function isWorldCreationPath(pathname: string): boolean {
  return pathname === WORLD_CREATION_PATH;
}

export function createWorldCreationState(): WorldCreationState {
  return {
    stage: "method",
    furthestStageIndex: 0,
    method: null,
    draft: createEmptyWorldDraft(),
    provenance: null,
    coverIntent: { mode: "none" },
    status: "pristine",
    navigationDirty: false,
    pendingRemovals: [],
    nextRemovalSequence: 1,
    generationReplacement: null,
    creationError: null,
    createdWorldId: null
  };
}

export function selectCreationMethod(
  state: WorldCreationState,
  method: CreationMethod
): WorldCreationState {
  return {
    ...state,
    method,
    provenance: method,
    draft: canonicalDraft(state.draft),
    status: "unsaved",
    navigationDirty: true,
    creationError: null
  };
}

export function editCreationDraft(
  state: WorldCreationState,
  path: readonly string[],
  value: unknown
): WorldCreationState {
  let draft = canonicalDraft(state.draft);
  if (path[0] !== "playableCharacters") setAtPath(draft, path, value);
  draft = canonicalDraft(draft);
  return {
    ...state,
    draft,
    status: "unsaved",
    navigationDirty: true,
    creationError: null
  };
}

export function setCreationCoverIntent(
  state: WorldCreationState,
  coverIntent: CreationCoverIntent
): WorldCreationState {
  return {
    ...state,
    coverIntent: clone(coverIntent),
    status: "unsaved",
    navigationDirty: true,
    creationError: null
  };
}

export function validateCreationStage(
  state: WorldCreationState,
  stage: CreationStage = state.stage
): CreationValidation {
  const issues: CreationValidationIssue[] = [];
  if (stage === "method" || stage === "review") {
    if (state.method === null) issues.push({ path: "method", message: "Choose a creation method." });
  }
  if (stage === "foundation" || stage === "review") {
    const world = state.draft.world as unknown;
    if (typeof world !== "object" || world === null || Array.isArray(world)) {
      if (stage === "foundation") {
        issues.push({ path: "world", message: "World details must be an object." });
      }
    } else {
      const title = (world as Record<string, unknown>).title;
      if (typeof title !== "string" || !title.trim()) {
        issues.push({ path: "world.title", message: "World title is required." });
      }
    }
  }
  if (stage === "cover" || stage === "review") {
    if (state.coverIntent.mode === "retained_asset" && !state.coverIntent.assetId.trim()) {
      issues.push({ path: "cover.assetId", message: "Choose a retained cover asset." });
    } else if (state.coverIntent.mode === "generated" && !state.coverIntent.prompt.trim()) {
      issues.push({ path: "cover.prompt", message: "Describe the cover to generate." });
    }
  }
  if (["canon", "mechanics", "cover", "review"].includes(stage)) {
    const relevantRoots: Record<CreationStage, readonly string[]> = {
      method: [],
      foundation: [],
      canon: ["entities", "relationships"],
      mechanics: ["rpgStats", "defaultTriggers", "eventTriggers", "defaults"],
      cover: ["assets"],
      characters: [],
      review: ["world", "entities", "relationships", "rpgStats", "defaultTriggers", "eventTriggers", "assets", "defaults"]
    };
    issues.push(...structuralIssues(state.draft).filter((issue) => relevantRoots[stage].includes(issue.path)));
  }
  return { issues };
}

export function setCreationStage(
  state: WorldCreationState,
  stage: CreationStage
): WorldCreationState {
  const currentIndex = CREATION_STAGES.indexOf(state.stage);
  const nextIndex = CREATION_STAGES.indexOf(stage);
  if (nextIndex < 0 || nextIndex === currentIndex) return state;
  if (nextIndex > state.furthestStageIndex && nextIndex > currentIndex + 1) return state;
  if (nextIndex > currentIndex && validateCreationStage(state, state.stage).issues.length > 0) return state;
  return {
    ...state,
    stage,
    furthestStageIndex: Math.max(state.furthestStageIndex, nextIndex),
    draft: canonicalDraft(state.draft)
  };
}

export function creationReadiness(state: WorldCreationState): CreationReadiness {
  return {
    stages: CREATION_STAGES.map((stage) => {
      const issues = validateCreationStage(state, stage).issues;
      return { stage, ready: issues.length === 0, issueCount: issues.length };
    })
  };
}

export function creationReview(state: WorldCreationState): CreationReview {
  const draft = canonicalDraft(state.draft);
  const warnings = state.coverIntent.mode === "none" ? ["No cover will be attached."] : [];
  return {
    provenance: state.provenance,
    ready: validateCreationStage(state, "review").issues.length === 0,
    warnings,
    warningCount: warnings.length,
    readiness: creationReadiness(state).stages,
    coverIntent: clone(state.coverIntent),
    counts: {
      entities: draft.entities.length,
      relationships: draft.relationships.length,
      stats: draft.rpgStats.length,
      triggers: draft.defaultTriggers.length + draft.eventTriggers.length,
      assets: draft.assets.length,
      characters: draft.playableCharacters.length
    },
    draft
  };
}

export function creationStageProgress(state: WorldCreationState): CreationStageProgress[] {
  const activeIndex = CREATION_STAGES.indexOf(state.stage);
  return CREATION_STAGES.map((stage, index) => ({
    stage,
    state: index < activeIndex
      ? "completed"
      : index === activeIndex
        ? "current"
        : index <= state.furthestStageIndex
          ? "revisitable"
          : "upcoming"
  }));
}

function characterState(state: WorldCreationState, draft: EditableWorldDraft): WorldCreationState {
  return {
    ...state,
    draft,
    status: "unsaved",
    navigationDirty: true,
    creationError: null
  };
}

function refuseDuplicateName(roster: unknown[], candidate: PlayableCharacter, exceptId?: string): void {
  const characters = roster.filter((entry): entry is PlayableCharacter => typeof entry === "object" && entry !== null);
  const duplicate = duplicateNameOf(characters, candidate.name, exceptId);
  if (duplicate) throw new Error(duplicateNameMessage(duplicate));
}

export function appendCreationCharacter(state: WorldCreationState, candidate: unknown): WorldCreationState {
  const draft = canonicalDraft(state.draft);
  const added = canonicalCharacter(candidate);
  refuseDuplicateName(draft.playableCharacters, added);
  draft.playableCharacters.push(added);
  draft.playableCharacters = canonicalRoster(draft.playableCharacters);
  return characterState(state, draft);
}

export function replaceCreationCharacter(
  state: WorldCreationState,
  characterId: string,
  candidate: unknown
): WorldCreationState {
  const draft = canonicalDraft(state.draft);
  const index = draft.playableCharacters.findIndex((character) =>
    typeof character === "object" && character !== null && (character as { id?: unknown }).id === characterId
  );
  if (index < 0) throw new RangeError(`No playable character exists with ID ${characterId}.`);
  const replacement = canonicalCharacter(candidate);
  if (replacement.id !== characterId) throw new Error("A replacement character ID must match the reviewed character ID.");
  refuseDuplicateName(draft.playableCharacters, replacement, characterId);
  draft.playableCharacters[index] = replacement;
  draft.playableCharacters = canonicalRoster(draft.playableCharacters);
  return characterState(state, draft);
}

export function removeCreationCharacter(state: WorldCreationState, characterId: string): WorldCreationState {
  const draft = canonicalDraft(state.draft);
  const index = draft.playableCharacters.findIndex((character) =>
    typeof character === "object" && character !== null && (character as { id?: unknown }).id === characterId
  );
  if (index < 0) throw new RangeError(`No playable character exists with ID ${characterId}.`);
  const [value] = draft.playableCharacters.splice(index, 1);
  return {
    ...characterState(state, draft),
    pendingRemovals: [...state.pendingRemovals, {
      id: `creation-removal-${state.nextRemovalSequence}`,
      collection: "playableCharacters",
      originalIndex: originalCollectionIndex(state.pendingRemovals, "playableCharacters", index),
      value: clone(value)
    }],
    nextRemovalSequence: state.nextRemovalSequence + 1
  };
}

export function restoreCreationCharacter(state: WorldCreationState, removalId: string): WorldCreationState {
  const removal = state.pendingRemovals.find((candidate) =>
    candidate.id === removalId && candidate.collection === "playableCharacters"
  );
  if (!removal) return state;
  const draft = canonicalDraft(state.draft);
  const earlierPendingCount = state.pendingRemovals.filter((candidate) =>
    candidate.collection === "playableCharacters" && candidate.originalIndex < removal.originalIndex
  ).length;
  draft.playableCharacters.splice(removal.originalIndex - earlierPendingCount, 0, canonicalCharacter(removal.value));
  draft.playableCharacters = canonicalRoster(draft.playableCharacters);
  return {
    ...characterState(state, draft),
    pendingRemovals: state.pendingRemovals.filter((candidate) => candidate.id !== removalId)
  };
}

export function addCreationCollectionItem(
  state: WorldCreationState,
  collection: CreationCollectionName,
  value: unknown = {}
): WorldCreationState {
  const draft = canonicalDraft(state.draft);
  draft[collection].push(clone(value));
  return {
    ...state,
    draft,
    status: "unsaved",
    navigationDirty: true,
    creationError: null
  };
}

export function updateCreationCollectionItem(
  state: WorldCreationState,
  collection: CreationCollectionName,
  index: number,
  value: unknown
): WorldCreationState {
  if (!Number.isInteger(index) || index < 0 || index >= state.draft[collection].length) {
    throw new RangeError(`No ${collection} item exists at index ${index}.`);
  }
  const draft = canonicalDraft(state.draft);
  draft[collection][index] = clone(value);
  return {
    ...state,
    draft,
    status: "unsaved",
    navigationDirty: true,
    creationError: null
  };
}

export function removeCreationCollectionItem(
  state: WorldCreationState,
  collection: CreationCollectionName,
  index: number
): WorldCreationState {
  const current = state.draft[collection];
  if (!Number.isInteger(index) || index < 0 || index >= current.length) {
    throw new RangeError(`No ${collection} item exists at index ${index}.`);
  }
  const draft = canonicalDraft(state.draft);
  const [value] = draft[collection].splice(index, 1);
  const removal: CreationPendingRemoval = {
    id: `creation-removal-${state.nextRemovalSequence}`,
    collection,
    originalIndex: originalCollectionIndex(state.pendingRemovals, collection, index),
    value: clone(value)
  };
  return {
    ...state,
    draft,
    status: "unsaved",
    navigationDirty: true,
    pendingRemovals: [...state.pendingRemovals, removal],
    nextRemovalSequence: state.nextRemovalSequence + 1,
    creationError: null
  };
}

export function restoreCreationCollectionItem(
  state: WorldCreationState,
  removalId: string
): WorldCreationState {
  const removal = state.pendingRemovals.find((candidate) => candidate.id === removalId);
  if (!removal) return state;
  const draft = canonicalDraft(state.draft);
  const earlierPendingCount = state.pendingRemovals.filter((candidate) =>
    candidate.collection === removal.collection && candidate.originalIndex < removal.originalIndex
  ).length;
  draft[removal.collection].splice(removal.originalIndex - earlierPendingCount, 0, clone(removal.value));
  return {
    ...state,
    draft,
    status: "unsaved",
    navigationDirty: true,
    pendingRemovals: state.pendingRemovals.filter((candidate) => candidate.id !== removalId),
    creationError: null
  };
}

export function applyGeneratedPreview(
  state: WorldCreationState,
  preview: GeneratedWorldPreview
): WorldCreationState {
  const previousTitle = typeof state.draft.world?.title === "string" ? state.draft.world.title : "";
  const reviewedRoster = canonicalRoster(state.draft.playableCharacters);
  const parsed = parseEditableWorldDraft(preview.content);
  const draft = canonicalDraft({ ...parsed, playableCharacters: [] });
  draft.playableCharacters = reviewedRoster;
  draft.world.title = preview.title;
  return {
    ...state,
    method: "ai",
    draft,
    provenance: "ai",
    status: "unsaved",
    navigationDirty: true,
    pendingRemovals: [],
    generationReplacement: {
      replacedLocalDraft: hasLocalWorldCreationContent(state.draft),
      previousTitle,
      generatedTitle: preview.title
    },
    creationError: null
  };
}

export function beginCreation(state: WorldCreationState): WorldCreationState {
  return {
    ...state,
    draft: canonicalDraft(state.draft),
    status: "creating",
    navigationDirty: true,
    creationError: null
  };
}

export function completeCreation(state: WorldCreationState, createdWorldId: string | null = state.createdWorldId): WorldCreationState {
  return {
    ...state,
    draft: canonicalDraft(state.draft),
    status: "created",
    navigationDirty: false,
    pendingRemovals: [],
    creationError: null,
    createdWorldId
  };
}

export function failCreation(
  state: WorldCreationState,
  kind: string,
  message: string
): WorldCreationState {
  return {
    ...state,
    draft: canonicalDraft(state.draft),
    status: "error",
    navigationDirty: true,
    creationError: { kind, message }
  };
}
