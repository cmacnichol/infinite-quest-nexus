import { afterEach, describe, expect, it, vi } from "vitest";
import { createSharedTextProviderCapacity } from "../../services/runtime/src/text-provider-capacity.js";

function fixture() {
  const live = new Set<string>();
  let sequence = 0;
  const repository = {
    tryAcquire: vi.fn(async (limit: number) => {
      if (live.size >= limit) return null;
      const id = String(++sequence); live.add(id); return id;
    }),
    renew: vi.fn(async (id: string) => live.has(id)),
    release: vi.fn(async (id: string) => { live.delete(id); })
  };
  return { live, repository, capacity: createSharedTextProviderCapacity(repository, 1, 1) };
}

describe("shared text provider capacity", () => {
  it("acquires from the named pool with that pool's limit", async () => {
    const { repository } = fixture(), capacity = createSharedTextProviderCapacity(repository, 2);
    await capacity.withPermit({ timeoutMs: 1000, pool: { key: "tracking:a", limit: 1 } }, async () => undefined);
    expect(repository.tryAcquire).toHaveBeenCalledWith(1, expect.any(Number), "tracking:a");
  });
  it("uses the shared limit and no key without a pool", async () => {
    const { repository } = fixture(), capacity = createSharedTextProviderCapacity(repository, 2);
    await capacity.withPermit({ timeoutMs: 1000 }, async () => undefined);
    expect(repository.tryAcquire).toHaveBeenCalledWith(2, expect.any(Number), null);
  });
  it("preserves successful output and original provider errors when release fails", async () => {
    const { capacity, repository } = fixture();
    repository.release.mockRejectedValue(new Error("release database failure"));
    await expect(capacity.execute({ timeoutMs: 1000 }, async () => "paid output")).resolves.toBe("paid output");
    const failed = fixture();
    failed.repository.release.mockRejectedValue(new Error("release database failure"));
    await expect(failed.capacity.execute({ timeoutMs: 1000 }, async () => { throw new Error("provider error"); }))
      .rejects.toThrow("provider error");
  });
  it("holds capacity through asynchronous output and releases after success or failure", async () => {
    const { live, capacity } = fixture();
    let finish!: () => void;
    const output = new Promise<void>((resolve) => { finish = resolve; });
    const first = capacity.execute({ timeoutMs: 1000 }, async () => {
      expect(live.size).toBe(1); await output; return "complete";
    });
    await vi.waitFor(() => expect(live.size).toBe(1));
    const secondWork = vi.fn(async () => "second");
    const second = capacity.execute({ timeoutMs: 1000 }, secondWork);
    expect(secondWork).not.toHaveBeenCalled();
    finish();
    expect(await first).toBe("complete"); expect(await second).toBe("second");
    expect(live.size).toBe(0);
    await expect(capacity.execute({ timeoutMs: 1000 }, async () => { throw new Error("provider failed"); })).rejects.toThrow("provider failed");
    expect(live.size).toBe(0);
  });
  it("times out waiting without invoking provider work and honors caller cancellation", async () => {
    const { capacity, live } = fixture(); live.add("busy");
    const work = vi.fn();
    await expect(capacity.withPermit({ timeoutMs: 10 }, work)).rejects.toMatchObject({ reason: "deadline" });
    expect(work).not.toHaveBeenCalled();
    const controller = new AbortController();
    const pending = capacity.withPermit({ timeoutMs: 1000, signal: controller.signal }, work);
    controller.abort(); await expect(pending).rejects.toThrow();
    expect(work).not.toHaveBeenCalled(); expect(live.size).toBe(1);
  });
  it("reuses a prepared permit for sequential dispatches but does not allow parallel dispatch to bypass capacity", async () => {
    const { capacity, repository } = fixture();
    await capacity.withPermit({ timeoutMs: 1000 }, async () => {
      await capacity.execute({ timeoutMs: 1000 }, async () => "first");
      await capacity.execute({ timeoutMs: 1000 }, async () => "fallback");
      expect(repository.tryAcquire).toHaveBeenCalledTimes(1);
      let finish!: () => void;
      const held = new Promise<void>((resolve) => { finish = resolve; });
      const first = capacity.execute({ timeoutMs: 1000 }, async () => held);
      const work = vi.fn();
      await expect(capacity.execute({ timeoutMs: 10 }, work)).rejects.toThrow();
      expect(work).not.toHaveBeenCalled(); finish(); await first;
    });
    expect(repository.release).toHaveBeenCalledTimes(1);
  });
  it("aborts running work at its deadline, retaining capacity until work settles", async () => {
    const { capacity, live } = fixture();
    await expect(capacity.execute({ timeoutMs: 10 }, async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      expect(live.size).toBe(1);
      signal.throwIfAborted();
    })).rejects.toThrow();
    expect(live.size).toBe(0);
  });

  describe("streamed work", () => {
    afterEach(() => { vi.useRealTimers(); });

    it("is not aborted at the deadline, and keeps its lease renewed while it runs", async () => {
      vi.useFakeTimers();
      const { capacity, repository, live } = fixture();
      let aborted = false;
      const work = capacity.execute({ timeoutMs: 2_000, streamed: true }, (signal) => new Promise<string>((resolve) => {
        signal.addEventListener("abort", () => { aborted = true; }, { once: true });
        setTimeout(() => resolve("a long story"), 9_500);
      }));
      await vi.advanceTimersByTimeAsync(9_500);
      expect(await work).toBe("a long story");
      expect(aborted).toBe(false);
      // The lease starts whole, with its grace period, and is renewed every half timeout to the same length.
      expect(repository.tryAcquire).toHaveBeenCalledExactlyOnceWith(1, 7_000, null);
      expect(repository.renew.mock.calls).toEqual(Array.from({ length: 9 }, () => ["1", 7_000]));
      expect(live.size).toBe(0);
      // Nothing renews a released lease.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(repository.renew).toHaveBeenCalledTimes(9);
    });

    it("still gives up waiting for a permit at the deadline", async () => {
      const { capacity, live, repository } = fixture(); live.add("busy");
      const work = vi.fn();
      await expect(capacity.withPermit({ timeoutMs: 10, streamed: true }, work)).rejects.toMatchObject({ reason: "deadline" });
      expect(work).not.toHaveBeenCalled();
      expect(repository.renew).not.toHaveBeenCalled();
    });

    it("is still stopped by the caller", async () => {
      const { capacity, live } = fixture();
      const controller = new AbortController();
      const work = capacity.execute({ timeoutMs: 1_000, streamed: true, signal: controller.signal }, (signal) =>
        new Promise<never>((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); }));
      await vi.waitFor(() => expect(live.size).toBe(1));
      controller.abort(new Error("stopped by the caller"));
      await expect(work).rejects.toThrow("stopped by the caller");
      expect(live.size).toBe(0);
    });

    it("keeps the work when its lease is lost or cannot be renewed, and stops renewing a lost lease", async () => {
      vi.useFakeTimers();
      const { capacity, repository } = fixture();
      repository.renew.mockRejectedValueOnce(new Error("database unavailable")).mockResolvedValueOnce(false);
      const work = capacity.execute({ timeoutMs: 2_000, streamed: true }, () => new Promise<string>((resolve) => {
        setTimeout(() => resolve("paid output"), 6_500);
      }));
      await vi.advanceTimersByTimeAsync(6_500);
      expect(await work).toBe("paid output");
      // A failed renewal is tried again; a lease that no longer exists is not.
      expect(repository.renew).toHaveBeenCalledTimes(2);
    });

    it("does not renew the lease of work that is not streamed", async () => {
      vi.useFakeTimers();
      const { capacity, repository } = fixture();
      const work = capacity.execute({ timeoutMs: 4_000 }, () => new Promise<string>((resolve) => { setTimeout(() => resolve("done"), 3_500); }));
      await vi.advanceTimersByTimeAsync(3_500);
      expect(await work).toBe("done");
      expect(repository.renew).not.toHaveBeenCalled();
    });
  });
});
