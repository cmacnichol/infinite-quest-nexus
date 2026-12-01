import { describe, expect, it } from "vitest";
import { withoutCampaignArchivePhotoAssetIds } from "../../packages/database/src/portable-import-family-repository.js";

// Ruling R7: R0 does not carry world photoAssetId through Campaign Archives.
describe("withoutCampaignArchivePhotoAssetIds", () => {
  const photo = "6f1c2c0e-7f5a-4a52-9d3e-0b6a0f5a2a11";
  const payload = () => ({
    archiveFormat: "manifest_v1",
    world: { sourceWorldId: "w", content: { world: { title: "T" }, playableCharacters: [{ id: "a", name: "A", photoAssetId: photo }, { id: "b", name: "B" }] } },
    campaign: {
      campaign: { title: "C", characterSnapshot: { id: "a", name: "A", photoAssetId: photo } },
      archiveRecords: { formatVersion: 1, cast: { formatVersion: 6, events: [
        { id: "e1", receipt: { result: { character: { id: "c", originProfile: { seedEventId: "s", photoAssetId: photo } } } } },
        { id: "e2", receipt: { result: { character: { id: "c", profile: {} } } } },
        { id: "e3" }
      ] }, castPhotos: { formatVersion: 1, photos: [] } },
      turns: []
    },
    chronicle: { formatVersion: 1 }
  });

  it("removes the key from world playable characters, the character snapshot and cast receipt seed profiles", () => {
    const stripped = withoutCampaignArchivePhotoAssetIds(payload());
    expect(JSON.stringify(stripped)).not.toContain("photoAssetId");
    expect(stripped.world.content.playableCharacters).toEqual([{ id: "a", name: "A" }, { id: "b", name: "B" }]);
    expect(stripped.campaign.campaign.characterSnapshot).toEqual({ id: "a", name: "A" });
    expect(stripped.campaign.archiveRecords.cast.events[0]).toEqual({ id: "e1", receipt: { result: { character: { id: "c", originProfile: { seedEventId: "s" } } } } });
  });

  it("leaves everything else unchanged and does not mutate its input", () => {
    const input = payload();
    const before = structuredClone(input);
    const stripped = withoutCampaignArchivePhotoAssetIds(input);
    expect(input).toEqual(before);
    const expected = structuredClone(before);
    delete (expected.world.content.playableCharacters[0] as { photoAssetId?: string }).photoAssetId;
    delete (expected.campaign.campaign.characterSnapshot as { photoAssetId?: string }).photoAssetId;
    delete (expected.campaign.archiveRecords.cast.events[0]!.receipt!.result.character.originProfile as { photoAssetId?: string }).photoAssetId;
    expect(stripped).toEqual(expected);
  });

  it("accepts payloads without a world, cast or snapshot", () => {
    expect(withoutCampaignArchivePhotoAssetIds({ archiveFormat: "manifest_v1" })).toEqual({ archiveFormat: "manifest_v1" });
    const bare = { campaign: { campaign: { characterSnapshot: null }, archiveRecords: { formatVersion: 1 } }, world: { content: {} } };
    expect(withoutCampaignArchivePhotoAssetIds(bare)).toEqual(bare);
  });
});
