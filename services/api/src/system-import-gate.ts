import type { FastifyInstance, FastifyRequest } from "fastify";
import { runHandler } from "./abandoned-reply.js";
import { SYSTEM_IMPORT_LOCK_KEY } from "../../../packages/database/src/system-archive-import-repository.js";
import type { DatabaseClient, DatabasePool } from "../../../packages/database/src/pool.js";

export { SYSTEM_IMPORT_LOCK_KEY };

type HeldMutationPermit = Readonly<{
  release(): Promise<void>;
}>;

function importInProgressError(): Error & {
  statusCode: 503;
  code: "system-import-in-progress";
  expose: true;
} {
  return Object.assign(new Error("A System Import currently owns the application mutation gate."), {
    statusCode: 503 as const,
    code: "system-import-in-progress" as const,
    expose: true as const,
  });
}

async function tryMutationPermit(pool: DatabasePool): Promise<HeldMutationPermit | null> {
  const client = await pool.connect();
  let acquired = false;
  try {
    const result = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock_shared(hashtextextended($1,0)) AS acquired",
      [SYSTEM_IMPORT_LOCK_KEY],
    );
    acquired = result.rows[0]?.acquired === true;
    if (!acquired) {
      client.release();
      return null;
    }
    let released = false;
    return Object.freeze({
      async release() {
        if (released) return;
        released = true;
        try {
          await client.query(
            "SELECT pg_advisory_unlock_shared(hashtextextended($1,0)) AS released",
            [SYSTEM_IMPORT_LOCK_KEY],
          );
          client.release();
        } catch {
          // Closing the connection also returns the lock. The work is done, so its result stays valid.
          client.release(true);
        }
      },
    });
  } catch (error) {
    if (!acquired) client.release();
    throw error;
  }
}

export async function withSystemMutationPermit<T>(
  pool: DatabasePool,
  work: () => Promise<T>,
): Promise<T> {
  const permit = await tryMutationPermit(pool);
  if (!permit) throw importInProgressError();
  try {
    return await work();
  } finally {
    await permit.release();
  }
}

export async function withExclusiveSystemImport<T>(
  client: DatabaseClient,
  work: () => Promise<T>,
): Promise<T> {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
    [SYSTEM_IMPORT_LOCK_KEY],
  );
  return work();
}

const SAFE_METHODS = ["GET", "HEAD", "OPTIONS"];

function requestPath(request: FastifyRequest): string {
  return request.url.split(/[?#]/u, 1)[0] ?? request.url;
}

function requiresMutationPermit(request: FastifyRequest): boolean {
  if (SAFE_METHODS.includes(request.method)) return false;
  return !(request.method === "POST" && requestPath(request) === "/api/v1/system-imports");
}

/**
 * Runs every handler that can change something under a permit. The permit belongs to the work, not to the connection:
 * a client that leaves early does not end the work, and Fastify runs no response hook for it.
 */
export function registerSystemImportGate(
  app: FastifyInstance,
  options: Readonly<{ pool: DatabasePool; enabled: boolean }>,
): void {
  if (!options.enabled) return;
  app.addHook("onRoute", (route) => {
    if ([route.method].flat().every((method) => SAFE_METHODS.includes(method))) return;
    const handler = route.handler;
    route.handler = async function (request, reply) {
      const work = () => runHandler(reply, () => handler.call(this, request, reply));
      return requiresMutationPermit(request) ? withSystemMutationPermit(options.pool, work) : work();
    };
  });
}
