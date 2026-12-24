import { providerEndpointIdentity } from "../../../../contracts/src/provider-capability-identity.js";

// The Snapshots section at https://developers.openai.com/api/docs/models/{alias} names the
// snapshot an alias resolves to. Keep the pair explicit. Other dated versions need their own ID.
const OPENAI_SNAPSHOTS = new Map([
  ["gpt-4.1", "gpt-4.1-2025-04-14"],
  ["gpt-4.1-mini", "gpt-4.1-mini-2025-04-14"],
  ["gpt-4.1-nano", "gpt-4.1-nano-2025-04-14"],
  ["gpt-4o", "gpt-4o-2024-08-06"],
  ["gpt-4o-mini", "gpt-4o-mini-2024-07-18"],
  ["gpt-5", "gpt-5-2025-08-07"],
  ["gpt-5-mini", "gpt-5-mini-2025-08-07"],
  ["gpt-5-nano", "gpt-5-nano-2025-08-07"],
  ["gpt-5-pro", "gpt-5-pro-2025-10-06"],
  ["gpt-5.1", "gpt-5.1-2025-11-13"],
  ["gpt-5.2", "gpt-5.2-2025-12-11"],
  ["gpt-5.2-pro", "gpt-5.2-pro-2025-12-11"],
  ["gpt-5.4", "gpt-5.4-2026-03-05"],
  ["gpt-5.4-mini", "gpt-5.4-mini-2026-03-17"],
  ["gpt-5.4-nano", "gpt-5.4-nano-2026-03-17"],
  ["gpt-5.4-pro", "gpt-5.4-pro-2026-03-05"],
  ["gpt-5.5", "gpt-5.5-2026-04-23"],
  ["gpt-5.5-pro", "gpt-5.5-pro-2026-04-23"],
  ["o1", "o1-2024-12-17"],
  ["o1-pro", "o1-pro-2025-03-19"],
  ["o3", "o3-2025-04-16"],
  ["o3-mini", "o3-mini-2025-01-31"],
  ["o3-pro", "o3-pro-2025-06-10"],
  ["o4-mini", "o4-mini-2025-04-16"]
]);

// Both spellings dispatch to the same OpenAI API root. Custom endpoints have no verified aliases.
const OPENAI_ENDPOINTS = new Set(["https://api.openai.com", "https://api.openai.com/v1"].map(providerEndpointIdentity));

/** Whether an address is the API of OpenAI itself, and not a server that speaks the same protocol. */
export const isOpenAiEndpoint = (baseUrl: string): boolean => OPENAI_ENDPOINTS.has(providerEndpointIdentity(baseUrl));

export function matchesOpenAiModel(endpointIdentity: string | undefined, requested: string, returned: unknown): boolean {
  if (typeof returned !== "string" || !returned) return false;
  return returned === requested
    || (endpointIdentity !== undefined && OPENAI_ENDPOINTS.has(endpointIdentity) && OPENAI_SNAPSHOTS.get(requested) === returned);
}
