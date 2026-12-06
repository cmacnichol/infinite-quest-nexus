import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createDatabasePool, initialOwnerId, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createInstanceSettingsRepository, readSettingsRevision } from "../../packages/database/src/instance-settings-repository.js";
import { createSeedPolicy, exportSettingsSeed } from "../../services/runtime/src/settings-operator.js";
import { createSettingsActivationGuard } from "../../services/runtime/src/settings-activation.js";
import { initializeLocalSingleUserSettings } from "../../services/runtime/src/local-single-user-settings.js";
import { loadActiveRuntimeSettings, loadDeploymentSettingsPolicy, projectRuntimeSettings, settingsDigest } from "../../services/runtime/src/instance-settings.js";
import { exportRollback } from "../../services/runtime/src/settings-rollback.js";
import { createInstanceSettingsHttpComposition } from "../../services/api/src/instance-settings-composition.js";
import { bootstrap } from "../helpers/instance-settings-runtime.js";
let pool: DatabasePool;
beforeAll(async () => { pool = createDatabasePool(process.env.TEST_DATABASE_URL!); await migrateDatabase(pool, resolve("database/migrations")); }, 60000);
afterAll(async () => { await pool?.end(); });
it("preserves an externally seeded installation only with its matching mounted policy", async () => {
  const config = { ...bootstrap(), role: "all" as const, instanceSettingsAccessMode: "local-single-user" as const };
  const seed = exportSettingsSeed(config);
  const policy = createSeedPolicy([seed], "00000000-0000-4000-8000-000000000001");
  const actor = { userId: await initialOwnerId(pool), cliReference: "existing-operator" };
  const repo = createInstanceSettingsRepository(pool, { activationGuard: createSettingsActivationGuard(policy) });
  await repo.seed({ installationId: policy.installationId, snapshot: seed.snapshot, seedDigest: seed.digest, policyDigest: settingsDigest(policy), actor });
  await repo.activate({ expectedActiveRevision: null, expectedRequestedRevision: "1", policyDigest: settingsDigest(policy), maintenanceReference: "existing/maintenance", actor });
  await repo.propose({ expectedRequestedRevision: "1", snapshot: { ...seed.snapshot, logLevel: "debug" }, policyDigest: settingsDigest(policy), actor, reason: "test" });
  await expect(initializeLocalSingleUserSettings(pool, config)).rejects.toThrow("settings_local_existing_installation");
  const directory = await mkdtemp(join(tmpdir(), "nexus-policy-"));
  try {
    const file = join(directory, "policy.json");
    await writeFile(file, JSON.stringify({ ...policy, installationId: "00000000-0000-4000-8000-000000000002" }));
    await expect(initializeLocalSingleUserSettings(pool, { ...config, instanceSettingsPolicyFile: file })).rejects.toThrow("settings_policy_mismatch");
    await writeFile(file, JSON.stringify(policy));
    expect(await initializeLocalSingleUserSettings(pool, { ...config, instanceSettingsPolicyFile: file })).toEqual(policy);
    expect(await repo.read()).toMatchObject({ activeRevision: "1", requestedRevision: "2", requested: { logLevel: "debug" } });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

describe("automatic matching on an installation seeded with it off", () => {
  const upgraded = { ...bootstrap(), role: "all" as const, instanceSettingsAccessMode: "local-single-user" as const, castAutoMatchEnabled: true };
  const environmentOff = { ...upgraded, castAutoMatchEnabled: false };
  type Config = typeof upgraded;

  /** One installation per test: the settings ledger is append-only. */
  async function withSeededInstallation(run: (database: DatabasePool) => Promise<void>, seed: Config = environmentOff) {
    const name = `iq_auto_match_${randomUUID().replaceAll("-", "")}`;
    await pool.query(`CREATE DATABASE ${name}`);
    const url = new URL(process.env.TEST_DATABASE_URL!); url.pathname = `/${name}`;
    const database = createDatabasePool(url.toString());
    try {
      await migrateDatabase(database, resolve("database/migrations"));
      await initializeLocalSingleUserSettings(database, seed);
      await run(database);
    } finally { await database.end(); await pool.query(`DROP DATABASE ${name}`); }
  }
  /** The same steps as a process start. */
  async function start(database: DatabasePool, config: Config & { instanceSettingsPolicyFile?: string | undefined }) {
    const policy = await initializeLocalSingleUserSettings(database, config);
    const running = await loadActiveRuntimeSettings(database, config, policy);
    const actor = { userId: await initialOwnerId(database), localSingleUser: true as const };
    const ui = createInstanceSettingsHttpComposition(database, config, running.config, { loadDeploymentSettingsPolicy, projectRuntimeSettings, settingsDigest, localPolicy: policy });
    return { policy, running, autoMatch: running.config.castAutoMatchEnabled, view: () => ui.settings.read(),
      save: async (changes: Record<string, unknown>) => ui.settings.patch({ expectedRequestedRevision: (await ui.settings.read()).requestedRevision, changes, reason: "test" }, actor),
      activate: async () => {
        const repository = createInstanceSettingsRepository(database, { activationGuard: createSettingsActivationGuard(policy, { implicitLocal: true }) });
        const state = await repository.read();
        await repository.activate({ expectedActiveRevision: state.activeRevision, expectedRequestedRevision: state.requestedRevision!, expectedEpoch: state.activationEpoch, policyDigest: settingsDigest(policy), maintenanceReference: "auto-match-test", actor });
      } };
  }
  const stored = async (database: DatabasePool) => (await database.query("SELECT revision::text,snapshot->'castAutoMatchEnabled' AS value,policy_digest FROM instance_settings_revisions ORDER BY revision")).rows;
  const changedKeys = async (database: DatabasePool, revision: string) =>
    (await database.query("SELECT changed_keys FROM instance_settings_events WHERE revision=$1 AND kind='proposal'", [revision])).rows[0].changed_keys;

  it("reads as on after the upgrade and rewrites nothing", () => withSeededInstallation(async database => {
    const before = await stored(database);
    expect(before).toMatchObject([{ revision: "1", value: false }]);
    const app = await start(database, upgraded);
    expect(app.autoMatch).toBe(true);
    expect(await stored(database)).toEqual(before);
    expect(app.running.policyDigest).toBe(before[0].policy_digest);
    const view = await app.view();
    expect(view).toMatchObject({ activationStatus: "active", active: { castAutoMatchEnabled: true }, requested: { castAutoMatchEnabled: true }, resetDefaults: { castAutoMatchEnabled: true } });
    expect(view.fields.find(field => field.key === "castAutoMatchEnabled")).toMatchObject({ effectiveValue: true, lockReason: null });
    expect(await exportRollback(database, upgraded, app.policy)).toMatchObject({ effectiveDigest: app.running.effectiveDigest, environment: { CAST_AUTO_MATCH_ENABLED: "true" } });
  }));

  it("stays off while the environment says false, and the panel can still turn it on", () => withSeededInstallation(async database => {
    const app = await start(database, environmentOff);
    expect(app.autoMatch).toBe(false);
    const view = await app.view();
    expect(view).toMatchObject({ requested: { castAutoMatchEnabled: false }, resetDefaults: { castAutoMatchEnabled: false } });
    expect(view.fields.find(field => field.key === "castAutoMatchEnabled")).toMatchObject({ effectiveValue: false, lockReason: null });
    await app.save({ castAutoMatchEnabled: true });
    expect((await start(database, environmentOff)).autoMatch).toBe(false);
    await app.activate();
    expect((await start(database, environmentOff)).autoMatch).toBe(true);
  }));

  it("turns off from the panel only at activation and stays off across restarts", () => withSeededInstallation(async database => {
    const app = await start(database, upgraded);
    const pending = await app.save({ castAutoMatchEnabled: false });
    expect(pending).toMatchObject({ activationStatus: "restart_required", active: { castAutoMatchEnabled: true }, requested: { castAutoMatchEnabled: false } });
    expect(await changedKeys(database, "2")).toEqual(["castAutoMatchEnabled"]);
    expect((await start(database, upgraded)).autoMatch).toBe(true);
    await app.activate();
    const restarted = await start(database, upgraded);
    expect(restarted.autoMatch).toBe(false);
    await restarted.save({ logLevel: "debug" });
    await restarted.activate();
    expect((await start(database, upgraded)).autoMatch).toBe(false);
    // An operator rollback to the untouched seed restores the value that seed was running with.
    expect((await readSettingsRevision(database, "1", false, true)).castAutoMatchEnabled).toBe(true);
    expect((await readSettingsRevision(database, "3", false, true)).castAutoMatchEnabled).toBe(false);
  }));

  it("stays on after another setting is saved, until the environment says false", () => withSeededInstallation(async database => {
    const app = await start(database, upgraded);
    await app.save({ logLevel: "debug" });
    await app.activate();
    expect(await changedKeys(database, "2")).toEqual(["logLevel"]);
    expect((await start(database, upgraded)).autoMatch).toBe(true);
    expect((await start(database, environmentOff)).autoMatch).toBe(false);
    expect((await start(database, upgraded)).autoMatch).toBe(true);
  }));

  it("follows a mounted policy instead of the upgrade", () => withSeededInstallation(async database => {
    const { policy } = await start(database, upgraded);
    const directory = await mkdtemp(join(tmpdir(), "nexus-policy-"));
    try {
      const file = join(directory, "policy.json");
      await writeFile(file, JSON.stringify(policy));
      const managed = await start(database, { ...upgraded, instanceSettingsPolicyFile: file });
      expect(managed.autoMatch).toBe(false);
      expect(managed.running.policyDigest).toBe((await stored(database))[0].policy_digest);
      expect((await managed.view()).fields.find(field => field.key === "castAutoMatchEnabled")).toMatchObject({ effectiveValue: false, lockReason: "deployment_disabled" });
    } finally { await rm(directory, { recursive: true, force: true }); }
  }));

  it("honors an environment false added after a new installation was seeded with it on", () => withSeededInstallation(async database => {
    expect((await start(database, upgraded)).autoMatch).toBe(true);
    expect((await start(database, environmentOff)).autoMatch).toBe(false);
  }, upgraded));
});
