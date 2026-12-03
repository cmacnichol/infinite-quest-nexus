import { describe, expect, it } from "vitest";
import { CastDiscoveryPolicyUpgradeRequiredError, castDiscoveryFrozenIdentitySchema } from "../../packages/contracts/src/campaign-cast-discovery.js";
import { CAST_DISCOVERY_SYSTEM_PROMPT_V1, CAST_DISCOVERY_SYSTEM_PROMPT_V2, castDiscoveryTrustedPrompt } from "../../packages/contracts/src/prompt-library.js";
import { buildCastDiscoverySource, validateCastDiscovery } from "../../packages/domain/src/campaign-cast-discovery.js";

const scope = { ownerUserId: "11111111-1111-4111-8111-111111111111", campaignId: "22222222-2222-4222-8222-222222222222" };
const source = buildCastDiscoverySource({ scope, turnId: "33333333-3333-4333-8333-333333333333", turnNumber: 1,
  narrationRevision: 0, timelineRevision: 0, narration: "Mara has blue eyes." });
const output = { version: 1, characters: [] };

describe("cast identity policy confident_v3 reader", () => {
  it("parses confident_v3 only with prompt v3", () => {
    expect(castDiscoveryFrozenIdentitySchema.parse({ identityPolicy: "confident_v3", promptIdentifier: "cast-discovery-prompt-v3" }))
      .toEqual({ identityPolicy: "confident_v3", promptIdentifier: "cast-discovery-prompt-v3" });
    for (const mismatched of [
      { identityPolicy: "confident_v3", promptIdentifier: "cast-discovery-prompt-v1" },
      { identityPolicy: "confident_v3", promptIdentifier: "cast-discovery-prompt-v2" },
      { identityPolicy: "confident_v3" },
      { identityPolicy: "strict", promptIdentifier: "cast-discovery-prompt-v3" },
      { identityPolicy: "unique_name", promptIdentifier: "cast-discovery-prompt-v3" },
      { promptIdentifier: "cast-discovery-prompt-v3" }
    ]) expect(castDiscoveryFrozenIdentitySchema.safeParse(mismatched).success).toBe(false);
  });

  it("strict and unique_name pairs are unchanged", () => {
    expect(castDiscoveryFrozenIdentitySchema.parse({})).toEqual({ identityPolicy: "strict", promptIdentifier: "cast-discovery-prompt-v1" });
    expect(castDiscoveryFrozenIdentitySchema.parse({ identityPolicy: "strict", promptIdentifier: "cast-discovery-prompt-v1" }))
      .toEqual({ identityPolicy: "strict", promptIdentifier: "cast-discovery-prompt-v1" });
    expect(castDiscoveryFrozenIdentitySchema.parse({ identityPolicy: "unique_name", promptIdentifier: "cast-discovery-prompt-v2" }))
      .toEqual({ identityPolicy: "unique_name", promptIdentifier: "cast-discovery-prompt-v2" });
    expect(castDiscoveryFrozenIdentitySchema.safeParse({ identityPolicy: "strict", promptIdentifier: "cast-discovery-prompt-v2" }).success).toBe(false);
    expect(castDiscoveryFrozenIdentitySchema.safeParse({ identityPolicy: "unique_name", promptIdentifier: "cast-discovery-prompt-v1" }).success).toBe(false);
    expect(castDiscoveryTrustedPrompt("cast-discovery-prompt-v1")).toBe(CAST_DISCOVERY_SYSTEM_PROMPT_V1);
    expect(castDiscoveryTrustedPrompt("cast-discovery-prompt-v2")).toBe(CAST_DISCOVERY_SYSTEM_PROMPT_V2);
    for (const identityPolicy of ["strict", "unique_name"] as const) {
      expect(validateCastDiscovery({ source, output, knownCharacters: [], identityPolicy })).toEqual({ accepted: [], rejected: [], unresolved: [] });
    }
  });

  it("refuses to execute confident_v3 with an upgrade-required error", () => {
    const prompt = () => castDiscoveryTrustedPrompt("cast-discovery-prompt-v3");
    expect(prompt).toThrow(CastDiscoveryPolicyUpgradeRequiredError);
    try { prompt(); } catch (error) {
      expect((error as CastDiscoveryPolicyUpgradeRequiredError).code).toBe("cast_identity_policy_upgrade_required");
    }
    expect(() => validateCastDiscovery({ source, output, knownCharacters: [], identityPolicy: "confident_v3" }))
      .toThrow(CastDiscoveryPolicyUpgradeRequiredError);
  });
});
