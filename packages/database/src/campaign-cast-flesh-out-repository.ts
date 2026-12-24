import { randomUUID } from "node:crypto";
import { castWriteResultSchema, type CastCommand, type CastScope, type CastSnapshot, type CastWriteResult } from "../../contracts/src/campaign-cast.js";
import { fleshOutProposalsSchema, type FleshOutProposal, type FleshOutReviewItem } from "../../contracts/src/campaign-cast-flesh-out.js";
import { CampaignCastError, type CastFleshOutContext } from "../../application/src/campaign-cast/ports.js";
import type { CastFleshOutClaim, CastFleshOutDiagnostic, CastFleshOutJobPort } from "../../application/src/campaign-cast/flesh-out.js";
import type { CastAutomation } from "../../domain/src/campaign-cast.js";
import { fleshOutEligiblePaths } from "../../domain/src/cast-flesh-out.js";
import { withTransaction, type DatabaseClient, type DatabasePool } from "./pool.js";
import { readCastFleshOutContextWithClient } from "./campaign-cast-repository.js";

const LEASE_SECONDS = 300;

/**
 * The automation a character that is being created starts with, as the campaign's settings say. `player` is the Add action.
 * A review answer or a discovery names its discovery job; without a known job both are off. `authored` is a character that
 * comes with its own profile, the Starting Character included: there is nothing to flesh out, so it only gets a portrait.
 */
export async function newCharacterAutomation(client: DatabaseClient, scope: CastScope, source: "player" | "authored" | { discoveryJobId: string | null }): Promise<CastAutomation> {
  const none = { autoFleshOut: false, autoPhoto: false };
  if (typeof source === "object" && !source.discoveryJobId) return none;
  return (await client.query<CastAutomation>(`SELECT c.auto_flesh_out_new_characters AND NOT $4::boolean AS "autoFleshOut",c.auto_photo_new_characters AS "autoPhoto" FROM campaigns c WHERE c.id=$1 AND c.owner_user_id=$2
    AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM campaign_cast_discovery_jobs j WHERE j.id=$3 AND j.campaign_id=c.id))`,
  [scope.campaignId, scope.ownerUserId, typeof source === "object" ? source.discoveryJobId : null, source === "authored"])).rows[0] ?? none;
}
/** The command that stores it, or none when both are off. */
export function automationCommands(characterId: string, automation: CastAutomation | null): Extract<CastCommand, { kind: "set_automation" }>[] {
  return automation && (automation.autoFleshOut || automation.autoPhoto)
    ? [{ kind: "set_automation", characterId, ...(automation.autoFleshOut ? { autoFleshOut: true } : {}), ...(automation.autoPhoto ? { autoPhoto: true } : {}) }] : [];
}

/** Runs in the transaction that turns the character's setting on. A second call for the same character changes nothing, whatever became of the first run. */
export async function queueAutomaticFleshOut(client: DatabaseClient, scope: CastScope, characterId: string): Promise<void> {
  await client.query(`INSERT INTO campaign_cast_flesh_out_jobs(owner_user_id,campaign_id,character_id,source_turn_number,timeline_revision,auxiliary_model_choice)
    SELECT c.owner_user_id,c.id,$3,c.active_turn_number,s.timeline_revision,COALESCE(c.auxiliary_provider_profile_id::text,c.auxiliary_model_choice) FROM campaigns c JOIN campaign_cast_state s ON s.campaign_id=c.id
    WHERE c.id=$1 AND c.owner_user_id=$2 ON CONFLICT (campaign_id,character_id) DO NOTHING`, [scope.campaignId, scope.ownerUserId, characterId]);
}

type FleshOutDismissal = { requestHash: string; result: CastWriteResult };
export async function readFleshOutJob(client: DatabaseClient, scope: CastScope, id: string): Promise<{ characterId: string; status: string; proposals: FleshOutProposal[]; dismissal: FleshOutDismissal | null } | null> {
  const row = (await client.query("SELECT character_id,status,proposals,dismissal_receipt FROM campaign_cast_flesh_out_jobs WHERE id=$1 AND campaign_id=$2 AND owner_user_id=$3 FOR UPDATE", [id, scope.campaignId, scope.ownerUserId])).rows[0];
  return row ? { characterId: row.character_id, status: row.status, proposals: fleshOutProposalsSchema.parse(row.proposals ?? []),
    dismissal: row.dismissal_receipt ? { requestHash: row.dismissal_receipt.requestHash, result: castWriteResultSchema.parse(row.dismissal_receipt.result) } : null } : null;
}

/** The finished runs that wait for an answer, oldest first. A character that left the cast or is ignored has none. */
export async function readFleshOutReviewItems(client: DatabaseClient, scope: CastScope, cast: CastSnapshot): Promise<FleshOutReviewItem[]> {
  const rows = (await client.query("SELECT id,character_id,proposals FROM campaign_cast_flesh_out_jobs WHERE campaign_id=$1 AND owner_user_id=$2 AND status='ready' ORDER BY created_at,id LIMIT 200", [scope.campaignId, scope.ownerUserId])).rows;
  return rows.flatMap(row => {
    const person = cast.characters.find(item => item.id === row.character_id);
    return !person || person.removed || person.mergedIntoCharacterId || person.ignored ? []
      : [{ jobId: row.id, characterId: person.id, name: person.name, proposals: fleshOutProposalsSchema.parse(row.proposals) }];
  });
}

export async function resolveFleshOutJob(client: DatabaseClient, id: string, dismissal: FleshOutDismissal | null = null): Promise<void> {
  await client.query("UPDATE campaign_cast_flesh_out_jobs SET status='resolved',dismissal_receipt=$2,updated_at=clock_timestamp() WHERE id=$1 AND status='ready'", [id, dismissal && JSON.stringify(dismissal)]);
}

