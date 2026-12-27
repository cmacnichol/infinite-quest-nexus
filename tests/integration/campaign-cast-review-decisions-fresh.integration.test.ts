import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool } from "../../packages/database/src/pool.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("fresh cast review baseline", () => {
  const pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 2);
  afterAll(async () => { await pool.end(); });
  it("installs the baseline and decision migration together", async () => {
    expect(await migrateDatabase(pool, resolve("database/migrations"))).toEqual(["0133_baseline", "0134_cast_review_decisions", "0135_provider_routing_formats", "0136_cast_tracked_fields", "0137_turn_pov_character", "0138_cast_character_photos", "0139_campaign_character_settings", "0140_prepared_text_openrouter_error_type", "0141_lmstudio_structured_output", "0142_campaign_character_matching", "0143_story_only_v2", "0144_starting_character_cast_rows", "0145_campaign_starting_profiles_view", "0146_starting_profile_journal", "0147_character_portrait_image_targets", "0148_campaign_cast_flesh_out_jobs", "0149_campaign_cast_scene_pins", "0150_character_portrait_jobs", "0151_campaign_cast_auto_photos", "0152_world_character_photo_history", "0153_image_job_publication_deletion", "0154_cast_discovery_dismissed_failures", "0155_drop_campaign_character_profile_columns", "0156_text_provider_capacity_pools", "0157_campaign_tracking_provider", "0158_cast_scan_unattended", "0159_anthropic_provider_type", "0160_anthropic_structured_output", "0161_openai_provider_type", "0162_openai_structured_output", "0163_compatible_chat_settings", "0164_openai_responses_settings", "0165_manifest_routing", "0166_manifest_structured_output", "0167_illustration_cast", "0168_automatic_character_tracking", "0169_portraits_for_new_characters", "0170_illustration_reference_photos", "0171_auxiliary_provider_role", "0172_campaign_auxiliary_model", "0173_auxiliary_pictures_and_characters", "0174_campaign_tracking_default", "0175_picture_prompt_keeps_its_route", "0176_text_route_response_cache", "0177_interrupted_attempt_receipts"]);
    expect((await pool.query("SELECT to_regclass('campaign_cast_review_decisions') AS name")).rows[0].name).toBe("campaign_cast_review_decisions");
  });
});
