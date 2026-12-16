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
