import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CAST_DISCOVERY_PROTOCOL, castDiscoveryFrozenIdentitySchema, isCastDiscoveryTimeout, castDiscoveryIdentitySnapshotSchema, castDiscoveryOutputSchemaFor, CAST_RUNNABLE_FACT_POLICIES, castFactPolicyOutputSchemaVersion, castDiscoverySourceSchema, type CastFactCounts, type CastFactPolicy, type CastDiscoverySource } from "../../contracts/src/campaign-cast-discovery.js";
import { castScopeSchema, type CastScope } from "../../contracts/src/campaign-cast.js";
import { resolveCharacterTracking, type CharacterTrackingSetting } from "../../contracts/src/campaign-character-settings.js";
import { deriveTextExecutionPlan, readTextExecutionPlan, readTextExecutionRouteBasis } from "../../contracts/src/text-execution-plan.js";
import { assertDirectResponseContractRouteBasisAuthority, bindFrozenResponseContractInvocationV2, readFrozenResponseContractsV2 } from "../../contracts/src/generation-response-contract.js";
import { originalProviderSchemaVersion } from "../../contracts/src/provider-output-schema.js";
import { castDiscoveryTrustedPrompt } from "../../contracts/src/prompt-library.js";
import { buildCastDiscoverySource, chunkCastDiscoverySource, splitCastDiscoveryChunk } from "../../domain/src/campaign-cast-discovery.js";
import { sha256, stableStringify } from "../../domain/src/text.js";
import { logger } from "../../logger/src/index.js";
import { withTransaction, type DatabaseClient, type DatabasePool } from "./pool.js";
import { applyValidatedCastDiscovery, captureCastDiscoveryIdentities } from "./campaign-cast-discovery-publication.js";
import { initializeCastWithClient } from "./campaign-cast-repository.js";
import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import { castDiscoveryDismissResultSchema, retryCastDiscoverySchema, castDiscoveryRetryResultSchema, type RetryCastDiscovery } from "../../contracts/src/campaign-cast-discovery.js";

import type { CastDiscoveryClaim, CastDiscoveryExecution, CastStoryFallback, CastTrackingExecution } from "../../application/src/campaign-cast/discovery.js";
import { responseContractProviderTypeSchema } from "../../contracts/src/text-response-format.js";
export type { CastDiscoveryClaim, CastDiscoveryExecution, CastStoryFallback, CastTrackingExecution } from "../../application/src/campaign-cast/discovery.js";
type AppliedDiscovery = { characterIds: string[]; observationIds: string[]; validationSummary?: { accepted: number; unresolved: number; rejected: { localKey: string; code: string }[]; facts?: CastFactCounts } };
const diagnostics = z.enum(["provider_timeout", "provider_failed", "invalid_output", "output_limit", "runaway_output", "source_requires_manual_scan", "publication_failed", "dispatch_deferred"]);

/**
 * Whether a campaign's stored Character tracking level grants discovery. The caller's `enabled()` gate already
 * refused with `cast_discovery_disabled` when the installation withholds discovery, so only the level decides here.
 */
export function campaignLevelGrantsDiscovery(setting: CharacterTrackingSetting | null): boolean {
  return resolveCharacterTracking({ castEditingEnabled: true, castDiscoveryEnabled: true, castAutoMatchEnabled: false, castContextEnabled: false }, setting).discovery;
}

