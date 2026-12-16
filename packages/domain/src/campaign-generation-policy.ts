import type {
  CampaignPlayMode,
  CampaignTurnControlStyle,
  HistoricalCampaignTurnControlStyle,
  ResponseInvocationKey,
  ResponseInvocationKeyV2
} from "@infinite-quest/contracts";

export function normalizeHistoricalTurnControlStyle(
  style: HistoricalCampaignTurnControlStyle
): CampaignTurnControlStyle {
  return style === "flexible_auto" ? "flexible_action" : style;
}

export function campaignPlayModeForControlStyle(style: CampaignTurnControlStyle): CampaignPlayMode {
  return style === "flexible_scene" ? "story_only" : "legacy";
}

export function generationStagePolicy(mode: CampaignPlayMode): Readonly<{
  allowRpgAssessment: boolean;
  allowEventEvaluation: boolean;
  allowSceneCoverage: boolean;
}> {
  if (mode === "story_only") {
    return Object.freeze({
      allowRpgAssessment: false,
      allowEventEvaluation: false,
      allowSceneCoverage: false
    });
  }

  return Object.freeze({
    allowRpgAssessment: true,
    allowEventEvaluation: true,
    allowSceneCoverage: true
  });
}

/** The closure is frozen at enqueue; no later feature flag or policy reload may add an operation. */
export function responseContractInvocationClosure(input: Readonly<{
  streamingPrimary: boolean;
  storyOnly: boolean;
  continuityReview: "off" | "observe" | "enforce";
}>): readonly ResponseInvocationKey[] {
  return [
    "story:nonstream",
    ...(input.streamingPrimary ? ["story:stream" as const] : []),
    ...(input.storyOnly ? ["choices:nonstream" as const] : []),
    ...(input.continuityReview === "off" ? [] : ["continuity_review:nonstream" as const])
  ];
}

/** The v2 Story closure names every schema-producing call before the worker
 * measures, reserves, or dispatches its first provider body.  Repair calls
 * deliberately reuse the Story schema key but retain distinct invocation
 * audit operations. */
export function responseContractInvocationClosureV2(input: Readonly<{
  streamingPrimary: boolean;
  storyOnly: boolean;
  continuityReview: "off" | "observe" | "enforce";
}>): readonly ResponseInvocationKeyV2[] {
  const stages = generationStagePolicy(input.storyOnly ? "story_only" : "legacy");
  const keys: ResponseInvocationKeyV2[] = [...responseContractInvocationClosure(input)];
  if (stages.allowRpgAssessment) keys.push("rpg_assessment:nonstream");
  if (stages.allowEventEvaluation) keys.push("event_trigger_before:nonstream", "event_trigger_after:nonstream");
  if (stages.allowSceneCoverage) keys.push("scene_coverage:nonstream");
  if (stages.allowEventEvaluation) keys.push("event_coverage:nonstream");
  return keys;
}
