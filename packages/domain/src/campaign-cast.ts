import {
  castObservationSchema, castOverrideSchema, castEvidenceOrder, isCastFeatureList, isCastStateField, joinCastFeatures, splitCastFeatures, stateEditReplacement,
  type StateEditPrecedence,
  type CastCommand, type CastEvidence, type CastObservation, type CastOverride, type CastProfile
} from "../../contracts/src/campaign-cast.js";
import { containsMechanicsLanguage } from "./text.js";

export type ProjectCastProfileInput = {
  /** Repository callers supply persisted sequence order for source-time ties. */
  observations: readonly CastObservation[];
  overrides: readonly CastOverride[];
  retractedObservationIds?: ReadonlySet<string>;
  stateEditPrecedence?: StateEditPrecedence;
  /** The status edits that can take back a recorded death. The overrides, unless a caller projects the observations alone. */
  statusEdits?: readonly CastOverride[];
};

export function validateCastFiction(value: string): string {
  if (containsMechanicsLanguage(value) || /\b\d+d\d+\b|\bDC\s*\d+\b|<\/?(?:think|analysis|scratchpad)\b/iu.test(value)) {
    throw new Error("Cast fiction contains mechanics or private reasoning.");
  }
  return value;
}

export { castEvidenceOrder } from "../../contracts/src/campaign-cast.js";

function compareEvidence(left: CastEvidence, right: CastEvidence): number {
  const a = castEvidenceOrder(left);
  const b = castEvidenceOrder(right);
  return a[0] - b[0] || a[1] - b[1];
}

/** Unresolved static conflicts are omitted; no guessed winner becomes canon. */
export function projectCastProfile(input: ProjectCastProfileInput): CastProfile {
  const observations = input.observations.map((value) => castObservationSchema.parse(value));
  const byId = new Map(observations.map((value) => [value.id, value]));
  if (byId.size !== observations.length) throw new Error("Duplicate cast observation ID.");
  if (new Set(observations.map((value) => value.characterId)).size > 1) throw new Error("Invalid cast character scope or supersession.");
  const sequences = new Map(observations.map((value, index) => [value.id, index]));
  const superseded = new Set<string>();
  for (const observation of observations) {
    validateCastFiction(observation.value);
    if (!observation.supersedesObservationId) continue;
    const prior = byId.get(observation.supersedesObservationId);
    if (!prior || prior.id === observation.id || prior.characterId !== observation.characterId
      || prior.field !== observation.field || prior.mode !== "fact" || observation.mode !== "fact"
      || (compareEvidence(prior.evidence, observation.evidence) || sequences.get(prior.id)! - sequences.get(observation.id)!) >= 0) {
      throw new Error("Invalid cast observation supersession.");
    }
    superseded.add(prior.id);
  }
  const profile: CastProfile = {};
  const values = new Map<CastObservation["field"], Set<string>>();
  // A user who sets another status after a death ends it, so later story facts count again.
  const revivals = (input.statusEdits ?? input.overrides).filter((item) => item.field === "state.status" && item.value !== "dead").map((item) => item.evidence);
  let death: CastEvidence | null = null;
  const revivedBy = (evidence: CastEvidence) => revivals.some((item) => death !== null && castEvidenceOrder(item)[0] >= castEvidenceOrder(death)[0] && castEvidenceOrder(item)[0] < castEvidenceOrder(evidence)[0]);
  for (const observation of observations.sort((a, b) => compareEvidence(a.evidence, b.evidence))) {
    if (observation.mode !== "fact" || observation.evidence.kind === "turn" && observation.evidence.invalidated || input.retractedObservationIds?.has(observation.id)) continue;
    // A superseded death remains a barrier until reviewed or its source is retracted.
    if (superseded.has(observation.id) && !(observation.field === "state.status" && (observation.value === "dead" || observation.evidence.kind === "user"))) continue;
    // A recorded death is not reversed by a later automatic fact; reversal is a review decision.
    if (observation.field === "state.status" && profile["state.status"] === "dead" && observation.value !== "dead" && observation.evidence.kind !== "user" && !revivedBy(observation.evidence)) continue;
    if (observation.field === "state.status" && observation.value === "dead") death = observation.evidence;
    const fieldValues = values.get(observation.field) ?? new Set<string>();
    fieldValues.add(observation.value);
    values.set(observation.field, fieldValues);
    if (isCastFeatureList(observation.field)) {
      // A scar and a tattoo are two features, not a conflict.
      const features = splitCastFeatures(profile[observation.field] ?? ""), known = new Set(features.map((item) => item.toLowerCase()));
      const joined = joinCastFeatures([...features, ...splitCastFeatures(observation.value).filter((item) => !known.has(item.toLowerCase()))]);
      if (joined.length <= 2_000) profile[observation.field] = joined;
    } else if (observation.field.startsWith("state.") || observation.field === "story.goals" || fieldValues.size === 1) {
      profile[observation.field] = observation.value;
    } else {
      delete profile[observation.field];
    }
  }
  const overrides = input.overrides.map((value) => castOverrideSchema.parse(value))
    .sort((a, b) => compareEvidence(a.evidence, b.evidence));
  for (const override of overrides) {
    const value = validateCastFiction(override.value);
    if (input.stateEditPrecedence !== "locked" && stateEditReplacement(override, observations, input.retractedObservationIds)) continue;
    profile[override.field] = value;
  }
  return profile;
}

