import { CAST_POV_SITUATION_FIELDS, type CastField, type CastScope } from "../../contracts/src/campaign-cast.js";
import type { CharacterProfile } from "../../contracts/src/world-library.js";
import { authoredValueForCastField, partitionAuthoredObservations, PROFILE_EDIT_PROPOSAL_REASON, type AuthoredSubject } from "../../domain/src/campaign-cast-profile-proposals.js";
import { effectiveCampaignCharacter } from "../../domain/src/world-characters.js";
import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import type { DatabaseClient } from "./pool.js";

/** The Starting Character's effective profile: the stored campaign profile, or the snapshot it inherits until first edited. */
export async function readEffectiveStartingProfile(client: DatabaseClient, scope: CastScope): Promise<CharacterProfile | undefined> {
  const row = (await client.query("SELECT character_profile,character_snapshot FROM campaigns WHERE id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId])).rows[0];
  return effectiveCampaignCharacter(row?.character_profile, row?.character_snapshot).profile ?? undefined;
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

/** Pending entries that hold these proposal indexes for review, in the shape publication stores. */
export function profileEditProposalPending(indexes: readonly number[]) {
  return indexes.map(index => ({ index, reason: PROFILE_EDIT_PROPOSAL_REASON }));
}

const SITUATION: readonly string[] = CAST_POV_SITUATION_FIELDS;
/** Writer-side guard: a discovery or review write may record only situation Observations on the Starting Character. */
export function assertStartingCharacterObservations(subject: AuthoredSubject | null, observations: readonly { field: string }[]) {
  if (subject?.origin.kind === "protagonist" && observations.some(observation => !SITUATION.includes(observation.field))) {
    throw new CampaignCastError("cast_protagonist_read_only");
  }
}
