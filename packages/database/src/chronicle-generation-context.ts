import type {
  MemoryGenerationAuthorityContext,
  MemoryGenerationAuthorityScope,
  GenerationHistoryReservation,
  GenerationOptionalFactFrontier
} from "../../application/src/memory/types.js";
import {
  hasGenerationCharacterAuthority,
  isGenerationBaseIdentityV5,
  assertGenerationBaseIdentityRecentWindowCompatibility,
  memoryGenerationAuthorityContextSchema,
  type GenerationContextCandidate
} from "../../application/src/memory/generation-context.js";
import type { DatabaseClient } from "./pool.js";
import { castGenerationSnapshotSchema } from "../../contracts/src/campaign-cast-context.js";
import { resolveGenerationAuthoritySnapshot } from "./generation-authority.js";
import { readPointOfViewSituationWithClient } from "./campaign-cast-repository.js";
import { involvesPointOfViewSwitch, readPointOfViewContext } from "./point-of-view-repository.js";
import { characterFictionAuthority, stableStringify, stripMechanicsLeakage } from "../../domain/src/index.js";
import { acceptedTurnFictionDocument, acceptedTurnFictionSource } from "../../domain/src/chronicle-memory-helpers.js";
import { isStatusContextProtocol } from "../../contracts/src/story-prompt.js";
import { isHistoryCoverageContextProtocol, castContextVersionForProtocol } from "../../contracts/src/story-memory-policy.js";
import { loadPostgresChronicleGenerationCandidates } from "./chronicle-context-repository.js";
import type { ChronicleGenerationTransactionDependencies } from "./chronicle-repository.js";
import {
  loadCurrentContinuityCorrection,
  materializeGenerationContinuity,
  loadAcceptedGenerationContinuity,
  materializeInitialGenerationContinuity
} from "./campaign-continuity-repository.js";

function invalidRules(): never {
  throw Object.assign(new Error("The authoritative rules are invalid."), {
    code: "authoritative_context_invalid",
    field: "rules"
  });
}

/** The cast timeline revision the situation read must match; a campaign without cast state is at 0. */
async function castTimelineRevision(client: DatabaseClient, scope: MemoryGenerationAuthorityScope): Promise<number> {
  const state = await client.query<{ timeline_revision: number }>(
    "SELECT timeline_revision FROM campaign_cast_state WHERE campaign_id = $1 AND owner_user_id = $2",
    [scope.campaignId, scope.ownerUserId]
  );
  return state.rows[0]?.timeline_revision ?? 0;
}

function completeRules(value: unknown): readonly string[] {
  if (typeof value !== "string" || value.length > 20_000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    return invalidRules();
  }
  return value ? [value] : [];
}

/**
 * Reads generation authority before retrieval. This deliberately shares Task
 * 2's transaction-owned resolver and exposes no public projection.
 */
/**
 * Captures only immutable generation authority while the caller holds its
 * transaction. Optional Chronicle retrieval is deliberately separate because
 * a query embedding can wait on an external provider.
 */
