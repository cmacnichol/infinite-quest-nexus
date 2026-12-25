import { duplicateNameMessage, isThinWorldCharacter } from "@infinite-quest/client-core";
import type { CharacterWorkspacePreset } from "./character-workspace-session.js";
import { sameJson } from "./same-json.js";
import {
  MAX_CHARACTER_MECHANICS_ITEMS,
  characterProfileSchema,
  playableCharacterSchema,
  type PlayableCharacter
} from "../../../packages/contracts/src/world-library.js";

/** `import` builds the character from what an import stored; only imported characters have it. */
export type CharacterMethod = "manual" | "ai" | "import";
export type CharacterStage = "method" | "identity" | "story" | "appearance" | "mechanics" | "review";

export interface CharacterValidationIssue {
  stage: CharacterStage;
  path: string;
  message: string;
  severity: "error" | "warning";
}

export interface CharacterWorkspaceState {
  stage: CharacterStage;
  furthestStageIndex: number;
  method: CharacterMethod | null;
  candidate: PlayableCharacter;
  roster: PlayableCharacter[];
}

export interface CreateCharacterWorkspaceOptions {
  roster: readonly PlayableCharacter[];
  mode?: "create" | "edit";
  candidate?: PlayableCharacter;
  method?: CharacterMethod | null;
  /** Placement for a new character; ignored when a candidate is supplied. */
  preset?: CharacterWorkspacePreset;
  idFactory?: () => string;
}

export interface CharacterValidation {
  issues: CharacterValidationIssue[];
}

export interface CharacterReview {
  provenance: CharacterMethod | null;
  ready: boolean;
  warnings: CharacterValidationIssue[];
  warningCount: number;
  readiness: Array<{ stage: CharacterStage; ready: boolean; issueCount: number }>;
  counts: {
    aliases: number;
    completedStoryFields: number;
    completedAppearanceFields: number;
    stats: number;
    triggers: number;
  };
  candidate: PlayableCharacter;
}

const CHARACTER_STAGES: readonly CharacterStage[] = [
  "method",
  "identity",
  "story",
  "appearance",
  "mechanics",
  "review"
];
const PROHIBITED_ROOT_KEYS = new Set(["user_id", "userId", "owner_user_id", "ownerUserId"]);
const ID_FACTORY_RETRIES = 10;
const MAX_CHARACTER_NAME_LENGTH = 200;
const MAX_CHARACTER_TEXT_LENGTH = 200_000;

function clone<T>(value: T): T {
  if (value === undefined) return value;
  return typeof structuredClone === "function"
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value)) as T;
}

function stripProhibitedRootKeys(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !PROHIBITED_ROOT_KEYS.has(key)));
}

