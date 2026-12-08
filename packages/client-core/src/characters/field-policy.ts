import { castTrackedFieldSchema, isCastStateField, playModeOfTurnControlStyle, type CampaignTurnControlStyle, type PlayMode } from "@infinite-quest/contracts";
import { editorFieldsFor } from "./editor-fields.js";
import { PROFILE_FIELDS, STATUS_FIELD, SUPPORTING_FIELDS, seededCharacterFieldPolicy, type ProfileFieldDescriptor } from "./profile-fields.js";
import type { CharacterSubject } from "./subject.js";

export type { PlayMode };
export type CharacterPolicyContext = {
  playMode: PlayMode;
  editing: boolean;
  generationActive: boolean;
  /** null = the Starting Character (ADR 0046). */
  pointOfViewCharacterId: string | null;
  /** Off until the Phase 3 server rules accept Starting Character cast writes. */
  startingCharacterCastWrites?: boolean;
};
export type FieldKind = "identity" | "authored" | "correction" | "state" | "mechanics";
export type FieldWriteTarget = "world-draft" | "profile" | "cast-edit" | "authored-profile" | "none";
export type FieldPolicy = { path: string; visible: boolean; editable: boolean; kind: FieldKind; writeTarget: FieldWriteTarget; lockedReason: string | null;
  /** Older text that can be read and removed, but not typed into. */
  removeOnly?: true };
export const MECHANICS_PATH = "mechanics";
/** *Available as point of view* (§7.6): the cast `pointOfViewEligible` value, shown in Identity. */
export const POINT_OF_VIEW_PATH = "pointOfViewEligible";
export const STARTING_POINT_OF_VIEW_REASON = "The Starting Character is always available as point of view.";

const STARTING_SITUATION_PATHS = ["state.location", "state.condition", "state.clothing", "state.status"];
/** One text from before the structured appearance fields (D51). It is shown while it holds something. */
export const OLDER_APPEARANCE_PATH = "appearance.description";
export const OLDER_APPEARANCE_LABEL = "Other visual details (older text)";
/** Structured appearance a cast correction can set when no authored profile owns it. */
const CAST_APPEARANCE_FIELDS = PROFILE_FIELDS.filter((field) => field.path.startsWith("appearance.") && (castTrackedFieldSchema.options as readonly string[]).includes(field.path));
const isTrackedState = (path: string) => isCastStateField(path) || path === STATUS_FIELD.path;
const SEEDED_KINDS = { identity: "identity", fixed: "authored", updating: "state", observed: "correction", unknown: "correction" } as const;

export function playModeForTurnControl(style: CampaignTurnControlStyle): PlayMode {
  return playModeOfTurnControlStyle(style);
}

/** The Starting Character's situation is tracked on its cast record, so it only appears once that record has loaded. */
export function subjectFields(subject: CharacterSubject): readonly ProfileFieldDescriptor[] {
  if (subject.host === "world") return editorFieldsFor("world", null);
  const fields = editorFieldsFor(subject.host, subject.origin);
  if (subject.host !== "campaign" || !subject.detail) return fields;
  if (subject.origin === "starting") return [...fields, ...SUPPORTING_FIELDS.filter((field) => STARTING_SITUATION_PATHS.includes(field.path)), STATUS_FIELD];
  const older = fields.find((field) => field.path === OLDER_APPEARANCE_PATH);
  // Discovered and Added Characters also take structured appearance corrections; a Starting Cast Character's already come from its profile.
  return [...fields.filter((field) => field !== older), ...(subject.origin === "startingCast" ? [] : CAST_APPEARANCE_FIELDS),
    ...(older ? [{ ...older, label: OLDER_APPEARANCE_LABEL }] : []), STATUS_FIELD];
}

const isIdentityPath = (path: string) => path === "name" || path === "identity.aliases";
const open = (path: string, kind: FieldKind, writeTarget: FieldWriteTarget, visible = true): FieldPolicy => ({ path, visible, editable: visible, kind, writeTarget, lockedReason: null });
/** Discovered and Added Characters, and review candidates (which save through their own create request). */
const castPolicy = (path: string, writeTarget: FieldWriteTarget): FieldPolicy =>
  path === MECHANICS_PATH ? open(path, "mechanics", "none", false) : open(path, isIdentityPath(path) ? "identity" : isTrackedState(path) ? "state" : "correction", writeTarget);

