import { randomUUID } from "node:crypto";
import { castAutomaticScanSchema, castTrackingProblemSchema, type CastAutomaticScan, type CastTrackingProblem } from "../../contracts/src/campaign-cast-automatic.js";
import { castScopeSchema, type CastScope } from "../../contracts/src/campaign-cast.js";
import type { CastDiscoveryExecution } from "../../application/src/campaign-cast/discovery.js";
import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import { CAST_DISCOVERY_PROTOCOL } from "../../contracts/src/campaign-cast-discovery.js";
import { cancelCastScansWithClient, insertCastScanWithClient } from "./campaign-cast-backfill-repository.js";
import { assertCampaignTracksDiscovery, campaignLevelGrantsDiscovery } from "./campaign-cast-job-repository.js";
import { readCastDiscoveryStatus } from "./campaign-cast-status-repository.js";
import { withTransaction, type DatabaseClient, type DatabasePool } from "./pool.js";

/** Without a request by the player, only a campaign that was played or changed this recently is read by itself. */
const RECENT_DAYS = 7;
/** A blocked campaign is looked at again after this long. That costs no request: a model check has its own, longer waits. */
const BLOCKED_RETRY_SECONDS = 300;
/** Only the model was checked, because earlier turns are not read here. */
const CHECKED_RETRY_SECONDS = 6 * 3600;

const ACTIVE_GENERATION = "('queued','replacement_queued','assessing','generating','validating','committing','recoverable')";
/** The discovery job of turn `n` in campaign `c`, whose cast state is `s`. */
const TURN_JOB = `campaign_cast_discovery_jobs j ON j.campaign_id=n.campaign_id AND j.owner_user_id=n.owner_user_id AND j.turn_id=n.turn_id
    AND j.narration_revision=n.correction_revision AND j.timeline_revision=COALESCE(s.timeline_revision,0) AND j.protocol='${CAST_DISCOVERY_PROTOCOL}' AND j.status<>'cancelled'`;
/** A scan already found that this text of turn `n` cannot be sent, because it has too many parts. No job is made for such a turn, so only the scan knows. */
const NOT_SENDABLE = `EXISTS (SELECT 1 FROM campaign_cast_scans x JOIN campaign_cast_scan_sources p ON p.scan_id=x.id AND p.turn_number=n.turn_number
    WHERE x.campaign_id=n.campaign_id AND p.diagnostic_code='source_requires_manual_scan' AND p.source->>'turnId'=n.turn_id::text AND (p.source->>'narrationRevision')::int=n.correction_revision)`;
/**
 * A turn that was never read, or that the provider did not answer. A turn whose answer could not be used waits for the
 * player, and one that cannot be sent is not tried again until its text changes.
 */
const UNREAD = `((j.id IS NULL AND NOT ${NOT_SENDABLE}) OR (j.status='failed' AND j.dismissed_at IS NULL AND j.scan_id IS NULL
    AND j.diagnostic_code IN ('admission_unavailable','provider_timeout','provider_failed')))`;
const UNREAD_TURNS = `FROM effective_turn_narrations n LEFT JOIN ${TURN_JOB}
  WHERE n.campaign_id=c.id AND n.owner_user_id=c.owner_user_id AND n.turn_number BETWEEN 1 AND c.active_turn_number AND ${UNREAD}`;
const ACTIVE_SCAN = "EXISTS (SELECT 1 FROM campaign_cast_scans x WHERE x.campaign_id=c.id AND x.status IN ('queued','running','paused'))";

export type AutomaticScanClaim = Readonly<{
  scope: CastScope; token: string;
  /** False: the player or the installation does not want earlier turns read, so only the model is checked, for new turns. */
  scan: boolean;
  /** The player asked for it just now, so a check that failed a short while ago is repeated. */
  asked: boolean;
}>;

