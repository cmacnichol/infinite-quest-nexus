import type { FastifyReply } from "fastify";

/**
 * Runs a route handler and settles when its work is done, also when the client left.
 *
 * A handler that returns `reply.send(stream)` waits for the end of that answer. Since version 5.12.9, Fastify never
 * settles this wait when the client leaves first, so cleanup after the handler would never run. The work of such a
 * handler ends when it has handed over its answer and the connection is closed. A handler that still works keeps
 * running, whether the client is there or not.
 */
export function runHandler(reply: FastifyReply, handler: () => unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let answered = false;
    const settleIfAbandoned = () => {
      if (answered && reply.raw.destroyed && !reply.raw.writableEnded) finish(() => resolve(undefined));
    };
    const finish = (settle: () => void) => {
      reply.raw.off("close", settleIfAbandoned);
      settle();
    };
    const send = reply.send;
    reply.send = function (this: FastifyReply, ...payload: Parameters<typeof send>) {
      const result = send.apply(this, payload);
      answered = true;
      settleIfAbandoned();
      return result;
    } as typeof send;
    reply.raw.once("close", settleIfAbandoned);
    (async () => handler())().then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error))
    );
  });
}
