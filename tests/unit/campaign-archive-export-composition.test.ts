import { describe, expect, it } from "vitest";
import { z } from "zod";
import { campaignArchivePayloads } from "../../services/runtime/src/campaign-archive-export-composition.js";
import { canonicalArchiveJson } from "../../packages/contracts/src/archives.js";
import type { CampaignArchiveExportSnapshot } from "../../packages/database/src/campaign-archive-export-repository.js";
import { worldContentSchema } from "../../packages/contracts/src/world-library.js";
import { portableAcceptedGenerationPolicyProvenanceSchema } from "../../packages/contracts/src/campaign-generation-policy.js";

const runtimePolicy = {
  version: 1, playMode: "story_only", turnControlStyle: "flexible_scene", protocolVersion: "story-only-v1",
  prompts: { systemSupplement: "Private narrative supplement sentinel", systemSupplementHash: "a".repeat(64), choiceRepairSystem: "Private choice repair sentinel", choiceRepairSystemHash: "b".repeat(64) }
};

const snapshot: CampaignArchiveExportSnapshot = {
  ownerUserId: "55555555-5555-4555-8555-555555555555",
  campaign: {
    id: "11111111-1111-4111-8111-111111111111",
    world_id: "22222222-2222-4222-8222-222222222222",
    world_version_id: "33333333-3333-4333-8333-333333333333",
    version_number: 1,
    title: "Story archive",
    content: worldContentSchema.parse({ world: { title: "Story world" } }),
    character_profile: null,
    character_snapshot: null,
    selected_character_id: null,
    character_profile_revision: 0,
    revision: 0,
    legacy_settings: {},
    story_length_profile: "standard",
    story_context_budget_tokens: 32_000,
    turn_control_style: "flexible_scene",
    rpg_stats: [{ id: "dormant" }],
    default_triggers: [], event_triggers: [], pending_event_triggers: [{ id: "pending" }], trackers: [], scratchpad_private: ""
  },
  turns: [{
    id: "44444444-4444-4444-8444-444444444444", turn_number: 1, action: "Continue.", input_mode: "scene",
    input_mode_source: "explicit", narration: "The lamp brightens.", choices: [], custom_action_suggestion: "Wait.",
    image_prompt: "", image_url: "", mechanics_private: null, state_snapshot_private: {},
    model_metadata: { generationPolicy: runtimePolicy, providerType: "lm_studio", model: "synthetic-story-model" },
    generation_policy: runtimePolicy,
    accepted_at: new Date("2026-09-09T00:00:00.000Z")
  }],
  profileEdits: [], stateEdits: [], narrationCorrections: [], migrations: [], illustrationConfig: null,
  illustrationSets: [], illustrationSegments: [], costs: [], memories: [], summaries: [], legacyHistory: null, assets: { records: [], uniqueOriginals: [] }
};

const exportedPolicyFieldsSchema = z.object({
  formatVersion: z.literal(5),
  campaign: z.object({ firstAppearanceEligible: z.boolean() }),
  generationPolicyVersion: z.literal(1),
  settings: z.object({ turnControlStyle: z.literal("flexible_scene") }),
  turns: z.array(z.object({
    portableAcceptedGenerationPolicyProvenance: portableAcceptedGenerationPolicyProvenanceSchema,
    llmModelInfo: z.record(z.string(), z.unknown())
  })).length(1)
});

