import { captureSegmentActivity } from "../../../packages/database/src/illustration-activity.js";
import type { DatabaseClient, DatabasePool } from "../../../packages/database/src/pool.js";
import { initialOwnerId, withTransaction } from "../../../packages/database/src/pool.js";
import { passageWaitsForGenerationSql } from "../../../packages/database/src/unaccepted-illustrations.js";
import { logger } from "../../../packages/logger/src/index.js";
import { illustrationScenePrompt, illustrationSceneWithoutLooks, illustrationTemplateWording } from "../../../packages/domain/src/index.js";
import { readIllustrationCast } from "../../../packages/contracts/src/illustration-cast.js";
import { containsMechanicsLanguage } from "../../../packages/story-engine/src/index.js";
import { enqueueIllustration } from "./illustration-image-job-adapter.js";
import { enqueueSegmentProviderImage } from "./illustration-segment-job-adapter.js";
import type { IllustrationProviderCollaborators } from "./provider-application-composition.js";

const MATCH_ALGORITHM_VERSION = "library-match-v2";
const THRESHOLDS = { strict: 0.68, balanced: 0.52, broad: 0.38 } as const;
const STOP_WORDS = new Set(["a", "an", "and", "as", "at", "by", "for", "from", "in", "into", "is", "of", "on", "or", "the", "to", "with"]);

type ResolutionRow = {
  id: string;
  owner_user_id: string;
  campaign_id: string;
  turn_id: string | null;
  segment_id: string | null;
  source_policy: "library_only" | "library_then_generate";
  matching_scope: "campaign" | "world" | "owner_library" | "shared";
  confidence_profile: keyof typeof THRESHOLDS;
  repetition_window: number;
  query_context_snapshot: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
};

type MatchCandidateRow = {
  asset_id: string;
  title: string;
  caption: string;
  tags: string[];
  fiction_prompt: string;
  entities: unknown;
  characters: unknown;
  locations: unknown;
  campaign_id: string | null;
  world_id: string | null;
  recent_uses: number;
};

export type MatchScore = {
  score: number;
  components: Record<string, number | boolean>;
  rejectionReasons: string[];
};

function tokens(value: string): Set<string> {
  return new Set(value.toLocaleLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'-]*/gu)?.filter((token) => token.length > 1 && !STOP_WORDS.has(token)) || []);
}

function stringValues(value: unknown): Set<string> {
  const output = new Set<string>();
  const visit = (item: unknown) => {
    if (typeof item === "string" && item.trim()) output.add(item.trim().toLocaleLowerCase());
    else if (Array.isArray(item)) item.forEach(visit);
    else if (item && typeof item === "object") Object.values(item).forEach(visit);
  };
  visit(value);
  return output;
}

function overlapRatio(left: Set<string>, right: Set<string>): number {
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const value of left) if (right.has(value)) intersection += 1;
  return intersection / Math.max(left.size, right.size);
}

function queryCoverage(query: Set<string>, candidate: Set<string>): number {
  if (!query.size || !candidate.size) return 0;
  let intersection = 0;
  for (const value of query) if (candidate.has(value)) intersection += 1;
  return intersection / query.size;
}

function sceneTokens(value: string, ignored: ReadonlySet<string>): Set<string> {
  return new Set([...tokens(value)].filter((token) => !ignored.has(token)));
}

/** Text coverage at which campaign and world provenance earn their full bonus. */
const FULL_CONTEXT_SUPPORT_OVERLAP = 0.35;

