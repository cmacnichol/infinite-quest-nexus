import { CAST_POV_SITUATION_FIELDS, type CastAuthoredPath, type CastField, type CastOrigin } from "../../contracts/src/campaign-cast.js";
import type { CharacterProfile } from "../../contracts/src/world-library.js";
import { PROFILE_EDIT_PROPOSAL_REASON } from "../../contracts/src/campaign-cast-discovery.js";
import { isSeededFixedCandidateHidden } from "./campaign-cast.js";

/** Candidate and pending-detail `reason` for a lasting story change to a character with an authored profile (defined in contracts so clients share it). */
export { PROFILE_EDIT_PROPOSAL_REASON };

/** The character a discovered observation targets, as far as authorship is concerned. */
export type AuthoredSubject = { origin: CastOrigin; campaignProfile?: CharacterProfile | undefined };

/**
 * Whether a field of this character is a lasting, authored fact. Story-driven changes to it are proposed for review,
 * never recorded as Observations. The Starting Character owns every field except its situation fields; a seeded
 * Starting Cast Character owns the fixed fields it has authored values for.
 */
export function isLastingFieldFor(subject: AuthoredSubject, field: CastField): boolean {
  if (subject.origin.kind === "protagonist") return !(CAST_POV_SITUATION_FIELDS as readonly string[]).includes(field);
  return Boolean(subject.campaignProfile) && isSeededFixedCandidateHidden(subject.campaignProfile, field);
}

/** The authored profile path that backs a cast field. */
export function authoredPathForCastField(field: CastField): CastAuthoredPath {
  return (field === "appearance.description" ? "appearance.otherVisualDetails" : field) as CastAuthoredPath;
}

/** The authored value behind a cast field, or undefined when the profile has none. */
export function authoredValueForCastField(profile: CharacterProfile | undefined, field: CastField): string | undefined {
  const [section, key] = authoredPathForCastField(field).split(".");
  const value = key ? (profile as Record<string, any> | undefined)?.[section!]?.[key] : (profile as Record<string, any> | undefined)?.[section!];
  return typeof value === "string" ? value : undefined;
}

/** Splits discovered observations into Observations to record and lasting changes to propose for review. */
export function partitionAuthoredObservations<T extends { field: CastField; value: string }>(subject: AuthoredSubject, observations: readonly T[],
  currentValue: (field: CastField) => string | undefined): { observe: T[]; propose: T[] } {
  const observe: T[] = [], propose: T[] = [];
  for (const observation of observations) {
    if (!isLastingFieldFor(subject, observation.field)) { observe.push(observation); continue; }
    const current = currentValue(observation.field)?.trim().toLowerCase();
    if (current !== undefined && current === observation.value.trim().toLowerCase()) continue;
    propose.push(observation);
  }
  return { observe, propose };
}

/** Whether a saved candidate resolution marks this pending detail as a Profile Edit Proposal. */
export function isProfileEditProposalDetail(receipt: { result?: { pendingObservations?: ReadonlyArray<{ index: number; reason: string }> } } | null | undefined, index: number): boolean {
  return receipt?.result?.pendingObservations?.some(item => item.index === index && item.reason === PROFILE_EDIT_PROPOSAL_REASON) === true;
}