describe("campaign archive policy projection", () => {
  it("exports only typed campaign promotion provenance", () => {
    const source = structuredClone(snapshot);
    source.campaign.content = worldContentSchema.parse({ world: { title: "Story world" }, playableCharacters: [{ id: "one", name: "One", source: { type: "campaign-promotion", campaignId: "private-campaign-id" } }] });
    const payload = campaignArchivePayloads(source);
    expect(payload.world.content.playableCharacters[0]?.source).toEqual({ type: "campaign-promotion" });
    expect(JSON.stringify(payload)).not.toContain("private-campaign-id");
  });
  it("export includes povCharacterId when the turn has one, omits it when null", () => {
    const povCharacterId = "66666666-6666-4666-8666-666666666666";
    const exportedTurn = (turn: CampaignArchiveExportSnapshot["turns"][number]) =>
      (campaignArchivePayloads({ ...snapshot, turns: [turn] }).campaign as unknown as { turns: Record<string, unknown>[] }).turns[0]!;
    expect(exportedTurn({ ...snapshot.turns[0]!, pov_character_id: povCharacterId })).toMatchObject({ povCharacterId });
    for (const turn of [{ ...snapshot.turns[0]!, pov_character_id: null }, snapshot.turns[0]!]) {
      expect(Object.hasOwn(exportedTurn(turn), "povCharacterId")).toBe(false);
    }
  });
  it("export writes the three character settings only when one is non-default", () => {
    const settingsOf = (campaign: CampaignArchiveExportSnapshot["campaign"]) =>
      (campaignArchivePayloads({ ...snapshot, campaign }).campaign as unknown as { settings: Record<string, unknown> }).settings;
    expect(settingsOf({ ...snapshot.campaign, character_tracking: "track_and_use", auto_flesh_out_new_characters: true, auto_photo_new_characters: true }))
      .toMatchObject({ characterTracking: "track_and_use", autoFleshOutNewCharacters: true, autoPhotoNewCharacters: true });
    for (const key of ["characterTracking", "autoFleshOutNewCharacters", "autoPhotoNewCharacters"]) {
      expect(Object.hasOwn(settingsOf(snapshot.campaign), key)).toBe(false);
      expect(Object.hasOwn(settingsOf({ ...snapshot.campaign, character_tracking: null, auto_flesh_out_new_characters: false, auto_photo_new_characters: true }), key)).toBe(false);
    }
    // Any single non-default value writes all three keys.
    expect(settingsOf({ ...snapshot.campaign, auto_photo_new_characters: false }))
      .toMatchObject({ characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: false });
    expect(settingsOf({ ...snapshot.campaign, character_tracking: "track" }))
      .toMatchObject({ characterTracking: "track", autoFleshOutNewCharacters: false, autoPhotoNewCharacters: true });
  });
  it("keeps a campaign without character tracking data at payload v5, byte for byte, and bumps to v6 for each kind of such data", () => {
    const canonical = (source: CampaignArchiveExportSnapshot) => canonicalArchiveJson(campaignArchivePayloads(source).campaign);
    const version = (source: CampaignArchiveExportSnapshot) => (campaignArchivePayloads(source).campaign as unknown as { formatVersion: number }).formatVersion;
    const explicitDefaults: CampaignArchiveExportSnapshot = { ...snapshot,
      campaign: { ...snapshot.campaign, character_tracking: null, auto_flesh_out_new_characters: false, auto_photo_new_characters: true },
      turns: snapshot.turns.map(turn => ({ ...turn, pov_character_id: null })) };
    expect(version(snapshot)).toBe(5);
    expect(canonical(explicitDefaults)).toBe(canonical(snapshot));
    expect(version({ ...snapshot, turns: [{ ...snapshot.turns[0]!, pov_character_id: "66666666-6666-4666-8666-666666666666" }] })).toBe(6);
    expect(version({ ...snapshot, castPhotos: { formatVersion: 1, photos: [{ characterId: "66666666-6666-4666-8666-666666666666",
      assetId: "77777777-7777-4777-8777-777777777777", source: "library", setAt: "2026-11-30T00:00:00.000000Z" }] } })).toBe(6);
    expect(version({ ...snapshot, campaign: { ...snapshot.campaign, character_tracking: "off" } })).toBe(6);
    expect(version({ ...snapshot, campaign: { ...snapshot.campaign, auto_flesh_out_new_characters: true } })).toBe(6);
    expect(version({ ...snapshot, campaign: { ...snapshot.campaign, auto_photo_new_characters: false } })).toBe(6);
  });
  it("writes the matching settings and payload v7 only when one is non-default", () => {
    const exported = (campaign: CampaignArchiveExportSnapshot["campaign"]) =>
      campaignArchivePayloads({ ...snapshot, campaign }).campaign as unknown as { formatVersion: number; settings: Record<string, unknown> };
    const defaults = { ...snapshot.campaign, character_matching: null, non_character_rules: [] };
    expect(canonicalArchiveJson(exported(defaults))).toBe(canonicalArchiveJson(exported(snapshot.campaign)));
    expect(exported(defaults).formatVersion).toBe(5);
    for (const key of ["characterMatching", "nonCharacterRules"]) expect(Object.hasOwn(exported(defaults).settings, key)).toBe(false);
    const strict = exported({ ...defaults, character_matching: "strict" });
    expect(strict.formatVersion).toBe(7);
    expect(strict.settings).toMatchObject({ characterMatching: "strict", nonCharacterRules: [] });
    expect(Object.hasOwn(strict.settings, "characterTracking")).toBe(false);
    const rules = exported({ ...defaults, non_character_rules: ["the crowd"], character_tracking: "track" });
    expect(rules.formatVersion).toBe(7);
    expect(rules.settings).toMatchObject({ characterMatching: null, nonCharacterRules: ["the crowd"], characterTracking: "track" });
    expect(exported({ ...defaults, character_tracking: "track" }).formatVersion).toBe(6);
  });
  it("writes v5 with eligibility, the retained setting and safe accepted policy provenance", () => {
    const original = structuredClone(snapshot);
    const payload = campaignArchivePayloads(snapshot).campaign;
    const campaign = exportedPolicyFieldsSchema.parse(payload);
    expect(campaign.formatVersion).toBe(5);
    expect(campaign.campaign.firstAppearanceEligible).toBe(false);
    expect(campaign.generationPolicyVersion).toBe(1);
    expect(campaign.settings.turnControlStyle).toBe("flexible_scene");
    expect(campaign.turns[0]?.portableAcceptedGenerationPolicyProvenance).toEqual({
      version: 1, playMode: "story_only", turnControlStyle: "flexible_scene", protocolVersion: "story-only-v1"
    });
    expect(campaign.turns[0]?.llmModelInfo).toEqual({ providerType: "lm_studio", model: "synthetic-story-model" });
    expect(JSON.stringify(payload)).not.toContain("systemSupplement");
    expect(JSON.stringify(payload)).not.toContain(runtimePolicy.prompts.systemSupplement);
    expect(JSON.stringify(payload)).not.toContain(runtimePolicy.prompts.choiceRepairSystem);
    expect(snapshot).toEqual(original);
  });
});
