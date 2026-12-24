import { auxiliaryChoiceRepairSchema } from "../../../packages/contracts/src/auxiliary-text-execution.js";
import { chronicleRetrievalAuditSchema, storySectionSchema, type StoryContextPreview, type StoryPlanSummary } from "../../../packages/contracts/src/memory.js";
import { projectSafeGenerationContextDiagnostic } from "../../../packages/contracts/src/story-prompt.js";
import { readStoryWriterRequest } from "../../../packages/contracts/src/story-writer-request.js";
import { sha256 } from "../../../packages/domain/src/index.js";
import { reportedTokenCount as count } from "../../../packages/story-engine/src/provider-usage.js";
import type { DatabasePool } from "../../../packages/database/src/pool.js";

type LastTurn = NonNullable<StoryContextPreview["last"]>;
type Cache = LastTurn["cache"];
type Data = Record<string, unknown>;
const record = (value: unknown): Data => value && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
const rows = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const numbers = (value: unknown, key = "turnNumber") => rows(value).flatMap(row => {
  const n = count(record(row)[key]);
  return n ? [n] : [];
});

export function writerCacheUsage(usage: unknown) {
  const source = record(usage);
  const inputTokens = count(source.inputTokens);
  const read = count(source.cachedInputTokens), write = count(source.cacheWriteInputTokens);
  const invalid = inputTokens === null || (read ?? 0) + (write ?? 0) > inputTokens
    || (source.cachedInputTokens !== undefined && read === null)
    || (source.cacheWriteInputTokens !== undefined && write === null);
  return { inputTokens, cachedInputTokens: invalid ? null : read, cacheWriteInputTokens: invalid ? null : write,
    reusePercent: invalid || !inputTokens || read === null ? null : Math.round(read * 10_000 / inputTokens) / 100 };
}

// Parse only the original writer input, including text blocks split at an explicit cache marker.
// Unknown dialects and incomplete evidence stay unknown. No model-supplied key becomes a public label.
function prompt(body: string) {
  try {
    const writer = readStoryWriterRequest(JSON.parse(body));
    if (!writer) return null;
    const context = record(writer.envelope.authoritative_context);
    if (!Object.keys(context).length) return null;
    return { context, input: writer.input, model: writer.model, system: writer.system };
  } catch { return null; }
}

export function firstChangedStorySection(previous: string, current: string): Cache["firstChange"] {
  const before = prompt(previous), after = prompt(current);
  if (!before || !after) return null;
  if (before.system !== after.system) return "system";
  if (before.input === after.input) return "identical_prompt";
  const left = Object.keys(before.context), right = Object.keys(after.context);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const key = right[i] ?? left[i]!;
    if (left[i] !== right[i] || JSON.stringify(before.context[key]) !== JSON.stringify(after.context[key])) {
      return storySectionSchema.safeParse(key).data ?? null;
    }
  }
  return "direction_or_instructions";
}

export function summarizeStoryPlan(context: Data, diagnostics: Data, audit: unknown): StoryPlanSummary {
  const layers = record(diagnostics.layers), history = record(layers.history), limits = record(history.limits);
  const safe = projectSafeGenerationContextDiagnostic(diagnostics);
  const counts = safe.counts;
  const components = record(layers.components);
  const reasons: StoryPlanSummary["reasons"] = (safe.reasonCodes ?? []).filter(reason =>
    reason !== "missing_authority" && reason !== "review_unavailable");
  const unexamined = count(record(history.candidates).serializerGuardExcludedCount);
  if (unexamined) reasons.push("serializer_guard");
  return {
    sections: Object.keys(context).flatMap(key => {
      const name = storySectionSchema.safeParse(key).data;
      return name ? [{ name, tokens: count(components[key]) }] : [];
    }),
    recentTurns: numbers(context.recentTurns), chronicleTurns: numbers(context.chronicle, "ordinal"),
    ledgerTurns: numbers(record(context.storyLedger).entries), factTurns: numbers(context.protectedFacts),
    contextTokens: count(diagnostics.contextTokens), writerTokens: count(diagnostics.requestTokens),
    reviewerTokens: count(record(history.finalTokens).reviewerRequest), campaignBudget: count(limits.contextTokens),
    writerLimit: count(limits.writerInputTokens), reviewerLimit: count(limits.reviewerInputTokens),
    recentTarget: counts?.recentTurnsTarget ?? null, ledgerCovered: counts?.ledgerCoveredByRecent ?? null,
    unreadThrough: counts?.ledgerUnreadThroughTurn ?? null, gaps: counts?.ledgerMissing ?? null,
    filtered: counts?.ledgerFiltered ?? null, oversized: counts?.ledgerOversized ?? null,
    ledgerBudgetOmitted: counts?.ledgerBudgetOmitted ?? null, unexamined, reasons,
    factsOmitted: count(context.protectedFactsOmitted), chronicleOmitted: count(record(history.candidates).omittedCount),
    excerpts: counts?.excerptsPartial ?? null, retrieval: chronicleRetrievalAuditSchema.safeParse(audit).data ?? null
  };
}

type AcceptedWriter = {
  turn: number; operation: string; time: Date; retry: boolean; recovered: boolean; provider: string; model: string | null; route: string | null;
  body: string; hash: string; configuration: string; diagnostics: Data; retrieval: unknown; usage: unknown;
};