export function scoreLibraryCandidate(
  query: { imagePrompt: string; entities: unknown; campaignId: string; worldId: string },
  candidate: MatchCandidateRow,
  templateWording = illustrationTemplateWording()
): MatchScore {
  const ignored = tokens(templateWording);
  const queryTokens = sceneTokens(illustrationScenePrompt(query.imagePrompt), ignored);
  const candidateTokens = sceneTokens([
    candidate.title, candidate.caption, illustrationScenePrompt(candidate.fiction_prompt), ...(candidate.tags || [])
  ].join(" "), ignored);
  const textOverlap = queryCoverage(queryTokens, candidateTokens);
  const queryEntities = stringValues(query.entities);
  const candidateEntities = stringValues([candidate.entities, candidate.characters, candidate.locations]);
  const entityOverlap = overlapRatio(queryEntities, candidateEntities);
  const sameCampaign = candidate.campaign_id === query.campaignId;
  const sameWorld = candidate.world_id === query.worldId;
  // Provenance only strengthens a candidate that already resembles the scene.
  const contextSupport = Math.min(1, Math.max(textOverlap / FULL_CONTEXT_SUPPORT_OVERLAP, entityOverlap));
  const repetitionPenalty = candidate.recent_uses > 0 ? Math.min(0.28, 0.12 + (candidate.recent_uses - 1) * 0.04) : 0;
  const entityMismatchPenalty = queryEntities.size > 0 && candidateEntities.size > 0 && entityOverlap === 0 ? 0.16 : 0;
  const raw = textOverlap * 0.55 + entityOverlap * 0.25
    + ((sameCampaign ? 0.18 : 0) + (sameWorld ? 0.12 : 0)) * contextSupport
    - repetitionPenalty - entityMismatchPenalty;
  const score = Math.max(0, Math.min(1, Number(raw.toFixed(6))));
  return {
    score,
    components: { textOverlap, entityOverlap, sameCampaign, sameWorld, contextSupport, repetitionPenalty, entityMismatchPenalty },
    rejectionReasons: entityMismatchPenalty ? ["canonical_entity_mismatch"] : []
  };
}

async function claimResolutionJob(pool: DatabasePool, workerId: string, leaseSeconds: number): Promise<ResolutionRow | null> {
  return withTransaction(pool, async (client) => {
    const result = await client.query<ResolutionRow>(
      `SELECT id, owner_user_id, campaign_id, turn_id, segment_id, source_policy, matching_scope, confidence_profile,
              repetition_window, query_context_snapshot, attempts, max_attempts
         FROM illustration_resolution_jobs
        WHERE ((status IN ('queued', 'recoverable') AND next_attempt_at <= now())
           OR (status = 'matching' AND lease_expires_at < now()))
          AND NOT ${passageWaitsForGenerationSql("illustration_resolution_jobs")}
        ORDER BY created_at ASC
        FOR UPDATE SKIP LOCKED LIMIT 1`
    );
    const row = result.rows[0];
    if (!row) return null;
    await client.query(
      `UPDATE illustration_resolution_jobs
          SET status = 'matching', attempts = attempts + 1, lease_owner = $2,
              lease_expires_at = now() + ($3::text || ' seconds')::interval, updated_at = now(),
              reason_code = NULL
        WHERE id = $1`,
      [row.id, workerId, leaseSeconds]
    );
    return { ...row, attempts: row.attempts + 1 };
  });
}

async function resolutionContext(client: DatabaseClient, job: ResolutionRow) {
  const result = await client.query<{
    image_prompt: string;
    illustration_cast: unknown;
    world_id: string;
    world_version_id: string;
    entities: string[];
    anchor_turn_number: number | null;
    illustration_set_id: string | null;
  }>(
    `SELECT COALESCE(
              NULLIF(segments.resolved_prompt, ''),
              NULLIF($5::jsonb->>'imagePrompt', ''),
              NULLIF(turns.image_prompt, ''),
              ''
            ) AS image_prompt, segments.illustration_cast,
            world_versions.world_id, campaigns.world_version_id,
            COALESCE(ARRAY(
              SELECT DISTINCT unnest(memories.entities)
                FROM chronicle_memories memories
               WHERE memories.turn_id = turns.id AND memories.owner_user_id = turns.owner_user_id
            ), '{}') AS entities,
            -- A streamed segment is matched before its turn exists; its
            -- generation knows which turn position it will occupy.
            COALESCE(turns.turn_number, generation.expected_turn_number) AS anchor_turn_number,
            segments.illustration_set_id
       FROM campaigns
       JOIN world_versions ON world_versions.id = campaigns.world_version_id
        AND world_versions.owner_user_id = campaigns.owner_user_id
       LEFT JOIN turn_illustration_segments segments
         ON segments.id = $4 AND segments.owner_user_id = campaigns.owner_user_id
       LEFT JOIN turns
         ON turns.id = COALESCE($1, segments.turn_id) AND turns.campaign_id = campaigns.id
        AND turns.owner_user_id = campaigns.owner_user_id
       LEFT JOIN generation_jobs generation
         ON generation.id = segments.generation_job_id AND generation.owner_user_id = campaigns.owner_user_id
      WHERE campaigns.id = $2 AND campaigns.owner_user_id = $3`,
    [job.turn_id, job.campaign_id, job.owner_user_id, job.segment_id, JSON.stringify(job.query_context_snapshot)]
  );
  const row = result.rows[0];
  if (!row) throw Object.assign(new Error("Resolution turn no longer exists."), { code: "turn_missing", permanent: true });
  if (!row.image_prompt.trim() || containsMechanicsLanguage(row.image_prompt)) {
    throw Object.assign(new Error("Resolution prompt failed the fiction-only boundary."), { code: "unsafe_prompt", permanent: true });
  }
  return { ...row, image_prompt: illustrationSceneWithoutLooks(row.image_prompt, readIllustrationCast(row.illustration_cast)) };
}