export async function loadPostgresChronicleGenerationAuthorityContext(
  client: DatabaseClient,
  scope: MemoryGenerationAuthorityScope,
): Promise<MemoryGenerationAuthorityContext> {
  if (scope.expectedBaseIdentity) {
    try {
      assertGenerationBaseIdentityRecentWindowCompatibility(scope.expectedBaseIdentity, scope.storyMemoryPolicy);
    } catch {
      throw Object.assign(new Error("The frozen recent-window identity is incompatible with its policy."), {
        code: "authoritative_context_invalid",
        field: "context_settings"
      });
    }
  }
  const chosenCharacterId = scope.expectedBaseIdentity && isGenerationBaseIdentityV5(scope.expectedBaseIdentity)
    ? scope.expectedBaseIdentity.pointOfViewCharacterId : null;
  const resolved = await resolveGenerationAuthoritySnapshot(client, {
    ...scope,
    ...(scope.expectedBaseIdentity && hasGenerationCharacterAuthority(scope.expectedBaseIdentity)
      ? { baseIdentityVersion: scope.expectedBaseIdentity.version, ...(chosenCharacterId ? { pointOfViewCharacterId: chosenCharacterId } : {}), castContextVersion: castContextVersionForProtocol(scope.storyMemoryPolicy?.contextProtocol), ...(scope.storyMemoryPolicy?.contextProtocol ? { contextProtocol: scope.storyMemoryPolicy.contextProtocol } : {}), ...(scope.storyMemoryPolicy?.castDiscoveryEnabled === undefined ? {} : { castDiscoveryEnabled: scope.storyMemoryPolicy.castDiscoveryEnabled }), captureRecentWindow: scope.expectedBaseIdentity.recentWindowFingerprint !== undefined,
        ...(scope.expectedBaseIdentity.recentWindowTurns === undefined ? {} : { recentWindowTurns: scope.expectedBaseIdentity.recentWindowTurns }),
        captureStoryLedger: isHistoryCoverageContextProtocol(scope.storyMemoryPolicy?.contextProtocol),
        captureProtectedFacts: isHistoryCoverageContextProtocol(scope.storyMemoryPolicy?.contextProtocol) }
      : {})
  });
  if (scope.expectedBaseIdentity
    && stableStringify(resolved.baseIdentity) !== stableStringify(scope.expectedBaseIdentity)) {
    throw Object.assign(new Error("Generation authority no longer matches the enqueued identity."), {
      code: "authoritative_context_invalid",
      field: "context_settings"
    });
  }
  if (resolved.worldVersionId !== scope.worldVersionId) {
    throw new Error("Generation authority world version no longer matches the requested scope.");
  }
  const baseTurnNumber = resolved.baseIdentity.baseTurnNumber;
  const campaign = await client.query<{
    world_content: Record<string, unknown>; selected_character_id: string | null;
    character_profile: unknown; character_snapshot: unknown; character_profile_revision: number;
    initial_state_snapshot: unknown; scratchpad_private: string;
  }>(
    `SELECT /* generation_context_state */ wv.content AS world_content, c.selected_character_id,
            starting.character_profile, c.character_snapshot, starting.character_profile_revision,
            cs.initial_state_snapshot, cs.scratchpad_private
       FROM campaigns c
       JOIN world_versions wv ON wv.id = c.world_version_id AND wv.owner_user_id = c.owner_user_id
       JOIN campaign_state cs ON cs.campaign_id = c.id AND cs.owner_user_id = c.owner_user_id
       JOIN campaign_starting_profiles starting ON starting.campaign_id = c.id AND starting.owner_user_id = c.owner_user_id
      WHERE c.id = $1 AND c.owner_user_id = $2 AND c.world_version_id = $3`,
    [scope.campaignId, scope.ownerUserId, scope.worldVersionId]
  );
  const campaignRow = campaign.rows[0];
  if (!campaignRow) throw new Error("Generation authority campaign was not found.");
  const v3 = hasGenerationCharacterAuthority(resolved.baseIdentity);
  const currentContinuity = await loadCurrentContinuityCorrection(client, scope, baseTurnNumber, v3 ? { complete: true } : {});
  const acceptedState = baseTurnNumber > 0 ? await client.query<{ state_snapshot_private: unknown; model_metadata: Record<string, unknown> }>(
    `SELECT state_snapshot_private, model_metadata FROM turns
      WHERE owner_user_id = $1 AND campaign_id = $2 AND turn_number = $3`,
    [scope.ownerUserId, scope.campaignId, baseTurnNumber]
  ) : null;
  const latest = baseTurnNumber === 0 ? null : await client.query<{ action: string; narration: string; input_mode: "action" | "scene" }>(
    `SELECT turn_row.action, turn_row.input_mode, effective.effective_narration AS narration
       FROM effective_turn_narrations effective
       JOIN turns turn_row ON turn_row.id = effective.turn_id
        AND turn_row.owner_user_id = effective.owner_user_id AND turn_row.campaign_id = effective.campaign_id
      WHERE effective.owner_user_id = $1 AND effective.campaign_id = $2 AND effective.turn_number = $3`,
    [scope.ownerUserId, scope.campaignId, baseTurnNumber]
  );
  const worldCanon = typeof campaignRow.world_content.world === "object" && campaignRow.world_content.world !== null
    ? campaignRow.world_content.world as Record<string, unknown>
    : campaignRow.world_content;
  const sourceSnapshot = baseTurnNumber === 0 ? campaignRow.initial_state_snapshot : acceptedState?.rows[0]?.state_snapshot_private ?? currentContinuity;
  if (v3 && baseTurnNumber > 0 && !resolved.baseIdentity.baseTurnId) {
    throw Object.assign(new Error("The accepted turn authority is unavailable."), { code: "authoritative_context_invalid", field: "canonical_facts" });
  }
  const acceptedContinuity = v3
    ? currentContinuity ?? (baseTurnNumber === 0 ? materializeInitialGenerationContinuity(sourceSnapshot)
      : await loadAcceptedGenerationContinuity(client, scope, {
        turnId: resolved.baseIdentity.baseTurnId!, turnNumber: baseTurnNumber, snapshot: sourceSnapshot
      }))
    : materializeGenerationContinuity(sourceSnapshot);
  // Legacy snapshots may retain imported scratchpad text that was never
  // validated for prompt use. Only accepted generation output may carry a
  // scratchpad forward into a later provider request.
  const hasPromptSafeScratchpad = baseTurnNumber > 0
    && typeof acceptedState?.rows[0]?.model_metadata?.promptProtocolVersion === "string";
  const promptSafeContinuity = hasPromptSafeScratchpad
    ? acceptedContinuity
    : { ...acceptedContinuity, scratchpad: "" };
  // A state edit is the authoritative full runtime snapshot at its effective
  // turn, including trackers and event state as well as prose continuity.
  const continuity = currentContinuity === null
    ? promptSafeContinuity
    : currentContinuity;
  const optionalFactFrontier = isHistoryCoverageContextProtocol(scope.storyMemoryPolicy?.contextProtocol)
    ? await client.query<{ id: string; effective_turn_number: number }>(
      `SELECT id,effective_turn_number FROM campaign_state_edits
        WHERE owner_user_id=$1 AND campaign_id=$2 AND effective_turn_number <= $3
        ORDER BY effective_turn_number DESC,revision DESC LIMIT 1`,
      [scope.ownerUserId, scope.campaignId, baseTurnNumber]
    )
    : null;
  const optionalFactFrontierContinuity = optionalFactFrontier?.rows[0]
    ? await loadCurrentContinuityCorrection(client, scope, baseTurnNumber, { complete: true, latestAtOrBefore: true })
    : null;
  const capturedOptionalFactFrontier: GenerationOptionalFactFrontier | undefined = optionalFactFrontier?.rows[0]
    ? {
      stateEditId: optionalFactFrontier.rows[0].id,
      effectiveTurnNumber: optionalFactFrontier.rows[0].effective_turn_number,
      // `complete: true` preserves an intentionally empty correction and
      // withholds invalid source IDs before this immutable capture escapes.
      facts: optionalFactFrontierContinuity?.canonicalFacts.flatMap((fact) => fact.id ? [{ id: fact.id, content: fact.content }] : []) ?? []
    }
    : undefined;
  // Only a job frozen with the marker reads the situation, dated by its base turn. It stays out of the
  // base identity: V4 jobs are fenced by castFingerprint, other paths read it unfenced (R1c Ruling 2).
  // The timeline revision is deliberately the current one, not one frozen at enqueue: the V4 cast capture
  // reads the current timeline the same way, and castFingerprint is what fences a changed cast on that path.
  const pointOfViewSituation = scope.pointOfView
    ? await readPointOfViewSituationWithClient(client, { ownerUserId: scope.ownerUserId, campaignId: scope.campaignId }, {
      boundary: { turnNumber: baseTurnNumber, timelineRevision: await castTimelineRevision(client, scope) },
      ...(chosenCharacterId ? { characterId: chosenCharacterId } : {})
    })
    : null;
  // Who led which turns matters only when somebody other than the Starting Character leads or has led.
  const explainsLeaders = chosenCharacterId !== null && (!isStatusContextProtocol(scope.storyMemoryPolicy?.contextProtocol)
    || await involvesPointOfViewSwitch(client, { ownerUserId: scope.ownerUserId, campaignId: scope.campaignId }, { characterId: chosenCharacterId, baseTurnNumber }));
  const pointOfView = chosenCharacterId && explainsLeaders
    ? await readPointOfViewContext(client, { ownerUserId: scope.ownerUserId, campaignId: scope.campaignId }, { characterId: chosenCharacterId, baseTurnNumber })
    : null;
  return memoryGenerationAuthorityContextSchema.parse({
    authority: {
      rules: completeRules(worldCanon.rules ?? worldCanon.story_rules ?? ""),
      worldCanon,
      selectedCharacterId: chosenCharacterId ?? campaignRow.selected_character_id,
      ...(resolved.castSnapshot ? { castSnapshot: resolved.castSnapshot } : {}),
      ...(pointOfViewSituation ? { pointOfViewSituation } : {}),
      ...(pointOfView ? { pointOfViewHistory: pointOfView.history, recentLeaderIds: pointOfView.recentLeaderIds,
        ...(pointOfView.switch ? { pointOfViewSwitch: pointOfView.switch } : {}) } : {}),
      ...(hasGenerationCharacterAuthority(resolved.baseIdentity)
        ? { characterAuthority: resolved.pointOfViewAuthority ?? characterFictionAuthority(campaignRow.character_profile, campaignRow.character_snapshot),
          worldReferenceSource: { worldVersionId: scope.worldVersionId, worldContent: campaignRow.world_content } }
        : {}),
      currentContinuity: continuity,
      scratchpad: continuity?.scratchpad ?? "",
      openThreads: continuity?.openThreads ?? [],
      canonicalFacts: continuity.canonicalFacts,
      trackers: continuity.trackers,
      rpgStats: continuity.rpgStats,
      eventTriggers: continuity.eventTriggers,
      pendingEventTriggers: continuity.pendingEventTriggers,
      ...(resolved.storyLedger ? { storyLedger: resolved.storyLedger } : {}),
      ...(resolved.protectedFacts ? {
        protectedFacts: resolved.protectedFacts,
        protectedFactsOmitted: resolved.protectedFactsOmitted ?? 0,
        protectedFactsCoverage: resolved.protectedFactsCoverage,
      } : {}),
      ...(capturedOptionalFactFrontier ? { optionalFactFrontier: capturedOptionalFactFrontier } : {}),
      latestTurn: latest?.rows[0] ? {
        ...(v3 ? { inputMode: latest.rows[0].input_mode } : {}),
        action: stripMechanicsLeakage(latest.rows[0].action).text,
        narration: stripMechanicsLeakage(latest.rows[0].narration).text
      } : null
    },
    candidates: [],
    ...(resolved.recentTurns ? { recentTurns: resolved.recentTurns } : {}),
    baseIdentity: resolved.baseIdentity
  });
}

