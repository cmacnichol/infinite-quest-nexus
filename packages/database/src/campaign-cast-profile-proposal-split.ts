import { randomUUID } from "node:crypto";
import { CAST_POV_SITUATION_FIELDS, type CastBoundary, type CastCharacter, type CastField, type CastScope } from "../../contracts/src/campaign-cast.js";
import { castCandidateResolutionSchema, type CastDiscoverySource, type CastPersistedCandidate } from "../../contracts/src/campaign-cast-discovery.js";
import type { CharacterProfile } from "../../contracts/src/world-library.js";
import { authoredValueForCastField, partitionAuthoredObservations, PROFILE_EDIT_PROPOSAL_REASON, type AuthoredSubject } from "../../domain/src/campaign-cast-profile-proposals.js";
import { effectiveCampaignCharacter } from "../../domain/src/world-characters.js";
import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import type { DatabaseClient } from "./pool.js";

/** The Starting Character's effective profile: the stored campaign profile, or the snapshot it inherits until first edited. */
export async function readEffectiveStartingProfile(client: DatabaseClient, scope: CastScope): Promise<CharacterProfile | undefined> {
  return (await readEffectiveStartingProfileAt(client, scope)).profile;
}

/** The effective Starting Character profile with the campaign profile revision it was read at, for fencing a Profile Edit Proposal's Apply. */
export async function readEffectiveStartingProfileAt(client: DatabaseClient, scope: CastScope): Promise<{ profile: CharacterProfile | undefined; revision: number }> {
  const row = (await client.query("SELECT character_profile,character_snapshot,character_profile_revision FROM campaigns WHERE id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId])).rows[0];
  return { profile: effectiveCampaignCharacter(row?.character_profile, row?.character_snapshot).profile ?? undefined, revision: Number(row?.character_profile_revision ?? 0) };
}

/**
 * Splits discovered observations for one character into Observations to record and lasting changes to propose,
 * comparing against the authored profile that a confirm would replace. Publication and identity review share it.
 */
export function createAuthoredObservationSplitter(client: DatabaseClient, scope: CastScope) {
  let starting: Promise<CharacterProfile | undefined> | undefined;
  return <T extends { field: CastField; value: string }>(subject: AuthoredSubject, observations: readonly T[]) => {
    const profile = subject.origin.kind === "protagonist" ? starting ??= readEffectiveStartingProfile(client, scope) : Promise.resolve(subject.campaignProfile);
    return profile.then(value => partitionAuthoredObservations(subject, observations, field => authoredValueForCastField(value, field)));
  };
}

/**
 * Holds lasting changes to an authored character as one Profile Edit Proposal candidate row. The receipt is anchored at
 * the source turn, like the Observations published beside it, so rewinding to that turn keeps it a proposal.
 */
export async function insertProfileEditProposalWithClient(client: DatabaseClient, input: { scope: CastScope; jobId: string | null; chunkOrdinal: number;
  localKey: string; source: CastDiscoverySource; proposal: Omit<CastPersistedCandidate, "observations">; character: CastCharacter; revision: number; boundary: CastBoundary;
  observations: CastPersistedCandidate["observations"] }) {
  if (!input.observations.length) return;
  const candidateId = randomUUID();
  const result = castCandidateResolutionSchema.parse({ character: input.character, revision: input.revision, boundary: { ...input.boundary, turnNumber: input.source.turnNumber },
    candidateId, observationIds: [], pendingObservations: input.observations.map((_, index) => ({ index, reason: PROFILE_EDIT_PROPOSAL_REASON })) });
  await client.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason,resolution_receipt)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
  [candidateId, input.scope.ownerUserId, input.scope.campaignId, input.jobId, input.chunkOrdinal, input.localKey, JSON.stringify(input.source),
    JSON.stringify({ ...input.proposal, existingCharacterId: input.character.id, observations: input.observations }), PROFILE_EDIT_PROPOSAL_REASON, JSON.stringify({ result })]);
}

const SITUATION: readonly string[] = CAST_POV_SITUATION_FIELDS;
/** Writer-side guard: a discovery or review write may record only situation Observations on the Starting Character. */
export function assertStartingCharacterObservations(subject: AuthoredSubject | null, observations: readonly { field: string }[]) {
  if (subject?.origin.kind === "protagonist" && observations.some(observation => !SITUATION.includes(observation.field))) {
    throw new CampaignCastError("cast_protagonist_read_only");
  }
}