export function compareWriterCache(current: AcceptedWriter, previous: AcceptedWriter | undefined): Cache {
  const cache = writerCacheUsage(current.usage);
  const summary = (comparison: Cache["comparison"], firstChange: Cache["firstChange"] = null): Cache => ({
    ...cache, comparison, firstChange, elapsedSeconds: previous && current.time >= previous.time
      ? Math.round((current.time.getTime() - previous.time.getTime()) / 1000) : null
  });
  if (current.operation !== "append" || (previous && previous.operation !== "append")) return summary("replacement");
  if (current.retry || previous?.retry) return summary("retry_or_repair");
  if (current.recovered || previous?.recovered) return summary("worker_recovery");
  if (!previous || previous.turn + 1 !== current.turn) return summary("unavailable");
  const model = (row: AcceptedWriter) => row.model || prompt(row.body)?.model;
  if (!model(current) || !model(previous)) return summary("unavailable");
  if (model(previous) !== model(current)) return summary("model_changed");
  if (!current.configuration || !previous.configuration) return summary("unavailable");
  if (previous.provider !== current.provider || previous.configuration !== current.configuration || previous.route !== current.route) {
    return summary("route_changed");
  }
  return summary("adjacent_append", firstChangedStorySection(previous.body, current.body));
}

/** Only accepted writer results for the requested turn and its immediate predecessor. Never return the SQL row. */
export async function readAcceptedStoryContext(pool: DatabasePool, owner: string, campaign: string, requestedTurn?: number): Promise<LastTurn | null> {
  const { rows } = await pool.query<AcceptedWriter & { target: number; auxiliary: unknown; repairedBy: string | null }>(`
    SELECT DISTINCT ON (t.turn_number) t.turn_number AS turn, coalesce($3::int,c.active_turn_number) AS target,
      j.operation_kind AS operation, j.created_at AS time, j.provider_profile_id AS provider,
      j.attempts > 1 AS recovered,
      (coalesce(j.orchestration_private#>>'{logicalAttempt,id}',j.id::text) <> j.id::text
        OR j.orchestration_private ?| array['semanticRepair','automaticRepair','choiceRepair','sceneCoverageRepair']
        OR j.orchestration_private#>>'{primaryReservation,authorizedReviewId}' IS NOT NULL
        OR EXISTS (SELECT 1 FROM generation_attempts a WHERE a.generation_job_id=j.id
        AND a.owner_user_id=j.owner_user_id AND a.recovery_kind <> 'initial')) AS retry,
      p->>'requestPayloadHash' AS hash, p->>'providerConfigurationHash' AS configuration,
      coalesce(p->>'requestBody',CASE WHEN NOT (p ? 'requestBody') AND p->>'requestBodyRef'='primaryReservation.v1'
        AND p->>'providerConfigurationHash'=j.orchestration_private#>>'{primaryReservation,providerConfigurationHash}'
        AND p->>'requestPayloadHash'=j.orchestration_private#>>'{primaryReservation,requestPayloadHash}'
        THEN j.orchestration_private#>>'{primaryReservation,requestBody}' END) AS body,
      p->'contextDiagnostics' AS diagnostics, p->'chronicleRetrieval' AS retrieval,
      p#>>'{response,returnedModel}' AS model, p#>>'{response,returnedProviderRoute}' AS route,
      CASE WHEN p#>>'{response,usageReported}'='false' OR p#>>'{response,invalidPricingCounts}'='true' THEN NULL
        ELSE coalesce(p#>'{response,observedUsage}',p#>'{response,usage}') END AS usage,
      j.orchestration_private->'auxiliaryChoiceRepair' AS auxiliary,
      CASE WHEN j.orchestration_private#>>'{choiceRepair,status}'='validated' THEN j.orchestration_private#>>'{choiceRepair,providerModel}' END AS "repairedBy"
    FROM campaigns c JOIN turns t ON t.campaign_id=c.id AND t.owner_user_id=c.owner_user_id
    JOIN generation_jobs j ON j.result_turn_id=t.id AND j.owner_user_id=t.owner_user_id AND j.campaign_id=t.campaign_id
    CROSS JOIN LATERAL (SELECT j.orchestration_private->'primaryResult' AS p) writer
    WHERE c.owner_user_id=$1 AND c.id=$2 AND j.status='completed' AND j.expected_turn_number=t.turn_number
      AND t.turn_number BETWEEN coalesce($3::int,c.active_turn_number)-1 AND coalesce($3::int,c.active_turn_number)
      AND t.turn_number <= c.active_turn_number AND p#>>'{contextDiagnostics,worldVersionId}'=c.world_version_id::text
    ORDER BY t.turn_number DESC,j.completed_at DESC,j.id DESC`, [owner, campaign, requestedTurn ?? null]);
  const [current, previous] = rows;
  const verified = (row: AcceptedWriter) => !!row.body && sha256(row.body) === row.hash;
  if (!current || current.turn !== current.target || !verified(current)) return null;
  const sent = prompt(current.body), auxiliary = auxiliaryChoiceRepairSchema.safeParse(current.auxiliary).data ?? null;
  const repairedBy = auxiliary?.result === "accepted" ? auxiliary.model : current.repairedBy;
  return { turnNumber: current.turn, plan: sent ? summarizeStoryPlan(sent.context, current.diagnostics, current.retrieval) : null,
    cache: compareWriterCache(current, previous && verified(previous) ? previous : undefined),
    choiceRepair: repairedBy ? { model: repairedBy, auxiliary } : null };
}