/** Rebind only selected parents to the effective accepted ledger. Combined
 * search text alone cannot distinguish a direction from an outcome. */
async function bindAcceptedTurnSources(
  client: DatabaseClient,
  scope: MemoryGenerationAuthorityScope,
  throughTurn: number,
  candidates: readonly GenerationContextCandidate[]
): Promise<readonly GenerationContextCandidate[]> {
  const ids = candidates.flatMap((record) => record.kind === "turn_fiction" && record.turnId ? [record.turnId] : []);
  if (!ids.length) return candidates;
  const result = await client.query<{ id: string; ordinal: number; inputMode: "action" | "scene"; action: string; narration: string }>(
    `SELECT t.id, t.turn_number AS ordinal, t.input_mode AS "inputMode", t.action, e.effective_narration AS narration
       FROM turns t
       JOIN campaigns c ON c.id=t.campaign_id AND c.owner_user_id=t.owner_user_id
       JOIN effective_turn_narrations e ON e.turn_id=t.id AND e.owner_user_id=t.owner_user_id AND e.campaign_id=t.campaign_id
      WHERE t.owner_user_id=$1 AND t.campaign_id=$2 AND c.world_version_id=$3
        AND t.turn_number < $4 AND t.id = ANY($5::uuid[])`,
    [scope.ownerUserId, scope.campaignId, scope.worldVersionId, throughTurn, ids]
  );
  const byId = new Map(result.rows.map((turn) => [turn.id, turn]));
  return candidates.map((candidate) => {
    if (candidate.kind !== "turn_fiction") return candidate;
    const turn = candidate.turnId && byId.get(candidate.turnId);
    if (turn && turn.ordinal === candidate.ordinal) {
      const { acceptedTurn } = acceptedTurnFictionSource(turn);
      if (acceptedTurn.acceptedNarration && acceptedTurnFictionDocument(acceptedTurn, candidate.ordinal) === candidate.content) {
        return { ...candidate, acceptedTurn };
      }
    }
    // Preserve the candidate identity for diagnostics. The planner excludes
    // stale or ambiguous documents from both whole and excerpt alternatives.
    return { ...candidate, sourceValidationFailed: true };
  });
}

