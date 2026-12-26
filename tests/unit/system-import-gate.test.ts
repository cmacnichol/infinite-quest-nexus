import { once } from "node:events";
import { connect, type AddressInfo } from "node:net";
import { Readable } from "node:stream";
import fastifyMultipart from "@fastify/multipart";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseClient, DatabasePool } from "../../packages/database/src/pool.js";
import {
  registerSystemImportGate,
  withExclusiveSystemImport,
  withSystemMutationPermit,
} from "../../services/api/src/system-import-gate.js";

function gatePool(available: boolean) {
  const queries: string[] = [];
  const client = {
    async query(sql: string) {
      queries.push(sql);
      if (sql.includes("pg_try_advisory_lock_shared")) {
        return { rows: [{ acquired: available }] };
      }
      if (sql.includes("pg_advisory_unlock_shared")) {
        return { rows: [{ released: true }] };
      }
      return { rows: [] };
    },
    release: vi.fn(),
  } as unknown as DatabaseClient;
  return {
    pool: { connect: vi.fn(async () => client) } as unknown as DatabasePool,
    client,
    queries,
  };
}

describe("System Import mutation gate", () => {
  it("holds a shared mutation permit until the work completes", async () => {
    const fixture = gatePool(true);
    const observed: string[] = [];

    await expect(withSystemMutationPermit(fixture.pool, async () => {
      observed.push("work");
      expect(fixture.queries.some((sql) => sql.includes("pg_advisory_unlock_shared"))).toBe(false);
      return 42;
    })).resolves.toBe(42);

    expect(observed).toEqual(["work"]);
    expect(fixture.queries.map((sql) => sql.match(/pg_[a-z_]+/u)?.[0])).toEqual([
      "pg_try_advisory_lock_shared",
      "pg_advisory_unlock_shared",
    ]);
    expect(fixture.client.release).toHaveBeenCalledOnce();
  });

  it("keeps the result and closes the connection when the lock cannot be returned", async () => {
    const release = vi.fn();
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("pg_advisory_unlock_shared")) throw new Error("connection lost");
      return { rows: [{ acquired: true }] };
    });
    const pool = { connect: async () => ({ query, release }) } as unknown as DatabasePool;

    await expect(withSystemMutationPermit(pool, async () => "saved")).resolves.toBe("saved");

    expect(release.mock.calls).toEqual([[true]]);
  });

  it("returns a stable unavailable error while the exclusive import owns the gate", async () => {
    const fixture = gatePool(false);
    const work = vi.fn();

    await expect(withSystemMutationPermit(fixture.pool, work)).rejects.toMatchObject({
      statusCode: 503,
      code: "system-import-in-progress",
    });

    expect(work).not.toHaveBeenCalled();
    expect(fixture.client.release).toHaveBeenCalledOnce();
  });

  it("takes the exclusive import lock in the caller transaction", async () => {
    const queries: string[] = [];
    const client = {
      async query(sql: string) {
        queries.push(sql);
        return { rows: [] };
      },
    } as unknown as DatabaseClient;

    await expect(withExclusiveSystemImport(client, async () => "committed")).resolves.toBe("committed");

    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("pg_advisory_xact_lock");
  });

  it("blocks domain mutations but leaves health, status, safe methods, and commit enqueue available", async () => {
    const fixture = gatePool(false);
    const app = Fastify();
    registerSystemImportGate(app, { pool: fixture.pool, enabled: true });
    app.get("/health/ready", async () => ({ status: "ready" }));
    app.get("/api/v1/worlds", async () => ({ worlds: [] }));
    app.post("/api/v1/worlds", async () => ({ created: true }));
    app.get("/api/v1/system-imports/:jobId", async () => ({ status: "importing" }));
    app.post("/api/v1/system-imports", async () => ({ status: "queued" }));

    const [mutation, health, status, read, enqueue] = await Promise.all([
      app.inject({ method: "POST", url: "/api/v1/worlds" }),
      app.inject({ method: "GET", url: "/health/ready" }),
      app.inject({ method: "GET", url: "/api/v1/system-imports/job-1" }),
      app.inject({ method: "GET", url: "/api/v1/worlds" }),
      app.inject({ method: "POST", url: "/api/v1/system-imports" }),
    ]);

    expect(mutation.statusCode).toBe(503);
    expect(mutation.json()).toMatchObject({ code: "system-import-in-progress" });
    expect(health.statusCode).toBe(200);
    expect(status.statusCode).toBe(200);
    expect(read.statusCode).toBe(200);
    expect(enqueue.statusCode).toBe(200);
    await app.close();
  });

  describe("when requests end", () => {
    let releaseWork: () => void;
    let app: FastifyInstance;
    let fixture: ReturnType<typeof gatePool>;
    let entered: Promise<void>;
    const locks = () => fixture.queries.map((sql) => sql.match(/pg_[a-z_]+/u)?.[0]);
    const HELD = ["pg_try_advisory_lock_shared"];
    const RETURNED = ["pg_try_advisory_lock_shared", "pg_advisory_unlock_shared"];

    async function send(path: string, headers: string, body: string) {
      const socket = connect((app.server.address() as AddressInfo).port, "127.0.0.1");
      socket.on("error", () => undefined);
      await once(socket, "connect");
      socket.write(`POST ${path} HTTP/1.1\r\nHost: localhost\r\n${headers}\r\n${body}`);
      return socket;
    }

    beforeEach(async () => {
      fixture = gatePool(true);
      app = Fastify();
      await app.register(fastifyMultipart);
      registerSystemImportGate(app, { pool: fixture.pool, enabled: true });
      const work = new Promise<void>((resolve) => { releaseWork = resolve; });
      let enter: () => void;
      entered = new Promise((resolve) => { enter = resolve; });
      app.post("/work", async () => { enter(); await work; return { done: true }; });
      app.post("/upload", async (request) => {
        enter();
        for await (const part of request.parts()) if (part.type === "file") await part.toBuffer();
        return { done: true };
      });
      app.post("/stream", async (_request, reply) => {
        enter();
        return reply.send(Readable.from((async function* () { yield "first"; await work; yield "last"; })()));
      });
      app.post("/fail", async () => { throw new Error("failed"); });
      await app.listen({ host: "127.0.0.1", port: 0 });
    });

    afterEach(async () => {
      releaseWork();
      await app.close();
    });

    it.each(["/work", "/stream", "/fail"])("returns the permit of a finished request once (%s)", async (url) => {
      releaseWork();
      await app.inject({ method: "POST", url });

      await vi.waitFor(() => expect(locks()).toEqual(RETURNED));
      expect(fixture.client.release).toHaveBeenCalledOnce();
    });

    it("keeps the permit while the work of an abandoned request continues", async () => {
      const socket = await send("/work", "Content-Length: 0\r\n", "");
      await entered;
      socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(locks()).toEqual(HELD);

      releaseWork();
      await vi.waitFor(() => expect(locks()).toEqual(RETURNED));
      expect(fixture.client.release).toHaveBeenCalledOnce();
    });

    it("returns the permit when the client leaves a streamed answer", async () => {
      const socket = await send("/stream", "Content-Length: 0\r\n", "");
      await once(socket, "data");
      expect(locks()).toEqual(HELD);

      socket.destroy();
      await vi.waitFor(() => expect(locks()).toEqual(RETURNED));
      expect(fixture.client.release).toHaveBeenCalledOnce();
    });

    it("returns the permit when the client leaves an upload", async () => {
      const socket = await send("/upload", "Content-Type: multipart/form-data; boundary=x\r\nContent-Length: 9999\r\n",
        "--x\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.txt\"\r\n\r\npart");
      await entered;
      expect(locks()).toEqual(HELD);

      socket.destroy();
      await vi.waitFor(() => expect(locks()).toEqual(RETURNED));
      expect(fixture.client.release).toHaveBeenCalledOnce();
    });

    it("takes no permit for a request that never arrives completely", async () => {
      const received = once(app.server, "request");
      const socket = await send("/work", "Content-Type: application/json\r\nContent-Length: 9999\r\n", "{");
      await received;
      socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(fixture.pool.connect).not.toHaveBeenCalled();
    });
  });

  it("does not install database gate work while the capability is disabled", async () => {
    const fixture = gatePool(false);
    const app = Fastify();
    registerSystemImportGate(app, { pool: fixture.pool, enabled: false });
    app.post("/api/v1/worlds", async () => ({ created: true }));

    const response = await app.inject({ method: "POST", url: "/api/v1/worlds" });

    expect(response.statusCode).toBe(200);
    expect(fixture.pool.connect).not.toHaveBeenCalled();
    await app.close();
  });
});
