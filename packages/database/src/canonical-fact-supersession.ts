import type { StoryTurnOutput } from "../../contracts/src/generation.js";
import type { DatabaseClient } from "./pool.js";

type CanonicalFactUpdates = StoryTurnOutput["canonical_fact_updates"];

export type AuthorizedFactSupersessions = Readonly<{
  /** The updates to store. They differ from the requested ones only by the ignored IDs. */
  updates: CanonicalFactUpdates;
  requestedFactIdCount: number;
  /** IDs that were not sent and belong to no fact of this campaign. */
  ignoredFactIdCount: number;
}>;

function refuseSupersession(message: string): never {
  throw Object.assign(new Error(message), { code: "invalid_fact_supersession" });
}

/**
 * Decides which facts an accepted turn may supersede (ADR 0018). Run it inside the commit transaction: it locks the
 * superseded facts.
 *
 * Models sometimes name an ID that belongs to no fact: they copy the evidence ID of a character field, which the prompt
 * of a job without `castWireRevision` shows, or garble an ID. Such an ID can supersede nothing, so only that reference is
 * left out; the update stays, as a plain addition when no reference remains. Any other ID must have been sent and must
 * still be an active fact of this campaign and world version, or the turn is refused.
 */
export async function authorizeFactSupersessions(
  client: DatabaseClient,
  scope: Readonly<{ ownerUserId: string; campaignId: string; worldVersionId: string | null; baseTurnNumber: number }>,
  requested: Readonly<{ updates: CanonicalFactUpdates; sentFactIds: readonly string[] | undefined }>
): Promise<AuthorizedFactSupersessions> {
  const requestedIds = [...new Set(requested.updates.flatMap((update) => update.supersedes_fact_ids))];
  if (!requestedIds.length) return { updates: requested.updates, requestedFactIdCount: 0, ignoredFactIdCount: 0 };
  if (!requested.sentFactIds) refuseSupersession("A canonical fact update has no record of the IDs sent to the provider.");

  const sent = new Set(requested.sentFactIds);
  const unsentIds = requestedIds.filter((id) => !sent.has(id));
  if (unsentIds.length) {
    // Stays inside this campaign, so the result never depends on the facts of another campaign or owner.
    const existing = await client.query(
      `SELECT 1 FROM campaign_canonical_facts
        WHERE owner_user_id=$1 AND campaign_id=$2 AND id=ANY($3::uuid[]) LIMIT 1`,
      [scope.ownerUserId, scope.campaignId, unsentIds]
    );
    if (existing.rows.length) refuseSupersession("A canonical fact update referenced a fact that was not sent to the provider.");
  }

  const sentIds = requestedIds.filter((id) => sent.has(id));
  if (sentIds.length) {
    const activeFacts = await client.query<{ id: string }>(
      `SELECT id FROM campaign_canonical_facts
        WHERE owner_user_id=$1 AND campaign_id=$2 AND world_version_id=$3 AND id=ANY($4::uuid[])
          AND valid_from_turn <= $5 AND (valid_until_turn IS NULL OR valid_until_turn > $5)
        FOR UPDATE`,
      [scope.ownerUserId, scope.campaignId, scope.worldVersionId, sentIds, scope.baseTurnNumber]
    );
    const activeIds = new Set(activeFacts.rows.map((fact) => fact.id));
    if (sentIds.some((id) => !activeIds.has(id))) {
      refuseSupersession("A canonical fact update referenced an inactive or out-of-scope fact.");
    }
  }

  return {
    updates: unsentIds.length
      ? requested.updates.map((update) => ({ ...update, supersedes_fact_ids: update.supersedes_fact_ids.filter((id) => sent.has(id)) }))
      : requested.updates,
    requestedFactIdCount: requestedIds.length,
    ignoredFactIdCount: unsentIds.length
  };
}
