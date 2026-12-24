import { castScopeSchema, castDiscoverySourceSchema, castBackfillRequestSchema, castBackfillPreviewSchema, castBackfillProgressSchema, CAST_DISCOVERY_PROTOCOL, CAST_RUNNABLE_FACT_POLICIES, type CastDiscoverySource, type CastScope, type CastBackfillRequest } from "@infinite-quest/contracts";
import type { CastDiscoveryExecution, CastTrackingExecution } from "../../application/src/campaign-cast/discovery.js";
import { validateCastBackfillRange } from "../../application/src/campaign-cast/backfill.js";
import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import { buildCastDiscoverySource, chunkCastDiscoverySource } from "../../domain/src/campaign-cast-discovery.js";
import { withTransaction, type DatabasePool, type DatabaseClient } from "./pool.js";
import { sha256, stableStringify } from "../../domain/src/text.js";
import { assertCampaignTracksDiscovery, campaignLevelGrantsDiscovery, castFactPolicySql, isHeldCastDiscoverySnapshot, enqueueCastDiscoveryWithClient, castTrackingColumns, readCastTrackingExecution, withoutFirstAppearance } from "./campaign-cast-job-repository.js";
import { readCastDiscoveryStatus } from "./campaign-cast-status-repository.js";
import { readCastSnapshotWithClient } from "./campaign-cast-repository.js";
import { startStartingCharacterPortrait, startWaitingAutomation } from "./campaign-cast-auto-photo-repository.js";
import { readCastReviewItems } from "./campaign-cast-review-read.js";
import { z } from "zod";
import { castBackfillRetrySchema, castBackfillRetryAllSchema, castBackfillResumeSchema, type CastBackfillRetry, type CastBackfillRetryAll, type CastBackfillResume } from "../../contracts/src/campaign-cast-backfill.js";
import { createCastDiscoveryJobRepository } from "./campaign-cast-job-repository.js";

/**
 * What a scan's own jobs have spent, for the scan aliased `s`. A job the scan only reused from new-turn tracking
 * has no `scan_id` and is not counted. Tokens and cost are null when no reply reported any; the cost is in US dollars.
 */
const scanUsageSql = `SELECT count(*) FILTER (WHERE a.dispatched_at IS NOT NULL)::int AS requests_used,
    sum((a.usage->>'totalTokens')::bigint) FILTER (WHERE a.status='completed' AND a.usage->>'totalTokens' ~ '^[0-9]{1,15}$') AS tokens_used,
    sum((a.reported_cost->>'amount')::numeric) FILTER (WHERE a.status='completed' AND a.reported_cost->>'currency'='USD'
      AND a.reported_cost->>'amount' ~ '^[0-9]{1,12}([.][0-9]{1,12})?$') AS reported_cost
  FROM campaign_cast_discovery_jobs j JOIN prepared_text_physical_attempts a
    ON a.logical_kind='cast_discovery' AND a.logical_reservation->>'jobId'=j.id::text AND a.owner_user_id=j.owner_user_id
  WHERE j.scan_id=s.id`;

async function readProgress(client: DatabaseClient, scope: CastScope, id: string) {
  const row = (await client.query(`SELECT s.*,
    (SELECT count(*)::int FROM campaign_cast_scan_sources p WHERE p.scan_id=s.id AND p.status='complete') AS complete_turns,
    (SELECT count(*)::int FROM campaign_cast_scan_sources p WHERE p.scan_id=s.id AND p.status='failed') AS failed_turns,
    (SELECT min(turn_number) FROM campaign_cast_scan_sources p WHERE p.scan_id=s.id AND p.status='failed') AS first_failed_turn,
    ARRAY(SELECT d.id FROM campaign_cast_scan_sources p
      JOIN campaign_cast_discovery_jobs j ON j.campaign_id=p.campaign_id AND j.owner_user_id=p.owner_user_id
        AND j.turn_id::text=p.source->>'turnId' AND j.narration_revision=(p.source->>'narrationRevision')::int
        AND j.source_hash=p.source->>'sourceHash' AND j.status<>'cancelled'
      JOIN campaign_cast_discovery_candidates d ON d.job_id=j.id AND d.campaign_id=j.campaign_id AND d.owner_user_id=j.owner_user_id
      WHERE p.scan_id=s.id AND d.status='pending') AS pending_candidate_ids,
    ARRAY(SELECT jsonb_build_object('turnNumber',p.turn_number,'diagnosticCode',p.diagnostic_code) FROM campaign_cast_scan_sources p
      WHERE p.scan_id=s.id AND p.status='failed' ORDER BY p.turn_number LIMIT 50) AS failed_turn_list,
    usage.requests_used,usage.tokens_used,usage.reported_cost,
    CASE WHEN s.follow AND s.status IN ('queued','running','paused') THEN (SELECT count(*)::int FROM campaign_cast_discovery_jobs j
      WHERE j.campaign_id=s.campaign_id AND j.owner_user_id=s.owner_user_id AND j.scan_id IS NULL AND j.turn_number>s.through_turn
        AND j.status IN ('queued','running','retry_wait')) ELSE 0 END AS waiting_new_turns
    FROM campaign_cast_scans s CROSS JOIN LATERAL (${scanUsageSql}) usage
    WHERE s.id=$1 AND s.campaign_id=$2 AND s.owner_user_id=$3`, [id, scope.campaignId, scope.ownerUserId])).rows[0];
  if (!row) throw new CampaignCastError("cast_not_found");
  // Progress is polled, so the review read runs only when the scan has pending rows. It takes no campaign lock.
  const pending = new Set<string>(row.pending_candidate_ids);
  const pendingReviewCount = pending.size === 0 ? 0
    : (await readCastReviewItems(client, scope, await readCastSnapshotWithClient(client, scope))).filter(item => pending.has(item.id)).length;
  return castBackfillProgressSchema.parse({ id: row.id, fromTurn: row.from_turn, throughTurn: row.through_turn,
    completeTurns: row.complete_turns, failedTurns: row.failed_turns, firstFailedTurn: row.first_failed_turn,
    pendingReviewCount, status: row.status, follow: row.follow, pauseReason: row.pause_reason,
    resumeAt: row.resume_at ? new Date(row.resume_at).toISOString() : null, requestBudget: row.request_budget,
    requestsUsed: row.requests_used, tokensUsed: row.tokens_used === null ? null : Number(row.tokens_used),
    reportedCost: row.reported_cost === null ? null : Number(row.reported_cost),
    waitingNewTurns: row.waiting_new_turns, failedTurnList: row.failed_turn_list });
}

