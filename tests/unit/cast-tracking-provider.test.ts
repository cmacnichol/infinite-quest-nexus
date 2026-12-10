import { describe, expect, it, vi } from "vitest";
import { createCastTrackingProviderResolver } from "../../services/runtime/src/cast-tracking-provider.js";
import type { RuntimeTextExecution } from "../../services/runtime/src/provider-credential-transport-adapter.js";

const ownerUserId = "11111111-1111-4111-8111-111111111111", campaignId = "22222222-2222-4222-8222-222222222222";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function ports(options: { campaignProfile: string | null; answer?: { status: string; providerProfileId?: string; model?: string } }) {
  return {
    readCampaignTrackingProfileId: vi.fn(async () => options.campaignProfile),
    resolveDirect: vi.fn(async (request: { selectedProviderProfileId: string }) =>
      options.answer ?? { status: "resolved", providerProfileId: request.selectedProviderProfileId, model: "tracking-model" }),
    loadTextExecution: vi.fn(async (_owner: string, id: string, model?: string) => ({ id, model }) as unknown as RuntimeTextExecution)
  };
}

describe("character tracking provider", () => {
  it("returns null and resolves nothing when the campaign names no provider", async () => {
    const p = ports({ campaignProfile: null });
    expect(await createCastTrackingProviderResolver(p)({ ownerUserId, campaignId })).toBeNull();
    expect(p.readCampaignTrackingProfileId).toHaveBeenCalledWith(ownerUserId, campaignId);
    expect(p.resolveDirect).not.toHaveBeenCalled(); expect(p.loadTextExecution).not.toHaveBeenCalled();
  });
  it("loads the campaign's provider with the model resolution chose", async () => {
    const p = ports({ campaignProfile: A });
    expect(await createCastTrackingProviderResolver(p)({ ownerUserId, campaignId })).toMatchObject({ id: A, model: "tracking-model" });
    expect(p.resolveDirect).toHaveBeenCalledWith({ ownerUserId, providerRole: "text", selectedProviderProfileId: A });
  });
  it("prefers the provider the request names and does not read the campaign", async () => {
    const p = ports({ campaignProfile: A });
    expect(await createCastTrackingProviderResolver(p)({ ownerUserId, campaignId, providerProfileId: B })).toMatchObject({ id: B });
    expect(p.readCampaignTrackingProfileId).not.toHaveBeenCalled();
  });
  it.each([["not resolved", { status: "unavailable" }], ["another profile", { status: "resolved", providerProfileId: C }]])(
    "throws when resolution is %s, and loads nothing", async (_label, answer) => {
      const p = ports({ campaignProfile: A, answer });
      await expect(createCastTrackingProviderResolver(p)({ ownerUserId, campaignId })).rejects.toMatchObject({ code: "cast_tracking_provider_unavailable" });
      expect(p.loadTextExecution).not.toHaveBeenCalled();
    });
});
