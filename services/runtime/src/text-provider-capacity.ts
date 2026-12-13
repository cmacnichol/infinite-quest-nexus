import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { logger } from "../../../packages/logger/src/index.js";
import { PreparedRouteTerminalError } from "../../../packages/story-engine/src/preset-route-execution.js";

type CapacityRepository = Readonly<{
  tryAcquire(limit: number, leaseMs: number, poolKey: string | null): Promise<string | null>;
  /** Extends a held lease from now. Resolves false when the lease no longer exists. */
  renew(id: string, leaseMs: number): Promise<boolean>;
  release(id: string): Promise<void>;
}>;
/**
 * `pool`: a named pool with its own limit, counted apart from the shared one. Absent: the shared pool.
 *
 * `streamed`: the work is a streamed request, which ends itself when nothing arrives for its request timeout. The
 * timeout then limits only the wait for a permit. The work is not aborted at a deadline, and its lease is renewed
 * for as long as it runs.
 */
type PermitOptions = Readonly<{
  timeoutMs: number; signal?: AbortSignal; pool?: Readonly<{ key: string; limit: number }>; streamed?: boolean;
}>;
/** How long a lease outlives the time its work may take, so an aborted transport can finish closing. */
const LEASE_GRACE_MS = 5000;
type Permit = { active: boolean; dispatching: boolean; signal: AbortSignal };

export type TextProviderCapacity = ReturnType<typeof createSharedTextProviderCapacity>;

export function createSharedTextProviderCapacity(repository: CapacityRepository, limit: number, pollMs = 25) {
  const context = new AsyncLocalStorage<Permit>();

  async function withPermit<T>(options: PermitOptions, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 86_395_000) {
      throw new RangeError("Invalid text provider capacity timeout");
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new PreparedRouteTerminalError(
      "prepared_route_deadline_exceeded", "deadline", "Text provider capacity deadline exceeded"
    )), options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const deadline = Date.now() + options.timeoutMs;
    let lease: string | null = null;
    let permit: Permit | undefined;
    let renewal: ReturnType<typeof setInterval> | undefined;
    try {
      while (!lease) {
        signal.throwIfAborted();
        // The grace period allows an aborted transport to finish closing. Expiry
        // recovers capacity after process loss; it cannot cancel remote work.
        // Streamed work has no deadline of its own, so its lease starts whole and is renewed below.
        lease = await repository.tryAcquire(options.pool?.limit ?? limit,
          (options.streamed ? options.timeoutMs : Math.max(1, deadline - Date.now())) + LEASE_GRACE_MS, options.pool?.key ?? null);
        if (!lease) {
          try { await delay(pollMs, undefined, { signal }); }
          catch (error) { signal.throwIfAborted(); throw error; }
        }
      }
      signal.throwIfAborted();
      if (options.streamed) {
        // The deadline covered the wait for capacity. From here the stream's own idle limit ends the work.
        clearTimeout(timeout);
        const held = lease;
        renewal = setInterval(() => {
          void repository.renew(held, options.timeoutMs + LEASE_GRACE_MS).then((renewed) => {
            if (renewed) return;
            // The lease expired before it was renewed. The paid work continues; capacity may be oversubscribed.
            clearInterval(renewal);
            logger.warn({ event: "text_provider_capacity_lease_lost" });
          }, () => logger.warn({ event: "text_provider_capacity_renew_failed" }));
        }, Math.max(1000, Math.floor(options.timeoutMs / 2)));
        renewal.unref?.();
      }
      permit = { active: true, dispatching: false, signal };
      return await context.run(permit, () => work(signal));
    } finally {
      if (permit) permit.active = false;
      clearTimeout(timeout);
      clearInterval(renewal);
      if (lease) {
        try { await repository.release(lease); }
        catch {
          // Preserve paid output (or the original failure); expiry recovers the
          // operational lease if database cleanup is temporarily unavailable.
          logger.warn({ event: "text_provider_capacity_release_failed" });
        }
      }
    }
  }

  async function execute<T>(options: PermitOptions, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const inherited = context.getStore();
    if (inherited?.active && !inherited.dispatching) {
      const signal = options.signal ? AbortSignal.any([inherited.signal, options.signal]) : inherited.signal;
      signal.throwIfAborted();
      inherited.dispatching = true;
      try { return await work(signal); }
      finally { inherited.dispatching = false; }
    }
    return withPermit(options, async (signal) => {
      context.getStore()!.dispatching = true;
      return work(signal);
    });
  }

  return { withPermit, execute };
}
