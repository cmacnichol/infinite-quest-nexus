import { z } from "zod";
import { CAST_SCENE_SUGGESTION_SYSTEM_PROMPT_V1, type CastScope, type SceneSuggestion, type SceneSuggestionsRequest, type SceneSuggestionsResponse } from "../../../packages/contracts/src/index.js";
import { CampaignCastError, type CampaignCastWritePort, type CastSceneContext } from "../../../packages/application/src/campaign-cast/ports.js";
import { projectCastFictionText } from "../../../packages/domain/src/character-fiction-authority.js";
import { isNewSceneName } from "../../../packages/domain/src/cast-scene.js";
import { extractJsonObject } from "../../../packages/story-engine/src/output.js";
import { estimateStoryTokens } from "../../../packages/story-engine/src/token-estimate.js";
import { runAuthoringResponse } from "./authoring-response-adapter.js";
import { prepareDirectAuthoringTextExecution } from "./authoring-text-execution-preparation.js";
import { fitsTextExecution, runWithAuxiliary, UnusableAnswerError, type AuxiliaryTextSource } from "./auxiliary-text.js";
import { fleshOutWorld, shrinkFleshOutScene, type CastTextProviders } from "./cast-flesh-out.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";
import { castNameSample } from "./provider-world-generation-adapter.js";

const COUNT = 4, MAX_OUTPUT_TOKENS = 2048;
const outputSchema = z.object({ seeds: z.array(z.object({ name: z.string().trim().min(1).max(200), role: z.string().trim().min(1).max(2000), concept: z.string().trim().min(1).max(1000) }).strict()).max(8) }).strict();

/** Everything the provider sees: named fiction fields only, so stats, triggers and trackers cannot get in. */
export function buildSceneSuggestionInput(context: CastSceneContext, direction = "", available = Number.POSITIVE_INFINITY) {
  const input = { count: COUNT, direction: projectCastFictionText(direction, 2000), location: projectCastFictionText(context.location, 2000),
    existingNames: castNameSample(context.knownNames.map((name) => projectCastFictionText(name, 200)).filter(Boolean)), ...fleshOutWorld(context) };
  const tooLarge = () => estimateStoryTokens(CAST_SCENE_SUGGESTION_SYSTEM_PROMPT_V1 + JSON.stringify(input)) > available;
  while (input.existingNames.length > 20 && tooLarge()) input.existingNames.pop();
  shrinkFleshOutScene(input, tooLarge);
  return input;
}

export function readSceneSuggestions(context: Pick<CastSceneContext, "knownNames" | "nonCharacterRules">, output: z.infer<typeof outputSchema>): SceneSuggestion[] {
  const known = [...context.knownNames], suggestions: SceneSuggestion[] = [];
  for (const seed of output.seeds) {
    const name = projectCastFictionText(seed.name, 200), role = projectCastFictionText(seed.role, 2000), personality = projectCastFictionText(seed.concept, 1000);
    if (!name || !role || !personality || !isNewSceneName(name, known, context.nonCharacterRules)) continue;
    known.push(name); suggestions.push({ name, role, personality });
    if (suggestions.length === COUNT) break;
  }
  return suggestions;
}

/** New character for this scene. It writes nothing: the player adds the ones they choose. */
export function createSceneSuggestions(repository: Pick<CampaignCastWritePort, "sceneContext">, providers?: CastTextProviders) {
  const systemPrompt = CAST_SCENE_SUGGESTION_SYSTEM_PROMPT_V1;
  /** The whole process on one model: the request, one repair, and the names that are left. */
  async function suggest(scope: CastScope, context: CastSceneContext, direction: string | undefined, provider: RuntimeTextExecution, source: AuxiliaryTextSource): Promise<SceneSuggestion[]> {
    const prepared = await prepareDirectAuthoringTextExecution({ ownerUserId: scope.ownerUserId, execution: provider, ...(providers?.authoringTextPlans ? { options: providers.authoringTextPlans } : {}),
      operationPrompts: { castSuggestion: systemPrompt, castSuggestionRepair: systemPrompt }, campaign: { campaignId: scope.campaignId, operation: "cast_scene_suggestion" } });
    const available = Number.isFinite(provider.contextWindowTokens) ? Math.max(0, Math.floor(provider.contextWindowTokens * 0.9) - Math.min(provider.maxOutputTokens, MAX_OUTPUT_TOKENS)) : Number.POSITIVE_INFINITY;
    const wire = { systemPrompt, input: JSON.stringify(buildSceneSuggestionInput(context, direction, available)), responseFormatFallback: "forbid" as const, maxOutputTokens: MAX_OUTPUT_TOKENS };
    const output = await runAuthoringResponse({ stage: "character", request: (attempt) => {
      const request = { ...wire, ...(attempt.repair ? { recoveryInput: JSON.stringify({ issues: attempt.issues }) } : {}) };
      return prepared ? prepared.execute({ operation: attempt.repair ? "castSuggestionRepair" : "castSuggestion", request }) : provider.execute(request);
    }, parse: (content) => outputSchema.parse(extractJsonObject(content)), delay: async () => {}, transportRetryOwner: prepared ? "prepared_executor" : "outer" });
    const suggestions = readSceneSuggestions(context, output);
    // The page can show an empty list. The story model gets a chance to fill it first.
    if (source !== "story" && !suggestions.length) throw new UnusableAnswerError(["no_new_character"]);
    return suggestions;
  }
  return async (scope: CastScope, { direction, ...expected }: SceneSuggestionsRequest): Promise<SceneSuggestionsResponse> => {
    const context = await repository.sceneContext(scope, expected);
    if (!providers) throw new CampaignCastError("cast_discovery_unavailable");
    try {
      const resolved = await providers.resolveAuxiliaryText({ ownerUserId: scope.ownerUserId, campaignId: scope.campaignId, storyProviderProfileId: context.textProviderProfileId });
      const suggestions = await runWithAuxiliary({ resolved, context: { task: "cast_scene_suggestion", campaignId: scope.campaignId },
        fits: (execution) => fitsTextExecution(execution, { systemPrompt, input: JSON.stringify(buildSceneSuggestionInput(context, direction)), maxOutputTokens: MAX_OUTPUT_TOKENS }, providers.authoringTextPlans?.nativePresetPlansEnabled),
        run: (execution, source) => suggest(scope, context, direction, execution, source), unconfigured: () => new CampaignCastError("cast_discovery_unavailable") });
      return { boundary: context.boundary, castRevision: context.castRevision, suggestions };
    } catch (error) {
      if (error instanceof CampaignCastError) throw error;
      throw new CampaignCastError("cast_discovery_unavailable");
    }
  };
}
