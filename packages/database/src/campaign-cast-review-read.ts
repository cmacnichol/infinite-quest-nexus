import { castFieldSchema, type CastScope, type CastSnapshot } from "../../contracts/src/campaign-cast.js";
import type { CastDiscoverySource, CastPersistedCandidate } from "../../contracts/src/campaign-cast-discovery.js";
import { characterProfileSchema } from "../../contracts/src/world-library.js";
import { isSeededFixedCandidateHidden } from "../../domain/src/campaign-cast.js";
import { castCandidateHasName, castWorldNames } from "../../domain/src/campaign-cast-discovery.js";
import { isBlockedByNonCharacterRule, type SuggestibleIdentity, type WorldName } from "../../domain/src/campaign-cast-name-matching.js";
import { isProfileEditProposalDetail } from "../../domain/src/campaign-cast-profile-proposals.js";
import { captureCastDiscoveryIdentities } from "./campaign-cast-discovery-publication.js";
import { readCampaignMatchingSettings } from "./campaign-cast-matching-repository.js";
import { isReviewDismissed, readActiveReviewDismissals } from "./campaign-cast-review-decision-repository.js";
import { pendingCastDetailSql } from "./campaign-cast-review-sql.js";
import type { DatabaseClient } from "./pool.js";

type CastReviewRow = { id: string; job_id: string | null; reason: string; proposal: CastPersistedCandidate; source: CastDiscoverySource;
  resolution_receipt: { result?: any } | null; pending_indexes: number[] };
/** `characterId` is the current character after merges, absent when the snapshot has none. `pendingIndexes` are the visible pending details of a resolved row. */
export type CastReviewItem = { id: string; characterId?: string; kind: "identity" | "details"; pendingIndexes: number[]; row: CastReviewRow };

/** Every name in the campaign and its world, including ignored and removed characters. Loads the world. */
export async function readCastReviewNames(client: DatabaseClient, scope: CastScope, snapshot: CastSnapshot): Promise<{ cast: SuggestibleIdentity[]; world: WorldName[] }> {
  const { worldCharacters, representedWorldCharacters = [], historicalNames = [] } = await captureCastDiscoveryIdentities(client, scope, snapshot);
  return {
    cast: snapshot.characters.filter(person => !person.mergedIntoCharacterId).map(person => ({ characterId: person.id,
      names: [person.name, ...person.aliases, ...historicalNames.filter(item => item.characterId === person.id).map(item => item.name)],
      learnedAliases: (person.learnedAliases ?? []).map(entry => entry.alias), ignored: person.ignored, removed: person.removed === true })),
    world: castWorldNames([...worldCharacters, ...representedWorldCharacters], representedWorldCharacters)
  };
}

/** Every name a Non-character rule can never block. Learned aliases always count as known names, whatever the policy: this errs toward showing an item. */
export async function readCastKnownNames(client: DatabaseClient, scope: CastScope, snapshot: CastSnapshot): Promise<string[]> {
  const { cast, world } = await readCastReviewNames(client, scope, snapshot);
  return [...cast.flatMap(person => [...person.names, ...person.learnedAliases ?? []]), ...world.flatMap(entity => entity.names)];
}

/** The unresolved identities a Non-character rule blocks, by the test publication applies. The world is read only when a rule names one of them. */
async function blockedByRules(client: DatabaseClient, scope: CastScope, snapshot: CastSnapshot, items: readonly CastReviewItem[]): Promise<Set<string>> {
  const open = items.filter(item => item.kind === "identity" && item.row.proposal.existingCharacterId === null);
  if (!open.length) return new Set();
  const { nonCharacterRules } = await readCampaignMatchingSettings(client, scope);
  const ruled = open.filter(item => isBlockedByNonCharacterRule(item.row.proposal.name, nonCharacterRules, []));
  if (!ruled.length) return new Set();
  const known = await readCastKnownNames(client, scope, snapshot);
  return new Set(ruled.filter(({ row }) => !castCandidateHasName(row.proposal, known)
    && isBlockedByNonCharacterRule(row.proposal.name, nonCharacterRules, known)).map(item => item.id));
}

