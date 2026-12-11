# Complete Campaign Scan, Release A: Provider Selection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A campaign can name a provider profile for character tracking. New turns and history scans use it, a scan can name a different one, and a slow provider neither times out at five minutes nor takes capacity from story generation.

**Architecture:**
- **Deadline.** Tracking freezes the provider profile's own request deadline, never less than today's 300 seconds. The reader accepts the wider range first.
- **Capacity.** The shared lease table gains a pool key. A profile with a tracking concurrency limit gets its own pool; every other request stays in the shared pool.
- **Campaign setting.** One nullable column, `campaigns.character_tracking_provider_profile_id`. One resolver in the provider composition turns it into a text execution. The three places that prepare tracking work call that resolver before they fall back to the story provider.
- **Scan request.** Preview and start accept an optional `providerProfileId`, which goes to the same resolver.

**Tech Stack:** TypeScript ESM, Zod v4 contracts, PostgreSQL, Fastify routes, Vitest unit and integration suites, VitePress docs.

**Parent plan:** [Complete Campaign Scan](2026-12-10-complete-campaign-scan.md), Release A.

## Rulings made while planning

1. **The setting is a provider profile, with no separate model.** A campaign's story provider is also only a profile id; the profile names its model or preset. A user who wants another model for tracking makes another profile.
2. **Tracking concurrency is a key in the profile's `configuration`, not a column.** The frozen admission already copies `configuration`, so the limit travels with each job and older binaries read the snapshot unchanged.
3. **A tracking provider that is set but unusable gives `admission_unavailable`. It does not fall back to the story provider.**
   - **Why:** a silent fallback spends on the provider the user moved tracking away from.
   - **How the user recovers:** fix or enable the profile and use **Retry character tracking**, or clear the setting.
