import { resolveChatCompletions } from "./chat-completions.js";
import { compatibleServerForRecords } from "./compatible-server.js";
import { sha256Hex } from "./hash.js";

type RouteConfiguration = Readonly<Record<string, unknown>>;

/** Older jobs hashed the exact Chat representation stored with the profile. */
export function matchesProfileRevision(provider: Readonly<{
  executionRevision?: string;
  historicalExecutionRevision?: string;
}>, revision: string): boolean {
  return Boolean(provider.executionRevision)
    && (provider.executionRevision === revision || provider.historicalExecutionRevision === revision);
}

/** An explicit choice supersedes the streamingSupport alias on imported profiles. */
export function providerStreamingEnabled(configuration: RouteConfiguration): boolean {
  return typeof configuration.streaming === "boolean" ? configuration.streaming : configuration.streamingSupport === true;
}

/** The default at the new-work boundary. Historical response contracts carry their own policy. */
export function effectiveSchemaPolicy(configuration: RouteConfiguration): "required" | "auto" | "legacy" {
  const policy = configuration.textResponseFormatPolicy;
  return policy === "legacy" || policy === "auto" ? policy : "required";
}

/**
 * What a new text profile starts with. It is the one choice that every provider type can play on an installation without
 * verification records, with native text execution on or off.
 */
export const NEW_TEXT_PROFILE_SCHEMA_POLICY = "legacy" as const;

/** Keep the bytes used by probes with explicit streaming and policy settings. */
export function capabilityRouteConfigHash(configuration: RouteConfiguration): string {
  const settings = configuration.chatCompletions === undefined ? undefined : resolveChatCompletions(configuration);
  const legacy = resolveChatCompletions();
  const unchanged = !settings || (settings.tokenLimitField === legacy.tokenLimitField && settings.instructionRole === legacy.instructionRole
    && settings.sampling && settings.streamUsageOption && settings.jsonObject);
  // A record says what one server did with a schema, so naming a server that Nexus treats differently asks for new ones.
  const server = compatibleServerForRecords(configuration);
  return sha256Hex(JSON.stringify({
    version: 1,
    streaming: providerStreamingEnabled(configuration),
    textResponseFormatPolicy: effectiveSchemaPolicy(configuration),
    ...(configuration.reasoningEffort === undefined ? {} : { reasoningEffort: configuration.reasoningEffort }),
    ...(unchanged ? {} : { chatCompletions: settings }),
    ...(server ? { compatibleServer: server } : {})
  }));
}

/** Used only to validate unchanged, previously queued profiles, never to admit new work. */
export function historicalCapabilityRouteConfigHash(configuration: RouteConfiguration): string {
  const normalized = {
    version: 1,
    ...(typeof configuration.streaming === "boolean" ? { streaming: configuration.streaming } : {}),
    ...(typeof configuration.streamingSupport === "boolean" ? { streamingSupport: configuration.streamingSupport } : {}),
    ...(configuration.textResponseFormatPolicy === "legacy" || configuration.textResponseFormatPolicy === "auto" || configuration.textResponseFormatPolicy === "required"
      ? { textResponseFormatPolicy: configuration.textResponseFormatPolicy }
      : {})
  };
  return sha256Hex(JSON.stringify(normalized));
}

/** Shared by capability projection and runtime dispatch identity checks. */
export function providerEndpointIdentity(baseUrl: string): string {
  return sha256Hex(baseUrl.replace(/\/+$/, ""));
}