/** Every actionable review item, ordered by id. The list, the counts, the attention badges, the tracking status and the scan progress all come from this read. */
export async function readCastReviewItems(client: DatabaseClient, scope: CastScope, snapshot: CastSnapshot): Promise<CastReviewItem[]> {
  return (await readCastReview(client, scope, snapshot)).items;
}

/** `readCastReviewItems` with the active dismissals it applied. */
export async function readCastReview(client: DatabaseClient, scope: CastScope, snapshot: CastSnapshot): Promise<{ items: CastReviewItem[]; active: Awaited<ReturnType<typeof readActiveReviewDismissals>> }> {
  const rows: CastReviewRow[] = (await client.query(`SELECT p.id,p.job_id,p.reason,p.proposal,p.source,p.resolution_receipt,
    ARRAY(SELECT (pending.item->>'index')::integer FROM (${pendingCastDetailSql}) pending) AS pending_indexes
    FROM campaign_cast_discovery_candidates p
    JOIN effective_turn_narrations n ON n.turn_id=(p.source->>'turnId')::uuid AND n.campaign_id=p.campaign_id AND n.owner_user_id=p.owner_user_id
    WHERE p.campaign_id=$1 AND p.owner_user_id=$2 AND p.status='pending'
      AND (p.source->>'timelineRevision')::integer=$3 AND n.turn_number=(p.source->>'turnNumber')::integer AND n.turn_number<=$4
      AND n.correction_revision=(p.source->>'narrationRevision')::integer
      AND encode(digest(n.effective_narration,'sha256'),'hex')=p.source->>'sourceHash'
    ORDER BY p.id`, [scope.campaignId, scope.ownerUserId, snapshot.boundary.timelineRevision, snapshot.boundary.turnNumber])).rows;
  const active = await readActiveReviewDismissals(client, scope, snapshot.characters);
  const byId = new Map(snapshot.characters.map(person => [person.id, person]));
  const items = rows.flatMap((row): CastReviewItem[] => {
    const { proposal, source, resolution_receipt: receipt } = row;
    let person = byId.get(receipt?.result?.character?.id ?? proposal.existingCharacterId);
    while (person?.mergedIntoCharacterId) person = byId.get(person.mergedIntoCharacterId);
    if (person?.removed) return [];
    const character = person ? { characterId: person.id } : {};
    if (!receipt) return person?.ignored || isReviewDismissed(active, source, { kind: "identity", proposal }) ? []
      : [{ id: row.id, ...character, kind: "identity", pendingIndexes: [], row }];
    const profile = person?.campaignProfile && characterProfileSchema.parse(person.campaignProfile);
    // A field only a newer writer knows stays visible, so the user can dismiss it.
    const hidden = (field: string) => castFieldSchema.safeParse(field).success && isSeededFixedCandidateHidden(profile, field);
    const pendingIndexes = row.pending_indexes.filter(index => !isReviewDismissed(active, source, { kind: "detail", proposal, observation: proposal.observations[index]! })
      && (isProfileEditProposalDetail(receipt, index) || !hidden(proposal.observations[index]!.field)));
    return pendingIndexes.length ? [{ id: row.id, ...character, kind: "details", pendingIndexes, row }] : [];
  });
  const blocked = await blockedByRules(client, scope, snapshot, items);
  return { items: items.filter(item => !blocked.has(item.id)), active };
}

/** `details` counts observations, not rows. */
export function countCastReviewItems(items: readonly CastReviewItem[]): { identities: number; details: number } {
  return { identities: items.filter(item => item.kind === "identity").length, details: items.reduce((sum, item) => sum + item.pendingIndexes.length, 0) };
}
