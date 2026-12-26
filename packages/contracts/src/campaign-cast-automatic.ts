import { z } from "zod";

/** Why character tracking cannot send requests now. Safe to show: it never holds a provider message or story text. */
export const castTrackingProblemSchema = z.enum([
  "provider_missing", "provider_unsupported", "manual_check_required", "model_unnamed",
  "schema_rejected", "schema_not_enforced", "invalid_answer", "model_mismatch", "output_limit", "runaway_output", "context_too_small", "provider_refused", "provider_not_allowed", "provider_unreachable", "check_running", "unexpected"
]);
export type CastTrackingProblem = z.infer<typeof castTrackingProblemSchema>;

/** What the problem means for a player, and what to do about it. */
export const CAST_TRACKING_PROBLEM_COPY: Readonly<Record<CastTrackingProblem, string>> = Object.freeze({
  provider_missing: "No text provider can be used. Choose a tracking provider in the character settings, or turn the story's provider on.",
  provider_unsupported: "This type of provider cannot track characters. Choose an OpenAI-compatible, OpenAI or OpenRouter provider in the character settings.",
  manual_check_required: "Nexus cannot check this OpenRouter model by itself. Choose an OpenRouter preset, or another tracking provider in the character settings.",
  model_unnamed: "The provider does not name one model. Choose a model in the provider's settings.",
  schema_rejected: "The server refused the answer form that character tracking needs. Choose another model or another tracking provider.",
  schema_not_enforced: "The server did not enforce the answer form that character tracking needs. On oMLX, install grammar support, or choose another tracking provider.",
  invalid_answer: "The model did not copy a short test text correctly. Choose another model or another tracking provider.",
  model_mismatch: "The server answered under another model name. Enter the name the server uses in the provider's settings.",
  output_limit: "The model reached its output limit before its answer was complete. Set the output limit in the provider's settings to 4,096 tokens or more, or choose another model.",
  runaway_output: "The model kept writing until its output limit and gave no usable answer. Choose another model. If this one thinks before it answers, turn that off.",
  context_too_small: "The context window in the provider's settings leaves no room for the story. Raise it, or lower the output limit.",
  provider_refused: "The provider refused the request. Check its key and its model in the provider's settings.",
  provider_not_allowed: "This installation may not connect to the provider's address. Add the address to PROVIDER_NETWORK_ALLOWLIST and restart Nexus, or enter another one in the provider's settings.",
  provider_unreachable: "The provider did not answer.",
  check_running: "Nexus is checking the model now. Try again in a moment.",
  unexpected: "Character tracking could not start. The server log has the reason."
});

/** Who tracks characters when a campaign leaves the choice to the default. */
export const campaignTrackingDefaultSchema = z.object({
  /** The Auxiliary model of this campaign. Null: there is none that it can use, so the story model tracks. */
  auxiliary: z.object({ providerProfileId: z.uuid(), name: z.string(), model: z.string() }).strict().nullable(),
  /** Why that model cannot track, so that the story model does. Null: it can. `check_running` also means that nobody checked it yet. */
  problem: castTrackingProblemSchema.nullable()
}).strict();
export type CampaignTrackingDefault = z.infer<typeof campaignTrackingDefaultSchema>;

/** Why the automatic scan of earlier turns is or is not at work. */
export const castAutomaticScanStateSchema = z.enum([
  /** Tracking is off for the campaign, or scans are off for the installation. */
  "off",
  "up_to_date",
  /** A scan exists that is not finished. Its own progress says how far it is. */
  "scanning",
  /** Starts by itself soon. */
  "waiting",
  /** A short test request checks whether the model can track characters. */
  "checking",
  /** `problem` says why. Tried again by itself. */
  "blocked",
  /** The player cancelled it. Only the player starts it again. */
  "stopped",
  /** The campaign was not played lately, so nothing starts without the player. */
  "idle"
]);
export type CastAutomaticScanState = z.infer<typeof castAutomaticScanStateSchema>;

export const castAutomaticScanSchema = z.object({
  state: castAutomaticScanStateSchema,
  /** Accepted turns whose characters were never read, or whose request got no answer. */
  untrackedTurns: z.number().int().nonnegative(),
  problem: castTrackingProblemSchema.nullable()
}).strict();
export type CastAutomaticScan = z.infer<typeof castAutomaticScanSchema>;