export type CastAutomation = { autoFleshOut: boolean; autoPhoto: boolean };

/** The effective automation flags of one character: the latest `set_automation` per flag wins; both default to false. */
export function projectCastAutomation(commands: readonly CastCommand[]): CastAutomation {
  const automation: CastAutomation = { autoFleshOut: false, autoPhoto: false };
  for (const command of commands) {
    if (command.kind !== "set_automation") continue;
    if (command.autoFleshOut !== undefined) automation.autoFleshOut = command.autoFleshOut;
    if (command.autoPhoto !== undefined) automation.autoPhoto = command.autoPhoto;
  }
  return automation;
}

/** Resolve the effective cast fields of a seeded profile without changing its authored source. */
export function resolveSeededCastProfile(input: ProjectCastProfileInput & {
  profile: import("../../contracts/src/world-library.js").CharacterProfile;
  restoreGoalsAfterTurn?: number;
}): { profile: CastProfile; sources: Partial<Record<keyof CastProfile, "authored" | "observation" | "override">> } {
  const projected = projectCastProfile({ observations: input.observations, overrides: [], statusEdits: input.overrides, ...(input.retractedObservationIds ? { retractedObservationIds: input.retractedObservationIds } : {}) });
  const superseded = new Set(input.observations.map((item) => item.supersedesObservationId).filter(Boolean));
  const latest = (field: CastObservation["field"], after = -1) => input.observations
    .filter((item) => item.field === field && item.mode === "fact" && !(item.evidence.kind === "turn" && item.evidence.invalidated) && !superseded.has(item.id) && !input.retractedObservationIds?.has(item.id) && castEvidenceOrder(item.evidence)[0] > after)
    .sort((a, b) => compareEvidence(a.evidence, b.evidence)).at(-1)?.value;
  const profile: CastProfile = {};
  const sources: Partial<Record<keyof CastProfile, "authored" | "observation" | "override">> = {};
  const stable = ["identity.pronouns", "story.role", "story.background", "story.personality", "story.motivations", "story.voiceAndMannerisms", "appearance.ancestryOrSpecies", "appearance.apparentAge", "appearance.genderPresentation", "appearance.build", "appearance.skinOrComplexion", "appearance.face", "appearance.eyes", "appearance.hair", "appearance.distinguishingFeatures", "appearance.otherVisualDetails"] as const;
  for (const field of stable) {
    const [section, key] = field.split(".") as ["identity" | "story" | "appearance", string];
    const value = (input.profile[section] as Record<string, unknown>)[key];
    if (field.startsWith("appearance.") && !input.observations.some(item => item.field === field) && !input.overrides.some(item => item.field === field)) continue;
    // Array-valued authored details remain in campaignProfile, their native representation.
    if (Array.isArray(value) && value.length) { sources[field] = "authored"; continue; }
    const authored = value;
    if (typeof authored === "string" && authored.trim()) { profile[field] = authored; sources[field] = "authored"; }
    else if (projected[field] !== undefined) { profile[field] = projected[field]; sources[field] = "observation"; }
  }
  for (const field of ["story.goals", "state.location", "state.condition", "state.clothing", "appearance.description"] as const) {
    const value = latest(field, field === "story.goals" ? input.restoreGoalsAfterTurn ?? -1 : -1);
    if (value !== undefined) { profile[field] = value; sources[field] = "observation"; }
    else if (field === "story.goals" && input.profile.story.goals.trim()) { profile[field] = input.profile.story.goals; sources[field] = "authored"; }
  }
  if (projected["state.status"] !== undefined) { profile["state.status"] = projected["state.status"]; sources["state.status"] = "observation"; }
  for (const override of input.overrides) {
    const excluded = override.field === "story.goals" && input.restoreGoalsAfterTurn !== undefined
      ? new Set([...input.retractedObservationIds ?? [], ...input.observations
        .filter((item) => castEvidenceOrder(item.evidence)[0] <= input.restoreGoalsAfterTurn!)
        .map((item) => item.id)])
      : input.retractedObservationIds;
    if (input.stateEditPrecedence !== "locked" && stateEditReplacement(override, input.observations, excluded)) continue;
    const isUnpopulatedAppearance = override.field.startsWith("appearance.") && sources[override.field] !== "authored";
    if (!(override.field in profile) && !isUnpopulatedAppearance && !["story.goals", "state.location", "state.condition", "state.clothing", "state.status", "appearance.description"].includes(override.field)) continue;
    if (isUnpopulatedAppearance || ["story.goals", "state.location", "state.condition", "state.clothing", "state.status", "appearance.description"].includes(override.field)) {
      profile[override.field] = validateCastFiction(override.value); sources[override.field] = "override";
    }
  }
  return { profile, sources };
}