/** Finds campaigns with turns that nobody read for characters, and starts their scans without the player. */
export function createCastAutoScanRepository(pool: DatabasePool, enabled: () => boolean, scansEnabled: () => boolean) {
  const settle = async (claim: AutomaticScanClaim, problem: CastTrackingProblem | null, retrySeconds: number, client: DatabasePool | DatabaseClient = pool) =>
    (await client.query(`UPDATE campaign_cast_auto_scans a SET problem=$3,next_attempt_at=clock_timestamp()+$4*interval '1 second',
        requested_at=CASE WHEN $3::text IS NULL THEN NULL ELSE a.requested_at END,lease_token=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()
      WHERE a.campaign_id=$1 AND a.lease_token=$2`, [claim.scope.campaignId, claim.token, problem, retrySeconds])).rowCount === 1;
  return {
    /** Takes one campaign that needs work. Story generation and unfinished tracking of new turns go first. */
    async claim(leaseSeconds: number): Promise<AutomaticScanClaim | null> {
      if (!enabled()) return null;
      return withTransaction(pool, async client => {
        const row = (await client.query(`SELECT c.id,c.owner_user_id,c.character_tracking,wanted.scan,a.requested_at IS NOT NULL AND a.problem IS NULL AS asked
          FROM campaigns c LEFT JOIN campaign_cast_auto_scans a ON a.campaign_id=c.id
          LEFT JOIN campaign_cast_state s ON s.campaign_id=c.id
          CROSS JOIN LATERAL (SELECT $1::boolean AND NOT COALESCE(a.stopped,false) AS scan) wanted
          WHERE c.active_turn_number>0 AND c.character_tracking IS DISTINCT FROM 'off'
            AND (a.requested_at IS NOT NULL OR (c.status='active' AND c.updated_at>clock_timestamp()-$2*interval '1 day'))
            AND (a.next_attempt_at IS NULL OR a.next_attempt_at<=clock_timestamp())
            AND (a.lease_expires_at IS NULL OR a.lease_expires_at<=clock_timestamp())
            AND NOT ${ACTIVE_SCAN}
            AND NOT EXISTS (SELECT 1 FROM generation_jobs g WHERE g.campaign_id=c.id AND g.owner_user_id=c.owner_user_id AND g.status IN ${ACTIVE_GENERATION})
            AND NOT EXISTS (SELECT 1 FROM campaign_cast_discovery_jobs q WHERE q.campaign_id=c.id AND q.status IN ('queued','running','retry_wait'))
            AND EXISTS (SELECT 1 ${UNREAD_TURNS} AND (wanted.scan OR j.diagnostic_code='admission_unavailable'))
          ORDER BY a.requested_at NULLS LAST,c.updated_at DESC,c.id FOR UPDATE OF c SKIP LOCKED LIMIT 1`, [scansEnabled(), RECENT_DAYS])).rows[0];
        if (!row || !campaignLevelGrantsDiscovery(row.character_tracking)) return null;
        const token = randomUUID();
        // Another worker can have claimed it between the start of the query above and the lock on the campaign, so the lease is read again.
        const claimed = await client.query(`INSERT INTO campaign_cast_auto_scans AS a(campaign_id,owner_user_id,lease_token,lease_expires_at) VALUES($1,$2,$3,clock_timestamp()+$4*interval '1 second')
          ON CONFLICT(campaign_id) DO UPDATE SET lease_token=EXCLUDED.lease_token,lease_expires_at=EXCLUDED.lease_expires_at,updated_at=clock_timestamp()
          WHERE (a.lease_expires_at IS NULL OR a.lease_expires_at<=clock_timestamp()) AND (a.next_attempt_at IS NULL OR a.next_attempt_at<=clock_timestamp())`,
        [row.id, row.owner_user_id, token, leaseSeconds]);
        if (!claimed.rowCount) return null;
        return { scope: { campaignId: row.id, ownerUserId: row.owner_user_id }, token, scan: row.scan, asked: row.asked };
      });
    },
    async renew(claim: AutomaticScanClaim, leaseSeconds: number): Promise<void> {
      await pool.query("UPDATE campaign_cast_auto_scans SET lease_expires_at=clock_timestamp()+$3*interval '1 second' WHERE campaign_id=$1 AND lease_token=$2",
        [claim.scope.campaignId, claim.token, leaseSeconds]);
    },
    /**
     * Starts the scan from the first unread turn to the newest one, and lets it follow the story. False when there is
     * nothing to start any more: the player cancelled, started a scan or turned tracking off while the model was checked.
     */
    async start(claim: AutomaticScanClaim, execution: CastDiscoveryExecution): Promise<boolean> {
      if (!claim.scan) { await settle(claim, null, CHECKED_RETRY_SECONDS); return false; }
      const { scope } = claim;
      return withTransaction(pool, async client => {
        const campaign = (await client.query("SELECT active_turn_number,character_tracking FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE", [scope.campaignId, scope.ownerUserId])).rows[0];
        if (!campaign) return false;
        const row = (await client.query(`SELECT a.stopped,${ACTIVE_SCAN} AS active_scan,(SELECT min(n.turn_number) ${UNREAD_TURNS}) AS first_unread
          FROM campaigns c JOIN campaign_cast_auto_scans a ON a.campaign_id=c.id AND a.lease_token=$2 LEFT JOIN campaign_cast_state s ON s.campaign_id=c.id WHERE c.id=$1`,
        [scope.campaignId, claim.token])).rows[0];
        if (!row) return false;
        await settle(claim, null, 0, client);
        if (row.stopped || row.active_scan || row.first_unread === null || !campaignLevelGrantsDiscovery(campaign.character_tracking)) return false;
        const status = await readCastDiscoveryStatus(client, scope, true, undefined, []);
        // The range has to connect to the turns already read, so it starts no later than the first gap between them.
        const fromTurn = Math.min(row.first_unread, status.firstGap?.turnNumber ?? row.first_unread);
        // A scan that ended with failed turns makes room: the new one covers what it left.
        await cancelCastScansWithClient(client, scope);
        const timelineRevision: number = (await client.query("SELECT timeline_revision FROM campaign_cast_state WHERE campaign_id=$1", [scope.campaignId])).rows[0]?.timeline_revision ?? 0;
        await insertCastScanWithClient(client, scope, { fromTurn, throughTurn: campaign.active_turn_number,
          expectedBoundary: { turnNumber: campaign.active_turn_number, timelineRevision }, idempotencyKey: `automatic:${claim.token}` }, execution, scansEnabled);
        return true;
      });
    },
    /** Remembers why it could not start. True when the reason is a new one. */
    async block(claim: AutomaticScanClaim, problem: CastTrackingProblem): Promise<boolean> {
      const before = (await pool.query("SELECT problem FROM campaign_cast_auto_scans WHERE campaign_id=$1", [claim.scope.campaignId])).rows[0]?.problem ?? null;
      return await settle(claim, problem, problem === "check_running" ? 30 : BLOCKED_RETRY_SECONDS) && before !== problem;
    },
    /** The player asks for the earlier turns: takes back a Cancel, and does not wait for the next attempt. */
    async request(rawScope: CastScope): Promise<CastAutomaticScan> {
      const scope = castScopeSchema.parse(rawScope);
      if (!enabled() || !scansEnabled()) throw new CampaignCastError("cast_discovery_disabled");
      return withTransaction(pool, async client => {
        await assertCampaignTracksDiscovery(client, scope);
        await client.query(`INSERT INTO campaign_cast_auto_scans(campaign_id,owner_user_id,requested_at) VALUES($1,$2,clock_timestamp())
          ON CONFLICT(campaign_id) DO UPDATE SET stopped=false,requested_at=clock_timestamp(),problem=NULL,next_attempt_at=NULL,updated_at=clock_timestamp()`,
        [scope.campaignId, scope.ownerUserId]);
        return readAutomaticScan(client, scope, enabled() && scansEnabled());
      });
    },
    async read(rawScope: CastScope): Promise<CastAutomaticScan> {
      return readAutomaticScan(pool, castScopeSchema.parse(rawScope), enabled() && scansEnabled());
    }
  };
}

