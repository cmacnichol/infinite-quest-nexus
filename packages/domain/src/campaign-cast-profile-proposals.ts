import { CAST_POV_SITUATION_FIELDS, type CastTrackedField, type CastOrigin } from "../../contracts/src/campaign-cast.js";
import type { CharacterProfile } from "../../contracts/src/world-library.js";
import { authoredPathForCastField, PROFILE_EDIT_PROPOSAL_REASON } from "../../contracts/src/campaign-cast-discovery.js";
import { isSeededFixedCandidateHidden } from "./campaign-cast.js";

/** Candidate and pending-detail `reason` for a lasting story change to a character with an authored profile (defined in contracts so clients share it). */
export { PROFILE_EDIT_PROPOSAL_REASON };
/** The authored profile path that backs a cast field (defined in contracts so clients can label it). */
export { authoredPathForCastField };

/** The character a discovered observation targets, as far as authorship is concerned. */
export type AuthoredSubject = { origin: CastOrigin; campaignProfile?: CharacterProfile | undefined };

/**
 * Whether a field of this character is a lasting, authored fact. Story-driven changes to it are proposed for review,
 * never recorded as Observations. The Starting Character owns every field except its situation fields; a seeded
 * Starting Cast Character owns the fixed fields it has authored values for.
 */
export function isLastingFieldFor(subject: AuthoredSubject, field: CastTrackedField): boolean {
  if (subject.origin.kind === "protagonist") return !(CAST_POV_SITUATION_FIELDS as readonly string[]).includes(field);
  if (!subject.campaignProfile) return false;
  // The authored profile owns the whole look of a world character, also the parts it leaves empty (D43).
  return field.startsWith("appearance.") && field !== "appearance.description" || isSeededFixedCandidateHidden(subject.campaignProfile, field);
}

/** The authored value behind a cast field, or undefined when the profile has none. */
export function authoredValueForCastField(profile: CharacterProfile | undefined, field: CastTrackedField): string | undefined {
  const [section, key] = authoredPathForCastField(field).split(".");
  const value = key ? (profile as Record<string, any> | undefined)?.[section!]?.[key] : (profile as Record<string, any> | undefined)?.[section!];
  return typeof value === "string" ? value : Array.isArray(value) ? value.join("; ") : undefined;
}

const FEATURES = "appearance.distinguishingFeatures";
const featureList = (value: string) => value.split(";").map(item => item.trim()).filter(Boolean);
/** The value a proposal puts in the profile. A new distinguishing feature joins the recorded ones; every other value replaces the old one. */
export function proposedValueForCastField(current: string | undefined, field: CastTrackedField, value: string): string {
  return field === FEATURES && current?.trim() ? [...featureList(current), value].join("; ") : value;
}
/** The shape the authored profile stores for a field. */
export function authoredShapeForCastField(field: CastTrackedField, value: string): string | string[] {
  return field === FEATURES ? featureList(value) : value;
}

/** Splits discovered observations into Observations to record and lasting changes to propose for review. */
export function partitionAuthoredObservations<T extends { field: CastTrackedField; value: string }>(subject: AuthoredSubject, observations: readonly T[],
  currentValue: (field: CastTrackedField) => string | undefined): { observe: T[]; propose: T[] } {
  const observe: T[] = [], propose: T[] = [];
  for (const observation of observations) {
    if (!isLastingFieldFor(subject, observation.field)) { observe.push(observation); continue; }
    const current = currentValue(observation.field)?.trim().toLowerCase();
    const value = observation.value.trim().toLowerCase();
    if (current !== undefined && (observation.field === FEATURES ? featureList(current).includes(value) : current === value)) continue;
    propose.push(observation);
  }
  return { observe, propose };
}

/** Whether a saved candidate resolution marks this pending detail as a Profile Edit Proposal. */
export function isProfileEditProposalDetail(receipt: { result?: { pendingObservations?: ReadonlyArray<{ index: number; reason: string }> } } | null | undefined, index: number): boolean {
  return receipt?.result?.pendingObservations?.some(item => item.index === index && item.reason === PROFILE_EDIT_PROPOSAL_REASON) === true;
}
