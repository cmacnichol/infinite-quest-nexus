import { randomUUID } from "node:crypto";
import { type DatabasePool, withTransaction } from "./pool.js";

/** Short transactions coordinate API and worker processes without reserving a connection during provider work. */
export function createTextProviderCapacityRepository(pool: DatabasePool) {
  return {
    /** `poolKey` null is the shared pool. A named pool is counted on its own and never against the shared one. */
    async tryAcquire(limit: number, leaseMs: number, poolKey: string | null = null): Promise<string | null> {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000
        || !Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 86_400_000) {
        throw new RangeError("Invalid text provider capacity or lease duration");
      }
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
          [id, leaseMs, poolKey]
        );
        return id;
      });
    },
    /**
     * Extends a held lease from now, for work that runs longer than the lease it began with. Resolves false when
     * the lease is gone: it expired and another acquisition removed it.
     */
    async renew(id: string, leaseMs: number): Promise<boolean> {
      if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 86_400_000) {
        throw new RangeError("Invalid text provider lease duration");
      }
      const renewed = await pool.query(
        "UPDATE text_provider_capacity_leases SET expires_at = clock_timestamp() + $2 * interval '1 millisecond' WHERE id = $1",
        [id, leaseMs]
      );
      return renewed.rowCount === 1;
    },
    async release(id: string): Promise<void> {
      await pool.query("DELETE FROM text_provider_capacity_leases WHERE id = $1", [id]);
    }
  };
}