/**
 * Reads optional, derived Chronicle candidates after authority has already
 * been captured. The cutoff comes from that immutable snapshot, so retrieval
 * remains campaign/world/base-turn isolated without holding authority locks
 * across provider I/O.
 */
export async function loadPostgresChronicleGenerationCandidatesContext(
  client: DatabaseClient,
  scope: MemoryGenerationAuthorityScope,
  authorityContext: MemoryGenerationAuthorityContext,
  dependencies: ChronicleGenerationTransactionDependencies,
  reservation?: GenerationHistoryReservation,
  options: Parameters<typeof loadPostgresChronicleGenerationCandidates>[3] = {},
): Promise<MemoryGenerationAuthorityContext> {
  const baseTurnNumber = Number(authorityContext.baseIdentity.baseTurnNumber);
  const useCapturedSceneHint = isHistoryCoverageContextProtocol(scope.storyMemoryPolicy?.contextProtocol);
  const retrieval = await loadPostgresChronicleGenerationCandidates(client, {
    ownerUserId: scope.ownerUserId,
    campaignId: scope.campaignId,
    worldVersionId: scope.worldVersionId,
    query: scope.query,
    throughTurnNumber: baseTurnNumber,
    ...(isGenerationBaseIdentityV5(authorityContext.baseIdentity) && authorityContext.baseIdentity.pointOfViewCharacterId
      ? { pointOfViewCharacterId: authorityContext.baseIdentity.pointOfViewCharacterId } : {}),
    ...(authorityContext.authority.castSnapshot ? { castSnapshot: castGenerationSnapshotSchema.parse(authorityContext.authority.castSnapshot) } : {}),
    ...(scope.retrievalBudgetTokens === undefined ? {} : { retrievalBudgetTokens: scope.retrievalBudgetTokens }),
    ...(scope.storyMemoryPolicy === undefined ? {} : { storyMemoryPolicy: scope.storyMemoryPolicy }),
    ...(useCapturedSceneHint ? { capturedSceneNarration: authorityContext.authority.latestTurn?.narration ?? "" } : {}),
    ...(reservation === undefined ? {} : { generationExclusions: reservation }),
    ...(authorityContext.authority.optionalFactFrontier === undefined ? {} : { optionalFactFrontier: authorityContext.authority.optionalFactFrontier })
  }, dependencies, options);
  const candidates: readonly GenerationContextCandidate[] = scope.storyMemoryPolicy && scope.historyRevision === 2
    ? await bindAcceptedTurnSources(client, scope, baseTurnNumber, retrieval.candidates)
    : retrieval.candidates;
  return {
    ...authorityContext,
    candidates,
    chronicleRetrieval: retrieval.chronicleRetrieval,
    ...(retrieval.selectionDiagnostics ? { chronicleSelectionDiagnostics: retrieval.selectionDiagnostics } : {})
  };
}

/**
 * Direct callers own their transaction, so they receive authority only. A
 * pool-backed caller can explicitly create the independent retrieval phase.
 */
export async function loadPostgresChronicleGenerationContext(
  client: DatabaseClient,
  scope: MemoryGenerationAuthorityScope,
): Promise<MemoryGenerationAuthorityContext> {
  return loadPostgresChronicleGenerationAuthorityContext(client, scope);
}
