import { randomUUID } from "node:crypto";
import { CAST_POV_SITUATION_FIELDS, type CastBoundary, type CastCharacter, type CastScope, type CastTrackedField } from "../../contracts/src/campaign-cast.js";
import { castCandidateResolutionSchema, type CastDiscoverySource, type CastPersistedCandidate } from "../../contracts/src/campaign-cast-discovery.js";
import type { CharacterProfile } from "../../contracts/src/world-library.js";
import { authoredValueForCastField, partitionAuthoredObservations, PROFILE_EDIT_PROPOSAL_REASON, type AuthoredSubject } from "../../domain/src/campaign-cast-profile-proposals.js";
import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import type { DatabaseClient } from "./pool.js";
import { readStartingProfile } from "./starting-profile-repository.js";

/** The Starting Character's effective profile: the stored campaign profile, or the snapshot it inherits until first edited. */
export async function readEffectiveStartingProfile(client: DatabaseClient, scope: CastScope): Promise<CharacterProfile | undefined> {
  return (await readEffectiveStartingProfileAt(client, scope)).profile;
}

/** The effective Starting Character profile with the campaign profile revision it was read at, for fencing a Profile Edit Proposal's Apply. */
export async function readEffectiveStartingProfileAt(client: DatabaseClient, scope: CastScope): Promise<{ profile: CharacterProfile | undefined; revision: number }> {
  const starting = await readStartingProfile(client, scope);
  return { profile: starting.effective.profile ?? undefined, revision: starting.revision };
}

/**
 * Splits discovered observations for one character into Observations to record and lasting changes to propose,
 * comparing against the authored profile that a confirm would replace. Publication and identity review share it.
 */
export function createAuthoredObservationSplitter(client: DatabaseClient, scope: CastScope) {
  let starting: Promise<CharacterProfile | undefined> | undefined;
  return <T extends { field: CastTrackedField; value: string }>(subject: AuthoredSubject, observations: readonly T[]) => {
    const profile = subject.origin.kind === "protagonist" ? starting ??= readEffectiveStartingProfile(client, scope) : Promise.resolve(subject.campaignProfile);
    return profile.then(value => partitionAuthoredObservations(subject, observations, field => authoredValueForCastField(value, field)));
  };
}

export type HeldCastDetail = { observation: CastPersistedCandidate["observations"][number]; reason: string };
export const heldProposals = (observations: readonly HeldCastDetail["observation"][]): HeldCastDetail[] => observations.map(observation => ({ observation, reason: PROFILE_EDIT_PROPOSAL_REASON }));

/**
 * Holds what a person must decide about one resolved character as one candidate row: lasting changes to an authored
 * profile, and statuses the story does not settle. The receipt is anchored at the source turn, like the Observations
 * published beside it, so rewinding to that turn keeps it open.
 */
export async function insertHeldDetailsWithClient(client: DatabaseClient, input: { scope: CastScope; jobId: string | null; chunkOrdinal: number;
  localKey: string; source: CastDiscoverySource; proposal: Omit<CastPersistedCandidate, "observations">; character: CastCharacter; revision: number; boundary: CastBoundary;
  held: readonly HeldCastDetail[] }) {
  if (!input.held.length) return;
  const candidateId = randomUUID();
  const result = castCandidateResolutionSchema.parse({ character: input.character, revision: input.revision, boundary: { ...input.boundary, turnNumber: input.source.turnNumber },
    candidateId, observationIds: [], pendingObservations: input.held.map(({ reason }, index) => ({ index, reason })) });
  await client.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason,resolution_receipt)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
  [candidateId, input.scope.ownerUserId, input.scope.campaignId, input.jobId, input.chunkOrdinal, input.localKey, JSON.stringify(input.source),
    JSON.stringify({ ...input.proposal, existingCharacterId: input.character.id, observations: input.held.map(({ observation }) => observation) }), input.held[0]!.reason, JSON.stringify({ result })]);
}

const SITUATION: readonly string[] = CAST_POV_SITUATION_FIELDS;
/** Writer-side guard: a discovery or review write may record only situation Observations on the Starting Character. */
export function assertStartingCharacterObservations(subject: AuthoredSubject | null, observations: readonly { field: string }[]) {
  if (subject?.origin.kind === "protagonist" && observations.some(observation => !SITUATION.includes(observation.field))) {
    throw new CampaignCastError("cast_starting_character_fixed");
  }
}
