import type { IncomingMessage, ServerResponse } from "node:http";
import { createProviderNetworkPolicy, type ProviderNetworkResolver } from "../../packages/security/src/provider-network-policy.js";
import { configureDefaultProviderTransport, createProviderTransport } from "../../packages/story-engine/src/provider-transport.js";
import type { ProviderTransport } from "../../packages/story-engine/src/provider-transport.js";

/** Serve discovery separately so it cannot consume a queued Chat reply. */
export function serveModelList(request: IncomingMessage, response: ServerResponse, model: string): boolean {
  if (request.method !== "GET" || request.url !== "/v1/models") return false;
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
  return true;
}

const TEST_HOSTS = new Set(["embedding.test"]);
let installedTransport: ProviderTransport | null = null;

const integrationResolver: ProviderNetworkResolver = async (hostname) => {
  if (TEST_HOSTS.has(hostname.toLowerCase())) return [{ address: "127.0.0.1", family: 4 }];
  return [];
};

export function installIntegrationProviderTransport(allowlist = ["127.0.0.0/8"]) {
  const transport = createProviderTransport({
    policy: createProviderNetworkPolicy({ allowlist, resolver: integrationResolver }),
    fetcher: (input, init) => globalThis.fetch(input, init)
  });
  configureDefaultProviderTransport(transport);
  installedTransport = transport;
  return transport;
}

export function currentIntegrationProviderTransport(): ProviderTransport {
  if (!installedTransport) {
    installedTransport = createProviderTransport({
      policy: createProviderNetworkPolicy({ allowlist: [] }),
      fetcher: (input, init) => globalThis.fetch(input, init),
    });
  }
  return installedTransport;
}