/** Plain lexemes for the database pre-rank; punctuation inside tokens is tsquery syntax. */
export function libraryRankTerms(imagePrompt: string, templateWording: string): string[] {
  const terms = [...sceneTokens(illustrationScenePrompt(imagePrompt), tokens(templateWording))]
    .flatMap((token) => token.split(/['-]+/u))
    .filter((term) => /^[\p{L}\p{N}]{2,}$/u.test(term));
  return [...new Set(terms)].slice(0, 64);
}

async function candidates(
  client: DatabaseClient,
  job: ResolutionRow,
  context: Awaited<ReturnType<typeof resolutionContext>>,
  templateWording: string,
) {
  const excluded = Array.isArray(job.query_context_snapshot.excludedAssetIds)
    ? job.query_context_snapshot.excludedAssetIds.filter((value): value is string => typeof value === "string")
    : [];
  return client.query<MatchCandidateRow>(
    `SELECT assets.id AS asset_id, library.title, library.caption, library.tags,
            COALESCE(context.fiction_prompt, '') AS fiction_prompt,
            -- Generated assets record no entities of their own; their source
            -- turn's Chronicle entities stand in so mismatches stay visible.
            COALESCE(NULLIF(context.entities, '[]'::jsonb), to_jsonb(ARRAY(
              SELECT DISTINCT unnest(memories.entities) FROM chronicle_memories memories
               WHERE memories.turn_id = context.turn_id AND memories.owner_user_id = assets.owner_user_id
            )), '[]'::jsonb) AS entities,
            COALESCE(context.characters, '[]'::jsonb) AS characters,
            COALESCE(context.locations, '[]'::jsonb) AS locations,
            context.campaign_id, context.world_id,
            COALESCE((
              SELECT count(*)::int FROM asset_references recent_refs
              JOIN turns recent_turn ON recent_turn.id = recent_refs.turn_id AND recent_turn.owner_user_id = recent_refs.owner_user_id
              WHERE recent_refs.asset_id = assets.id AND recent_refs.owner_user_id = assets.owner_user_id
                AND recent_refs.campaign_id = $2
                AND recent_turn.turn_number > $3::integer - $7
            ), 0) + COALESCE((
              -- Earlier segments of the same turn count as recent uses too.
              SELECT count(*)::int FROM turn_illustration_segment_assets set_assets
              JOIN turn_illustration_segments set_segments
                ON set_segments.id = set_assets.segment_id AND set_segments.owner_user_id = set_assets.owner_user_id
              WHERE set_assets.asset_id = assets.id AND set_assets.owner_user_id = assets.owner_user_id
                AND set_segments.illustration_set_id = $9::uuid
                AND set_segments.id IS DISTINCT FROM $10::uuid
            ), 0) AS recent_uses
       FROM assets
       JOIN asset_library_entries library ON library.asset_id = assets.id AND library.owner_user_id = assets.owner_user_id
       LEFT JOIN LATERAL (
         SELECT generation.fiction_prompt, generation.entities, generation.characters, generation.locations,
                generation.campaign_id, generation.world_id, generation.turn_id
           FROM asset_generation_contexts generation
          WHERE generation.asset_id = assets.id AND generation.owner_user_id = assets.owner_user_id
          ORDER BY generation.created_at DESC, generation.id DESC LIMIT 1
       ) context ON true
      WHERE assets.owner_user_id = $1
        AND library.automatic_reuse_enabled = true
        AND library.review_status = 'eligible'
        AND library.archived_at IS NULL
        AND assets.mime_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')
        AND NOT (assets.id = ANY($6::uuid[]))
        AND $5 <> 'shared'
        AND (
          (library.reuse_scope = 'campaign' AND context.campaign_id = $2)
          OR (library.reuse_scope = 'world' AND context.world_id = $4)
          OR library.reuse_scope = 'owner_library'
          OR ($5 = 'shared' AND library.reuse_scope = 'shared')
        )
        AND ($5 <> 'campaign' OR context.campaign_id = $2)
        AND ($5 NOT IN ('campaign', 'world') OR context.world_id = $4)
      ORDER BY ts_rank_cd(
        to_tsvector('simple', concat_ws(' ', library.title, library.caption, array_to_string(library.tags, ' '), COALESCE(context.fiction_prompt, ''))),
        -- Any shared scene word ranks a candidate; requiring every prompt word
        -- would rank nearly everything zero and fall back to recency.
        to_tsquery('simple', array_to_string(ARRAY(SELECT quote_literal(term) FROM unnest($8::text[]) term), ' | '))
      ) DESC, assets.created_at DESC
      LIMIT 100`,
    [job.owner_user_id, job.campaign_id, context.anchor_turn_number, context.world_id, job.matching_scope, excluded,
      job.repetition_window, libraryRankTerms(context.image_prompt, templateWording), context.illustration_set_id,
      job.segment_id]
  );
}

async function lockActiveProvisionalParent(client: DatabaseClient, job: ResolutionRow): Promise<boolean> {
  if (!job.segment_id) return true;
  const segment = await client.query<{ generation_job_id: string | null; turn_id: string | null }>(
    `SELECT segments.generation_job_id, segments.turn_id
       FROM turn_illustration_segments segments
       JOIN turn_illustration_sets sets
         ON sets.id = segments.illustration_set_id AND sets.owner_user_id = segments.owner_user_id
      WHERE segments.id = $1 AND segments.owner_user_id = $2`,
    [job.segment_id, job.owner_user_id]
  );
  const provisional = segment.rows[0];
  if (!provisional) return false;
  if (!provisional.generation_job_id || provisional.turn_id) return true;
  const parent = await client.query<{ id: string }>(
    `SELECT id FROM generation_jobs
      WHERE id = $1 AND owner_user_id = $2 AND campaign_id = $3
        AND status IN ('assessing', 'generating', 'validating', 'committing')
      FOR UPDATE`,
    [provisional.generation_job_id, job.owner_user_id, job.campaign_id]
  );
  return Boolean(parent.rows[0]);
}

async function attachMatch(client: DatabaseClient, job: ResolutionRow, assetId: string): Promise<boolean> {
  if (!await lockActiveProvisionalParent(client, job)) return false;
  if (job.segment_id) {
    await client.query(
      `INSERT INTO turn_illustration_segment_assets (
         segment_id, owner_user_id, asset_id, variant_index
       ) VALUES ($1,$2,$3,0)
       ON CONFLICT (segment_id, variant_index)
       DO UPDATE SET asset_id = EXCLUDED.asset_id, image_job_id = NULL, created_at = now()`,
      [job.segment_id, job.owner_user_id, assetId]
    );
    const segmentChanged = await client.query(
      `UPDATE turn_illustration_segments
          SET status = 'completed', updated_at = now()
        WHERE id = $1 AND owner_user_id = $2 AND status <> 'completed' RETURNING id`,
      [job.segment_id, job.owner_user_id]
    );
    if (segmentChanged.rows[0]) await captureSegmentActivity(client, job.segment_id, job.owner_user_id, "illustration_segment.completed");
    await client.query(
      `UPDATE turn_illustration_sets sets
          SET status = CASE WHEN NOT EXISTS (
            SELECT 1 FROM turn_illustration_segments segments
             WHERE segments.illustration_set_id = sets.id AND segments.status <> 'completed'
          ) THEN 'completed' ELSE 'partial' END,
          completed_at = CASE WHEN NOT EXISTS (
            SELECT 1 FROM turn_illustration_segments segments
             WHERE segments.illustration_set_id = sets.id AND segments.status <> 'completed'
          ) THEN now() ELSE NULL END
        WHERE sets.id = (
          SELECT illustration_set_id FROM turn_illustration_segments WHERE id = $1
        ) AND sets.owner_user_id = $2`,
      [job.segment_id, job.owner_user_id]
    );
    // A streamed segment may have been promoted after this job was claimed.
    await client.query(
      `INSERT INTO asset_references (owner_user_id, asset_id, campaign_id, turn_id, asset_role)
       SELECT $1,$2,$3,COALESCE($4::uuid, segments.turn_id),'turn_illustration'
         FROM turn_illustration_segments segments WHERE segments.id = $5 AND segments.owner_user_id = $1
       ON CONFLICT DO NOTHING`,
      [job.owner_user_id, assetId, job.campaign_id, job.turn_id, job.segment_id]
    );
    return true;
  }
  await client.query("UPDATE turns SET image_url = $3 WHERE id = $1 AND owner_user_id = $2", [job.turn_id, job.owner_user_id, `/api/v1/assets/${assetId}`]);
  await client.query(
    `DELETE FROM asset_references
      WHERE owner_user_id = $1 AND campaign_id = $2 AND turn_id = $3 AND asset_role = 'turn_illustration'`,
    [job.owner_user_id, job.campaign_id, job.turn_id]
  );
  await client.query(
    `INSERT INTO asset_references (owner_user_id, asset_id, campaign_id, turn_id, asset_role)
     VALUES ($1,$2,$3,$4,'turn_illustration') ON CONFLICT DO NOTHING`,
    [job.owner_user_id, assetId, job.campaign_id, job.turn_id]
  );
  return true;
}

async function markResolutionFailure(pool: DatabasePool, job: ResolutionRow, workerId: string, error: unknown) {
  const details = error as { message?: string; code?: string; permanent?: boolean };
  const terminal = details.permanent === true || job.attempts >= job.max_attempts;
  await withTransaction(pool, async (client) => {
    if (!await lockActiveProvisionalParent(client, job)) return;
    const failed = await client.query<{ id: string }>(
      `UPDATE illustration_resolution_jobs
          SET status = $3, reason_code = $4, lease_owner = NULL, lease_expires_at = NULL,
              next_attempt_at = now() + (LEAST(attempts, 6)::text || ' minutes')::interval,
              updated_at = now(), completed_at = CASE WHEN $3 = 'failed' THEN now() ELSE NULL END
        WHERE id = $1 AND lease_owner = $2 AND status = 'matching' AND lease_expires_at > clock_timestamp()
        RETURNING id`,
      [job.id, workerId, terminal ? "failed" : "recoverable", String(details.code || details.message || "matcher_failed").slice(0, 200)]
    );
    if (!failed.rows[0]) return;
    if (job.segment_id) {
      const segmentChanged = await client.query(
        `UPDATE turn_illustration_segments
            SET status = $3, updated_at = now()
          WHERE id = $1 AND owner_user_id = $2 AND status IS DISTINCT FROM $3 RETURNING id`,
        [job.segment_id, job.owner_user_id, terminal ? "failed" : "queued"]
      );
      if (terminal && segmentChanged.rows[0]) await captureSegmentActivity(client, job.segment_id, job.owner_user_id, "illustration_segment.failed");
      await client.query(
        `UPDATE turn_illustration_sets
            SET status = CASE
              WHEN EXISTS (
                SELECT 1 FROM turn_illustration_segments
                 WHERE illustration_set_id = turn_illustration_sets.id AND status = 'completed'
              ) THEN 'partial'
              WHEN $3 THEN 'failed'
              ELSE 'generating'
            END
          WHERE id = (SELECT illustration_set_id FROM turn_illustration_segments WHERE id = $1)
            AND owner_user_id = $2`,
        [job.segment_id, job.owner_user_id, terminal]
      );
    }
  });
}

/** The campaign's own illustration templates are shared wording too. */
async function campaignTemplateWording(providers: IllustrationProviderCollaborators, job: ResolutionRow): Promise<string> {
  const snapshot = (await providers.prompts.loadIllustrationPromptSnapshot({
    ownerUserId: job.owner_user_id,
    campaignId: job.campaign_id
  })).snapshot;
  return illustrationTemplateWording([
    providers.promptTools.content(snapshot, "illustration_direct"),
    providers.promptTools.content(snapshot, "illustration_character_reference")
  ]);
}

export async function runIllustrationResolutionJob(
  pool: DatabasePool,
  workerId: string,
  leaseSeconds: number,
  providers: IllustrationProviderCollaborators,
): Promise<boolean> {
  const job = await claimResolutionJob(pool, workerId, leaseSeconds);
  if (!job) return false;
  const startedAt = Date.now();
  try {
    const templateWording = await campaignTemplateWording(providers, job);
    const outcome = await withTransaction(pool, async (client) => {
      if (!await lockActiveProvisionalParent(client, job)) {
        return { kind: "stale" as const, candidateCount: 0, selectedAssetId: null, selectedScore: null, threshold: THRESHOLDS[job.confidence_profile] };
      }
      const liveClaim = await client.query("SELECT id FROM illustration_resolution_jobs WHERE id=$1 AND owner_user_id=$2 AND lease_owner=$3 AND attempts=$4 AND status='matching' AND lease_expires_at > clock_timestamp() FOR UPDATE", [job.id, job.owner_user_id, workerId, job.attempts]);
      if (!liveClaim.rows[0]) return { kind: "stale" as const, candidateCount: 0, selectedAssetId: null, selectedScore: null, threshold: THRESHOLDS[job.confidence_profile] };
      const context = await resolutionContext(client, job);
      const result = await candidates(client, job, context, templateWording);
      const scored = result.rows
        .map((candidate) => ({ candidate, ...scoreLibraryCandidate({
          imagePrompt: context.image_prompt,
          entities: context.entities,
          campaignId: job.campaign_id,
          worldId: context.world_id
        }, candidate, templateWording) }))
        .sort((left, right) => right.score - left.score || left.candidate.asset_id.localeCompare(right.candidate.asset_id));
      await client.query("DELETE FROM illustration_match_candidates WHERE resolution_job_id = $1 AND owner_user_id = $2", [job.id, job.owner_user_id]);
      for (const [index, candidate] of scored.slice(0, 10).entries()) {
        await client.query(
          `INSERT INTO illustration_match_candidates (
             resolution_job_id, owner_user_id, asset_id, rank, score, score_components, rejection_reasons
           ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [job.id, job.owner_user_id, candidate.candidate.asset_id, index + 1, candidate.score,
            JSON.stringify(candidate.components), candidate.rejectionReasons]
        );
      }
      const threshold = THRESHOLDS[job.confidence_profile];
      const best = scored[0];
      const snapshot = { imagePrompt: context.image_prompt, entities: context.entities, worldId: context.world_id, worldVersionId: context.world_version_id,
        excludedAssetIds: job.query_context_snapshot.excludedAssetIds || [] };
      if (best && best.score >= threshold) {
        if (!await attachMatch(client, job, best.candidate.asset_id)) {
          return { kind: "stale" as const, candidateCount: scored.length, selectedAssetId: null, selectedScore: null, threshold };
        }
        const changed = await client.query(
          `UPDATE illustration_resolution_jobs
              SET status = 'completed', selected_asset_id = $3, selected_score = $4,
                  matching_algorithm_version = $5, resolved_threshold = $6, reason_code = 'matched',
                  query_context_snapshot = $7, lease_owner = NULL, lease_expires_at = NULL,
                  completed_at = now(), updated_at = now()
            WHERE id = $1 AND lease_owner = $2 AND status = 'matching' AND lease_expires_at > clock_timestamp() RETURNING id`,
          [job.id, workerId, best.candidate.asset_id, best.score, MATCH_ALGORITHM_VERSION, threshold, JSON.stringify(snapshot)]
        );
        if (!changed.rows[0]) throw Object.assign(new Error("Illustration resolution claim expired."), { code: "lease_lost" });
        return { kind: "matched" as const, candidateCount: scored.length, selectedAssetId: best.candidate.asset_id, selectedScore: best.score, threshold };
      }
      if (job.source_policy === "library_only") {
        const changed = await client.query(
          `UPDATE illustration_resolution_jobs
              SET status = 'no_match', selected_asset_id = NULL, selected_score = NULL,
                  matching_algorithm_version = $3, resolved_threshold = $4, reason_code = 'below_threshold',
                  query_context_snapshot = $5, lease_owner = NULL, lease_expires_at = NULL,
                  completed_at = now(), updated_at = now()
            WHERE id = $1 AND lease_owner = $2 AND status = 'matching' AND lease_expires_at > clock_timestamp() RETURNING id`,
          [job.id, workerId, MATCH_ALGORITHM_VERSION, threshold, JSON.stringify(snapshot)]
        );
        if (!changed.rows[0]) throw Object.assign(new Error("Illustration resolution claim expired."), { code: "lease_lost" });
        if (job.segment_id) {
          const segmentChanged = await client.query(
            `UPDATE turn_illustration_segments
                SET status = 'failed', updated_at = now()
              WHERE id = $1 AND owner_user_id = $2 AND status <> 'failed' RETURNING id`,
            [job.segment_id, job.owner_user_id]
          );
          if (segmentChanged.rows[0]) await captureSegmentActivity(client, job.segment_id, job.owner_user_id, "illustration_segment.failed");
          await client.query(
            `UPDATE turn_illustration_sets
                SET status = CASE WHEN EXISTS (
                  SELECT 1 FROM turn_illustration_segments
                   WHERE illustration_set_id = turn_illustration_sets.id AND status = 'completed'
                ) THEN 'partial' ELSE 'failed' END
              WHERE id = (SELECT illustration_set_id FROM turn_illustration_segments WHERE id = $1)
                AND owner_user_id = $2`,
            [job.segment_id, job.owner_user_id]
          );
        }
        return { kind: "no_match" as const, candidateCount: scored.length, selectedAssetId: null, selectedScore: best?.score ?? null, threshold };
      }
      const changed = await client.query(
        `UPDATE illustration_resolution_jobs
            SET matching_algorithm_version = $3, resolved_threshold = $4, reason_code = 'generation_required',
                query_context_snapshot = $5, updated_at = now()
          WHERE id = $1 AND lease_owner = $2 AND status = 'matching' AND lease_expires_at > clock_timestamp() RETURNING id`,
        [job.id, workerId, MATCH_ALGORITHM_VERSION, threshold, JSON.stringify(snapshot)]
      );
      if (!changed.rows[0]) throw Object.assign(new Error("Illustration resolution claim expired."), { code: "lease_lost" });
      return { kind: "generate" as const, candidateCount: scored.length, selectedAssetId: null, selectedScore: best?.score ?? null, threshold };
    });
    if (outcome.kind === "generate") {
      await withTransaction(pool, async (client) => {
        if (!await lockActiveProvisionalParent(client, job)) return;
        const liveClaim = await client.query("SELECT id FROM illustration_resolution_jobs WHERE id=$1 AND owner_user_id=$2 AND lease_owner=$3 AND attempts=$4 AND status='matching' AND lease_expires_at > clock_timestamp() FOR UPDATE", [job.id, job.owner_user_id, workerId, job.attempts]);
        if (!liveClaim.rows[0]) return;
        const imageJob = job.segment_id
          ? await enqueueSegmentProviderImage(client, job.segment_id, providers)
          : await enqueueIllustration(client, job.turn_id!, { replace: false }, providers);
        if (!imageJob) return;
        const changed = await client.query(
          `UPDATE illustration_resolution_jobs
              SET status = 'generation_queued', image_job_id = $3, reason_code = 'generation_queued',
                  lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
            WHERE id = $1 AND lease_owner = $2 AND status = 'matching' AND lease_expires_at > clock_timestamp() RETURNING id`,
          [job.id, workerId, imageJob.id]
        );
        if (!changed.rows[0]) throw Object.assign(new Error("Illustration resolution claim expired."), { code: "lease_lost" });
      });
    }
    logger.info({
      event: "illustration_resolution_completed",
      resolutionJobId: job.id,
      campaignId: job.campaign_id,
      turnId: job.turn_id,
      sourcePolicy: job.source_policy,
      matchingScope: job.matching_scope,
      confidenceProfile: job.confidence_profile,
      algorithmVersion: MATCH_ALGORITHM_VERSION,
      candidateCount: outcome.candidateCount,
      selectedAssetId: outcome.selectedAssetId,
      selectedScore: outcome.selectedScore,
      threshold: outcome.threshold,
      decision: outcome.kind,
      durationMs: Date.now() - startedAt
    });
    return true;
  } catch (error) {
    await markResolutionFailure(pool, job, workerId, error);
    const details = error as { message?: string; code?: string };
    logger.warn({
      event: "illustration_resolution_failed",
      resolutionJobId: job.id,
      campaignId: job.campaign_id,
      turnId: job.turn_id,
      sourcePolicy: job.source_policy,
      matchingScope: job.matching_scope,
      confidenceProfile: job.confidence_profile,
      algorithmVersion: MATCH_ALGORITHM_VERSION,
      reasonCode: details.code || details.message || "matcher_failed",
      durationMs: Date.now() - startedAt
    });
    return true;
  }
}

export async function getTurnIllustrationResolution(pool: DatabasePool, turnId: string) {
  const ownerUserId = await initialOwnerId(pool);
  const result = await pool.query(
    `SELECT jobs.id, jobs.campaign_id AS "campaignId", jobs.turn_id AS "turnId",
            jobs.source_policy AS "sourcePolicy", jobs.matching_scope AS "matchingScope",
            jobs.confidence_profile AS "confidenceProfile", jobs.status,
            jobs.selected_asset_id AS "selectedAssetId", jobs.selected_score::float8 AS "selectedScore",
            jobs.resolved_threshold::float8 AS "resolvedThreshold", jobs.matching_algorithm_version AS "algorithmVersion",
            jobs.image_job_id AS "imageJobId", jobs.reason_code AS "reasonCode",
            jobs.created_at AS "createdAt", jobs.updated_at AS "updatedAt", jobs.completed_at AS "completedAt",
            COALESCE((SELECT jsonb_agg(jsonb_build_object(
              'assetId', candidates.asset_id, 'rank', candidates.rank, 'score', candidates.score::float8,
              'scoreComponents', candidates.score_components, 'rejectionReasons', candidates.rejection_reasons
            ) ORDER BY candidates.rank) FROM illustration_match_candidates candidates
              WHERE candidates.resolution_job_id = jobs.id AND candidates.owner_user_id = jobs.owner_user_id), '[]') AS candidates
       FROM illustration_resolution_jobs jobs
      WHERE jobs.turn_id = $1 AND jobs.owner_user_id = $2`,
    [turnId, ownerUserId]
  );
  if (!result.rows[0]) return null;
  return result.rows[0];
}

export async function rematchTurnIllustration(pool: DatabasePool, turnId: string) {
  const ownerUserId = await initialOwnerId(pool);
  const result = await pool.query<{ id: string }>(
    `UPDATE illustration_resolution_jobs
        SET status = 'queued', selected_asset_id = NULL, selected_score = NULL, image_job_id = NULL,
            query_context_snapshot = jsonb_set(
              query_context_snapshot,
              '{excludedAssetIds}',
              COALESCE(query_context_snapshot->'excludedAssetIds', '[]'::jsonb)
                || CASE WHEN selected_asset_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(selected_asset_id) END,
              true
            ),
            attempts = 0, next_attempt_at = now(), reason_code = 'manual_rematch', completed_at = NULL, updated_at = now()
      WHERE turn_id = $1 AND owner_user_id = $2 AND status IN ('completed', 'no_match', 'failed')
      RETURNING id`,
    [turnId, ownerUserId]
  );
  if (!result.rows[0]) throw Object.assign(new Error("This illustration cannot be rematched in its current state."), { statusCode: 409 });
  return { id: result.rows[0].id, status: "queued" };
}