function canonicalCharacterId(value: unknown): string | null {
  const parsed = playableCharacterSchema.shape.id.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function rosterIds(roster: readonly PlayableCharacter[]): Set<string> {
  const ids = new Set<string>();
  for (const character of roster) {
    const id = canonicalCharacterId(character?.id);
    if (id !== null) ids.add(id);
  }
  return ids;
}

function suffixedId(base: string, suffix: number): string {
  const suffixText = `-${suffix}`;
  return `${base.slice(0, MAX_CHARACTER_NAME_LENGTH - suffixText.length)}${suffixText}`;
}

function createTrustedId(roster: readonly PlayableCharacter[], idFactory: () => string): string {
  const ids = rosterIds(roster);
  let base = "character";
  for (let attempt = 0; attempt < ID_FACTORY_RETRIES; attempt += 1) {
    const generated = canonicalCharacterId(idFactory());
    if (generated === null) continue;
    base = generated;
    if (!ids.has(generated)) return generated;
  }
  let suffix = 2;
  while (ids.has(suffixedId(base, suffix))) suffix += 1;
  return suffixedId(base, suffix);
}

function emptyCandidate(id: string): PlayableCharacter {
  return {
    id,
    name: "",
    characterText: "",
    campaignUse: "playable",
    startingCastDefault: true,
    alwaysInContext: false,
    profile: characterProfileSchema.parse({}),
    rpgStats: [],
    defaultTriggers: [],
    source: {}
  };
}

function setAtPath(target: Record<string, unknown>, path: readonly string[], value: unknown): void {
  if (path.length === 0) throw new Error("A character candidate field path is required.");
  let parent = target;
  for (const segment of path.slice(0, -1)) {
    const child = parent[segment];
    if (typeof child !== "object" || child === null || Array.isArray(child)) {
      throw new Error(`Character candidate field path ${path.join(".")} is invalid.`);
    }
    parent = child as Record<string, unknown>;
  }
  // An undefined value removes the field, so an optional key can return to absent.
  if (value === undefined) delete parent[path[path.length - 1]!];
  else parent[path[path.length - 1]!] = clone(value);
}

function issue(
  stage: CharacterStage,
  path: string,
  message: string,
  severity: CharacterValidationIssue["severity"] = "error"
): CharacterValidationIssue {
  return { stage, path, message, severity };
}

function normalizedName(value: unknown): string {
  return typeof value === "string" ? value.trim().toLocaleLowerCase() : "";
}

function duplicateIdentityIssues(state: CharacterWorkspaceState): CharacterValidationIssue[] {
  const issues: CharacterValidationIssue[] = [];
  const candidateId = canonicalCharacterId(state.candidate.id);
  if (candidateId !== null && rosterIds(state.roster).has(candidateId)) {
    issues.push(issue("identity", "candidate.id", "Character ID must be unique in this world draft."));
  }
  const name = normalizedName(state.candidate.name);
  if (name && state.roster.some((character) => normalizedName(character.name) === name)) {
    const other = state.roster.find((character) => normalizedName(character.name) === name)!;
    issues.push(issue("identity", "candidate.name", duplicateNameMessage(other)));
  }
  return issues;
}

function profileContractIssues(state: CharacterWorkspaceState, stage: CharacterStage): CharacterValidationIssue[] {
  const parsed = characterProfileSchema.safeParse(state.candidate.profile);
  if (parsed.success) return [];
  return parsed.error.issues
    .filter((profileIssue) => {
      const section = profileIssue.path[0];
      if (section === undefined) return true;
      if (stage === "identity") return section === "identity";
      if (stage === "story") return section === "story" || section === "unclassifiedNotes";
      return stage === "appearance" && section === "appearance";
    })
    .map((profileIssue) => issue(
      stage,
      ["candidate.profile", ...profileIssue.path].join("."),
      profileIssue.message
    ));
}

function recordValue(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function completedTextCount(value: unknown): number {
  return Object.values(recordValue(value))
    .filter((entry) => typeof entry === "string" && entry.trim().length > 0).length;
}

export function createCharacterWorkspaceState(options: CreateCharacterWorkspaceOptions): CharacterWorkspaceState {
  const roster = clone([...options.roster]);
  const candidate = options.candidate
    ? clone(options.candidate)
    : { ...emptyCandidate(createTrustedId(roster, options.idFactory ?? (() => crypto.randomUUID()))), ...(options.preset ?? {}) };
  if (candidate.profile === undefined) candidate.profile = characterProfileSchema.parse({});
  return {
    stage: "method",
    furthestStageIndex: options.mode === "edit" ? CHARACTER_STAGES.length - 1 : 0,
    method: options.method ?? null,
    candidate,
    roster
  };
}

/** What the author fills in on each step. */
function stageContent(candidate: PlayableCharacter): ReadonlyArray<readonly [stage: CharacterStage, content: unknown]> {
  const { profile } = candidate;
  return [
    ["identity", [candidate.name, profile?.identity, candidate.campaignUse, candidate.startingCastDefault, candidate.alwaysInContext, candidate.pointOfViewEligible]],
    ["story", [profile?.story, profile?.unclassifiedNotes, candidate.characterText]],
    ["appearance", profile?.appearance],
    ["mechanics", [candidate.rpgStats, candidate.defaultTriggers]]
  ];
}

/** The steps whose content differs from the character that the workspace opened. */
export function changedCharacterStages(opened: PlayableCharacter, candidate: PlayableCharacter): CharacterStage[] {
  const before = new Map(stageContent(opened));
  return stageContent(candidate).filter(([stage, content]) => !sameJson(before.get(stage) ?? null, content ?? null)).map(([stage]) => stage);
}

export function editCharacterCandidate(
  state: CharacterWorkspaceState,
  path: readonly string[],
  value: unknown
): CharacterWorkspaceState {
  const next = clone(state);
  setAtPath(next.candidate as Record<string, unknown>, path, value);
  if (next.method === null) next.method = "manual";
  return next;
}

export function applyGeneratedCharacter(
  state: CharacterWorkspaceState,
  generatedCharacter: unknown
): CharacterWorkspaceState {
  if (typeof generatedCharacter !== "object" || generatedCharacter === null || Array.isArray(generatedCharacter)) {
    throw new Error("Generated character must be an object.");
  }
  const next = clone(state);
  const safeGenerated = stripProhibitedRootKeys(clone(generatedCharacter as Record<string, unknown>));
  const candidate = stripProhibitedRootKeys({
    ...(next.candidate as Record<string, unknown>),
    ...safeGenerated,
    ...(next.candidate.campaignUse === "supporting" ? { rpgStats: next.candidate.rpgStats, defaultTriggers: next.candidate.defaultTriggers } : {}),
    id: next.candidate.id,
    source: next.candidate.source,
    campaignUse: next.candidate.campaignUse,
    startingCastDefault: next.candidate.startingCastDefault,
    alwaysInContext: next.candidate.alwaysInContext
  });
  // Only the author writes pointOfViewEligible; a generated value never replaces the candidate's.
  delete candidate.pointOfViewEligible;
  if (next.candidate.pointOfViewEligible !== undefined) candidate.pointOfViewEligible = next.candidate.pointOfViewEligible;
  const parsed = playableCharacterSchema.safeParse(candidate);
  if (!parsed.success) throw new Error("Generated character does not satisfy the playable-character contract.");
  next.candidate = parsed.data;
  next.method = state.method === "import" ? "import" : "ai";
  return next;
}

export function validateCharacterStage(
  state: CharacterWorkspaceState,
  stage: CharacterStage = state.stage
): CharacterValidation {
  const issues: CharacterValidationIssue[] = [];
  const includes = (target: CharacterStage): boolean => stage === target || stage === "review";

  if (includes("method") && state.method === null) {
    issues.push(issue("method", "method", "Choose a character creation method."));
  }
  if (includes("identity")) {
    if (typeof state.candidate.id !== "string" || !state.candidate.id.trim()) {
      issues.push(issue("identity", "candidate.id", "Character ID is required."));
    } else if (state.candidate.id.trim().length > MAX_CHARACTER_NAME_LENGTH) {
      issues.push(issue("identity", "candidate.id", "Character ID must contain 200 characters or fewer."));
    }
    if (typeof state.candidate.name !== "string" || !state.candidate.name.trim()) {
      issues.push(issue("identity", "candidate.name", "Character name is required."));
    } else if (state.candidate.name.trim().length > MAX_CHARACTER_NAME_LENGTH) {
      issues.push(issue("identity", "candidate.name", "Character name must contain 200 characters or fewer."));
    }
    issues.push(...duplicateIdentityIssues(state));
    issues.push(...profileContractIssues(state, "identity"));
  }
  if (includes("story")) {
    // Same rule as the Nexus editor and the publish checks: a name with no guidance text and no profile guidance.
    if (isThinWorldCharacter(state.candidate as PlayableCharacter)) {
      issues.push(issue("story", "candidate.profile.story.role", "Only a name so far. Add a story detail when you can; a name is enough to save.", "warning"));
    }
    if (typeof state.candidate.characterText !== "string" || state.candidate.characterText.length > MAX_CHARACTER_TEXT_LENGTH) {
      issues.push(issue("story", "candidate.characterText", "Narrative guidance must contain 200000 characters or fewer."));
    }
    issues.push(...profileContractIssues(state, "story"));
  }
  if (includes("appearance")) {
    issues.push(...profileContractIssues(state, "appearance"));
  }
  if (includes("mechanics")) {
    for (const collection of ["rpgStats", "defaultTriggers"] as const) {
      const value = state.candidate[collection];
      if (!Array.isArray(value)) {
        issues.push(issue("mechanics", `candidate.${collection}`, `${collection} must be an array.`));
      } else if (value.length > MAX_CHARACTER_MECHANICS_ITEMS) {
        issues.push(issue(
          "mechanics",
          `candidate.${collection}`,
          `${collection} cannot contain more than ${MAX_CHARACTER_MECHANICS_ITEMS} items.`
        ));
      }
    }
  }
  return { issues };
}

export function setCharacterStage(
  state: CharacterWorkspaceState,
  stage: CharacterStage
): CharacterWorkspaceState {
  const next = clone(state);
  const currentIndex = CHARACTER_STAGES.indexOf(state.stage);
  const nextIndex = CHARACTER_STAGES.indexOf(stage);
  if (nextIndex < 0 || nextIndex === currentIndex) return next;
  if (nextIndex > state.furthestStageIndex && nextIndex > currentIndex + 1) return next;
  const blockingIssues = validateCharacterStage(state, state.stage).issues.filter(({ severity }) => severity === "error");
  if (nextIndex > currentIndex && blockingIssues.length > 0) return next;
  next.stage = stage;
  next.furthestStageIndex = Math.max(next.furthestStageIndex, nextIndex);
  return next;
}

export function characterReview(state: CharacterWorkspaceState): CharacterReview {
  const candidate = clone(state.candidate);
  const allIssues = validateCharacterStage(state, "review").issues;
  const warnings = allIssues.filter(({ severity }) => severity === "warning");
  const profile = recordValue(candidate.profile);
  const identity = recordValue(profile.identity);
  const story = recordValue(profile.story);
  const appearance = recordValue(profile.appearance);
  const aliases = Array.isArray(identity.aliases) ? identity.aliases : [];
  const distinguishingFeatures = Array.isArray(appearance.distinguishingFeatures)
    ? appearance.distinguishingFeatures.filter((entry) => typeof entry === "string" && entry.trim()).length
    : 0;
  return {
    provenance: state.method,
    ready: characterHandoffCandidate(state) !== null,
    warnings,
    warningCount: warnings.length,
    readiness: CHARACTER_STAGES.map((reviewStage) => {
      const stageIssues = validateCharacterStage(state, reviewStage).issues;
      const errors = stageIssues.filter(({ severity }) => severity === "error");
      return { stage: reviewStage, ready: errors.length === 0, issueCount: errors.length };
    }),
    counts: {
      aliases: aliases.length,
      completedStoryFields: completedTextCount(story),
      completedAppearanceFields: completedTextCount(appearance) + distinguishingFeatures,
      stats: Array.isArray(candidate.rpgStats) ? candidate.rpgStats.length : 0,
      triggers: Array.isArray(candidate.defaultTriggers) ? candidate.defaultTriggers.length : 0
    },
    candidate
  };
}

export function characterHandoffCandidate(state: CharacterWorkspaceState): PlayableCharacter | null {
  const validation = validateCharacterStage(state, "review");
  if (validation.issues.some(({ severity }) => severity === "error")) return null;
  const safeCandidate = stripProhibitedRootKeys(clone(state.candidate) as Record<string, unknown>);
  const parsed = playableCharacterSchema.safeParse(safeCandidate);
  if (!parsed.success || rosterIds(state.roster).has(parsed.data.id)) return null;
  return clone(parsed.data);
}
