import { describe, expect, it } from "vitest";
import {
  CHARACTER_TRACKING_LIMIT_COPY, campaignCreateSchema, characterTrackingLimitSchema, campaignUpdateSchema, effectiveCharacterTrackingLevel,
  resolveCharacterTracking, type CharacterTrackingInstallation
} from "../../packages/contracts/src/index.js";

const all: CharacterTrackingInstallation = { castEditingEnabled: true, castDiscoveryEnabled: true, castAutoMatchEnabled: true, castContextEnabled: true };
const worldVersionId = "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f";

describe("resolveCharacterTracking", () => {
  it("resolves null to today's installation rules", () => {
    expect(resolveCharacterTracking(all, null)).toEqual({ setting: null, discovery: true, mentions: true, castContext: true, pointOfView: true, limitedBy: null });
    expect(resolveCharacterTracking({ ...all, castAutoMatchEnabled: false }, null).mentions).toBe(false);
    expect(resolveCharacterTracking({ ...all, castDiscoveryEnabled: false }, null)).toMatchObject({ discovery: false, mentions: false, limitedBy: null });
    expect(resolveCharacterTracking({ ...all, castEditingEnabled: false }, null)).toMatchObject({ discovery: false, mentions: false, castContext: false, pointOfView: false, limitedBy: null });
  });

  it("off grants nothing", () => {
    expect(resolveCharacterTracking(all, "off")).toEqual({ setting: "off", discovery: false, mentions: false, castContext: false, pointOfView: false, limitedBy: null });
  });

  it("track grants discovery and mentions without auto-match", () => {
    expect(resolveCharacterTracking({ ...all, castAutoMatchEnabled: false }, "track"))
      .toEqual({ setting: "track", discovery: true, mentions: true, castContext: false, pointOfView: false, limitedBy: null });
  });

  it("track_and_use grants context and the point-of-view block", () => {
    const resolved = resolveCharacterTracking({ ...all, castAutoMatchEnabled: false }, "track_and_use");
    expect(resolved).toEqual({ setting: "track_and_use", discovery: true, mentions: true, castContext: true, pointOfView: true, limitedBy: null });
    expect(effectiveCharacterTrackingLevel(resolved)).toBe("track_and_use");
  });

  it.each(["off", "track", "track_and_use"] as const)("editing off limits every level with editing_disabled (%s)", (setting) => {
    const resolved = resolveCharacterTracking({ ...all, castEditingEnabled: false }, setting);
    expect(resolved).toMatchObject({ discovery: false, mentions: false, castContext: false, pointOfView: false, limitedBy: setting === "off" ? null : "editing_disabled" });
    expect(effectiveCharacterTrackingLevel(resolved)).toBe("off");
  });

  it("track_and_use with context off reports context_disabled and keeps pointOfView", () => {
    const resolved = resolveCharacterTracking({ ...all, castContextEnabled: false }, "track_and_use");
    expect(resolved).toMatchObject({ discovery: true, mentions: true, castContext: false, pointOfView: true, limitedBy: "context_disabled" });
    expect(effectiveCharacterTrackingLevel(resolved)).toBe("track_and_use");
    expect(resolveCharacterTracking({ ...all, castContextEnabled: false }, "track").limitedBy).toBeNull();
  });

  it("track with discovery off reports discovery_disabled and keeps mentions (D24)", () => {
    for (const setting of ["track", "track_and_use"] as const) {
      expect(resolveCharacterTracking({ ...all, castDiscoveryEnabled: false, castContextEnabled: false }, setting))
        .toMatchObject({ discovery: false, mentions: true, limitedBy: "discovery_disabled" });
    }
    expect(effectiveCharacterTrackingLevel(resolveCharacterTracking({ ...all, castDiscoveryEnabled: false }, "track"))).toBe("track");
  });

  it("chosen levels record mentions whenever editing is on, independent of discovery and auto-match", () => {
    const limited = { ...all, castDiscoveryEnabled: false, castAutoMatchEnabled: false };
    expect(resolveCharacterTracking(limited, "track").mentions).toBe(true);
    expect(resolveCharacterTracking(limited, "track_and_use").mentions).toBe(true);
    expect(resolveCharacterTracking(limited, "off").mentions).toBe(false);
    expect(resolveCharacterTracking(limited, null).mentions).toBe(false);
    expect(resolveCharacterTracking({ ...all, castEditingEnabled: false }, "track").mentions).toBe(false);
  });

  it("derives the limit type from one schema", () => {
    expect(characterTrackingLimitSchema.options).toEqual(["editing_disabled", "discovery_disabled", "context_disabled"]);
  });

  it("track_and_use with discovery off reports effective track_and_use and limitedBy discovery_disabled", () => {
    const resolved = resolveCharacterTracking({ ...all, castDiscoveryEnabled: false }, "track_and_use");
    expect(resolved.limitedBy).toBe("discovery_disabled");
    expect(effectiveCharacterTrackingLevel(resolved)).toBe("track_and_use");
  });

  it("carries the exact limit copy", () => {
    expect(CHARACTER_TRACKING_LIMIT_COPY).toEqual({
      editing_disabled: "Character editing is turned off for this installation.",
      discovery_disabled: "Character discovery is turned off for this installation.",
      context_disabled: "Character context is turned off for this installation."
    });
  });
});

describe("campaign Character tracking contracts", () => {
  it("campaignCreateSchema accepts characterTracking and omits it when absent", () => {
    expect(campaignCreateSchema.parse({ worldVersionId, title: "Quest", characterTracking: "track" }).characterTracking).toBe("track");
    expect("characterTracking" in campaignCreateSchema.parse({ worldVersionId, title: "Quest" })).toBe(false);
    expect(campaignCreateSchema.safeParse({ worldVersionId, title: "Quest", characterTracking: "bogus" }).success).toBe(false);
  });

  it("campaignUpdateSchema accepts characterTracking alone and rejects null", () => {
    expect(campaignUpdateSchema.parse({ characterTracking: "off" })).toEqual({ characterTracking: "off" });
    expect(campaignUpdateSchema.safeParse({ characterTracking: null }).success).toBe(false);
    expect(campaignUpdateSchema.safeParse({}).success).toBe(false);
  });
});