export function createCastBackfillRepository(pool: DatabasePool, enabled = () => false) {
  return {
    async retry(rawScope: CastScope, rawId: string, rawRequest: CastBackfillRetry) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId), request = castBackfillRetrySchema.parse(rawRequest);
      return withTransaction(pool, async client => {
        if (!enabled()) throw new CampaignCastError("cast_discovery_disabled");
        if (!(await client.query("SELECT id FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE", [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_not_found");
        await assertCampaignTracksDiscovery(client, scope);
        const scan = await readProgress(client, scope, id);
        if (scan.status === "cancelled") throw new CampaignCastError("cast_revision_conflict");
        if (await retryScanTurn(pool, enabled, client, scope, id, request.turnNumber, request, `scan:${id}:${sha256(request.idempotencyKey)}`) === "absent") throw new CampaignCastError("cast_invalid_request");
        await requeueScanAfterRetry(client, id);
        return readProgress(client, scope, id);
      });
    },
    /** Retries every failed turn that can be sent again, in turn order. A turn that is too large for a scan stays failed. */
    async retryFailed(rawScope: CastScope, rawId: string, rawRequest: CastBackfillRetryAll) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId), request = castBackfillRetryAllSchema.parse(rawRequest);
      return withTransaction(pool, async client => {
        if (!enabled()) throw new CampaignCastError("cast_discovery_disabled");
        if (!(await client.query("SELECT id FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE", [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_not_found");
        await assertCampaignTracksDiscovery(client, scope);
        const scan = await readProgress(client, scope, id);
        if (scan.status === "cancelled") throw new CampaignCastError("cast_revision_conflict");
        const failed = (await client.query("SELECT turn_number FROM campaign_cast_scan_sources WHERE scan_id=$1 AND status='failed' ORDER BY turn_number", [id])).rows;
        const key = sha256(request.idempotencyKey);
        for (const item of failed) await retryScanTurn(pool, enabled, client, scope, id, item.turn_number, request, `scan:${id}:all:${key}:${item.turn_number}`, true);
        await requeueScanAfterRetry(client, id);
        return readProgress(client, scope, id);
      });
    },
    async latest(rawScope: CastScope) {
      const scope = castScopeSchema.parse(rawScope);
      return withTransaction(pool, async client => {
        if (!(await client.query("SELECT id FROM campaigns WHERE id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_not_found");
        const row = (await client.query("SELECT id FROM campaign_cast_scans WHERE campaign_id=$1 AND owner_user_id=$2 ORDER BY created_at DESC,id DESC LIMIT 1",
          [scope.campaignId, scope.ownerUserId])).rows[0];
        return row ? readProgress(client, scope, row.id) : null;
      });
    },
    async replayStart(rawScope: CastScope, rawRequest: CastBackfillRequest) {
      const scope = castScopeSchema.parse(rawScope), request = castBackfillRequestSchema.parse(rawRequest);
      return withTransaction(pool, async client => {
        if (!(await client.query("SELECT id FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE", [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_not_found");
        const prior = (await client.query("SELECT id,request_hash FROM campaign_cast_scans WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3",
          [scope.campaignId, scope.ownerUserId, request.idempotencyKey])).rows[0];
        if (!prior) return null;
        if (prior.request_hash !== sha256(stableStringify(request))) throw new CampaignCastError("cast_idempotency_conflict");
        return readProgress(client, scope, prior.id);
      });
    },
    async scheduleNext() {
      if (!enabled()) return false;
      return withTransaction(pool, async client => {
        // A scan that waited out a provider outage tries one failed turn. If the provider answers, the rest follow.
        const waited = (await client.query(`SELECT s.id FROM campaigns c JOIN campaign_cast_scans s ON s.campaign_id=c.id AND s.owner_user_id=c.owner_user_id
          WHERE s.status='paused' AND s.pause_reason='provider_wait' AND s.resume_at<=clock_timestamp()
          ORDER BY s.resume_at,s.id FOR UPDATE OF c SKIP LOCKED LIMIT 1`)).rows[0];
        // A scan that spent its request budget while a turn was in flight stops here: that turn can send nothing more.
        // A scan between turns stops below, after its finished turns are recorded.
        const spent = (await client.query(`SELECT s.id,s.campaign_id,s.owner_user_id FROM campaigns c JOIN campaign_cast_scans s ON s.campaign_id=c.id AND s.owner_user_id=c.owner_user_id
          CROSS JOIN LATERAL (${scanUsageSql}) usage
          WHERE s.status IN ('queued','running') AND s.request_budget IS NOT NULL AND usage.requests_used>=s.request_budget
            AND EXISTS (SELECT 1 FROM campaign_cast_discovery_jobs j WHERE j.scan_id=s.id AND j.status IN ('queued','running','retry_wait'))
          ORDER BY s.id FOR UPDATE OF c SKIP LOCKED LIMIT 1`)).rows[0];
        if (spent) {
          await client.query("UPDATE campaign_cast_scans SET status='paused',pause_reason='budget',updated_at=clock_timestamp() WHERE id=$1 AND status IN ('queued','running')", [spent.id]);
          await startWaitingAutomation(client, { campaignId: spent.campaign_id, ownerUserId: spent.owner_user_id }, spent.id);
          return true;
        }
        if (waited) {
          await requeueProviderFailures(client, waited.id, 1);
          await client.query("UPDATE campaign_cast_scans SET status='queued',pause_reason=NULL,resume_at=NULL,updated_at=clock_timestamp() WHERE id=$1 AND status='paused' AND pause_reason='provider_wait'", [waited.id]);
          return true;
        }
        // A campaign with a scan or an unfinished discovery job from a newer build waits whole. Picking it would stop every campaign after it.
        const campaign = (await client.query(`SELECT c.id,c.owner_user_id,c.active_turn_number,c.character_tracking FROM campaigns c
          WHERE EXISTS (SELECT 1 FROM campaign_cast_scans s WHERE s.campaign_id=c.id AND s.status IN ('queued','running')
            AND ${castFactPolicySql("s")}=ANY($1::text[]))
          AND NOT EXISTS (SELECT 1 FROM campaign_cast_discovery_jobs held WHERE held.campaign_id=c.id
            AND held.status IN ('queued','running','retry_wait') AND NOT ${castFactPolicySql("held")}=ANY($1::text[]))
          AND NOT EXISTS (SELECT 1 FROM generation_jobs g WHERE g.campaign_id=c.id AND g.owner_user_id=c.owner_user_id
            AND g.status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable'))
          AND NOT EXISTS (SELECT 1 FROM campaign_cast_discovery_jobs j JOIN campaign_cast_scans s ON s.id=j.scan_id
            WHERE j.campaign_id=c.id AND s.status IN ('queued','running') AND j.status IN ('queued','running','retry_wait'))
          ORDER BY c.id FOR UPDATE OF c SKIP LOCKED LIMIT 1`, [CAST_RUNNABLE_FACT_POLICIES])).rows[0];
        if (!campaign || !enabled()) return false;
        const scope = { campaignId: campaign.id as string, ownerUserId: campaign.owner_user_id as string };
        const scan = (await client.query("SELECT * FROM campaign_cast_scans WHERE campaign_id=$1 AND status IN ('queued','running') FOR UPDATE", [scope.campaignId])).rows[0];
        // Only the turns the scan is about to reach are read: a tick costs the same for a scan of ten turns or ten thousand.
        const items = (await client.query("SELECT * FROM campaign_cast_scan_sources WHERE scan_id=$1 AND status='pending' ORDER BY turn_number LIMIT $2", [scan.id, SCHEDULER_TURNS_PER_TICK])).rows;
        const state = (await client.query("SELECT timeline_revision FROM campaign_cast_state WHERE campaign_id=$1", [scope.campaignId])).rows[0];
        let providerFailures: number = scan.provider_failures;
        // Publication and coverage changes wait for active Story generation to finish.
        if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2
          AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`,
        [scope.campaignId, scope.ownerUserId])).rows.length) return false;
        for (const item of items) {
          const source = castDiscoverySourceSchema.parse(item.source);
          // Rewinds and corrections re-plan the scan when they happen. This catches a story change that did not, before its turn is sent.
          const current = (await client.query(`SELECT effective_narration,correction_revision,turn_number FROM effective_turn_narrations
            WHERE turn_id=$1 AND campaign_id=$2 AND owner_user_id=$3`, [source.turnId, scope.campaignId, scope.ownerUserId])).rows[0];
          if (!current || current.turn_number !== source.turnNumber || source.turnNumber > campaign.active_turn_number
            || current.correction_revision !== source.narrationRevision || sha256(current.effective_narration) !== source.sourceHash
            || (state?.timeline_revision ?? 0) !== source.timelineRevision) {
            await replanCastScansWithClient(client, scope, campaign.active_turn_number);
            return true;
          }
          const existing = (await client.query(`SELECT id,status,scan_id,diagnostic_code,chunk_ordinal<jsonb_array_length(chunks) AS runnable,execution_snapshot->'unavailable' IS NOT NULL AS unavailable FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 AND owner_user_id=$2
            AND turn_id=$3 AND narration_revision=$4 AND timeline_revision=$5 AND source_hash=$6 AND protocol=$7`,
          [scope.campaignId, scope.ownerUserId, source.turnId, source.narrationRevision, source.timelineRevision, source.sourceHash, CAST_DISCOVERY_PROTOCOL])).rows[0];
          if (existing?.status === "complete") {
            await client.query("UPDATE campaign_cast_scan_sources SET status='complete',diagnostic_code=NULL WHERE scan_id=$1 AND turn_number=$2", [scan.id, source.turnNumber]);
            // The provider answered. After an outage, the turns it failed are sent again; a turn earlier in the story runs first.
            const recovered = providerFailures >= PROVIDER_OUTAGE_FAILURES && await requeueProviderFailures(client, scan.id, null) > 0;
            if (providerFailures) await client.query("UPDATE campaign_cast_scans SET provider_failures=0 WHERE id=$1", [scan.id]);
            providerFailures = 0;
            if (recovered) return true;
            continue;
          }
          // A failure left from before this scan is queued once more: starting the scan asked for that turn. A failure of
          // the scan's own attempt is recorded and the scan moves on, as with a turn that has nothing to send.
          const staleFailure = existing?.status === "failed" && existing.scan_id !== scan.id && existing.runnable;
          if (existing?.status === "failed" && !staleFailure) {
            await client.query("UPDATE campaign_cast_scan_sources SET status='failed',diagnostic_code=$3 WHERE scan_id=$1 AND turn_number=$2", [scan.id, source.turnNumber, existing.diagnostic_code]);
            if (!PROVIDER_DIAGNOSTICS.includes(existing.diagnostic_code)) {
              // The provider answered, though the answer could not be used: the failures before it were not an outage.
              if (providerFailures) await client.query("UPDATE campaign_cast_scans SET provider_failures=0 WHERE id=$1", [scan.id]);
              providerFailures = 0;
              continue;
            }
            // Turns that fail one after another because the provider did not answer mean an outage. The scan waits, longer each time.
            providerFailures++;
            const waitSeconds = Math.min(3600, 60 * 2 ** Math.min(10, providerFailures - PROVIDER_OUTAGE_FAILURES));
            if (providerFailures >= PROVIDER_OUTAGE_FAILURES) {
              await client.query(`UPDATE campaign_cast_scans SET status='paused',pause_reason='provider_wait',provider_failures=$2,
                resume_at=clock_timestamp()+($3::integer * interval '1 second'),updated_at=clock_timestamp() WHERE id=$1`, [scan.id, providerFailures, waitSeconds]);
              return true;
            }
            await client.query("UPDATE campaign_cast_scans SET provider_failures=$2 WHERE id=$1", [scan.id, providerFailures]);
            continue;
          }
          if (existing && existing.status !== "cancelled" && !staleFailure) return false;
          // A campaign switched to Off enqueues no new scan work. Pausing keeps progress so a later level can resume it.
          if (!campaignLevelGrantsDiscovery(campaign.character_tracking)) {
            await client.query("UPDATE campaign_cast_scans SET status='paused',pause_reason='tracking_off',updated_at=clock_timestamp() WHERE id=$1", [scan.id]);
            await startWaitingAutomation(client, scope, scan.id);
            return true;
          }
          // No turn starts once the request budget is spent. The scan keeps its progress until the user allows more.
          if (scan.request_budget !== null && (await client.query(`SELECT usage.requests_used FROM campaign_cast_scans s
            CROSS JOIN LATERAL (${scanUsageSql}) usage WHERE s.id=$1`, [scan.id])).rows[0].requests_used >= scan.request_budget) {
            await client.query("UPDATE campaign_cast_scans SET status='paused',pause_reason='budget',updated_at=clock_timestamp() WHERE id=$1", [scan.id]);
            await startWaitingAutomation(client, scope, scan.id);
            return true;
          }
          const jobId = await enqueueCastDiscoveryWithClient(client, { scope, turnId: source.turnId, execution: readCastTrackingExecution(scan), enabled: true });
          // A new user-requested scan may adopt cancelled work under its newly
          // frozen plan. Keep paid checkpoints and all retry/attempt accounting.
          const { execution, storyFallback } = castTrackingColumns(readCastTrackingExecution(scan));
          // As with an explicit retry, a turn admitted without a provider gains no first-appearance permission afterwards.
          if (staleFailure && existing.unavailable) withoutFirstAppearance(execution, storyFallback?.execution);
          // A re-queued failure gets a new retry generation, so its paid-call allowance is fresh and earlier calls stay counted.
          await client.query(`UPDATE campaign_cast_discovery_jobs SET scan_id=$2,
            execution_snapshot=CASE WHEN status IN ('cancelled','failed') AND checkpoint IS NULL THEN $3::jsonb ELSE execution_snapshot END,
            story_fallback=CASE WHEN status IN ('cancelled','failed') AND checkpoint IS NULL THEN $4::jsonb ELSE story_fallback END,
            identity_snapshot=CASE WHEN status='failed' AND checkpoint IS NULL THEN NULL ELSE identity_snapshot END,
            attempt=CASE WHEN status='failed' THEN 0 ELSE attempt END,
            retry_generation=retry_generation+CASE WHEN status='failed' THEN 1 ELSE 0 END,
            diagnostic_code=CASE WHEN status='failed' THEN NULL ELSE diagnostic_code END,
            available_at=CASE WHEN status='failed' THEN clock_timestamp() ELSE available_at END,
            dismissed_at=NULL,
            status=CASE WHEN status IN ('cancelled','failed') THEN 'queued' ELSE status END,
            updated_at=clock_timestamp() WHERE id=$1`, [jobId, scan.id, JSON.stringify(execution), storyFallback ? JSON.stringify(storyFallback) : null]);
          await client.query(`UPDATE campaign_cast_state SET coverage_start_turn=LEAST(coverage_start_turn,$2) WHERE campaign_id=$1`, [scope.campaignId, scan.from_turn]);
          await client.query("UPDATE campaign_cast_scans SET status='running',updated_at=clock_timestamp() WHERE id=$1", [scan.id]);
          return true;
        }
        // Every turn read on this tick already had an outcome. The next tick reads the turns after them.
        if (items.length === SCHEDULER_TURNS_PER_TICK) return true;
        // A following scan takes in the turns written while it ran, and ends only when it has caught up with the story.
        if (scan.follow && campaign.active_turn_number > scan.through_turn) {
          const timelineRevision: number = state?.timeline_revision ?? 0;
          const added = (await client.query(`SELECT turn_id,turn_number,correction_revision,effective_narration FROM effective_turn_narrations
            WHERE campaign_id=$1 AND owner_user_id=$2 AND turn_number>$3 AND turn_number<=$4 ORDER BY turn_number`,
          [scope.campaignId, scope.ownerUserId, scan.through_turn, campaign.active_turn_number])).rows;
          for (const turn of added) {
            const source = buildCastDiscoverySource({ scope, turnId: turn.turn_id, turnNumber: turn.turn_number,
              narrationRevision: turn.correction_revision, timelineRevision, narration: turn.effective_narration });
            const sendable = chunkCastDiscoverySource(source).status === "ready";
            await client.query(`INSERT INTO campaign_cast_scan_sources(scan_id,campaign_id,owner_user_id,turn_number,source,status,diagnostic_code)
              VALUES($1,$2,$3,$4,$5,$6,$7)`, [scan.id, scope.campaignId, scope.ownerUserId, turn.turn_number, JSON.stringify(source),
              sendable ? "pending" : "failed", sendable ? null : "source_requires_manual_scan"]);
          }
          if (added.length) {
            const through = added.at(-1).turn_number;
            await client.query("UPDATE campaign_cast_scans SET through_turn=$2,boundary=$3,updated_at=clock_timestamp() WHERE id=$1",
              [scan.id, through, JSON.stringify({ turnNumber: through, timelineRevision })]);
            return true;
          }
        }
        // Every turn has an outcome. The turns the provider did not answer are sent once more before the scan gives up on them.
        if (await requeueProviderFailures(client, scan.id, null, FINAL_RETRY_LIMIT)) return true;
        // The scan is complete only when none of them failed.
        await client.query(`UPDATE campaign_cast_scans SET status=CASE WHEN EXISTS (SELECT 1 FROM campaign_cast_scan_sources p
          WHERE p.scan_id=$1 AND p.status='failed') THEN 'failed' ELSE 'complete' END,updated_at=clock_timestamp() WHERE id=$1`, [scan.id]);
        await startWaitingAutomation(client, scope, scan.id);
        await startStartingCharacterPortrait(client, scope);
        return true;
      });
    },
    async get(rawScope: CastScope, rawId: string) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId);
      return withTransaction(pool, client => readProgress(client, scope, id));
    },
    async control(rawScope: CastScope, rawId: string, rawAction: "pause" | "resume" | "cancel", rawOptions: CastBackfillResume = {}) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId), action = z.enum(["pause", "resume", "cancel"]).parse(rawAction);
      const options = castBackfillResumeSchema.parse(rawOptions);
      if (action !== "resume" && options.requestBudget !== undefined) throw new CampaignCastError("cast_invalid_request");
      return withTransaction(pool, async client => {
        if (!(await client.query("SELECT id FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE", [scope.campaignId, scope.ownerUserId])).rows.length) {
          throw new CampaignCastError("cast_not_found");
        }
        const current = await readProgress(client, scope, id);
        if (action === "resume" && !enabled()) throw new CampaignCastError("cast_discovery_disabled");
        if (action === "resume") await assertCampaignTracksDiscovery(client, scope);
        if (current.status === "complete" || current.status === "cancelled") {
          if (action !== "cancel") throw new CampaignCastError("cast_revision_conflict");
          return current;
        }
        // A scan stopped by its budget resumes only with a larger one, or with none.
        if (action === "resume" && (options.requestBudget === undefined ? current.pauseReason === "budget"
          : options.requestBudget !== null && options.requestBudget <= (current.requestsUsed ?? 0))) throw new CampaignCastError("cast_invalid_request");
        if (action === "resume" && options.requestBudget !== undefined) await client.query("UPDATE campaign_cast_scans SET request_budget=$2 WHERE id=$1", [id, options.requestBudget]);
        const status = action === "cancel" ? "cancelled" : action === "pause" ? "paused" : "queued";
        // The user says the provider is back: every turn the outage failed is sent again and the wait starts over.
        if (action === "resume" && current.pauseReason === "provider_wait") {
          await requeueProviderFailures(client, id, null);
          await client.query("UPDATE campaign_cast_scans SET provider_failures=0 WHERE id=$1", [id]);
        }
        // Only a paused scan has a pause reason; the table's check holds every other status to none.
        await client.query("UPDATE campaign_cast_scans SET status=$2,pause_reason=$3,resume_at=NULL,updated_at=clock_timestamp() WHERE id=$1", [id, status, action === "pause" ? "user" : null]);
        if (action === "cancel") {
          await cancelScan(client, id);
          // The player does not want these turns read, so nothing starts again by itself.
          await stopAutomaticScan(client, scope);
        }
        if (action !== "resume") await startWaitingAutomation(client, scope, id);
        return readProgress(client, scope, id);
      });
    },
    async start(rawScope: CastScope, rawRequest: CastBackfillRequest, rawExecution: CastTrackingExecution) {
      const scope = castScopeSchema.parse(rawScope), request = castBackfillRequestSchema.parse(rawRequest);
      return withTransaction(pool, async client => {
        if (!enabled()) throw new CampaignCastError("cast_discovery_disabled");
        if (!(await client.query("SELECT id FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE", [scope.campaignId, scope.ownerUserId])).rows.length) {
          throw new CampaignCastError("cast_not_found");
        }
        const requestHash = sha256(stableStringify(request));
        const prior = (await client.query("SELECT id,request_hash FROM campaign_cast_scans WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3",
          [scope.campaignId, scope.ownerUserId, request.idempotencyKey])).rows[0];
        if (prior) {
          if (prior.request_hash !== requestHash) throw new CampaignCastError("cast_idempotency_conflict");
          return readProgress(client, scope, prior.id);
        }
        // Recheck under the campaign lock: the application's check runs before provider preparation, unlocked.
        await assertCampaignTracksDiscovery(client, scope);
        if ((await client.query("SELECT id FROM campaign_cast_scans WHERE campaign_id=$1 AND status IN ('queued','running','paused','failed')", [scope.campaignId])).rows.length) {
          throw new CampaignCastError("cast_revision_conflict");
        }
        const id = await insertCastScanWithClient(client, scope, request, rawExecution, enabled);
        // A scan started by hand takes back an earlier Cancel.
        await client.query("UPDATE campaign_cast_auto_scans SET stopped=false,problem=NULL,updated_at=clock_timestamp() WHERE campaign_id=$1", [scope.campaignId]);
        return readProgress(client, scope, id);
      });
    },
    async preview(rawScope: CastScope, rawRequest: CastBackfillRequest, rawExecution: CastTrackingExecution) {
      const scope = castScopeSchema.parse(rawScope), request = castBackfillRequestSchema.parse(rawRequest);
      const { execution } = castTrackingColumns(rawExecution);
      return withTransaction(pool, async client => (await prepareScan(client, scope, request, execution)).preview);
    }
  };
}

/** The scheduler settles at most this many turns that already have an outcome on one tick. */
const SCHEDULER_TURNS_PER_TICK = 25;
/** The diagnostics that mean the provider did not answer, as opposed to an answer that could not be used. */
const PROVIDER_DIAGNOSTICS: readonly unknown[] = ["provider_timeout", "provider_failed"];
/** This many turns failing one after another for a provider reason make the scan wait. */
const PROVIDER_OUTAGE_FAILURES = 3;
/** A turn is sent again by itself at most this many times in one scan. After that it waits for a retry by the user. */
const AUTOMATIC_RETRY_LIMIT = 5;
/** At the end of a scan a failed turn is sent again only once, because a following scan holds the newer turns back. */
const FINAL_RETRY_LIMIT = 1;

/** Remembers that the player does not want earlier turns read by themselves. */
async function stopAutomaticScan(client: DatabaseClient, scope: CastScope): Promise<void> {
  await client.query(`INSERT INTO campaign_cast_auto_scans(campaign_id,owner_user_id,stopped) VALUES($1,$2,true)
    ON CONFLICT(campaign_id) DO UPDATE SET stopped=true,requested_at=NULL,problem=NULL,updated_at=clock_timestamp()`, [scope.campaignId, scope.ownerUserId]);
}

/**
 * Sends failed turns again without the user, for a provider that did not answer. Each turn gets a new retry generation,
 * so earlier requests stay counted, and uses one of its automatic retries. With `limit`, the turns tried least are taken first.
 * Returns how many turns were queued.
 */
async function requeueProviderFailures(client: DatabaseClient, scanId: string, limit: number | null, retryLimit = AUTOMATIC_RETRY_LIMIT): Promise<number> {
  const turns = (await client.query(`SELECT p.turn_number,j.id AS job_id FROM campaign_cast_scan_sources p JOIN campaign_cast_discovery_jobs j
      ON j.campaign_id=p.campaign_id AND j.owner_user_id=p.owner_user_id AND j.turn_id::text=p.source->>'turnId'
      AND j.narration_revision=(p.source->>'narrationRevision')::int AND j.timeline_revision=(p.source->>'timelineRevision')::int
      AND j.source_hash=p.source->>'sourceHash' AND j.protocol=$4
    WHERE p.scan_id=$1 AND p.status='failed' AND p.diagnostic_code=ANY($2::text[]) AND p.automatic_retries<$3
      AND j.status='failed' AND j.chunk_ordinal<jsonb_array_length(j.chunks) AND j.execution_snapshot->'unavailable' IS NULL
    ORDER BY p.automatic_retries,p.turn_number LIMIT $5`, [scanId, PROVIDER_DIAGNOSTICS, retryLimit, CAST_DISCOVERY_PROTOCOL, limit])).rows;
  for (const turn of turns) {
    await client.query(`UPDATE campaign_cast_discovery_jobs SET scan_id=$2,status='queued',attempt=0,retry_generation=retry_generation+1,
      identity_snapshot=CASE WHEN checkpoint IS NULL THEN NULL ELSE identity_snapshot END,diagnostic_code=NULL,dismissed_at=NULL,
      lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,available_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`, [turn.job_id, scanId]);
    await client.query("UPDATE campaign_cast_scan_sources SET status='pending',diagnostic_code=NULL,automatic_retries=automatic_retries+1 WHERE scan_id=$1 AND turn_number=$2", [scanId, turn.turn_number]);
  }
  return turns.length;
}

/**
 * Authorizes one more retry generation for a failed scan turn and takes its job into the scan. Returns "absent" when
 * the turn has no job to retry. With `skipUnsendable`, a turn that cannot be sent again is left failed, not refused.
 */
async function retryScanTurn(pool: DatabasePool, enabled: () => boolean, client: DatabaseClient, scope: CastScope, id: string, turnNumber: number,
  fence: Pick<CastBackfillRetry, "expectedCastRevision" | "expectedBoundary">, idempotencyKey: string, skipUnsendable = false): Promise<"retried" | "absent" | "skipped"> {
  const item = (await client.query("SELECT source FROM campaign_cast_scan_sources WHERE scan_id=$1 AND turn_number=$2", [id, turnNumber])).rows[0];
  if (!item) throw new CampaignCastError("cast_not_found");
  const source = castDiscoverySourceSchema.parse(item.source);
  const job = (await client.query(`SELECT id,status,retry_generation,execution_snapshot,chunk_ordinal<jsonb_array_length(chunks) AS runnable FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 AND owner_user_id=$2
    AND turn_id=$3 AND narration_revision=$4 AND timeline_revision=$5 AND source_hash=$6 AND protocol=$7`,
  [scope.campaignId, scope.ownerUserId, source.turnId, source.narrationRevision, source.timelineRevision, source.sourceHash, CAST_DISCOVERY_PROTOCOL])).rows[0];
  if (!job) return "absent";
  const replayed = Boolean((await client.query("SELECT 1 FROM campaign_cast_discovery_retries WHERE job_id=$1 AND idempotency_key=$2", [job.id, idempotencyKey])).rows.length);
  // Retrying every failed turn passes over one that has nothing to send, or whose job is no longer failed.
  if (skipUnsendable && !replayed && (job.status !== "failed" || !job.runnable)) {
    if (job.status !== "failed") await client.query("UPDATE campaign_cast_scan_sources SET status=$3,diagnostic_code=NULL WHERE scan_id=$1 AND turn_number=$2",
      [id, turnNumber, job.status === "complete" ? "complete" : "pending"]);
    return "skipped";
  }
  const scan = job.execution_snapshot.unavailable
    ? (await client.query("SELECT execution_snapshot,story_fallback FROM campaign_cast_scans WHERE id=$1", [id])).rows[0] : undefined;
  if (isHeldCastDiscoverySnapshot((scan ?? job).execution_snapshot)) throw new CampaignCastError("cast_discovery_unavailable");
  const replacement = scan && readCastTrackingExecution(scan);
  const retry = await createCastDiscoveryJobRepository(pool, enabled, enabled).retryFailed(scope, job.id, {
    expectedCastRevision: fence.expectedCastRevision, expectedBoundary: fence.expectedBoundary, idempotencyKey
  }, replacement, client);
  // Only a newly authorized retry becomes scan work. Receipt replay must not
  // reassign a completed job or work subsequently authorized elsewhere.
  if (job.status === "failed" && retry.retryGeneration > job.retry_generation) {
    await client.query("UPDATE campaign_cast_discovery_jobs SET scan_id=$2 WHERE id=$1", [job.id, id]);
  }
  const retried = (await client.query("SELECT status,diagnostic_code FROM campaign_cast_discovery_jobs WHERE id=$1", [job.id])).rows[0];
  await client.query("UPDATE campaign_cast_scan_sources SET status=$3,diagnostic_code=$4 WHERE scan_id=$1 AND turn_number=$2",
    [id, turnNumber, retried.status === "complete" ? "complete" : retried.status === "failed" ? "failed" : "pending", retried.status === "failed" ? retried.diagnostic_code : null]);
  return "retried";
}

/** A scan with a turn to send again runs again. A paused scan stays paused, and one with only failed turns left stays failed. */
async function requeueScanAfterRetry(client: DatabaseClient, id: string) {
  await client.query(`UPDATE campaign_cast_scans SET status=CASE WHEN status IN ('paused','complete') THEN status
    WHEN EXISTS (SELECT 1 FROM campaign_cast_scan_sources p WHERE p.scan_id=$1 AND p.status='pending') THEN 'queued'
    WHEN EXISTS (SELECT 1 FROM campaign_cast_scan_sources p WHERE p.scan_id=$1 AND p.status='failed') THEN 'failed' ELSE 'queued' END,
    updated_at=clock_timestamp() WHERE id=$1`, [id]);
}

async function cancelScan(client: DatabaseClient, id: string) {
  // A publication can finish between scheduler ticks; preserve that receipt-backed progress.
  await client.query(`UPDATE campaign_cast_scan_sources p SET status='complete' WHERE scan_id=$1 AND status='pending'
    AND EXISTS (SELECT 1 FROM campaign_cast_discovery_jobs j WHERE j.campaign_id=p.campaign_id AND j.owner_user_id=p.owner_user_id
      AND j.turn_id::text=p.source->>'turnId' AND j.narration_revision=(p.source->>'narrationRevision')::int
      AND j.source_hash=p.source->>'sourceHash' AND j.status='complete')`, [id]);
  await client.query("UPDATE campaign_cast_scans SET status='cancelled',pause_reason=NULL,resume_at=NULL,updated_at=clock_timestamp() WHERE id=$1", [id]);
  await client.query("UPDATE campaign_cast_scan_sources SET status='cancelled' WHERE scan_id=$1 AND status='pending'", [id]);
  await client.query(`UPDATE campaign_cast_discovery_jobs SET status='cancelled',lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
    updated_at=clock_timestamp() WHERE scan_id=$1 AND status NOT IN ('complete','cancelled')`, [id]);
}

/**
 * Fits the campaign's unfinished scans to the story as it is now, after a rewind, a replaced turn or a correction.
 * Turns beyond `throughTurn` leave the scan, a turn whose narration changed is scanned again, and every other turn
 * keeps its outcome. A scan whose whole range is gone is cancelled. The caller holds the campaign lock and has
 * already reconciled the discovery jobs (`reconcileCastDiscoveryBoundary`).
 */
export async function replanCastScansWithClient(client: DatabaseClient, scope: CastScope, throughTurn: number): Promise<void> {
  const scans = (await client.query(`SELECT id,from_turn FROM campaign_cast_scans WHERE campaign_id=$1 AND owner_user_id=$2
    AND status IN ('queued','running','paused','failed') FOR UPDATE`, [scope.campaignId, scope.ownerUserId])).rows;
  if (!scans.length) return;
  const timelineRevision: number = (await client.query("SELECT timeline_revision FROM campaign_cast_state WHERE campaign_id=$1 AND owner_user_id=$2",
    [scope.campaignId, scope.ownerUserId])).rows[0]?.timeline_revision ?? 0;
  for (const scan of scans) {
    if (scan.from_turn > throughTurn) { await cancelScan(client, scan.id); continue; }
    await client.query("DELETE FROM campaign_cast_scan_sources WHERE scan_id=$1 AND turn_number>$2", [scan.id, throughTurn]);
    const items = (await client.query(`SELECT p.turn_number,p.source,n.turn_id,n.correction_revision,n.effective_narration
      FROM campaign_cast_scan_sources p LEFT JOIN effective_turn_narrations n
        ON n.campaign_id=p.campaign_id AND n.owner_user_id=p.owner_user_id AND n.turn_number=p.turn_number
      WHERE p.scan_id=$1 ORDER BY p.turn_number`, [scan.id])).rows;
    // The turns that did not change only move to the new timeline.
    await client.query("UPDATE campaign_cast_scan_sources SET source=jsonb_set(source,'{timelineRevision}',to_jsonb($2::integer)) WHERE scan_id=$1", [scan.id, timelineRevision]);
    for (const item of items) {
      if (item.turn_id === item.source.turnId && item.correction_revision === item.source.narrationRevision
        && typeof item.effective_narration === "string" && sha256(item.effective_narration) === item.source.sourceHash) continue;
      if (typeof item.effective_narration !== "string") { await client.query("DELETE FROM campaign_cast_scan_sources WHERE scan_id=$1 AND turn_number=$2", [scan.id, item.turn_number]); continue; }
      const source = buildCastDiscoverySource({ scope, turnId: item.turn_id, turnNumber: item.turn_number,
        narrationRevision: item.correction_revision, timelineRevision, narration: item.effective_narration });
      const sendable = chunkCastDiscoverySource(source).status === "ready";
      await client.query(`UPDATE campaign_cast_scan_sources SET source=$3,status=$4,diagnostic_code=$5,automatic_retries=0 WHERE scan_id=$1 AND turn_number=$2`,
        [scan.id, item.turn_number, JSON.stringify(source), sendable ? "pending" : "failed", sendable ? null : "source_requires_manual_scan"]);
      // The job that replaced the scan's own job for this turn stays the scan's work.
      await client.query(`UPDATE campaign_cast_discovery_jobs j SET scan_id=$1 WHERE j.campaign_id=$2 AND j.owner_user_id=$3 AND j.turn_id=$4
        AND j.narration_revision=$5 AND j.timeline_revision=$6 AND j.source_hash=$7 AND j.protocol=$8 AND j.scan_id IS NULL AND j.status<>'cancelled'
        AND EXISTS (SELECT 1 FROM campaign_cast_discovery_jobs prior WHERE prior.campaign_id=j.campaign_id AND prior.turn_number=j.turn_number AND prior.scan_id=$1)`,
      [scan.id, scope.campaignId, scope.ownerUserId, source.turnId, source.narrationRevision, source.timelineRevision, source.sourceHash, CAST_DISCOVERY_PROTOCOL]);
    }
    // A scan that failed runs again when it has a turn to send, or when the turns that failed are gone. A paused scan stays paused.
    await client.query(`UPDATE campaign_cast_scans s SET through_turn=LEAST(through_turn,$2),boundary=$3,
      status=CASE WHEN status='failed' AND (EXISTS (SELECT 1 FROM campaign_cast_scan_sources p WHERE p.scan_id=s.id AND p.status='pending')
        OR NOT EXISTS (SELECT 1 FROM campaign_cast_scan_sources p WHERE p.scan_id=s.id AND p.status='failed')) THEN 'queued' ELSE status END,
      updated_at=clock_timestamp() WHERE id=$1`, [scan.id, throughTurn, JSON.stringify({ turnNumber: throughTurn, timelineRevision })]);
  }
}

/** Caller holds the campaign lock; already applied evidence is handled by the cast lifecycle. */
export async function cancelCastScansWithClient(client: DatabaseClient, scope: CastScope) {
  const scans = (await client.query(`SELECT id FROM campaign_cast_scans WHERE campaign_id=$1 AND owner_user_id=$2
    AND status IN ('queued','running','paused','failed') FOR UPDATE`, [scope.campaignId, scope.ownerUserId])).rows;
  for (const scan of scans) await cancelScan(client, scan.id);
}

/** Creates a scan. The caller holds the campaign lock and has made sure that the campaign has no other unfinished scan. */
export async function insertCastScanWithClient(client: DatabaseClient, scope: CastScope, request: CastBackfillRequest, rawExecution: CastTrackingExecution, enabled: () => boolean): Promise<string> {
  const { execution, storyFallback } = castTrackingColumns(rawExecution);
  const prepared = await prepareScan(client, scope, request, execution);
  if (!enabled()) throw new CampaignCastError("cast_discovery_disabled");
  // A scan that ends at the current turn follows the story unless the request says otherwise. One that ends earlier cannot.
  const reachesBoundary = request.throughTurn === prepared.preview.boundary.turnNumber;
  if (request.follow && !reachesBoundary) throw new CampaignCastError("cast_invalid_request");
  const follow = request.follow ?? reachesBoundary;
  const scan = (await client.query(`INSERT INTO campaign_cast_scans(campaign_id,owner_user_id,from_turn,through_turn,boundary,
    execution_snapshot,idempotency_key,request_hash,status,request_budget,follow,story_fallback) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
  [scope.campaignId, scope.ownerUserId, request.fromTurn, request.throughTurn, JSON.stringify(prepared.preview.boundary),
    JSON.stringify(execution), request.idempotencyKey, sha256(stableStringify(request)),
    prepared.preview.completedTurns === prepared.preview.turnCount ? "complete" : "queued", request.requestBudget ?? null, follow,
    storyFallback ? JSON.stringify(storyFallback) : null])).rows[0];
  for (const item of prepared.sources) {
    await client.query(`INSERT INTO campaign_cast_scan_sources(scan_id,campaign_id,owner_user_id,turn_number,source,status,diagnostic_code)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [scan.id, scope.campaignId, scope.ownerUserId, item.source.turnNumber, JSON.stringify(item.source), item.status,
      item.status === "failed" ? "source_requires_manual_scan" : null]);
  }
  return scan.id as string;
}

async function prepareScan(client: DatabaseClient, scope: CastScope, request: CastBackfillRequest, execution: CastDiscoveryExecution) {
  // The campaign lock gives the preview a consistent source/boundary snapshot without enrolling it.
  const campaign = (await client.query(`SELECT c.active_turn_number,COALESCE(s.timeline_revision,0) AS timeline_revision
    FROM campaigns c LEFT JOIN campaign_cast_state s ON s.campaign_id=c.id AND s.owner_user_id=c.owner_user_id
    WHERE c.id=$1 AND c.owner_user_id=$2 FOR UPDATE OF c`, [scope.campaignId, scope.ownerUserId])).rows[0];
  if (!campaign) throw new CampaignCastError("cast_not_found");
  const boundary = { turnNumber: campaign.active_turn_number as number, timelineRevision: campaign.timeline_revision as number };
  const rows = (await client.query(`SELECT turn_id,turn_number,correction_revision,effective_narration
    FROM effective_turn_narrations WHERE campaign_id=$1 AND owner_user_id=$2 AND turn_number BETWEEN $3 AND $4
    ORDER BY turn_number`, [scope.campaignId, scope.ownerUserId, request.fromTurn, request.throughTurn])).rows;
  const coverage = await readCastDiscoveryStatus(client, scope, true);
  const { turnCount } = validateCastBackfillRange({ request, boundary, coverageStartTurn: coverage.coverageStartTurn,
    trackedThroughTurn: coverage.trackedThroughTurn, acceptedTurnNumbers: rows.map(row => row.turn_number as number) });
  let estimatedChunkRequests = 0, completedChunkReceipts = 0, completedTurns = 0;
  const manualScanTurns: number[] = [];
  const sources: { source: CastDiscoverySource; status: "pending" | "complete" | "failed" }[] = [];
  for (const row of rows) {
    const source = buildCastDiscoverySource({ scope, turnId: row.turn_id, turnNumber: row.turn_number,
      narrationRevision: row.correction_revision, timelineRevision: boundary.timelineRevision, narration: row.effective_narration });
    const chunks = chunkCastDiscoverySource(source);
    if (chunks.status !== "ready") { manualScanTurns.push(source.turnNumber); sources.push({ source, status: "failed" }); continue; }
    const prior = (await client.query(`SELECT j.status,j.chunk_ordinal,j.checkpoint,jsonb_array_length(j.chunks) AS chunk_count,
      (SELECT count(*)::integer FROM campaign_cast_discovery_receipts r WHERE r.job_id=j.id AND r.campaign_id=j.campaign_id
        AND r.owner_user_id=j.owner_user_id) AS receipt_count
      FROM campaign_cast_discovery_jobs j WHERE j.campaign_id=$1 AND j.owner_user_id=$2 AND j.turn_id=$3
        AND j.narration_revision=$4 AND j.timeline_revision=$5 AND j.source_hash=$6 AND j.protocol=$7 AND j.status<>'cancelled'`,
    [scope.campaignId, scope.ownerUserId, source.turnId, source.narrationRevision, source.timelineRevision, source.sourceHash, CAST_DISCOVERY_PROTOCOL])).rows[0];
    const receipts = prior?.receipt_count ?? 0;
    completedChunkReceipts += receipts;
    // An existing job may have divided a part after a cut-off reply, so its stored count wins.
    const chunkCount: number = prior?.chunk_count ?? chunks.chunks.length;
    const complete = prior?.status === "complete" && receipts === chunkCount;
    if (complete) completedTurns++;
    sources.push({ source, status: complete ? "complete" : "pending" });
    estimatedChunkRequests += Math.max(0, chunkCount - receipts - (prior?.checkpoint ? 1 : 0));
  }
  // Deliberately project only public provider selection, never the frozen admission/configuration.
  return { sources, preview: castBackfillPreviewSchema.parse({ fromTurn: request.fromTurn, throughTurn: request.throughTurn, boundary, turnCount,
    estimatedChunkRequests, completedChunkReceipts, completedTurns, manualScanTurns,
    ...(execution.admission ? { factPolicy: execution.admission.factPolicy ?? "strict" } : {}),
    providerProfileId: execution.providerProfileId, selection: execution.plan.selection, requestTimeoutMs: execution.plan.requestTimeoutMs }) };
}
