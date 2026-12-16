import { z } from "zod";

// These values are identifiers, never free-form headers, credentials or prose.
export const manifestIdentifier = z.string().max(256).regex(/^(?!mnfst_|sk-|Bearer)[a-z0-9][a-z0-9_.:@/+-]*$/i);
export const manifestRoutingSchema = z.strictObject({
  model: manifestIdentifier.optional(),
  provider: manifestIdentifier.optional(),
  tier: z.string().max(64).regex(/^[a-z][a-z0-9_-]*$/i).optional(),
  fallbackFrom: manifestIdentifier.optional(),
  fallbackIndex: z.number().int().min(0).max(9999).optional(),
  fallbackExhausted: z.boolean().optional()
}).refine(value => Object.keys(value).length > 0);
export type ManifestRouting = z.infer<typeof manifestRoutingSchema>;

export function directManifestRoute(route: ManifestRouting | undefined): route is ManifestRouting & { provider: string; model: string } {
  return Boolean(route?.provider && route.model && !route.fallbackFrom && route.fallbackIndex === undefined && !route.fallbackExhausted);
}

/** A gateway custom integration names its upstream by UUID instead of the user's alias. */
export function manifestModelMatches(requested: string, returned: string | null | undefined, routing?: ManifestRouting): boolean {
  if (!returned || requested === returned || requested === "auto") return true;
  if (routing?.fallbackExhausted !== true && (routing?.fallbackFrom || routing?.fallbackIndex !== undefined)) return true;
  const slash = requested.indexOf("/");
  return Boolean(slash > 0 && routing?.provider && /^custom:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(routing.provider)
    && routing.model === returned && returned === routing.provider + requested.slice(slash));
}
