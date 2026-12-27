import { expect, it } from "vitest";
import { resolve } from "node:path";
import { historicalMigrations } from "../fixtures/historical-migrations.js";
import { createDatabasePool, initialOwnerId } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";

it("adopts the complete historical ledger without replaying SQL against tenant data", async () => {
  const pool = createDatabasePool(process.env.TEST_DATABASE_URL!);
  const directory = resolve("database/migrations");
  try {
    expect(await migrateDatabase(pool, historicalMigrations)).toHaveLength(133);
    const owner = await initialOwnerId(pool);
    const world = (await pool.query("INSERT INTO worlds(owner_user_id,title) VALUES($1,'Existing world') RETURNING id", [owner])).rows[0];
    await pool.query("UPDATE schema_migrations SET name='unexpected' WHERE name='0001_initial_nexus'");
    await expect(migrateDatabase(pool, directory)).rejects.toThrow();
    expect((await pool.query("SELECT name FROM schema_migrations")).rowCount).toBe(133);
    await pool.query("UPDATE schema_migrations SET name='0001_initial_nexus' WHERE name='unexpected'");
    expect(await migrateDatabase(pool, directory)).toEqual(["0134_cast_review_decisions", "0135_provider_routing_formats", "0136_cast_tracked_fields", "0137_turn_pov_character", "0138_cast_character_photos", "0139_campaign_character_settings", "0140_prepared_text_openrouter_error_type", "0141_lmstudio_structured_output", "0142_campaign_character_matching", "0143_story_only_v2", "0144_starting_character_cast_rows", "0145_campaign_starting_profiles_view", "0146_starting_profile_journal", "0147_character_portrait_image_targets", "0148_campaign_cast_flesh_out_jobs", "0149_campaign_cast_scene_pins", "0150_character_portrait_jobs", "0151_campaign_cast_auto_photos", "0152_world_character_photo_history", "0153_image_job_publication_deletion", "0154_cast_discovery_dismissed_failures", "0155_drop_campaign_character_profile_columns", "0156_text_provider_capacity_pools", "0157_campaign_tracking_provider", "0158_cast_scan_unattended", "0159_anthropic_provider_type", "0160_anthropic_structured_output", "0161_openai_provider_type", "0162_openai_structured_output", "0163_compatible_chat_settings", "0164_openai_responses_settings", "0165_manifest_routing", "0166_manifest_structured_output", "0167_illustration_cast", "0168_automatic_character_tracking", "0169_portraits_for_new_characters", "0170_illustration_reference_photos", "0171_auxiliary_provider_role", "0172_campaign_auxiliary_model", "0173_auxiliary_pictures_and_characters", "0174_campaign_tracking_default", "0175_picture_prompt_keeps_its_route", "0176_text_route_response_cache", "0177_interrupted_attempt_receipts"]);
    expect((await pool.query("SELECT name FROM schema_migrations ORDER BY name")).rows)
      .toEqual([{name:"0133_baseline"}, {name:"0134_cast_review_decisions"}, {name:"0135_provider_routing_formats"}, {name:"0136_cast_tracked_fields"}, {name:"0137_turn_pov_character"}, {name:"0138_cast_character_photos"}, {name:"0139_campaign_character_settings"}, {name:"0140_prepared_text_openrouter_error_type"}, {name:"0141_lmstudio_structured_output"}, {name:"0142_campaign_character_matching"}, {name:"0143_story_only_v2"}, {name:"0144_starting_character_cast_rows"}, {name:"0145_campaign_starting_profiles_view"}, {name:"0146_starting_profile_journal"}, {name:"0147_character_portrait_image_targets"}, {name:"0148_campaign_cast_flesh_out_jobs"}, {name:"0149_campaign_cast_scene_pins"}, {name:"0150_character_portrait_jobs"}, {name:"0151_campaign_cast_auto_photos"}, {name:"0152_world_character_photo_history"}, {name:"0153_image_job_publication_deletion"}, {name:"0154_cast_discovery_dismissed_failures"}, {name:"0155_drop_campaign_character_profile_columns"}, {name:"0156_text_provider_capacity_pools"}, {name:"0157_campaign_tracking_provider"}, {name:"0158_cast_scan_unattended"}, {name:"0159_anthropic_provider_type"}, {name:"0160_anthropic_structured_output"}, {name:"0161_openai_provider_type"}, {name:"0162_openai_structured_output"}, {name:"0163_compatible_chat_settings"}, {name:"0164_openai_responses_settings"}, {name:"0165_manifest_routing"}, {name:"0166_manifest_structured_output"}, {name:"0167_illustration_cast"}, {name:"0168_automatic_character_tracking"}, {name:"0169_portraits_for_new_characters"}, {name:"0170_illustration_reference_photos"}, {name:"0171_auxiliary_provider_role"}, {name:"0172_campaign_auxiliary_model"}, {name:"0173_auxiliary_pictures_and_characters"}, {name:"0174_campaign_tracking_default"}, {name:"0175_picture_prompt_keeps_its_route"}, {name:"0176_text_route_response_cache"}, {name:"0177_interrupted_attempt_receipts"}]);
    expect(await migrateDatabase(pool, directory)).toEqual([]);
    expect(await initialOwnerId(pool)).toBe(owner);
    expect((await pool.query("SELECT owner_user_id,title FROM worlds WHERE id=$1", [world.id])).rows)
      .toEqual([{owner_user_id:owner,title:"Existing world"}]);
  } finally { await pool.end(); }
});