/** After a rewind: the characters that no longer exist have nothing left to fill in or to review. */
export async function cancelFleshOutOfMissingCharacters(client: DatabaseClient, scope: CastScope): Promise<void> {
  await client.query(`UPDATE campaign_cast_flesh_out_jobs j SET status='cancelled',diagnostic_code='character_unavailable',lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()
    WHERE campaign_id=$1 AND owner_user_id=$2 AND status IN ('queued','running','ready') AND NOT EXISTS (SELECT 1 FROM campaign_cast_characters c WHERE c.id=j.character_id AND c.campaign_id=j.campaign_id)`,
  [scope.campaignId, scope.ownerUserId]);
}

export function createCastFleshOutJobRepository(pool: DatabasePool): CastFleshOutJobPort {
  const finish = async (claim: CastFleshOutClaim, status: "ready" | "failed" | "resolved" | "cancelled", diagnostic: CastFleshOutDiagnostic | null, proposals: readonly FleshOutProposal[] | null = null) =>
    (await pool.query(`UPDATE campaign_cast_flesh_out_jobs SET status=$3,diagnostic_code=$4,proposals=$5,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()
      WHERE id=$1 AND status='running' AND lease_token=$2`, [claim.id, claim.leaseToken, status, diagnostic, proposals && JSON.stringify(fleshOutProposalsSchema.parse(proposals))])).rowCount === 1;
  /** Why the run is no longer wanted, or the character to run it for. */
  async function readSubject(client: DatabaseClient, scope: CastScope, characterId: string): Promise<CastFleshOutContext | CastFleshOutDiagnostic> {
    let context: CastFleshOutContext;
    try { context = await readCastFleshOutContextWithClient(client, scope, characterId); }
    catch (error) { if (error instanceof CampaignCastError) return "character_unavailable"; throw error; }
    if (context.character.automation?.autoFleshOut !== true) return "turned_off";
    return fleshOutEligiblePaths(context.character, context.starting?.profile ?? null, context.observedPaths).length ? context : "nothing_to_fill";
  }
  return {
    async claim(workerId) {
      return withTransaction(pool, async (client) => {
        // Claims take turns, so an owner's limit of one run holds between workers. The call itself is made outside.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('cast-flesh-out-claim',0))");
        // A request that may have reached the provider is never sent again.
        await client.query(`UPDATE campaign_cast_flesh_out_jobs SET status='failed',diagnostic_code='outcome_unknown',lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()
          WHERE status='running' AND dispatched_at IS NOT NULL AND lease_expires_at<=clock_timestamp()`);
        const job = (await client.query<{ id: string; owner_user_id: string; campaign_id: string; character_id: string; auxiliary_model_choice: string | null }>(`SELECT j.id,j.owner_user_id,j.campaign_id,j.character_id,j.auxiliary_model_choice FROM campaign_cast_flesh_out_jobs j
          JOIN campaigns c ON c.id=j.campaign_id
          WHERE (j.status='queued' OR j.status='running' AND j.lease_expires_at<=clock_timestamp())
            AND NOT EXISTS (SELECT 1 FROM campaign_cast_flesh_out_jobs live WHERE live.owner_user_id=j.owner_user_id AND live.status='running' AND live.lease_expires_at>clock_timestamp())
            AND NOT EXISTS (SELECT 1 FROM generation_jobs g WHERE g.campaign_id=j.campaign_id AND g.status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable'))
          ORDER BY j.created_at,j.id FOR UPDATE OF c,j SKIP LOCKED LIMIT 1`)).rows[0];
        if (!job) return null;
        const scope = { ownerUserId: job.owner_user_id, campaignId: job.campaign_id }, subject = await readSubject(client, scope, job.character_id);
        if (typeof subject === "string") {
          await client.query("UPDATE campaign_cast_flesh_out_jobs SET status='cancelled',diagnostic_code=$2,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=clock_timestamp() WHERE id=$1", [job.id, subject]);
          return { cancelled: true };
        }
        const leaseToken = randomUUID();
        await client.query(`UPDATE campaign_cast_flesh_out_jobs SET status='running',lease_token=$2,lease_owner=$3,lease_expires_at=clock_timestamp()+make_interval(secs=>$4),updated_at=clock_timestamp() WHERE id=$1`,
          [job.id, leaseToken, workerId, LEASE_SECONDS]);
        return { id: job.id, scope, characterId: job.character_id, leaseToken, context: subject, auxiliaryModelChoice: job.auxiliary_model_choice };
      });
    },
    async renew(claim) {
      return (await pool.query(`UPDATE campaign_cast_flesh_out_jobs SET lease_expires_at=clock_timestamp()+make_interval(secs=>$3) WHERE id=$1 AND status='running' AND lease_token=$2`,
        [claim.id, claim.leaseToken, LEASE_SECONDS])).rowCount === 1;
    },
    async markDispatched(claim, execution) {
      return (await pool.query(`UPDATE campaign_cast_flesh_out_jobs SET execution_snapshot=$3,dispatched_at=clock_timestamp(),updated_at=clock_timestamp()
        WHERE id=$1 AND status='running' AND lease_token=$2 AND dispatched_at IS NULL AND lease_expires_at>clock_timestamp()`, [claim.id, claim.leaseToken, JSON.stringify(execution)])).rowCount === 1;
    },
    complete: (claim, proposals) => proposals.length ? finish(claim, "ready", null, proposals) : finish(claim, "resolved", "no_suggestions"),
    fail: (claim, diagnostic) => finish(claim, "failed", diagnostic)
  };
}