/** Refuses new discovery work for a campaign whose Character tracking level withholds discovery. */
export async function assertCampaignTracksDiscovery(client: DatabaseClient, scope: CastScope): Promise<void> {
  const campaign = (await client.query<{ character_tracking: CharacterTrackingSetting | null }>(
    "SELECT character_tracking FROM campaigns WHERE id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId])).rows[0];
  if (!campaign) throw new CampaignCastError("cast_not_found");
  if (!campaignLevelGrantsDiscovery(campaign.character_tracking)) throw new CampaignCastError("campaign_tracking_off");
}

/** The frozen fact policy of a discovery job or scan as SQL text. Read without parsing the rest, which a newer build may have written. */
export const castFactPolicySql = (alias: string) => `COALESCE(${alias}.execution_snapshot->'admission'->>'factPolicy','strict')`;

/** Work frozen under a fact policy this build does not run is held: never parsed, never changed, never failed. */
export function isHeldCastDiscoverySnapshot(snapshot: unknown, factPolicies: readonly CastFactPolicy[] = CAST_RUNNABLE_FACT_POLICIES): boolean {
  const policy = (snapshot as { admission?: { factPolicy?: unknown } } | null)?.admission?.factPolicy ?? "strict";
  return !(factPolicies as readonly unknown[]).includes(policy);
}

export function readCastDiscoveryExecution(value: unknown): CastDiscoveryExecution {
  const parsed = z.object({ providerProfileId: z.uuid(), plan: z.unknown(), admission: z.object({
    routeBasis: z.unknown(), frozenResponseContracts: z.unknown(), providerType: responseContractProviderTypeSchema,
    configuration: z.record(z.string(), z.unknown()),
    identityPolicy: z.unknown().optional(), factPolicy: z.unknown().optional(), promptIdentifier: z.unknown().optional(), castPresetsEnabled: z.boolean().optional() }).strict().optional() }).strict().parse(value);
  const providerProfileId = parsed.providerProfileId;
  const plan = readTextExecutionPlan(parsed.plan);
  if (!plan || plan.protocolVersion !== CAST_DISCOVERY_PROTOCOL || !isCastDiscoveryTimeout(plan.requestTimeoutMs)) throw new Error("Invalid cast discovery execution snapshot.");
  if (!parsed.admission) return { providerProfileId, plan };
  const identity = castDiscoveryFrozenIdentitySchema.parse({ identityPolicy: parsed.admission.identityPolicy, factPolicy: parsed.admission.factPolicy, promptIdentifier: parsed.admission.promptIdentifier });
  const trustedPrompt = castDiscoveryTrustedPrompt(identity.promptIdentifier, identity.factPolicy);
  const routeBasis = readTextExecutionRouteBasis(parsed.admission.routeBasis);
  const frozenResponseContracts = readFrozenResponseContractsV2(parsed.admission.frozenResponseContracts);
  if (routeBasis.credentialReference !== providerProfileId || frozenResponseContracts.queuedPolicy.providerProfileId !== providerProfileId) {
    throw new Error("Invalid cast discovery provider binding.");
  }
  if (plan.selection.kind === "model") {
    assertDirectResponseContractRouteBasisAuthority(frozenResponseContracts.queuedPolicy, routeBasis);
    if (deriveTextExecutionPlan(routeBasis, trustedPrompt).planHash !== plan.planHash) throw new Error("Invalid cast discovery plan binding.");
  }
  const contract = bindFrozenResponseContractInvocationV2({ frozen: frozenResponseContracts, routeBasis, plan,
    invocationKey: "cast_discovery:nonstream", operation: "cast_discovery", trustedOperationPrompt: trustedPrompt });
  if (originalProviderSchemaVersion(contract.schemaVersion) !== castFactPolicyOutputSchemaVersion[identity.factPolicy ?? "strict"]) {
    throw new Error("Invalid cast discovery response schema for the frozen fact policy.");
  }
  return { providerProfileId, plan, admission: { ...parsed.admission, ...identity, factPolicy: identity.factPolicy, routeBasis, frozenResponseContracts } };
}

const readExecution = readCastDiscoveryExecution;

const storyFallbackSource = z.enum(["campaign_auxiliary", "default_auxiliary"]);
/** The two columns that a job or a scan is queued with. The fallback has its own one, because an older build refuses a snapshot with a key it does not know. */
export function castTrackingColumns({ storyFallback, ...execution }: CastTrackingExecution): { execution: CastDiscoveryExecution; storyFallback: CastStoryFallback | null } {
  return { execution: readExecution(execution), storyFallback: storyFallback ? { source: storyFallbackSource.parse(storyFallback.source), execution: readExecution(storyFallback.execution) } : null };
}
/** The way back: what a scan passes on to its jobs. */
export function readCastTrackingExecution(row: { execution_snapshot: unknown; story_fallback: unknown }): CastTrackingExecution {
  const storyFallback = readStoryFallback(row.story_fallback);
  return { ...readExecution(row.execution_snapshot), ...(storyFallback ? { storyFallback } : {}) };
}
/** Null also for one that this build cannot run. The job then goes on without it, and tracking of the other campaigns does not stop. */
function readStoryFallback(value: unknown, factPolicies?: readonly CastFactPolicy[]): CastStoryFallback | null {
  if (value === null || value === undefined) return null;
  try {
    const fallback = z.object({ source: storyFallbackSource, execution: z.unknown() }).strict().parse(value);
    return isHeldCastDiscoverySnapshot(fallback.execution, factPolicies) ? null : { source: fallback.source, execution: readExecution(fallback.execution) };
  } catch { return null; }
}

/** Caller owns the accepted-turn transaction. No provider or nested transaction occurs here. */
export async function enqueueCastDiscoveryWithClient(client: DatabaseClient, input: {
  scope: CastScope; turnId: string; execution?: CastTrackingExecution; admissionUnavailable?: boolean; enabled: boolean;
}): Promise<string | null> {
  if (!input.enabled) return null;
  if (!input.execution && input.admissionUnavailable !== true) throw new Error("Discovery admission is required.");
  if (input.execution && input.admissionUnavailable) throw new Error("Conflicting discovery admission.");
  return enqueueFrozenDiscovery(client, { scope: input.scope, turnId: input.turnId, admissionUnavailable: input.admissionUnavailable === true,
    ...(input.execution ? castTrackingColumns(input.execution) : { execution: { unavailable: true }, storyFallback: null }) });
}

async function enqueueFrozenDiscovery(client: DatabaseClient, input: { scope: CastScope; turnId: string; admissionUnavailable: boolean; execution: unknown; storyFallback: unknown }) {
  const scope = castScopeSchema.parse(input.scope), execution = input.execution;
  const campaign = (await client.query("SELECT active_turn_number FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE", [scope.campaignId, scope.ownerUserId])).rows[0];
  if (!campaign) throw new Error("Campaign not found.");
  const turn = (await client.query(`SELECT turn_number,correction_revision,effective_narration FROM effective_turn_narrations
    WHERE turn_id=$1 AND campaign_id=$2 AND owner_user_id=$3`, [input.turnId, scope.campaignId, scope.ownerUserId])).rows[0];
  if (!turn || turn.turn_number > campaign.active_turn_number) throw new Error("Accepted source not found.");
  await client.query("INSERT INTO campaign_cast_state(owner_user_id,campaign_id) VALUES($1,$2) ON CONFLICT(campaign_id) DO NOTHING", [scope.ownerUserId, scope.campaignId]);
  await client.query("UPDATE campaign_cast_state SET coverage_start_turn=COALESCE(coverage_start_turn,$3) WHERE campaign_id=$1 AND owner_user_id=$2",
    [scope.campaignId, scope.ownerUserId, turn.turn_number]);
  const state = (await client.query("SELECT timeline_revision FROM campaign_cast_state WHERE campaign_id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId])).rows[0];
  const source = buildCastDiscoverySource({ scope, turnId: input.turnId, turnNumber: turn.turn_number,
    narrationRevision: turn.correction_revision, timelineRevision: state.timeline_revision, narration: turn.effective_narration });
  const chunks = chunkCastDiscoverySource(source);
  const result = await client.query(`INSERT INTO campaign_cast_discovery_jobs(owner_user_id,campaign_id,turn_id,turn_number,narration_revision,timeline_revision,
    source_hash,protocol,source,chunks,execution_snapshot,status,diagnostic_code,story_fallback) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    ON CONFLICT(campaign_id,turn_id,narration_revision,timeline_revision,protocol) DO NOTHING RETURNING id`,
  [scope.ownerUserId, scope.campaignId, source.turnId, source.turnNumber, source.narrationRevision, source.timelineRevision,
    source.sourceHash, CAST_DISCOVERY_PROTOCOL, JSON.stringify(source), JSON.stringify(chunks.chunks), JSON.stringify(execution),
    input.admissionUnavailable || chunks.status !== "ready" ? "failed" : "queued",
    input.admissionUnavailable ? "admission_unavailable" : chunks.status === "ready" ? null : chunks.status,
    input.storyFallback ? JSON.stringify(input.storyFallback) : null]);
  if (result.rows[0]) return result.rows[0].id;
  const prior = (await client.query(`SELECT id,source_hash FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 AND turn_id=$2
    AND narration_revision=$3 AND timeline_revision=$4 AND protocol=$5`, [scope.campaignId, source.turnId, source.narrationRevision, source.timelineRevision, CAST_DISCOVERY_PROTOCOL])).rows[0];
  if (!prior || prior.source_hash !== source.sourceHash) throw new Error("Discovery source changed without a timeline revision.");
  return prior.id;
}

/** Reconcile only already-enrolled sources while the caller holds the campaign lock. */
export async function reconcileCastDiscoveryBoundary(client: DatabaseClient, scope: CastScope, throughTurn: number): Promise<void> {
  const state = (await client.query("SELECT timeline_revision FROM campaign_cast_state WHERE campaign_id=$1 AND owner_user_id=$2",
    [scope.campaignId, scope.ownerUserId])).rows[0];
  const jobs = (await client.query(`SELECT j.*,n.correction_revision,n.effective_narration
    FROM campaign_cast_discovery_jobs j LEFT JOIN effective_turn_narrations n
      ON n.turn_id=j.turn_id AND n.campaign_id=j.campaign_id AND n.owner_user_id=j.owner_user_id
    WHERE j.campaign_id=$1 AND j.owner_user_id=$2 AND j.status<>'cancelled' ORDER BY j.turn_number FOR UPDATE OF j`,
  [scope.campaignId, scope.ownerUserId])).rows;
  for (const job of jobs) {
    const retained = job.turn_number <= throughTurn && typeof job.effective_narration === "string";
    const unchanged = retained && job.narration_revision === job.correction_revision && job.source_hash === sha256(job.effective_narration);
    if (!unchanged) {
      await client.query(`UPDATE campaign_cast_discovery_jobs SET status='cancelled',lease_token=NULL,lease_owner=NULL,
        lease_expires_at=NULL,updated_at=clock_timestamp() WHERE id=$1`, [job.id]);
      await client.query("UPDATE campaign_cast_discovery_candidates SET status='cancelled' WHERE job_id=$1 AND status='pending'", [job.id]);
      // A changed source keeps its frozen admission. A held one is copied as it is, because this build may not be able to read it.
      if (retained) await enqueueFrozenDiscovery(client, { scope, turnId: job.turn_id, admissionUnavailable: job.execution_snapshot.unavailable === true,
        execution: job.execution_snapshot.unavailable === true ? { unavailable: true }
          : isHeldCastDiscoverySnapshot(job.execution_snapshot) ? job.execution_snapshot : readExecution(job.execution_snapshot),
        storyFallback: job.story_fallback });
      continue;
    }
    // Revoke in-flight work without resetting spent attempts or replaying published chunks.
    // Parsed output remains reusable: publication still reconciles its captured identities.
    const revision = state.timeline_revision;
    await client.query(`UPDATE campaign_cast_discovery_jobs SET timeline_revision=$2,source=$3,chunks=$4,
      status=CASE WHEN status='running' THEN 'queued' ELSE status END,
      lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=clock_timestamp() WHERE id=$1`,
    [job.id, revision, JSON.stringify({ ...job.source, timelineRevision: revision }),
      JSON.stringify(job.chunks.map((chunk: CastDiscoverySource) => ({ ...chunk, timelineRevision: revision })))]);
    await client.query(`UPDATE campaign_cast_discovery_candidates SET source=jsonb_set(source,'{timelineRevision}',to_jsonb($2::integer))
      WHERE job_id=$1 AND status='pending'`, [job.id, revision]);
  }
  // Inbox dispositions follow the retained boundary; authoritative overrides are
  // independently replayed from cast events. Detached review rows have no job.
  const candidates = (await client.query(`SELECT p.*,n.turn_number,n.correction_revision,n.effective_narration
    FROM campaign_cast_discovery_candidates p LEFT JOIN effective_turn_narrations n
      ON n.turn_id=(p.source->>'turnId')::uuid AND n.campaign_id=p.campaign_id AND n.owner_user_id=p.owner_user_id
    WHERE p.campaign_id=$1 AND p.owner_user_id=$2 AND p.status<>'cancelled' FOR UPDATE OF p`, [scope.campaignId, scope.ownerUserId])).rows;
  for (const row of candidates) {
    if (!row.effective_narration || row.turn_number > throughTurn || row.correction_revision !== row.source.narrationRevision
      || sha256(row.effective_narration) !== row.source.sourceHash) {
      await client.query("UPDATE campaign_cast_discovery_candidates SET status='cancelled' WHERE id=$1", [row.id]); continue;
    }
    const resolution = row.resolution_receipt?.result?.boundary?.turnNumber > throughTurn ? null : row.resolution_receipt;
    const decisions = resolution ? row.detail_decisions.filter((item: { result: { boundary: { turnNumber: number } } }) => item.result.boundary.turnNumber <= throughTurn) : [];
    const pending = !resolution || (resolution.result.pendingObservations?.length ?? 0) > decisions.length;
    await client.query("UPDATE campaign_cast_discovery_candidates SET source=$2,resolution_receipt=$3,detail_decisions=$4,status=$5 WHERE id=$1", [row.id,
      JSON.stringify({ ...row.source, timelineRevision: state.timeline_revision }), resolution ? JSON.stringify(resolution) : null,
      JSON.stringify(decisions), pending ? "pending" : "resolved"]);
  }
}

function claimFromRow(value: unknown): CastDiscoveryClaim {
  const ordinal = z.number().int().nonnegative();
  const row = z.object({ id: z.uuid(), campaign_id: z.uuid(), owner_user_id: z.uuid(), turn_id: z.uuid(), turn_number: ordinal,
    narration_revision: ordinal, timeline_revision: ordinal, source_hash: z.string(), source: castDiscoverySourceSchema,
    chunks: z.array(castDiscoverySourceSchema).min(1).max(32), chunk_ordinal: ordinal, attempt: ordinal.max(2), retry_generation: ordinal,
    lease_token: z.uuid(), checkpoint: z.unknown(), execution_snapshot: z.unknown(), identity_snapshot: castDiscoveryIdentitySnapshotSchema }).parse(value);
  const chunks = row.chunks, execution = readExecution(row.execution_snapshot);
  const bound = (source: CastDiscoverySource) => source.turnId === row.turn_id && source.turnNumber === row.turn_number
    && source.scope.ownerUserId === row.owner_user_id && source.scope.campaignId === row.campaign_id
    && source.narrationRevision === row.narration_revision && source.timelineRevision === row.timeline_revision && source.sourceHash === row.source_hash;
  if (!bound(row.source) || !chunks.every(bound)
    || sha256(row.source.paragraphs.map((paragraph) => paragraph.text).join("")) !== row.source_hash
    || sha256(chunks.flatMap((chunk) => chunk.paragraphs).map((paragraph) => paragraph.text).join("")) !== row.source_hash) {
    throw new Error("Invalid discovery source binding.");
  }
  if (!chunks[row.chunk_ordinal]) throw new Error("Invalid discovery chunk checkpoint.");
  return { id: z.uuid().parse(row.id), scope: castScopeSchema.parse({ ownerUserId: row.owner_user_id, campaignId: row.campaign_id }),
    source: chunks[row.chunk_ordinal]!, chunkOrdinal: row.chunk_ordinal, chunkCount: chunks.length, execution,
    attempt: row.attempt, retryGeneration: row.retry_generation, leaseToken: z.uuid().parse(row.lease_token), output: row.checkpoint === null ? null : castDiscoveryOutputSchemaFor(execution.admission?.factPolicy).parse(row.checkpoint), identities: row.identity_snapshot };
}

async function lockLiveClaim(client: DatabaseClient, claim: CastDiscoveryClaim) {
  const campaign = (await client.query("SELECT active_turn_number FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE", [claim.scope.campaignId, claim.scope.ownerUserId])).rows[0];
  if (!campaign) return null;
  const row = (await client.query(`SELECT * FROM campaign_cast_discovery_jobs WHERE id=$1 AND campaign_id=$2 AND owner_user_id=$3
    AND status='running' AND lease_token=$4 AND lease_expires_at>clock_timestamp() FOR UPDATE`,
  [claim.id, claim.scope.campaignId, claim.scope.ownerUserId, claim.leaseToken])).rows[0];
  return row ? { row, campaign } : null;
}

/** A turn that was accepted without a provider gains no first-appearance permission afterwards, whichever model reads it. */
export function withoutFirstAppearance(...executions: (CastDiscoveryExecution | undefined)[]): void {
  for (const execution of executions) if (execution?.admission) execution.admission.castPresetsEnabled = false;
}

/** This many turns of a scan in a row that the Auxiliary model could not read move the rest of the scan to the story model. */
const SCAN_FALLBACK_TURNS = 3;

/**
 * Hands a job over to its story model, in the transaction that claims it. The Auxiliary model is not asked again after that,
 * also not by a worker that starts after this one stopped.
 */
async function fallBackToStory(client: DatabaseClient, job: { id: string; campaign_id: string; turn_number: number; scan_id: string | null; diagnostic_code: string | null; execution_snapshot: { providerProfileId: string } }, fallback: CastStoryFallback) {
  const providerProfileId = job.execution_snapshot.providerProfileId, storyProviderProfileId = fallback.execution.providerProfileId;
  await client.query("UPDATE campaign_cast_discovery_jobs SET execution_snapshot=$2,story_fallback=NULL WHERE id=$1", [job.id, JSON.stringify(fallback.execution)]);
  logger.warn({ event: "auxiliary_model_fallback", task: "cast_discovery", jobId: job.id, campaignId: job.campaign_id, source: fallback.source,
    reason: job.diagnostic_code === "source_requires_manual_scan" ? "too_large" : ["invalid_output", "output_limit", "runaway_output"].includes(job.diagnostic_code ?? "") ? "invalid_output" : "provider_failed",
    providerProfileId, storyProviderProfileId });
  if (!job.scan_id) return;
  // One odd answer does not move a long scan. A model that fails turn after turn does, so that the rest of the scan does not pay for it.
  const moved = await client.query(`UPDATE campaign_cast_scans s SET execution_snapshot=s.story_fallback->'execution',story_fallback=NULL,updated_at=clock_timestamp()
    WHERE s.id=$1 AND s.story_fallback->'execution'->>'providerProfileId'=$2 AND (SELECT count(*) FILTER (WHERE latest.model=$2) FROM (
      SELECT j.execution_snapshot->>'providerProfileId' AS model FROM campaign_cast_discovery_jobs j
      WHERE j.scan_id=s.id AND (j.id=$3 OR j.status IN ('complete','failed') AND j.turn_number<$5) ORDER BY j.turn_number DESC LIMIT $4) latest)=$4`,
  [job.scan_id, storyProviderProfileId, job.id, SCAN_FALLBACK_TURNS, job.turn_number]);
  if (moved.rowCount) logger.warn({ event: "auxiliary_model_scan_fallback", scanId: job.scan_id, campaignId: job.campaign_id, providerProfileId, storyProviderProfileId });
}

/** While one of these is active nothing is published. claim() and publish() have to agree on it, or a finished answer goes back and forth between them. */
const ACTIVE_GENERATION = "('queued','replacement_queued','assessing','generating','validating','committing','recoverable')";

export function createCastDiscoveryJobRepository(pool: DatabasePool, enabled: () => boolean, scansEnabled = () => false, presetsEnabled = () => false,
  factPolicies: readonly CastFactPolicy[] = CAST_RUNNABLE_FACT_POLICIES) {
  return {
    /** Explicit user retry. Any replacement admission must be prepared before this transaction. */
    async retryFailed(rawScope: CastScope, rawId: string, rawRequest: RetryCastDiscovery, replacement?: CastTrackingExecution, transactionClient?: DatabaseClient) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId), request = retryCastDiscoverySchema.parse(rawRequest);
      const retry = async (client: DatabaseClient) => {
        const cast = await initializeCastWithClient(client, scope);
        if (!enabled()) throw new CampaignCastError("cast_discovery_disabled");
        await assertCampaignTracksDiscovery(client, scope);
        const job = (await client.query("SELECT * FROM campaign_cast_discovery_jobs WHERE id=$1 AND campaign_id=$2 AND owner_user_id=$3 FOR UPDATE",
          [id, scope.campaignId, scope.ownerUserId])).rows[0];
        if (!job) throw new CampaignCastError("cast_not_found");
        if (job.scan_id && !transactionClient) throw new CampaignCastError("cast_revision_conflict");
        if (job.scan_id && !scansEnabled()) throw new CampaignCastError("cast_discovery_disabled");
        const turn = (await client.query("SELECT turn_number,correction_revision,effective_narration FROM effective_turn_narrations WHERE turn_id=$1 AND campaign_id=$2 AND owner_user_id=$3",
          [job.turn_id, scope.campaignId, scope.ownerUserId])).rows[0];
        if (!turn || job.status === "cancelled" || job.timeline_revision !== cast.boundary.timelineRevision
          || job.turn_number > cast.boundary.turnNumber || turn.turn_number !== job.turn_number || turn.correction_revision !== job.narration_revision
          || sha256(turn.effective_narration) !== job.source_hash) throw new CampaignCastError("cast_revision_conflict");
        const requestHash = sha256(stableStringify({ id, request }));
        const receipt = (await client.query("SELECT request_hash,retry_generation FROM campaign_cast_discovery_retries WHERE job_id=$1 AND idempotency_key=$2 AND campaign_id=$3 AND owner_user_id=$4",
          [id, request.idempotencyKey, scope.campaignId, scope.ownerUserId])).rows[0];
        if (receipt) {
          if (receipt.request_hash !== requestHash) throw new CampaignCastError("cast_idempotency_conflict");
          return castDiscoveryRetryResultSchema.parse({ jobId: id, retryGeneration: receipt.retry_generation });
        }
        if (job.status !== "failed" || cast.revision !== request.expectedCastRevision
          || stableStringify(cast.boundary) !== stableStringify(request.expectedBoundary)) throw new CampaignCastError("cast_revision_conflict");
        if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2
          AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`,
        [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
        if (!job.chunks.length || job.chunk_ordinal >= job.chunks.length) throw new CampaignCastError("cast_invalid_request");
        if (job.execution_snapshot.unavailable && !replacement) throw new CampaignCastError("cast_discovery_admission_required");
        if (isHeldCastDiscoverySnapshot(replacement ?? job.execution_snapshot, factPolicies)) throw new CampaignCastError("cast_discovery_unavailable");
        // Without a replacement the job keeps its models: after a fallback that is the story model.
        const { execution, storyFallback } = replacement ? castTrackingColumns(replacement) : { execution: readExecution(job.execution_snapshot), storyFallback: job.story_fallback };
        if (job.execution_snapshot.unavailable) withoutFirstAppearance(execution, storyFallback?.execution);
        const generation = job.retry_generation + 1;
        await client.query(`UPDATE campaign_cast_discovery_jobs SET status='queued',attempt=0,retry_generation=$2,
          execution_snapshot=$3,story_fallback=$4,identity_snapshot=CASE WHEN checkpoint IS NULL THEN NULL ELSE identity_snapshot END,
          lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,diagnostic_code=NULL,dismissed_at=NULL,available_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`,
        [id, generation, JSON.stringify(execution), storyFallback ? JSON.stringify(storyFallback) : null]);
        await client.query(`INSERT INTO campaign_cast_discovery_retries(job_id,campaign_id,owner_user_id,idempotency_key,request_hash,retry_generation)
          VALUES($1,$2,$3,$4,$5,$6)`, [id, scope.campaignId, scope.ownerUserId, request.idempotencyKey, requestHash, generation]);
        return castDiscoveryRetryResultSchema.parse({ jobId: id, retryGeneration: generation });
      };
      // Scan progress and discovery retry share one atomic transaction when composed.
      return transactionClient ? retry(transactionClient) : withTransaction(pool, retry);
    },
    /** Clear failed turns from the tracking report. Turns of an unfinished history scan stay: the scan owns them. */
    async dismissFailed(rawScope: CastScope) {
      const scope = castScopeSchema.parse(rawScope);
      return withTransaction(pool, async (client) => {
        await initializeCastWithClient(client, scope);
        if (!enabled()) throw new CampaignCastError("cast_discovery_disabled");
        const result = await client.query(`UPDATE campaign_cast_discovery_jobs j SET dismissed_at=clock_timestamp(),updated_at=clock_timestamp()
          WHERE j.campaign_id=$1 AND j.owner_user_id=$2 AND j.status='failed' AND j.dismissed_at IS NULL
            AND (j.scan_id IS NULL OR EXISTS (SELECT 1 FROM campaign_cast_scans s WHERE s.id=j.scan_id AND s.status IN ('complete','cancelled')))`,
        [scope.campaignId, scope.ownerUserId]);
        return castDiscoveryDismissResultSchema.parse({ dismissed: result.rowCount ?? 0 });
      });
    },
    async claim(workerId: string): Promise<CastDiscoveryClaim | null> {
      if (!enabled()) return null;
      const worker = z.string().trim().min(1).max(200).parse(workerId);
      return withTransaction(pool, async (client) => {
        // Lock campaign before job, matching accepted-turn and manual editing order.
        // A scan can reuse an automatic job without taking ownership of its retry
        // budget or cancelling it when the user cancels the scan.
        // Automatic jobs run in turn order, but a job that has failed for good is a
        // reported gap awaiting explicit retry: it must not stop later turns.
        // Inside a campaign a scan's current turn runs first. Across campaigns the job that has waited longest runs first,
        // so a long scan takes its turn with every other campaign and cannot hold back their new turns.
        // Work frozen by a newer build is never picked: it keeps its place and its attempts, later automatic
        // jobs of its campaign wait behind it, and every other campaign runs.
        const candidate = (await client.query(`SELECT c.id, pick.job_id FROM campaigns c
          LEFT JOIN LATERAL (
            SELECT s.id, head.source FROM campaign_cast_scans s
            LEFT JOIN LATERAL (SELECT p.source FROM campaign_cast_scan_sources p
              WHERE p.scan_id=s.id AND p.status='pending' ORDER BY p.turn_number LIMIT 1) head ON true
            WHERE $1::boolean AND s.campaign_id=c.id AND s.owner_user_id=c.owner_user_id
              AND s.status IN ('queued','running')
          ) scan ON true
          CROSS JOIN LATERAL (
            SELECT j.id AS job_id, j.available_at FROM campaign_cast_discovery_jobs j
            CROSS JOIN LATERAL (SELECT COALESCE(scan.id=j.scan_id OR (
              j.scan_id IS NULL AND scan.source->>'turnId'=j.turn_id::text
              AND (scan.source->>'timelineRevision')::int=j.timeline_revision
              AND (scan.source->>'narrationRevision')::int=j.narration_revision
              AND scan.source->>'sourceHash'=j.source_hash AND j.protocol=$2), false) AS priority) requested
            WHERE j.campaign_id=c.id AND j.owner_user_id=c.owner_user_id
              AND ${castFactPolicySql("j")}=ANY($3::text[])
              AND ((j.status IN ('queued','retry_wait') AND j.available_at<=clock_timestamp())
                OR (j.status='running' AND j.lease_expires_at<=clock_timestamp()))
              AND (requested.priority OR (j.scan_id IS NULL AND NOT EXISTS (
                SELECT 1 FROM campaign_cast_discovery_jobs earlier WHERE earlier.campaign_id=c.id
                  AND earlier.scan_id IS NULL AND earlier.status NOT IN ('complete','cancelled','failed')
                  AND (earlier.turn_number,earlier.created_at,earlier.id)<(j.turn_number,j.created_at,j.id))))
              -- A scan that follows the story takes the turns written while it runs, in order. Their own jobs wait for it,
              -- also while it is paused, so those turns are read after the ones before them.
              AND (requested.priority OR j.scan_id IS NOT NULL OR NOT EXISTS (
                SELECT 1 FROM campaign_cast_scans following WHERE $1::boolean AND following.campaign_id=c.id AND following.owner_user_id=c.owner_user_id
                  AND following.follow AND following.status IN ('queued','running','paused')
                  AND j.turn_number>COALESCE((SELECT min(p.turn_number) FROM campaign_cast_scan_sources p
                    WHERE p.scan_id=following.id AND p.status='pending'), following.through_turn)))
            ORDER BY requested.priority DESC,j.turn_number,j.created_at,j.id LIMIT 1
          ) pick
          WHERE NOT EXISTS (SELECT 1 FROM campaign_cast_discovery_jobs live WHERE live.campaign_id=c.id
            AND live.status='running' AND live.lease_expires_at>clock_timestamp())
          -- A finished answer that publish() put off keeps the place of its job: nothing of the campaign starts before it,
          -- so the next turn is read with what it found. It is not taken either while the generation is active, which can wait
          -- for the player for days: each try would only change the job's state and the workspace revision.
          AND NOT EXISTS (SELECT 1 FROM campaign_cast_discovery_jobs answered WHERE answered.campaign_id=c.id
            AND answered.status IN ('queued','running','retry_wait') AND answered.checkpoint IS NOT NULL
            AND (answered.available_at>clock_timestamp() OR EXISTS (SELECT 1 FROM generation_jobs g
              WHERE g.campaign_id=c.id AND g.owner_user_id=c.owner_user_id AND g.status IN ${ACTIVE_GENERATION})))
          ORDER BY pick.available_at,c.id FOR UPDATE OF c SKIP LOCKED LIMIT 1`, [scansEnabled(), CAST_DISCOVERY_PROTOCOL, factPolicies])).rows[0];
        if (!candidate || !enabled()) return null;
        // Recheck eligibility under the campaign lock: another worker may have
        // finished the selected job just before we obtained the lock.
        const job = (await client.query(`SELECT * FROM campaign_cast_discovery_jobs j WHERE campaign_id=$1 AND id=$2
          AND ${castFactPolicySql("j")}=ANY($3::text[])
          AND ((status IN ('queued','retry_wait') AND available_at<=clock_timestamp())
            OR (status='running' AND lease_expires_at<=clock_timestamp()))
          AND (scan_id IS NULL OR EXISTS (SELECT 1 FROM campaign_cast_scans s WHERE s.id=j.scan_id AND s.status IN ('queued','running')))
          AND NOT EXISTS (SELECT 1 FROM campaign_cast_discovery_jobs live WHERE live.campaign_id=$1 AND live.status='running'
            AND live.lease_expires_at>clock_timestamp()) FOR UPDATE`, [candidate.id, candidate.job_id, factPolicies])).rows[0];
        if (!job) return null;
        // Release the unique running slot if an expired lease belonged to another job.
        await client.query(`UPDATE campaign_cast_discovery_jobs SET status='queued',lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL
          WHERE campaign_id=$1 AND id<>$2 AND status='running' AND lease_expires_at<=clock_timestamp()`, [candidate.id, job.id]);
        if (job.attempt >= 2 && job.checkpoint === null) {
          await client.query("UPDATE campaign_cast_discovery_jobs SET status='failed',diagnostic_code='provider_failed',lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL WHERE id=$1", [job.id]);
          return null;
        }
        // The default Auxiliary model had its one try at this part, whatever became of it. Its story model reads the rest of the turn.
        const fallback = job.attempt > 0 && job.checkpoint === null ? readStoryFallback(job.story_fallback, factPolicies) : null;
        if (fallback) await fallBackToStory(client, job, fallback);
        const token = randomUUID();
        const leaseMs = (fallback?.execution ?? readExecution(job.execution_snapshot)).plan.requestTimeoutMs! + 60000;
        const identities = job.identity_snapshot ?? await captureCastDiscoveryIdentities(client, { ownerUserId: job.owner_user_id, campaignId: job.campaign_id }, undefined,
          (fallback?.execution ?? readExecution(job.execution_snapshot)).admission?.factPolicy === "outfit_v3" ? { turnId: job.turn_id, turnNumber: job.turn_number, chunkOrdinal: job.chunk_ordinal } : undefined);
        const result = await client.query(`UPDATE campaign_cast_discovery_jobs SET status='running',lease_token=$2,lease_owner=$3,
          lease_expires_at=clock_timestamp()+($5::integer * interval '1 millisecond'),attempt=attempt+CASE WHEN checkpoint IS NULL THEN 1 ELSE 0 END,
          identity_snapshot=$4,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [job.id, token, worker, JSON.stringify(identities), leaseMs]);
        return claimFromRow(result.rows[0]);
      });
    },
    async checkpoint(claim: CastDiscoveryClaim, value: unknown): Promise<boolean> {
      const output = castDiscoveryOutputSchemaFor(claim.execution.admission?.factPolicy).parse(value);
      return withTransaction(pool, async (client) => {
        const live = await lockLiveClaim(client, claim);
        if (!live) return false;
        if (live.row.checkpoint !== null && stableStringify(live.row.checkpoint) !== stableStringify(output)) throw new Error("Discovery checkpoint is immutable.");
        await client.query("UPDATE campaign_cast_discovery_jobs SET checkpoint=$2,updated_at=clock_timestamp() WHERE id=$1", [claim.id, JSON.stringify(output)]);
        return true;
      });
    },
    async fail(claim: CastDiscoveryClaim, diagnostic: z.infer<typeof diagnostics>): Promise<boolean> {
      const code = diagnostics.parse(diagnostic);
      return withTransaction(pool, async (client) => {
        const live = await lockLiveClaim(client, claim);
        if (!live) return false;
        if (code === "dispatch_deferred") {
          // A pause can win after claim but before reserve/dispatch. Refund only
          // an unused claim; physical calls from this lease remain accounted.
          const calls = (await client.query(`SELECT count(*)::int AS total,
            count(*) FILTER (WHERE logical_reservation->>'leaseToken'=$5)::int AS current_lease
            FROM prepared_text_physical_attempts WHERE owner_user_id=$1 AND logical_kind='cast_discovery'
              AND logical_reservation->>'jobId'=$2 AND logical_reservation->>'chunkOrdinal'=$3
              AND COALESCE(logical_reservation->>'retryGeneration','0')=$4 AND dispatched_at IS NOT NULL`,
          [claim.scope.ownerUserId, claim.id, String(claim.chunkOrdinal), String(claim.retryGeneration ?? 0), claim.leaseToken])).rows[0];
          const exhausted = calls.total >= 2;
          await client.query(`UPDATE campaign_cast_discovery_jobs SET status=$2,attempt=GREATEST(0,attempt-$3),
            lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,diagnostic_code=$4,
            available_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`,
          [claim.id, exhausted ? "failed" : "queued", !exhausted && calls.current_lease === 0 ? 1 : 0, exhausted ? "provider_failed" : null]);
          return true;
        }
        if (code === "output_limit") {
          // The same request would be cut off again, so the part is divided instead. The attempt stays spent:
          // the first half keeps one dispatch at this ordinal. At attempt 2, claim() would report provider_failed.
          // A story model that is to take over gets the halves, or the whole part when it cannot be divided.
          const chunks = live.row.chunks as CastDiscoverySource[], ordinal = live.row.chunk_ordinal as number;
          const halves = live.row.attempt < 2 && chunks.length < 32 ? splitCastDiscoveryChunk(chunks[ordinal]!,
            new Set(chunks.flatMap((chunk) => chunk.paragraphs.map((paragraph) => paragraph.id)))) : null;
          if (halves) {
            const divided = chunks.toSpliced(ordinal, 1, ...halves);
            await client.query(`UPDATE campaign_cast_discovery_jobs SET chunks=$2,status='queued',diagnostic_code=CASE WHEN story_fallback IS NULL THEN NULL ELSE 'output_limit' END,
              lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,available_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`,
            [claim.id, JSON.stringify(divided)]);
            logger.info({ event: "cast_discovery_chunk_split", jobId: claim.id, campaignId: claim.scope.campaignId,
              turnNumber: live.row.turn_number, chunkOrdinal: ordinal, chunkCount: divided.length });
          } else {
            await client.query(`UPDATE campaign_cast_discovery_jobs SET status=$3,diagnostic_code=$2,
              lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=clock_timestamp() WHERE id=$1`,
            [claim.id, code, live.row.attempt < 2 && readStoryFallback(live.row.story_fallback, factPolicies) ? "queued" : "failed"]);
          }
          return true;
        }
        // A runaway answer comes here as well: its text is not too long, and the same request often succeeds the next time.
        await client.query(`UPDATE campaign_cast_discovery_jobs SET status=$2,diagnostic_code=$3,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
          available_at=clock_timestamp()+interval '5 seconds',updated_at=clock_timestamp() WHERE id=$1`,
        [claim.id, live.row.attempt < 2 ? "retry_wait" : "failed", code]);
        return true;
      });
    },
    async publish(claim: CastDiscoveryClaim, apply: (client: DatabaseClient, current: CastDiscoveryClaim) => Promise<AppliedDiscovery> = (client, current) => applyValidatedCastDiscovery(client, current, presetsEnabled())) {
      if (!enabled()) return "disabled" as const;
      let facts: CastFactCounts | undefined;
      const outcome = await withTransaction(pool, async (client) => {
        const live = await lockLiveClaim(client, claim);
        if (!live) return "lost_lease" as const;
        if (!enabled() || live.row.scan_id && !scansEnabled()) return "disabled" as const;
        const current = claimFromRow(live.row);
        const state = (await client.query("SELECT timeline_revision FROM campaign_cast_state WHERE campaign_id=$1 AND owner_user_id=$2", [current.scope.campaignId, current.scope.ownerUserId])).rows[0];
        const turn = (await client.query("SELECT turn_number,correction_revision,effective_narration FROM effective_turn_narrations WHERE turn_id=$1 AND campaign_id=$2 AND owner_user_id=$3", [current.source.turnId, current.scope.campaignId, current.scope.ownerUserId])).rows[0];
        if (!turn || turn.turn_number > live.campaign.active_turn_number || turn.turn_number !== current.source.turnNumber
          || turn.correction_revision !== current.source.narrationRevision || sha256(turn.effective_narration) !== current.source.sourceHash
          || state?.timeline_revision !== current.source.timelineRevision) {
          await client.query("UPDATE campaign_cast_discovery_jobs SET status='cancelled',lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=clock_timestamp() WHERE id=$1", [current.id]);
          return "stale_source" as const;
        }
        if (current.output === null) throw new Error("Discovery output must be checkpointed before publication.");
        const generation = (await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2
          AND status IN ${ACTIVE_GENERATION} LIMIT 1`,
        [current.scope.campaignId, current.scope.ownerUserId])).rows[0];
        if (generation) {
          // The job goes back with its answer, and without a spent attempt, instead of holding the campaign until the lease ends.
          await client.query(`UPDATE campaign_cast_discovery_jobs SET status='queued',lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
            available_at=clock_timestamp()+interval '5 seconds',updated_at=clock_timestamp() WHERE id=$1`, [current.id]);
          return "generation_active" as const;
        }
        const receipt = await apply(client, current);
        z.array(z.uuid()).parse(receipt.characterIds); z.array(z.uuid()).parse(receipt.observationIds);
        facts = receipt.validationSummary?.facts;
        await client.query(`INSERT INTO campaign_cast_discovery_receipts(job_id,campaign_id,owner_user_id,chunk_ordinal,output_hash,character_ids,observation_ids,validation_summary)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [current.id, current.scope.campaignId, current.scope.ownerUserId, current.chunkOrdinal,
          sha256(stableStringify(current.output)), receipt.characterIds, receipt.observationIds, JSON.stringify(receipt.validationSummary ?? {})]);
        const complete = current.chunkOrdinal + 1 === current.chunkCount;
        await client.query(`UPDATE campaign_cast_discovery_jobs SET status=$2,chunk_ordinal=chunk_ordinal+1,attempt=0,checkpoint=NULL,identity_snapshot=NULL,
          lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,diagnostic_code=NULL,available_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`,
        [current.id, complete ? "complete" : "queued"]);
        // A history scan may have stopped on this forward job before the player
        // retried it from character tracking. Both paths share the published result.
        if (complete && !live.row.scan_id && current.retryGeneration) {
          const recovered = await client.query(`UPDATE campaign_cast_scan_sources p SET status='complete'
            FROM campaign_cast_scans s WHERE s.id=p.scan_id AND s.status IN ('failed','paused','queued','running')
              AND p.campaign_id=$1 AND p.owner_user_id=$2 AND p.turn_number=$3 AND p.status='failed'
              AND p.source->>'turnId'=$4 AND (p.source->>'narrationRevision')::int=$5
              AND (p.source->>'timelineRevision')::int=$6 AND p.source->>'sourceHash'=$7
            RETURNING p.scan_id`, [current.scope.campaignId, current.scope.ownerUserId, current.source.turnNumber,
            current.source.turnId, current.source.narrationRevision, current.source.timelineRevision, current.source.sourceHash]);
          if (recovered.rows.length) {
            await client.query(`UPDATE campaign_cast_scans SET status='queued',updated_at=clock_timestamp()
              WHERE id=$1 AND status='failed' AND NOT EXISTS (
                SELECT 1 FROM campaign_cast_scan_sources WHERE scan_id=$1 AND status='failed')`, [recovered.rows[0].scan_id]);
          }
        }
        return complete ? "complete" as const : "next_chunk" as const;
      });
      if (facts && Object.keys(facts).length) logger.info({ event: "cast_discovery_facts", jobId: claim.id, campaignId: claim.scope.campaignId,
        turnNumber: claim.source.turnNumber, chunkOrdinal: claim.chunkOrdinal, facts });
      return outcome;
    }
  };
}
