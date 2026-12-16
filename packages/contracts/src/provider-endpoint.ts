import { z } from "zod";
import { providerEndpointIdentity } from "./provider-capability-identity.js";

/** Only the transport may append operation paths and request parameters. */
export const providerBaseUrlSchema = z.string().trim().refine((value) => {
  if (!/^https?:\/\/[^/]/.test(value) || /[?#\\\s]/.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && !/^https?:\/\/[^/]*@/.test(value);
}, "Base URL must use HTTP or HTTPS without credentials, query or fragment.");

/** OpenAI and compatible routes share the same effective versioned path. */
export function openAiApiRoot(baseUrl: string): string {
  const root = providerBaseUrlSchema.parse(baseUrl).replace(/\/+$/, "");
  return /\/v1$/i.test(root) ? root : `${root}/v1`;
}

/** Only an implicit /v1 has a probe identity distinct from the configured (and frozen) route. */
export function openAiProbeIdentity(providerType: string, baseUrl: string): { apiRootIdentity?: string } {
  if (providerType !== "openai" && providerType !== "openai_compatible") return {};
  const root = openAiApiRoot(baseUrl);
  return root === baseUrl.replace(/\/+$/, "") ? {} : { apiRootIdentity: providerEndpointIdentity(root) };
}