4. **Deleting a profile clears the setting on every campaign that used it**, as it does for the story provider today. Those campaigns return to the story provider.
5. **A Campaign Archive does not carry the setting.** It does not carry the story provider either: profile ids mean nothing in another installation. Branch, transfer and System Archive carry it, as they carry `text_provider_profile_id`.
6. **Only `openrouter` and `openai_compatible` text profiles can track characters.** `prepareCastDiscoveryExecution` already refuses every other type, including `lmstudio`. A local model is used through an `openai_compatible` profile that points at its server. Enabling the `lmstudio` type is out of scope.
7. **Task 1 ships before Task 2, in its own deployment.** See *Rollback boundary*.
8. **Release A adds one campaign-screen control: the tracking provider picker** (Task 9, added at the user's request on 2026-12-10). It sits in the existing **Character tracking and matching** section, which Nexus and web-next share. The scan's own provider choice stays API-only until Release D; a scan started from **Scan earlier story** uses the campaign's tracking provider.
9. **The picker saves at once**, like every other control in that section. It is not behind the cast editing gate, because the setting only chooses a provider.

## Global Constraints

- **Accepted deadlines:** 30000, 120000, and any whole number of milliseconds from 300000 to 3600000. The upper bound is the profile's own maximum.
- **Frozen deadline:** `max(300000, profile.requestTimeoutMs)`.
- **Job lease:** the claim sets it to the frozen deadline plus 60 seconds (`campaign-cast-job-repository.ts`, `claim`). With a 60-minute deadline, a worker that dies holds that campaign's tracking for up to 61 minutes. This is accepted; do not change the lease rule here.
- **Pool key:** `tracking:<providerProfileId>`. NULL is the shared pool. The limit is `configuration.trackingConcurrency`, an integer from 1 to 1000.
- **Only `cast_discovery` requests use a profile pool.** Story, choices, review, Flesh out and every other text request stay in the shared pool, also when they use the same profile.
- **The shared capacity exists only while character discovery is enabled** (`createInternals` in `provider-application-composition.ts`). Do not change that.
- **Frozen per admission and per scan:** profile id, plan, deadline, configuration. A later change to the campaign setting or the profile affects new admissions and new scans only.
- **Gates are unchanged:** scans need `CAST_BACKFILL_ENABLED` with editing and discovery; new-turn tracking needs discovery and the campaign's Character tracking level.
- **Migrations:** `0156` and `0157` were the next free numbers on 2026-12-10. Other sessions add migrations; take the next free numbers when the work starts and rename accordingly.
- **Work in a worktree:** `git worktree add .claude/worktrees/scan-release-a origin/main`. Other sessions use the main checkout.
- **Commands:**
  - Unit: `pnpm vitest run <files>`.
  - Integration: set `INFINITEQUEST_TEST_DATABASE_URL`, then `pnpm vitest run --config vitest.integration.config.ts <files>`.
  - Types: `pnpm check`. Docs: `pnpm --dir docs build`.

## Rollback boundary

**The first admission or scan frozen with a deadline above 300 seconds.** A binary without Task 1 calls `readCastDiscoveryExecution` inside `claim` and `scheduleNext`. That function throws on the unknown deadline. The claim query picks the same job on every tick, so the character tracking lane stops for every campaign, not only the one with the slow profile.

- Deploy Task 1 alone first and verify no older image remains.
- After Task 2 ships, roll back only to a binary that has Task 1.
- Before Task 2 ships there is no boundary: no profile deadline reaches a snapshot.

Two smaller ones:
- **System Archive.** An archive of a campaign with the setting carries a new key (Task 6). A binary without Task 6 refuses that archive. Archives of campaigns without the setting keep their bytes.
- **Down migrations.** `0157` down refuses while any campaign has the setting. `0156` down deletes leases, which are operational.

## Review Focus

1. **A profile with a 60-second deadline.** Tracking must still freeze 300 seconds (Task 2).
2. **A story request while a slow tracking request holds its profile pool.** The story request must take a shared lease at once (Tasks 3 and 4).
3. **Two workers and a profile pool of one.** The second waits; it does not fail and does not spend an attempt before it is dispatched (Task 4).
4. **The tracking profile is disabled between the campaign update and the next turn.** The story turn commits; tracking records `admission_unavailable` (Task 7).
5. **A scan request names another owner's profile.** It is refused as `cast_invalid_request`, and the response does not say whether the id exists (Task 8).
6. **Replay of a scan start with the same key and a different profile.** `cast_idempotency_conflict` (Task 8).
7. **Branch and transfer of a campaign with the setting, and deletion of the profile afterwards.** Both copies return to the story provider (Task 6).

## File structure

| File | Responsibility |
| --- | --- |
| Modify `packages/contracts/src/campaign-cast-discovery.ts` | Accepted deadline range |
| Modify `services/runtime/src/campaign-cast-discovery-adapter.ts` | Freeze the profile deadline; pass the capacity pool |
| Create `database/migrations/0156_text_provider_capacity_pools.sql` | `pool_key` on leases |
| Modify `packages/database/src/text-provider-capacity-repository.ts` | Count leases per pool |
| Modify `services/runtime/src/text-provider-capacity.ts` | Pool option on a permit |
| Modify `services/runtime/src/prepared-text-executor.ts` | Hand the pool to the permit |
| Modify `packages/contracts/src/provider-profile-view.ts`, `packages/application/src/providers/use-cases.ts` | `trackingConcurrency` as a safe configuration key |
| Modify `apps/web-next/src/settings/provider-editor.html`, `provider-editor.js` | Concurrency field |
| Create `database/migrations/0157_campaign_tracking_provider.sql` | Campaign column |
| Modify `packages/contracts/src/world-library.ts`, `client-api.ts`, `system-archives.ts` | Setting in update, read and archive shapes |
| Modify `packages/database/src/world-repository.ts`, `campaign-state-repository.ts`, `campaign-transfer-character-repository.ts`, `provider-repository.ts` | Write, read, branch, transfer, profile deletion |
| Modify `packages/database/src/system-archive-export-repository.ts`, `system-archive-import-repository.ts`, `packages/application/src/system-archives/portability-registry.ts` | System Archive |
| Modify `services/runtime/src/provider-application-composition.ts` | `resolveCastTrackingExecution` |
| Modify `services/runtime/src/generation-executor-adapter.ts`, `campaign-cast-composition.ts`, `campaign-cast-backfill-composition.ts` | Call the resolver |
| Modify `packages/contracts/src/campaign-cast-backfill.ts` | `providerProfileId` on the scan request; deadline on the preview |
| Create `packages/client-core/src/characters/tracking-provider.ts` | Picker options and copy |
| Modify `apps/web/src/character-editor/character-settings-view.ts` | The picker, in the shared section |
| Modify `apps/web/src/nexus.js`, `apps/web-next/src/settings/campaign-editor.ts`, `apps/web-next/src/campaign-editor-api.ts` | Hand the provider list and the campaign's value to the section |
| Modify `docs/runbooks/campaign-cast.md`, `docs/runbooks/deployment.md`, `docs/nexus-guide/providers/text.md` | Operations and user docs |

---

### Task 1: Accept the wider deadline range

Ships alone, first.

**Files:**
- Modify: `packages/contracts/src/campaign-cast-discovery.ts` (`isCastDiscoveryTimeout`)
- Test: `tests/unit/campaign-cast-discovery.test.ts`

**Interfaces:**
- Produces: `CAST_DISCOVERY_MAX_TIMEOUT_MS = 3600000`; `isCastDiscoveryTimeout` unchanged in name and signature.
- Consumers that need no change: `readCastDiscoveryExecution` (job repository) and `createCastDiscoveryExtractor` (adapter) both call it.

- [ ] **Step 1: Write the failing test**

```ts
it.each([30000, 120000, 300000, 300001, 1200000, 3600000])("accepts a %i ms deadline", value =>
  expect(isCastDiscoveryTimeout(value)).toBe(true));
it.each([0, 29999, 60000, 299999, 3600001, 300000.5, "300000", null])("refuses %s", value =>
  expect(isCastDiscoveryTimeout(value)).toBe(false));
```

- [ ] **Step 2: Run** `pnpm vitest run tests/unit/campaign-cast-discovery.test.ts`. Expected: FAIL on 300001, 1200000 and 3600000.
- [ ] **Step 3: Implement**

```ts
export const CAST_DISCOVERY_TIMEOUT_MS = 300000;
export const CAST_DISCOVERY_MAX_TIMEOUT_MS = 3600000;
// Existing durable jobs retain their original frozen execution policy. A newer one freezes the provider profile's deadline.
export function isCastDiscoveryTimeout(value: unknown): value is number {
  return value === 30000 || value === 120000
    || (Number.isSafeInteger(value) && (value as number) >= CAST_DISCOVERY_TIMEOUT_MS && (value as number) <= CAST_DISCOVERY_MAX_TIMEOUT_MS);
}
```

- [ ] **Step 4: Run** the test again, then `pnpm vitest run tests/unit -t "cast discovery"`. Expected: PASS.
- [ ] **Step 5: Add to `docs/runbooks/deployment.md`** a section *Complete Campaign Scan reader rollout* with the text of *Rollback boundary* above.
- [ ] **Step 6: Commit** `feat(cast): accept tracking deadlines up to the provider profile maximum`

---

### Task 2: Freeze the profile's deadline

**Files:**
- Modify: `services/runtime/src/campaign-cast-discovery-adapter.ts` (`prepareCastDiscoveryExecution`, line 37)
- Test: `tests/unit/campaign-cast-discovery-adapter.test.ts`

- [ ] **Step 1: Write the failing tests.** The file's fixture profile has `requestTimeoutMs: 120000` and an existing test expects the saved plan to hold 300000. Keep that test and add:

```ts
it("freezes a profile deadline longer than five minutes", async () => {
  const saved = await prepareCastDiscoveryExecution({ ...input, execution: { ...input.execution, requestTimeoutMs: 1_200_000 } });
  expect(saved.plan).toMatchObject({ requestTimeoutMs: 1_200_000 });
});
it("never freezes less than five minutes", async () => {
  const saved = await prepareCastDiscoveryExecution({ ...input, execution: { ...input.execution, requestTimeoutMs: 60_000 } });
  expect(saved.plan).toMatchObject({ requestTimeoutMs: 300_000 });
});
```

Use the fixture and argument names the file already has for `input`.

- [ ] **Step 2: Run** `pnpm vitest run tests/unit/campaign-cast-discovery-adapter.test.ts`. Expected: the first new test FAILS with 300000.
- [ ] **Step 3: Implement**

```ts
const execution = { ...input.execution, requestTimeoutMs: Math.max(CAST_DISCOVERY_TIMEOUT_MS, input.execution.requestTimeoutMs) };
```

- [ ] **Step 4: Run** the file. Expected: PASS.
- [ ] **Step 5: Integration check.** In `tests/integration/campaign-cast-discovery.integration.test.ts`, add a case that enqueues a job whose snapshot holds a 1200000 ms deadline, claims it and asserts `lease_expires_at` is about 1260 seconds ahead.
- [ ] **Step 6: Commit** `feat(cast): track characters with the provider profile's request deadline`

---

### Task 3: Capacity pools in the lease table

**Files:**
- Create: `database/migrations/0156_text_provider_capacity_pools.sql`
- Modify: `packages/database/src/text-provider-capacity-repository.ts`
- Modify: `services/runtime/src/text-provider-capacity.ts`
- Test: `tests/unit/text-provider-capacity.test.ts`, `tests/integration/text-provider-capacity.integration.test.ts`

**Interfaces:**
- Repository: `tryAcquire(limit: number, leaseMs: number, poolKey?: string | null): Promise<string | null>`
- Runtime: `PermitOptions` gains `pool?: Readonly<{ key: string; limit: number }>`.

- [ ] **Step 1: Migration**

```sql
-- Up Migration
-- A lease belongs to the shared pool (NULL) or to one provider profile's character tracking pool.
ALTER TABLE text_provider_capacity_leases ADD COLUMN pool_key text
  CONSTRAINT text_provider_capacity_leases_pool_key_check CHECK (pool_key IS NULL OR length(pool_key) BETWEEN 1 AND 200);
CREATE INDEX text_provider_capacity_leases_pool_idx ON text_provider_capacity_leases (pool_key);

-- Down Migration
-- Leases are operational and expire on their own; a pooled one has no meaning without the column.
DELETE FROM text_provider_capacity_leases WHERE pool_key IS NOT NULL;
DROP INDEX text_provider_capacity_leases_pool_idx;
ALTER TABLE text_provider_capacity_leases DROP COLUMN pool_key;
```

- [ ] **Step 2: Write the failing integration tests**

```ts
it("counts each pool on its own", async () => {
  expect(await repository.tryAcquire(1, 60_000)).not.toBeNull();            // shared pool is now full
  expect(await repository.tryAcquire(1, 60_000)).toBeNull();
  const pooled = await repository.tryAcquire(1, 60_000, "tracking:a");
  expect(pooled).not.toBeNull();                                            // the profile pool is separate
  expect(await repository.tryAcquire(1, 60_000, "tracking:a")).toBeNull();
  expect(await repository.tryAcquire(1, 60_000, "tracking:b")).not.toBeNull();
  await repository.release(pooled!);
  expect(await repository.tryAcquire(1, 60_000, "tracking:a")).not.toBeNull();
});
it("a full profile pool does not fill the shared pool", async () => {
  await repository.tryAcquire(1, 60_000, "tracking:a");
  expect(await repository.tryAcquire(1, 60_000)).not.toBeNull();
});
```

- [ ] **Step 3: Run** the integration file. Expected: FAIL, the third argument is ignored.
- [ ] **Step 4: Implement the repository.** Keep the one advisory lock; the transaction is short.

```ts
async tryAcquire(limit: number, leaseMs: number, poolKey: string | null = null): Promise<string | null> {
  // existing range checks, plus:
  if (poolKey !== null && (poolKey.length < 1 || poolKey.length > 200)) throw new RangeError("Invalid text provider capacity pool");
  return withTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('infinite-quest:text-provider-capacity', 0))");
    await client.query("DELETE FROM text_provider_capacity_leases WHERE expires_at <= clock_timestamp()");
    const count = await client.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM text_provider_capacity_leases WHERE pool_key IS NOT DISTINCT FROM $1", [poolKey]);
    if (count.rows[0]!.count >= limit) return null;
    const id = randomUUID();
    await client.query(
      "INSERT INTO text_provider_capacity_leases(id, expires_at, pool_key) VALUES ($1, clock_timestamp() + $2 * interval '1 millisecond', $3)",
      [id, leaseMs, poolKey]);
    return id;
  });
}
```

- [ ] **Step 5: Write the failing unit test** for the runtime wrapper, with the fake repository the file already uses:

```ts
it("acquires from the named pool with that pool's limit", async () => {
  const capacity = createSharedTextProviderCapacity(repository, 2);
  await capacity.withPermit({ timeoutMs: 1000, pool: { key: "tracking:a", limit: 1 } }, async () => undefined);
  expect(repository.tryAcquire).toHaveBeenCalledWith(1, expect.any(Number), "tracking:a");
});
it("uses the shared limit and no key without a pool", async () => {
  const capacity = createSharedTextProviderCapacity(repository, 2);
  await capacity.withPermit({ timeoutMs: 1000 }, async () => undefined);
  expect(repository.tryAcquire).toHaveBeenCalledWith(2, expect.any(Number), null);
});
```

- [ ] **Step 6: Implement the wrapper.** In `text-provider-capacity.ts`:

```ts
type CapacityRepository = Readonly<{
  tryAcquire(limit: number, leaseMs: number, poolKey: string | null): Promise<string | null>;
  release(id: string): Promise<void>;
}>;
type PermitOptions = Readonly<{ timeoutMs: number; signal?: AbortSignal; pool?: Readonly<{ key: string; limit: number }> }>;
// in withPermit:
lease = await repository.tryAcquire(options.pool?.limit ?? limit, Math.max(1, deadline - Date.now()) + 5000, options.pool?.key ?? null);
```

`execute` is unchanged: a request that already holds a permit keeps it.

- [ ] **Step 7: Run** both files and `pnpm vitest run --config vitest.integration.config.ts tests/integration/migrations.integration.test.ts`. Expected: PASS.
- [ ] **Step 8: Commit** `feat(providers): text capacity leases can belong to a pool`

---

### Task 4: Profile tracking concurrency

**Files:**
- Modify: `packages/contracts/src/provider-profile-view.ts` (`safeProviderConfigurationSchema`)
- Modify: `packages/application/src/providers/use-cases.ts` (`isSafeConfigurationEntry`)
- Modify: `services/runtime/src/prepared-text-executor.ts` and the file that declares `PreparedAuthoringTextExecutor`'s execution input (`authoring-text-execution-preparation.ts`)
- Modify: `services/runtime/src/campaign-cast-discovery-adapter.ts` (`createCastDiscoveryExtractor`)
- Test: `tests/unit/campaign-cast-discovery-adapter.test.ts`, the unit test that covers `toSafeProviderConfiguration`, `tests/unit/client-api-contracts.test.ts`

**Interfaces:**
- Configuration key: `trackingConcurrency?: number`, a whole number from 1 to 1000. Absent means the shared pool.
- Executor execution input gains `capacityPool?: Readonly<{ key: string; limit: number }>`.

- [ ] **Step 1: Write the failing tests**

```ts
// safe configuration
it.each([1, 4, 1000])("keeps trackingConcurrency %i", value =>
  expect(toSafeProviderConfiguration({ trackingConcurrency: value })).toEqual({ trackingConcurrency: value }));
it.each([0, 1001, 1.5, "2", null])("drops trackingConcurrency %s", value =>
  expect(toSafeProviderConfiguration({ trackingConcurrency: value })).toEqual({}));

// extractor
it("sends a tracking request through the profile's pool", async () => {
  await extractor.extract(claimWith({ configuration: { trackingConcurrency: 1 } }));
  expect(executor.execute).toHaveBeenCalledWith(expect.objectContaining({
    capacityPool: { key: `tracking:${PROFILE_ID}`, limit: 1 } }));
});
it("leaves the pool out when the profile has no limit", async () => {
  await extractor.extract(claimWith({ configuration: {} }));
  expect(executor.execute.mock.calls[0]![0]).not.toHaveProperty("capacityPool");
});
```

`claimWith` sets `claim.execution.admission.configuration`; build it from the claim fixture the file already has.

- [ ] **Step 2: Run** the three test files. Expected: FAIL.
- [ ] **Step 3: Implement the safe key.**
  - `safeProviderConfigurationSchema`: add `trackingConcurrency: z.number().int().min(1).max(1000).optional()`.
  - `isSafeConfigurationEntry`: before the generic number check, add

    ```ts
    if (key === "trackingConcurrency") return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 1000;
    ```

- [ ] **Step 4: Implement the pool hand-off.**
  - Extractor, before `input.executor.execute`:

    ```ts
    const limit = admission.configuration.trackingConcurrency;
    const capacityPool = typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000
      ? { key: `tracking:${claim.execution.providerProfileId}`, limit } : undefined;
    ```

    and add `...(capacityPool ? { capacityPool } : {})` to the object passed to `execute`.
  - `prepared-text-executor.ts`, in the `capacity.withPermit` call at the end of the file: add `...(execution.capacityPool ? { pool: execution.capacityPool } : {})` to the options. Strip `capacityPool` from nothing else: the inner executor ignores it.

- [ ] **Step 5: Run** the three files and `pnpm check`. Expected: PASS.
- [ ] **Step 6: Integration test** in `tests/integration/text-provider-capacity.integration.test.ts`: with a shared limit of 1 and a slow fake tracking request holding `tracking:<id>`, a story request starts without waiting.
- [ ] **Step 7: Provider editor.** In `apps/web-next/src/settings/provider-editor.html`, after the *Request timeout (minutes)* field, add a number field shown for text profiles only:
  - Label: **Character tracking requests at once**
  - Help: "Leave empty to share the installation limit. Set 1 for a local model that handles one request at a time. Character tracking then waits for itself and never for the story."
  - `min="1" max="1000" step="1"`, empty allowed.

  In `provider-editor.js`, read it into `configuration.trackingConcurrency` in the three places that build `requestTimeoutMs` (create, update, and the test-connection payload), omit the key when the field is empty, and fill the field when a profile is loaded. Extend `tests/unit/settings-existing-editors.test.ts` with a round trip of the value and of the empty field.
- [ ] **Step 8: Commit** `feat(providers): a text profile can limit its own character tracking requests`

---

### Task 5: Campaign tracking provider column and API

**Files:**
- Create: `database/migrations/0157_campaign_tracking_provider.sql`
- Modify: `packages/contracts/src/world-library.ts` (`campaignUpdateSchema`), `packages/contracts/src/client-api.ts` (the two campaign shapes that hold `textProviderProfileId`)
- Modify: `packages/database/src/world-repository.ts` (campaign update near line 1440; campaign read near line 1181), `packages/database/src/campaign-state-repository.ts` (read near line 673)
- Modify: `packages/database/src/provider-repository.ts` (profile deletion near line 419)
- Test: `tests/integration/campaign-character-settings.integration.test.ts`, `tests/integration/campaign-character-settings-migration.integration.test.ts`, `tests/unit/client-api-contracts.test.ts`

**Interfaces:**
- Field name everywhere in TypeScript: `characterTrackingProviderProfileId: string | null`.
- `PATCH /api/v1/campaigns/:campaignId` accepts it as `z.uuid().nullable().optional()`; `null` clears it.
- Campaign creation does not accept it. A new campaign starts without one.

- [ ] **Step 1: Migration**

```sql
-- Up Migration
-- The provider profile that tracks characters for this campaign. NULL: the story text provider does.
ALTER TABLE campaigns ADD COLUMN character_tracking_provider_profile_id uuid;
ALTER TABLE campaigns ADD CONSTRAINT campaigns_character_tracking_provider_owner_fk
  FOREIGN KEY (character_tracking_provider_profile_id, owner_user_id) REFERENCES provider_profiles(id, owner_user_id);
CREATE INDEX campaigns_character_tracking_provider_idx ON campaigns (character_tracking_provider_profile_id)
  WHERE character_tracking_provider_profile_id IS NOT NULL;

-- Down Migration
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM campaigns WHERE character_tracking_provider_profile_id IS NOT NULL) THEN
    RAISE EXCEPTION 'campaign character tracking providers in use';
  END IF;
END $$;
DROP INDEX campaigns_character_tracking_provider_idx;
ALTER TABLE campaigns DROP CONSTRAINT campaigns_character_tracking_provider_owner_fk;
ALTER TABLE campaigns DROP COLUMN character_tracking_provider_profile_id;
```

Match the exact shape of the existing `campaigns_text_provider_owner_fk` constraint in the baseline.

- [ ] **Step 2: Write the failing integration tests**

```ts
it("stores and clears the tracking provider", async () => {
  const set = await updateCampaign(scope, { characterTrackingProviderProfileId: textProfileId });
  expect(set.ok).toBe(true);
  expect((await readCampaign(scope)).characterTrackingProviderProfileId).toBe(textProfileId);
  await updateCampaign(scope, { characterTrackingProviderProfileId: null });
  expect((await readCampaign(scope)).characterTrackingProviderProfileId).toBeNull();
});
it.each([["an image profile", () => imageProfileId], ["a disabled profile", () => disabledTextProfileId],
  ["another owner's profile", () => foreignProfileId]])("refuses %s", async (_label, id) => {
  expect(await updateCampaign(scope, { characterTrackingProviderProfileId: id() })).toMatchObject({ ok: false, code: "invalid_transition" });
});
it("counts as a change on its own", () =>
  expect(campaignUpdateSchema.safeParse({ characterTrackingProviderProfileId: null }).success).toBe(true));
it("returns to the story provider when the profile is deleted", async () => {
  await updateCampaign(scope, { characterTrackingProviderProfileId: textProfileId });
  await deleteProfile(textProfileId);
  expect((await readCampaign(scope)).characterTrackingProviderProfileId).toBeNull();
});
```

Use the helpers the file already has for update, read and profile fixtures.

- [ ] **Step 3: Run.** Expected: FAIL, unknown field.
- [ ] **Step 4: Implement.**
  - `campaignUpdateSchema`: add the field and add it to the "at least one field" refinement.
  - `world-repository.ts` update: add `[request.characterTrackingProviderProfileId, "text"]` to the profile validation loop, and a `CASE WHEN $n THEN $m ELSE character_tracking_provider_profile_id END` assignment with the same "was it supplied" flag pattern as the text provider.
  - The update is **not** added to the fields that require no generation in progress: it changes future admissions only.
  - Reads: add `c.character_tracking_provider_profile_id AS "characterTrackingProviderProfileId"` beside each `textProviderProfileId` projection, and the field to the row schemas and to both `client-api.ts` shapes.
  - `provider-repository.ts` deletion: beside the existing statement that nulls `text_provider_profile_id`, add the same for `character_tracking_provider_profile_id`.
- [ ] **Step 5: Run** the integration files and `pnpm check`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(campaigns): a campaign can name a provider profile for character tracking`

---

### Task 6: Carry the setting on branch, transfer and System Archive

**Files:**
- Modify: `packages/database/src/campaign-state-repository.ts` (branch insert near line 788)
- Modify: `packages/database/src/campaign-transfer-character-repository.ts` (source read near line 125; insert near line 248)
- Modify: `packages/database/src/system-archive-export-repository.ts` (campaign record near line 722), `system-archive-import-repository.ts` (campaign insert near line 828)
- Modify: `packages/contracts/src/system-archives.ts` (`characterSettings` of the campaign record)
- Modify: `packages/application/src/system-archives/portability-registry.ts` (`campaigns.portable_exact`)
- Test: `tests/unit/system-archive-portability.test.ts`, `tests/integration/campaign-character-settings.integration.test.ts`, the System Archive round-trip integration test that already covers `characterSettings`

**Rules:**
- **Branch and transfer** copy the column beside `text_provider_profile_id`.
- **System Archive** writes `characterSettings.characterTrackingProviderProfileId` only when the column is not NULL. The `authority` object is strict in older importers and must not gain a key. A campaign without the setting exports the same bytes as before.
- **System Archive import** maps the id the way it maps `authority.textProviderProfileId`. If that profile is not in the archive, import stores NULL.
- **Campaign Archive** is not changed. Add a test that proves an imported Campaign Archive has NULL.

- [ ] **Step 1: Write the failing tests.**
  - Registry: the unit test that checks every `campaigns` column is classified fails once migration `0157` exists. Expect it to fail first.
  - Branch: a branch of a campaign with the setting has the same id.
  - Transfer: the transferred campaign has the same id.
  - System Archive: export of a campaign with the setting contains the key; export of one without it equals the export taken before the setting existed, byte for byte; import restores the id; import with the profile missing from the archive stores NULL.
  - Campaign Archive: import stores NULL.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the five edits. In the export SQL, extend the `CASE` that decides whether `characterSettings` is written with `OR campaign.character_tracking_provider_profile_id IS NOT NULL`, and append the key with its own non-NULL `CASE`, as the matching keys are appended today.
- [ ] **Step 4: Run** the unit and integration files. Expected: PASS.
- [ ] **Step 5: Commit** `feat(campaigns): carry the character tracking provider through branch, transfer and System Archive`

---

### Task 7: Resolve the tracking provider at admission

**Files:**
- Modify: `services/runtime/src/provider-application-composition.ts` (beside `prepareCampaignCastDiscoveryExecution`, near line 384; the collaborator types near line 100; the `generation` and `workerGeneration` objects near lines 424 to 430)
- Modify: `services/runtime/src/generation-executor-adapter.ts` (collaborator type near line 293; admission near line 5104), `services/runtime/src/generation-worker-composition.ts` (near line 69)
- Modify: `services/runtime/src/campaign-cast-composition.ts` (`retryFailed`, near line 38)
- Modify: `services/runtime/src/campaign-cast-backfill-composition.ts` (`prepare`)
- Create: `services/runtime/src/cast-tracking-provider.ts`
- Test: create `tests/unit/cast-tracking-provider.test.ts`; extend `tests/integration/campaign-cast-discovery.integration.test.ts`

**Interfaces:**

```ts
// cast-tracking-provider.ts
export type CastTrackingProviderPorts = Readonly<{
  readCampaignTrackingProfileId(ownerUserId: string, campaignId: string): Promise<string | null>;
  resolveDirect(request: { ownerUserId: string; providerRole: "text"; selectedProviderProfileId: string }):
    Promise<{ status: string; providerProfileId?: string; model?: string }>;
  loadTextExecution(ownerUserId: string, providerProfileId: string, model?: string): Promise<RuntimeTextExecution>;
}>;
/** The text execution that tracks characters for a campaign, or null when the story provider does. Throws when a named profile cannot be used. */
export function createCastTrackingProviderResolver(ports: CastTrackingProviderPorts):
  (input: { ownerUserId: string; campaignId: string; providerProfileId?: string }) => Promise<RuntimeTextExecution | null>;
```

- Collaborators gain `resolveCastTrackingExecution?` with that signature. It is present exactly when `prepareCastDiscoveryExecution` is.

**Rules:**
- An explicit `providerProfileId` wins over the campaign setting.
- With neither, return `null` and read nothing else.
- `resolveDirect` may answer with a different profile than the one asked for. Treat any answer whose `providerProfileId` differs, or whose status is not `resolved`, as unusable and throw `Object.assign(new Error("Character tracking provider unavailable."), { code: "cast_tracking_provider_unavailable" })`.
- The resolver never runs inside a database transaction that the caller holds: `resolveDirect` and the execution load may do provider metadata I/O.

- [ ] **Step 1: Write the failing unit tests**

```ts
it("returns null when the campaign names no provider", async () => {
  const resolve = createCastTrackingProviderResolver(ports({ campaignProfile: null }));
  expect(await resolve({ ownerUserId, campaignId })).toBeNull();
  expect(calls.resolveDirect).toBe(0);
});
it("loads the campaign's provider", async () => {
  const resolve = createCastTrackingProviderResolver(ports({ campaignProfile: A }));
  expect((await resolve({ ownerUserId, campaignId }))!.id).toBe(A);
});
it("prefers the provider the request names", async () => {
  const resolve = createCastTrackingProviderResolver(ports({ campaignProfile: A }));
  expect((await resolve({ ownerUserId, campaignId, providerProfileId: B }))!.id).toBe(B);
});
it.each([["not resolved", { status: "unavailable" }], ["another profile", { status: "resolved", providerProfileId: C }]])(
  "throws when resolution is %s", async (_label, answer) => {
    const resolve = createCastTrackingProviderResolver(ports({ campaignProfile: A, answer }));
    await expect(resolve({ ownerUserId, campaignId })).rejects.toMatchObject({ code: "cast_tracking_provider_unavailable" });
  });
```

- [ ] **Step 2: Run** `pnpm vitest run tests/unit/cast-tracking-provider.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement the module**, then wire it in `provider-application-composition.ts`:

```ts
const resolveCastTrackingExecution = createCastTrackingProviderResolver({
  readCampaignTrackingProfileId: async (ownerUserId, campaignId) => (await pool.query<{ id: string | null }>(
    "SELECT character_tracking_provider_profile_id AS id FROM campaigns WHERE id=$1 AND owner_user_id=$2", [campaignId, ownerUserId])).rows[0]?.id ?? null,
  resolveDirect: (request) => runtime.resolution.resolveDirect(request),
  loadTextExecution: (ownerUserId, providerProfileId, model) => runtime.execution.text({ ownerUserId }, providerProfileId, "text", model)
});
```

Confirm `runtime.resolution` and `runtime.execution` are in scope at that point; the API collaborators built from `runtime` expose both. Add `resolveCastTrackingExecution` to `generation` and `workerGeneration` under the same `castDiscoveryEnabled` condition as `prepareCastDiscoveryExecution`, and pass it through `generation-worker-composition.ts`.

- [ ] **Step 4: Call it in the three places.**
  - `generation-executor-adapter.ts`, inside the existing `try`:

    ```ts
    const tracking = await collaborators.resolveCastTrackingExecution?.({ ownerUserId: job.owner_user_id, campaignId: job.campaign_id });
    const discoveryExecution = tracking ?? await castDiscoveryAdmissionExecution(job, provider, collaborators.loadTextExecution);
    ```

    The existing `catch` already records `{ status: "unavailable" }`. Add the new code to `castAdmissionFailureReason` so the log line names it.
  - `campaign-cast-composition.ts` `retryFailed` and `campaign-cast-backfill-composition.ts` `prepare`: call the resolver first and use the existing story-provider resolution only when it returns `null`. Both already map any failure to `cast_discovery_unavailable`.
- [ ] **Step 5: Write the integration tests**
  - A turn accepted for a campaign with the setting enqueues a job whose `execution_snapshot.providerProfileId` is the tracking profile.
  - With the tracking profile disabled, the turn still commits and the job is `failed` with `admission_unavailable`.
  - After the setting is cleared, the next turn's job uses the story profile.
  - **Retry character tracking** on that failed job, with the profile enabled again, queues it with the tracking profile.
- [ ] **Step 6: Run** the unit file, the integration file and `pnpm check`. Expected: PASS.
- [ ] **Step 7: Commit** `feat(cast): new turns are tracked by the campaign's tracking provider`

---

### Task 8: Provider on the scan request

**Files:**
- Modify: `packages/contracts/src/campaign-cast-backfill.ts` (`castBackfillRequestSchema`, `castBackfillPreviewSchema`)
- Modify: `services/runtime/src/campaign-cast-backfill-composition.ts` (`prepare`, `preview`, `start`)
- Modify: `packages/database/src/campaign-cast-backfill-repository.ts` (`prepareScan`, the preview projection)
- Test: `tests/unit/campaign-cast-backfill.test.ts`, `tests/integration/campaign-cast-backfill.integration.test.ts`

**Interfaces:**
- Request: optional `providerProfileId: z.uuid()`. The schema stays `.strict()`.
- Preview: adds `requestTimeoutMs: z.number().int().positive()`, the frozen deadline.
- No change to `campaign_cast_scans`: the chosen profile is already inside `execution_snapshot`, and the request hash is taken over the whole request.

- [ ] **Step 1: Write the failing tests**

```ts
// contract
it("accepts a provider profile on the request", () =>
  expect(castBackfillRequestSchema.safeParse({ ...request, providerProfileId: A }).success).toBe(true));
it("still refuses unknown fields", () =>
  expect(castBackfillRequestSchema.safeParse({ ...request, modelId: "x" }).success).toBe(false));

// integration
it("previews and starts with the named provider", async () => {
  const preview = await application.preview(scope, { ...request, providerProfileId: slowProfileId });
  expect(preview).toMatchObject({ providerProfileId: slowProfileId, requestTimeoutMs: 1_200_000 });
  const scan = await application.start(scope, { ...request, providerProfileId: slowProfileId });
  expect(await frozenProfileOf(scan.id)).toBe(slowProfileId);
});
it("uses the campaign's tracking provider when the request names none", async () => { /* setting = slowProfileId */ });
it("uses the story provider when neither is set", async () => { /* as today */ });
it.each([["another owner's", () => foreignProfileId], ["an image", () => imageProfileId], ["a disabled", () => disabledTextProfileId],
  ["a missing", () => randomUUID()]])("refuses %s profile as an invalid request", async (_label, id) => {
  await expect(application.preview(scope, { ...request, providerProfileId: id() })).rejects.toMatchObject({ code: "cast_invalid_request" });
});
it("refuses a replayed start with another provider", async () => {
  await application.start(scope, { ...request, providerProfileId: slowProfileId });
  await expect(application.start(scope, { ...request, providerProfileId: otherProfileId })).rejects.toMatchObject({ code: "cast_idempotency_conflict" });
});
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Contract: add both fields.
  - `prepare(rawScope, providerProfileId?)`: when a profile is named, first check it with one query, `SELECT 1 FROM provider_profiles WHERE id=$1 AND owner_user_id=$2 AND provider_role='text' AND enabled`, and throw `CampaignCastError("cast_invalid_request")` when there is no row. Do this before the existing `try`, so it is not turned into `cast_discovery_unavailable`. All four refusals give the same response.
  - Pass `providerProfileId` to `resolveCastTrackingExecution`.
  - `preview` and `start` pass `request.providerProfileId` to `prepare`. `start` keeps calling `replayStart` first, so a replay does no provider work.
  - `prepareScan`: add `requestTimeoutMs: execution.plan.requestTimeoutMs` to the preview it builds.
- [ ] **Step 4: Run** both files and `pnpm check`. Expected: PASS.
- [ ] **Step 5: Client types.** `packages/client-web/src/campaign-cast-api.ts` takes its request and preview types from contracts. Run `pnpm check` for `apps/web` and fix any exhaustive use of the preview shape in `apps/web/src/campaign-cast-scan-panel.ts`; show the deadline in the preview line as minutes.
- [ ] **Step 6: Commit** `feat(cast): a history scan can name its provider profile`

---

### Task 9: Tracking provider picker

**Files:**
- Create: `packages/client-core/src/characters/tracking-provider.ts` (export it from the package index beside `tracking-setting.ts`)
- Modify: `apps/web/src/character-editor/character-settings-view.ts` (`mountCharacterSettings`)
- Modify: `apps/web/src/nexus.js` (`showCampaignCharacterSettings`, near line 210)
- Modify: `apps/web-next/src/settings/campaign-editor.ts` (the `mountCharacterSettings` call, near line 234), `apps/web-next/src/campaign-editor-api.ts` (`CampaignSummary`)
- Test: create `tests/unit/tracking-provider-view.test.ts`; extend `tests/unit/character-settings-view.test.ts`

**Interfaces:**

```ts
// tracking-provider.ts
export const TRACKING_PROVIDER_FIELD_LABEL = "Tracking provider";
export const TRACKING_PROVIDER_STORY_LABEL = "Story provider";
export const TRACKING_PROVIDER_HELP = "Tracks characters in new turns and in scans of earlier turns. Story provider uses the same provider as the story.";
type ProviderChoice = { id: string; name: string; providerRole?: string; providerType: string; enabled?: boolean };
export type TrackingProviderView = {
  /** "" is the story provider. */
  value: string;
  options: { value: string; label: string; disabled: boolean }[];
  /** Set when the saved provider cannot track characters now. */
  warning: string | null;
};
export function trackingProviderView(providers: readonly ProviderChoice[], current: string | null): TrackingProviderView;
```

```ts
// CharacterSettingsOptions gains:
current: ... & { characterTrackingProviderProfileId?: string | null };
/** The host's provider list. Absent on a host that has none: the picker is then not drawn. */
providers?(): readonly ProviderChoice[];
// Choice gains:
characterTrackingProviderProfileId?: string | null;
```

**Rules the signatures do not decide:**
- **Eligible profiles:** `providerRole` is `text` (or absent, which the apps treat as text), `enabled` is not `false`, and `providerType` is `openrouter` or `openai_compatible`. This is the server's rule in `prepareCastDiscoveryExecution`; keep the two lists in step with a comment in both places.
- **Order:** **Story provider** first, then eligible profiles by name.
- **A saved provider that is not eligible** (disabled, wrong type, or no longer in the list) stays in the options as `<name> (unavailable)`, or `Unknown provider (unavailable)`, selected and disabled. `warning` reads: "This provider cannot track characters now. New turns are not tracked until you choose another provider or enable it." This matches ruling 3: there is no silent fallback.
- **Inside the view, `""` means the story provider and `null` means "not known yet".** The section's `chosen[key] ?? saved[key]` logic treats `null` as unknown, so the real "none" value must not be `null` there. Convert only at the edge: read `current.characterTrackingProviderProfileId ?? ""` when the host supplies the key, and send `{ characterTrackingProviderProfileId: value || null }` to `save`.
- **Not drawn** when `options.providers` is absent or the host's campaign does not carry the key (an older server).
- **Not disabled by `editingOff()`** (ruling 9).
- **Saved line:** "Tracking provider saved. It applies to turns from now on." The existing `savedLine` gives this once the key has a label.
- **Placement:** after the Character tracking level and its lines, before the matching fieldset.
- **`readStatus` does not touch the value.** The workspace status does not report it; the host's campaign is the source.

- [ ] **Step 1: Write the failing tests**

```ts
// tracking-provider-view.test.ts
const providers = [
  { id: "b", name: "Local model", providerRole: "text", providerType: "openai_compatible", enabled: true },
  { id: "a", name: "Hosted", providerRole: "text", providerType: "openrouter", enabled: true },
  { id: "c", name: "LM Studio", providerRole: "text", providerType: "lmstudio", enabled: true },
  { id: "d", name: "Pictures", providerRole: "image", providerType: "sogni", enabled: true },
  { id: "e", name: "Off", providerRole: "text", providerType: "openrouter", enabled: false }];
it("lists the story provider first, then eligible text profiles by name", () => {
  expect(trackingProviderView(providers, null).options).toEqual([
    { value: "", label: "Story provider", disabled: false },
    { value: "a", label: "Hosted", disabled: false }, { value: "b", label: "Local model", disabled: false }]);
});
it("selects the saved provider", () => expect(trackingProviderView(providers, "b")).toMatchObject({ value: "b", warning: null }));
it.each([["e", "Off (unavailable)"], ["c", "LM Studio (unavailable)"], ["zz", "Unknown provider (unavailable)"]])(
  "keeps an unusable saved provider %s visible", (id, label) => {
    const view = trackingProviderView(providers, id);
    expect(view.value).toBe(id);
    expect(view.options).toContainEqual({ value: id, label, disabled: true });
    expect(view.warning).toMatch(/cannot track characters now/);
  });

// character-settings-view.test.ts
it("saves the chosen tracking provider", async () => {
  const { host, save } = mount({ current: { ...current, characterTrackingProviderProfileId: null }, providers: () => providers });
  pick(host, "Tracking provider", "b");
  await settled();
  expect(save).toHaveBeenCalledWith({ characterTrackingProviderProfileId: "b" });
  expect(resultText(host)).toContain("Tracking provider saved.");
});
it("clears it with Story provider", async () => {
  const { host, save } = mount({ current: { ...current, characterTrackingProviderProfileId: "b" }, providers: () => providers });
  pick(host, "Tracking provider", "");
  await settled();
  expect(save).toHaveBeenCalledWith({ characterTrackingProviderProfileId: null });
});
it("is not drawn without a provider list", () =>
  expect(mount({ current }).host.textContent).not.toContain("Tracking provider"));
it("stays enabled while cast editing is off", async () => { /* status.capabilities.editing = false; the select is not disabled */ });
it("keeps the choice and reports a refused save", async () => { /* save rejects; the result line says it was not saved */ });
```

Use the mount, pick and settle helpers the view's test file already has.

- [ ] **Step 2: Run** `pnpm vitest run tests/unit/tracking-provider-view.test.ts tests/unit/character-settings-view.test.ts`. Expected: FAIL, module not found and no such control.
- [ ] **Step 3: Implement `trackingProviderView`** with the rules above.
- [ ] **Step 4: Implement the control** in `mountCharacterSettings`:
  - add the key to `Settings`, `Choice`, `LABELS`, `KEYS`, `latest`, `results` and `cached()`;
  - build a labelled `<select>` with its help note and a warning note, both referenced by `aria-describedby`;
  - on `change`, call `choose("characterTrackingProviderProfileId", select.value)` and make `choose` build the patch as `value || null` for this key;
  - in `drawSettings`, redraw the options only when their JSON changed, as the tracking level select does, so an open list is not rebuilt;
  - in `refresh`, take the host's value when it differs from `seen`, like the other keys.
- [ ] **Step 5: Hosts.**
  - `nexus.js`: add a `characterTrackingProviderProfileId` getter to `current` that reads `selectedCampaign`, and `providers: () => providers` with the provider list Nexus already keeps. Confirm `writeCampaignSettings(api, campaignId, "behavior", patch)` passes the new key; if it filters fields per group, add the key to the `behavior` group.
  - `campaign-editor.ts`: pass `providers: () =>` the provider list the editor already loads for **Provider assignments**. Add the field to `CampaignSummary`.
- [ ] **Step 6: Run** the two test files, `pnpm vitest run tests/unit/management-ui.test.ts tests/unit/settings-existing-editors.test.ts`, and `pnpm check`. Expected: PASS.
- [ ] **Step 7: Look at it in both apps.** Start the app, open a campaign's settings in Nexus (**Story behavior**) and in web-next (`#characters`), choose a provider, reload and confirm it is still selected. Disable that profile and confirm the warning. Record what was checked.
- [ ] **Step 8: Commit** `feat(characters): choose a campaign's tracking provider in its settings`

---

### Task 10: Documentation

**Files:**
- Modify: `docs/runbooks/campaign-cast.md`
- Modify: `docs/runbooks/deployment.md`
- Modify: `docs/nexus-guide/providers/text.md`
- Modify: `CONTEXT.md`

- [ ] **Step 1: Runbook.** Add a section *Character tracking provider* covering:
  - the order of resolution: scan request, campaign setting, story text provider;
  - that a set but unusable provider gives `admission_unavailable` and how to recover;
  - the frozen deadline rule and its effect on the job lease;
  - profile pools: the key, the limit, and that only tracking requests use them;
  - which profile types can track characters;
  - what branch, transfer, System Archive and Campaign Archive do with the setting.

  In *History scan rollout status*, replace "the server resolves ownership and text-provider selection" with the new request field, and correct "a 300-second request deadline".
- [ ] **Step 2: Deployment.** Complete the section started in Task 1 with the two smaller boundaries.
- [ ] **Step 3: Provider guide.** Describe **Character tracking requests at once** and how to point an OpenAI-compatible profile at a local server for tracking. In the runbook's *Where each action is* table, add **Tracking provider** to the settings row. Add the picker to `docs/player-guide/characters-and-stats.md`.
- [ ] **Step 4: `CONTEXT.md`.** Add **Character tracking provider**: "The provider profile a campaign uses to track characters. Empty means the story text provider."
- [ ] **Step 5: Run** `pnpm --dir docs build`. Expected: PASS.
- [ ] **Step 6: Commit** `docs: character tracking provider and profile capacity pools`

---

## Verification before merge

- [ ] `pnpm check`, `pnpm test` and the integration suite pass.
- [ ] On a disposable database with `CAST_BACKFILL_ENABLED=true`:
  - set a campaign's tracking provider with the picker to an `openai_compatible` profile with a 20-minute deadline and `trackingConcurrency: 1`;
  - play one turn and confirm the tracking request goes to that profile and the story request to the story profile;
  - start a scan that names a third profile and confirm its requests go there;
  - while a tracking request is in flight, submit a turn and confirm it does not wait.
- [ ] Report what was not verified against a live provider.

## Known gaps left for later releases

- **No screen for a scan's own provider**, progress on the campaign screen, or Clear (Release D). The picker in Task 9 is the only campaign-screen control here.
- **A scan stops at the first failed turn** and a provider outage fails turns after two dispatches (Release B).
- **Deleting or disabling a profile while a scan uses it** makes that scan's turns fail with `provider_failed`. The frozen snapshot keeps the profile id. Release B's backoff and failed-turn list make this visible; nothing here prevents it.
- **Automatic Flesh out, scene suggestions and photos** still use the story provider.
