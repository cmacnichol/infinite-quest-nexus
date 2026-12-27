import { once } from "node:events";
import { connect, type AddressInfo } from "node:net";
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { runHandler } from "../../services/api/src/abandoned-reply.js";
import { installLocalHttpDrain } from "../../services/api/src/local-http-drain.js";
import { installRequestAdmission } from "../../services/api/src/request-admission.js";

const endless = () => Readable.from((async function* () { yield "first"; await new Promise(() => undefined); })());

async function leaveAfterFirstBytes(app: FastifyInstance, method: string, path: string) {
  const socket = connect((app.server.address() as AddressInfo).port, "127.0.0.1");
  socket.on("error", () => undefined);
  await once(socket, "connect");
  socket.write(`${method} ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n`);
  await once(socket, "data");
  socket.destroy();
}

describe("handlers whose client leaves", () => {
  let app: FastifyInstance;
  beforeEach(() => { app = Fastify(); });
  afterEach(async () => { await app.close(); });

  it("lets a restart go on after an abandoned download", async () => {
    const drained = installLocalHttpDrain(app, () => false);
    app.get("/api/v1/picture", async (_request, reply) => reply.send(endless()));
    await app.listen({ host: "127.0.0.1", port: 0 });

    await leaveAfterFirstBytes(app, "GET", "/api/v1/picture");

    const done = vi.fn();
    void drained().then(done);
    await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
  });

  it("returns the request slot of an abandoned streamed answer", async () => {
    const release = vi.fn(async () => undefined);
    const security = {
      apiRateLimitWindowSeconds: 60, apiRateLimitProviderRequests: 9, apiRateLimitImportRequests: 9,
      apiRateLimitGenerationRequests: 9, apiConcurrencyProviderRequests: 9, apiConcurrencyImportRequests: 9
    };
    const pool = { query: async () => ({ rows: [{ id: "00000000-0000-4000-8000-000000000001" }], rowCount: 1 }) };
    installRequestAdmission(app, pool as never, { security, workerLeaseSeconds: 60 } as never, {
      acquire: async () => ({ allowed: true, leaseId: "lease" }) as never, release: release as never
    });
    app.post("/api/v1/imports/campaign-archive", async (_request, reply) => reply.send(endless()));
    await app.listen({ host: "127.0.0.1", port: 0 });

    await leaveAfterFirstBytes(app, "POST", "/api/v1/imports/campaign-archive");

    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  });

  describe("runHandler", () => {
    let settled: Mock<() => void>;
    let entered: Promise<void>;
    let releaseWork: () => void;

    async function serve(answer: (reply: FastifyReply) => unknown) {
      settled = vi.fn<() => void>();
      let enter: () => void;
      entered = new Promise((resolve) => { enter = resolve; });
      const work = new Promise<void>((resolve) => { releaseWork = resolve; });
      app.post("/work", async (_request, reply) => {
        try {
          return await runHandler(reply, async () => { enter(); await work; return answer(reply); });
        } finally {
          settled();
        }
      });
      await app.listen({ host: "127.0.0.1", port: 0 });
    }

    it.each([
      ["a plain answer", (reply: FastifyReply) => reply.code(202).send({ done: true })],
      ["a stream", (reply: FastifyReply) => reply.send(endless())],
      ["a returned value", () => ({ done: true })]
    ])("waits for the work, not for the client, and then ends with %s", async (_name, answer) => {
      await serve(answer);
      const socket = connect((app.server.address() as AddressInfo).port, "127.0.0.1");
      socket.on("error", () => undefined);
      await once(socket, "connect");
      socket.write("POST /work HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n");
      await entered;
      socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(settled).not.toHaveBeenCalled();

      releaseWork();
      await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    });

    it("passes answers and errors on unchanged", async () => {
      await serve((reply) => reply.code(202).send({ done: true }));
      app.log.level = "silent";
      releaseWork();
      const answer = await app.inject({ method: "POST", url: "/work" });
      expect([answer.statusCode, answer.json()]).toEqual([202, { done: true }]);

      const failure = Fastify();
      failure.post("/fail", async (_request, reply) => runHandler(reply, async () => { throw Object.assign(new Error("no"), { statusCode: 409 }); }));
      expect((await failure.inject({ method: "POST", url: "/fail" })).statusCode).toBe(409);
      await failure.close();
    });
  });
});