function tablePolicy(subject: CharacterSubject, path: string, context: CharacterPolicyContext): FieldPolicy {
  if (subject.host === "world") {
    if (path === MECHANICS_PATH) return open(path, "mechanics", "world-draft", subject.entry.campaignUse !== "supporting");
    return open(path, isIdentityPath(path) ? "identity" : "authored", "world-draft");
  }
  if (subject.host === "review") return path === POINT_OF_VIEW_PATH ? open(path, "identity", "none", false) : castPolicy(path, "none");
  // Hidden in Game campaigns, stored values kept (D-R26); always on and never written for the Starting Character (D-R13).
  if (path === POINT_OF_VIEW_PATH) {
    const visible = context.playMode !== "game";
    if (subject.origin === "starting") return { path, visible, editable: false, kind: "identity", writeTarget: "none", lockedReason: STARTING_POINT_OF_VIEW_REASON };
    return open(path, "identity", "cast-edit", visible);
  }
  // Campaign mechanics are shown for reference; they are never written through field policy.
  if (path === MECHANICS_PATH) return { ...open(path, "mechanics", "none", subject.origin === "starting" && context.playMode === "game"), editable: false };
  if (subject.origin === "starting") {
    // Cast writes need the cast record; until it loads, goals stay on the profile.
    const castWrites = context.startingCharacterCastWrites === true && subject.detail !== null;
    if (STARTING_SITUATION_PATHS.includes(path)) {
      if (castWrites) return open(path, "state", "cast-edit", subject.detail !== null);
      return { path, visible: subject.detail !== null, editable: false, kind: "state", writeTarget: "none", lockedReason: "Updated by the story." };
    }
    if (path === "story.goals") return open(path, "state", castWrites ? "cast-edit" : "profile");
    return open(path, isIdentityPath(path) ? "identity" : "authored", "profile");
  }
  if (subject.origin === "startingCast") return path === STATUS_FIELD.path ? open(path, "state", "cast-edit") : open(path, SEEDED_KINDS[seededCharacterFieldPolicy(path)], "authored-profile");
  return castPolicy(path, "cast-edit");
}

export const EDITING_OFF_REASON = "Character editing is disabled. Saved characters remain available to read.";
/** The locks fields and actions share; fields also check removed and merged state between the two. */
export function editingLockReason(context: CharacterPolicyContext): string | null {
  return context.editing ? null : EDITING_OFF_REASON;
}
export const GENERATION_LOCK_REASON = "Finish or resolve the current generation before editing characters.";
export function generationLockReason(context: CharacterPolicyContext): string | null {
  return context.generationActive ? GENERATION_LOCK_REASON : null;
}

function lockReason(subject: CharacterSubject, context: CharacterPolicyContext): string | null {
  if (subject.host !== "campaign") return null;
  const editingLock = editingLockReason(context);
  if (editingLock) return editingLock;
  const character = subject.detail?.character;
  if (character?.removed) return "This character was removed. Restore it to edit.";
  if (character?.mergedIntoCharacterId) return "This character was merged into another character.";
  return generationLockReason(context);
}

/** The table decides kind, target and visibility; a lock then blocks the write but keeps where it would go. */
export function fieldPolicy(subject: CharacterSubject, path: string, context: CharacterPolicyContext): FieldPolicy {
  const table = tablePolicy(subject, path, context);
  const policy: FieldPolicy = path === OLDER_APPEARANCE_PATH && subject.host === "campaign" ? { ...table, removeOnly: true } : table;
  const lockedReason = lockReason(subject, context);
  return lockedReason ? { ...policy, editable: false, lockedReason } : policy;
}

export function subjectFieldPolicies(subject: CharacterSubject, context: CharacterPolicyContext): FieldPolicy[] {
  return [...subjectFields(subject).map((field) => field.path), MECHANICS_PATH].map((path) => fieldPolicy(subject, path, context));
}
