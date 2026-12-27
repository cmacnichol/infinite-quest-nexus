import { expect, it } from "vitest";
import { copyFile, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createDatabasePool, initialOwnerId } from "../../packages/database/src/pool.js";
import { migrateDatabase, pendingDatabaseMigrations } from "../../packages/database/src/migrate.js";

it("installs the baseline once, preserves the owner, and applies subsequent migrations in order", async () => {
  const pool = createDatabasePool(process.env.TEST_DATABASE_URL!);
  const directory = resolve("database/migrations");
  const nextRelease = await mkdtemp(join(tmpdir(), "iq-after-baseline-"));
  try {
    await copyFile(join(directory, "0133_baseline.sql"), join(nextRelease, "0133_baseline.sql"));
    expect(await migrateDatabase(pool, nextRelease)).toEqual(["0133_baseline"]);
    const owner = await initialOwnerId(pool);
    expect(await pendingDatabaseMigrations(pool, directory)).toEqual(["0134_cast_review_decisions", "0135_provider_routing_formats", "0136_cast_tracked_fields", "0137_turn_pov_character", "0138_cast_character_photos", "0139_campaign_character_settings", "0140_prepared_text_openrouter_error_type", "0141_lmstudio_structured_output", "0142_campaign_character_matching", "0143_story_only_v2", "0144_starting_character_cast_rows", "0145_campaign_starting_profiles_view", "0146_starting_profile_journal", "0147_character_portrait_image_targets", "0148_campaign_cast_flesh_out_jobs", "0149_campaign_cast_scene_pins", "0150_character_portrait_jobs", "0151_campaign_cast_auto_photos", "0152_world_character_photo_history", "0153_image_job_publication_deletion", "0154_cast_discovery_dismissed_failures", "0155_drop_campaign_character_profile_columns", "0156_text_provider_capacity_pools", "0157_campaign_tracking_provider", "0158_cast_scan_unattended", "0159_anthropic_provider_type", "0160_anthropic_structured_output", "0161_openai_provider_type", "0162_openai_structured_output", "0163_compatible_chat_settings", "0164_openai_responses_settings", "0165_manifest_routing", "0166_manifest_structured_output", "0167_illustration_cast", "0168_automatic_character_tracking", "0169_portraits_for_new_characters", "0170_illustration_reference_photos", "0171_auxiliary_provider_role", "0172_campaign_auxiliary_model", "0173_auxiliary_pictures_and_characters", "0174_campaign_tracking_default", "0175_picture_prompt_keeps_its_route", "0176_text_route_response_cache", "0177_interrupted_attempt_receipts"]);
    expect(await migrateDatabase(pool, directory)).toEqual(["0134_cast_review_decisions", "0135_provider_routing_formats", "0136_cast_tracked_fields", "0137_turn_pov_character", "0138_cast_character_photos", "0139_campaign_character_settings", "0140_prepared_text_openrouter_error_type", "0141_lmstudio_structured_output", "0142_campaign_character_matching", "0143_story_only_v2", "0144_starting_character_cast_rows", "0145_campaign_starting_profiles_view", "0146_starting_profile_journal", "0147_character_portrait_image_targets", "0148_campaign_cast_flesh_out_jobs", "0149_campaign_cast_scene_pins", "0150_character_portrait_jobs", "0151_campaign_cast_auto_photos", "0152_world_character_photo_history", "0153_image_job_publication_deletion", "0154_cast_discovery_dismissed_failures", "0155_drop_campaign_character_profile_columns", "0156_text_provider_capacity_pools", "0157_campaign_tracking_provider", "0158_cast_scan_unattended", "0159_anthropic_provider_type", "0160_anthropic_structured_output", "0161_openai_provider_type", "0162_openai_structured_output", "0163_compatible_chat_settings", "0164_openai_responses_settings", "0165_manifest_routing", "0166_manifest_structured_output", "0167_illustration_cast", "0168_automatic_character_tracking", "0169_portraits_for_new_characters", "0170_illustration_reference_photos", "0171_auxiliary_provider_role", "0172_campaign_auxiliary_model", "0173_auxiliary_pictures_and_characters", "0174_campaign_tracking_default", "0175_picture_prompt_keeps_its_route", "0176_text_route_response_cache", "0177_interrupted_attempt_receipts"]);
    expect(await pendingDatabaseMigrations(pool, directory)).toEqual([]);
    expect(await migrateDatabase(pool, directory)).toEqual([]);
    expect(await initialOwnerId(pool)).toBe(owner);

    for (const file of await readdir(directory)) await copyFile(join(directory, file), join(nextRelease, file));
    await writeFile(join(nextRelease, "9999_test.sql"), "CREATE TABLE baseline_test (id integer PRIMARY KEY);");
    expect(await pendingDatabaseMigrations(pool, nextRelease)).toEqual(["9999_test"]);
    expect(await migrateDatabase(pool, nextRelease)).toEqual(["9999_test"]);
    expect(await migrateDatabase(pool, nextRelease)).toEqual([]);
  } finally {
    await pool.end();
    await rm(nextRelease, { recursive: true, force: true });
  }
});
