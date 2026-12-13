import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createTextProviderCapacityRepository } from "../../packages/database/src/text-provider-capacity-repository.js";
import { createSharedTextProviderCapacity } from "../../services/runtime/src/text-provider-capacity.js";

describe("shared text provider capacity", () => {
  let first: DatabasePool, second: DatabasePool;
  beforeAll(async () => {
    first = createDatabasePool(process.env.TEST_DATABASE_URL!, 1);
    second = createDatabasePool(process.env.TEST_DATABASE_URL!, 1);
    const migrationPool = createDatabasePool(process.env.TEST_DATABASE_URL!, 2);
    try { await migrateDatabase(migrationPool, resolve("database/migrations")); }
    finally { await migrationPool.end(); }
  }, 60000);
  afterAll(async () => { await first?.end(); await second?.end(); });
  it("serializes claims across independent pools and never holds a connection while a permit is in use", async () => {
    const a = createTextProviderCapacityRepository(first), b = createTextProviderCapacityRepository(second);
    const leases = await Promise.all(Array.from({ length: 10 }, (_, index) => (index % 2 ? a : b).tryAcquire(2, 30000)));
    expect(leases.filter(Boolean)).toHaveLength(2);
    await first.query("SELECT 1"); await second.query("SELECT 1");
    expect(await b.tryAcquire(2, 30000)).toBeNull();
    await b.release(randomUUID());
    expect(await a.tryAcquire(2, 30000)).toBeNull();
    for (const lease of leases) if (lease) await a.release(lease);
    const fresh = await b.tryAcquire(2, 30000); expect(fresh).not.toBeNull();
    await a.release(fresh!); await a.release(fresh!);
  });
  it("counts each pool on its own", async () => {
    const repository = createTextProviderCapacityRepository(first), a = `tracking:${randomUUID()}`, b = `tracking:${randomUUID()}`;
    const shared = await repository.tryAcquire(1, 60_000); expect(shared).not.toBeNull();
    expect(await repository.tryAcquire(1, 60_000)).toBeNull();
    const pooled = await repository.tryAcquire(1, 60_000, a); expect(pooled).not.toBeNull();
    expect(await repository.tryAcquire(1, 60_000, a)).toBeNull();
    const other = await repository.tryAcquire(1, 60_000, b); expect(other).not.toBeNull();
    await repository.release(pooled!);
    const again = await repository.tryAcquire(1, 60_000, a); expect(again).not.toBeNull();
    for (const lease of [shared, other, again]) await repository.release(lease!);
  });
  it("a full profile pool does not fill the shared pool", async () => {
    const repository = createTextProviderCapacityRepository(first), key = `tracking:${randomUUID()}`;
    const pooled = await repository.tryAcquire(1, 60_000, key);
    const shared = await repository.tryAcquire(1, 60_000); expect(shared).not.toBeNull();
    await repository.release(pooled!); await repository.release(shared!);
  });
  it("a story request does not wait for a tracking request that holds its profile's pool", async () => {
    const tracking = createSharedTextProviderCapacity(createTextProviderCapacityRepository(first), 1, 5);
    const story = createSharedTextProviderCapacity(createTextProviderCapacityRepository(second), 1, 5);
    const pool = { key: `tracking:${randomUUID()}`, limit: 1 };
    let finish!: () => void; const held = new Promise<void>((done) => { finish = done; });
    let started!: () => void; const running = new Promise<void>((done) => { started = done; });
    const slow = tracking.withPermit({ timeoutMs: 20_000, pool }, async () => { started(); await held; return "tracked"; });
    await running;
    expect(await story.withPermit({ timeoutMs: 2000 }, async () => "narrated")).toBe("narrated");
    await expect(tracking.withPermit({ timeoutMs: 200, pool }, async () => "second")).rejects.toThrow();
    finish(); expect(await slow).toBe("tracked");
  });
  it("refuses a pool key outside 1 to 200 characters", async () => {
    const repository = createTextProviderCapacityRepository(first);
    await expect(repository.tryAcquire(1, 60_000, "")).rejects.toThrow(RangeError);
    await expect(repository.tryAcquire(1, 60_000, "x".repeat(201))).rejects.toThrow(RangeError);
  });
  it("recovers an abandoned lease after expiry without letting its old release remove a replacement", async () => {
    const a = createTextProviderCapacityRepository(first), b = createTextProviderCapacityRepository(second);
    const old = (await a.tryAcquire(1, 30000))!;
    await first.query("UPDATE text_provider_capacity_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [old]);
    const replacement = await b.tryAcquire(1, 30000); expect(replacement).not.toBeNull();
    await a.release(old);
    expect(await a.tryAcquire(1, 30000)).toBeNull();
    await b.release(replacement!);
  });
  it("keeps a renewed lease past its first expiry, and reports a lease that is gone", async () => {
    const a = createTextProviderCapacityRepository(first), b = createTextProviderCapacityRepository(second);
    const held = (await a.tryAcquire(1, 30000))!;
    // The lease is about to lapse; renewing it from another connection moves its expiry forward from now.
    await first.query("UPDATE text_provider_capacity_leases SET expires_at=clock_timestamp()+interval '50 milliseconds' WHERE id=$1", [held]);
    expect(await b.renew(held, 30000)).toBe(true);
    const remaining = await first.query<{ ms: number }>(
      "SELECT (extract(epoch FROM expires_at - clock_timestamp()) * 1000)::integer AS ms FROM text_provider_capacity_leases WHERE id=$1", [held]);
    expect(remaining.rows[0]!.ms).toBeGreaterThan(25000);
    expect(await b.tryAcquire(1, 30000)).toBeNull();
    // A lease that lapsed and was replaced cannot be brought back, and does not disturb its replacement.
    await first.query("UPDATE text_provider_capacity_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [held]);
    const replacement = (await b.tryAcquire(1, 30000))!;
    expect(replacement).not.toBeNull();
    expect(await a.renew(held, 30000)).toBe(false);
    expect(await a.renew(randomUUID(), 30000)).toBe(false);
    expect(await a.tryAcquire(1, 30000)).toBeNull();
    await expect(a.renew(replacement, 0)).rejects.toThrow(RangeError);
    await b.release(replacement);
  });
});