async function readAutomaticScan(client: DatabasePool | DatabaseClient, scope: CastScope, enabled: boolean): Promise<CastAutomaticScan> {
  const row = (await client.query(`SELECT c.character_tracking,${ACTIVE_SCAN} AS active_scan,(SELECT count(*)::int ${UNREAD_TURNS}) AS unread,
      COALESCE(a.stopped,false) AS stopped,a.problem,COALESCE(a.lease_expires_at>clock_timestamp(),false) AS checking,
      a.requested_at IS NOT NULL OR (c.status='active' AND c.updated_at>clock_timestamp()-$3*interval '1 day') AS wanted
    FROM campaigns c LEFT JOIN campaign_cast_auto_scans a ON a.campaign_id=c.id LEFT JOIN campaign_cast_state s ON s.campaign_id=c.id
    WHERE c.id=$1 AND c.owner_user_id=$2`, [scope.campaignId, scope.ownerUserId, RECENT_DAYS])).rows[0];
  if (!row) throw new CampaignCastError("cast_not_found");
  const problem = row.problem === null ? null : castTrackingProblemSchema.catch("unexpected").parse(row.problem);
  const state = !enabled || !campaignLevelGrantsDiscovery(row.character_tracking) ? "off" : row.active_scan ? "scanning" : row.unread === 0 ? "up_to_date"
    : row.stopped ? "stopped" : row.checking || problem === "check_running" ? "checking" : problem ? "blocked" : row.wanted ? "waiting" : "idle";
  return castAutomaticScanSchema.parse({ state, untrackedTurns: row.unread, problem: state === "blocked" ? problem : null });
}