/** Authority class for the shared editor and server write guards. */
/** Paths that update from the story, which Draft from story must never propose. */
export function isCastUpdatingPath(path: string): boolean {
  return isCastStateField(path) || path === "state.status";
}

/** The per-path character limit for an authored campaign value. */
export function castAuthoredFieldLimit(path: string): number {
  if (path === "unclassifiedNotes") return 200_000;
  return path === "identity.pronouns" || ["appearance.ancestryOrSpecies", "appearance.apparentAge", "appearance.genderPresentation", "appearance.build", "appearance.skinOrComplexion", "appearance.eyes"].includes(path) ? 2_000 : 20_000;
}

export function seededCastFieldPolicy(path: string): "identity" | "fixed" | "updating" | "observed" | "unknown" {
  if (path === "name" || path === "identity.aliases") return "identity";
  if (path === "appearance.description") return "observed";
  if (["story.goals", "state.location", "state.condition", "state.clothing", "state.status"].includes(path)) return "updating";
  if (path === "unclassifiedNotes" || path.startsWith("identity.") || path.startsWith("story.") || path.startsWith("appearance.")) return "fixed";
  return "unknown";
}

/** Whether a pending observation is hidden because a seeded fixed field is already authored. */
export function isSeededFixedCandidateHidden(profile: import("../../contracts/src/world-library.js").CharacterProfile | undefined, field: string): boolean {
  if (!profile || seededCastFieldPolicy(field) !== "fixed") return false;
  const [section, key] = field.split(".");
  const value = key ? (profile as Record<string, any>)[section!]?.[key] : (profile as Record<string, any>)[section!];
  return typeof value === "string" ? value.trim().length > 0 : Array.isArray(value) && value.length > 0;
}
