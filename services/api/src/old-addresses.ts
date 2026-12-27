import type { FastifyInstance } from "fastify";

/**
 * Browsers keep the former permanent redirect from `/` to `/nexus/`, so `/nexus/` has to forward as well.
 * The old library names its view after `#`. A browser keeps that part across a redirect, and the Home page reads it.
 */
const HOME_ADDRESSES = ["/", "/index.html", "/nexus", "/nexus/", "/nexus/index.html"];

/** The page of the new interface for an address of the old Story Player. */
export function newStoryAddress(campaignId: string | undefined, query: URLSearchParams): string {
  if (!campaignId) return "/app/story";
  const address = `/app/story/${encodeURIComponent(campaignId)}`, turn = query.get("turn");
  if (query.has("character")) return `${address}#characters`;
  return turn !== null && /^[1-9]\d{0,8}$/u.test(turn) ? `${address}?turn=${turn}` : address;
}

/** The forwards are temporary, and no browser may keep them, until the old interface is removed. */
export function registerOldAddresses(app: FastifyInstance): void {
  for (const address of HOME_ADDRESSES) {
    app.get(address, async (_request, reply) => reply.header("cache-control", "no-store").redirect("/app/", 302));
  }
  for (const address of ["/story", "/story/:campaignId"]) {
    app.get<{ Params: { campaignId?: string } }>(address, async (request, reply) => {
      const query = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
      return reply.header("cache-control", "no-store").redirect(newStoryAddress(request.params.campaignId, query), 302);
    });
  }
  app.get("/old", async (_request, reply) => reply.redirect("/old/", 302));
}
