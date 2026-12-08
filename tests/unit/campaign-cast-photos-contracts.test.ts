import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { castCharacterSchema } from "../../packages/contracts/src/campaign-cast.js";
import { castCharacterPhotoSchema, parsePortableCastPhotos, portableCastPhotosSchema, validateCampaignArchiveCastPhotos } from "../../packages/contracts/src/campaign-cast-photos.js";

const photo = (overrides: Record<string, unknown> = {}) => ({ characterId: randomUUID(), assetId: randomUUID(), source: "uploaded", setAt: "2026-11-30T12:00:00.000Z", ...overrides });

describe("cast character photo contracts", () => {
  it("accepts every source and an empty block", () => {
    for (const source of ["uploaded", "generated", "library"]) expect(castCharacterPhotoSchema.parse(photo({ source })).source).toBe(source);
    expect(portableCastPhotosSchema.parse({ formatVersion: 1, photos: [] }).photos).toEqual([]);
  });
  it("keeps microsecond timestamps", () => {
    expect(castCharacterPhotoSchema.parse(photo({ setAt: "2026-08-25T12:34:56.123456Z" })).setAt).toBe("2026-08-25T12:34:56.123456Z");
  });
  it("accepts only timestamps exactly representable in PostgreSQL", () => {
    for (const field of ["setAt", "supersededAt"]) {
      for (const timestamp of ["2026-08-25T12:34:56.0000001Z", "2026-08-25T12:34:56.12345600001Z"]) {
        expect(castCharacterPhotoSchema.safeParse(photo({ [field]: timestamp })).success).toBe(false);
      }
      expect(castCharacterPhotoSchema.safeParse(photo({ [field]: "2026-08-25T12:34:56.123456000000Z" })).success).toBe(true);
    }
    const characterId = randomUUID();
    expect(portableCastPhotosSchema.safeParse({ formatVersion: 1, photos: [
      photo({ characterId, setAt: "2026-08-25T12:34:56.123456Z", supersededAt: "2026-08-25T12:34:56.123456000000Z" }),
      photo({ characterId, setAt: "2026-08-25T12:34:56.123456000000Z" })
    ] }).success).toBe(false);
  });
  it("rejects two current photos for one character", () => {
    const characterId = randomUUID();
    expect(() => portableCastPhotosSchema.parse({ formatVersion: 1, photos: [photo({ characterId }), photo({ characterId, setAt: "2026-11-30T13:00:00.000Z" })] })).toThrow();
  });
  it("accepts history: earlier links superseded in order, at most one current, which is the latest", () => {
    const characterId = randomUUID();
    const history = [
      photo({ characterId, setAt: "2026-11-30T12:00:00.1Z", supersededAt: "2026-11-30T12:00:00.123456Z" }),
      photo({ characterId, setAt: "2026-11-30T12:00:00.123456Z", supersededAt: "2026-11-30T14:00:00Z" }),
      photo({ characterId, setAt: "2026-11-30T15:00:00.000001Z", supersededAt: null })
    ];
    expect(portableCastPhotosSchema.parse({ formatVersion: 1, photos: [...history].reverse() }).photos).toHaveLength(3);
    // History with no current link (the photo was removed) is valid.
    expect(portableCastPhotosSchema.safeParse({ formatVersion: 1, photos: [{ ...history[0], supersededAt: "2026-11-30T12:00:01Z" }] }).success).toBe(true);
  });
  it("rejects overlapping or out-of-order history", () => {
    const characterId = randomUUID();
    const parse = (photos: unknown[]) => portableCastPhotosSchema.safeParse({ formatVersion: 1, photos }).success;
    // Superseded after the next link was set.
    expect(parse([photo({ characterId, setAt: "2026-11-30T12:00:00Z", supersededAt: "2026-11-30T14:00:00Z" }),
      photo({ characterId, setAt: "2026-11-30T13:00:00Z" })])).toBe(false);
    // An earlier link that is still current while a later one exists.
    expect(parse([photo({ characterId, setAt: "2026-11-30T12:00:00Z" }),
      photo({ characterId, setAt: "2026-11-30T13:00:00Z", supersededAt: "2026-11-30T14:00:00Z" })])).toBe(false);
    // Superseded before it was set.
    expect(parse([photo({ characterId, setAt: "2026-11-30T12:00:00Z", supersededAt: "2026-11-30T11:00:00Z" })])).toBe(false);
    // Two links set at the same instant, written at different precisions.
    expect(parse([photo({ characterId, setAt: "2026-11-30T12:00:00Z", supersededAt: "2026-11-30T12:00:00Z" }),
      photo({ characterId, setAt: "2026-11-30T12:00:00.000000Z" })])).toBe(false);
  });
  it('rejects source "ai"', () => {
    expect(() => castCharacterPhotoSchema.parse(photo({ source: "ai" }))).toThrow();
  });
  it("rejects unknown keys", () => {
    expect(() => castCharacterPhotoSchema.parse(photo({ extra: 1 }))).toThrow();
  });
  it("formatVersion 2 rejected", () => {
    expect(() => portableCastPhotosSchema.parse({ formatVersion: 2, photos: [] })).toThrow();
    expect(() => parsePortableCastPhotos({ formatVersion: 2, photos: [] })).toThrow("cast_photos_version_unsupported");
  });
  it("validates references against the archived cast and manifest assets", () => {
    const entry = photo();
    const block = { formatVersion: 1, photos: [entry] };
    validateCampaignArchiveCastPhotos(undefined, new Set(), new Set());
    validateCampaignArchiveCastPhotos(block, new Set([entry.characterId as string]), new Set([(entry.assetId as string).toUpperCase()]));
    expect(() => validateCampaignArchiveCastPhotos(block, new Set([entry.characterId as string]), new Set())).toThrow("cast_photos_reference_invalid");
    expect(() => validateCampaignArchiveCastPhotos(block, new Set(), new Set([entry.assetId as string]))).toThrow("cast_photos_reference_invalid");
  });
  it("lets castCharacterSchema carry an optional photo", () => {
    const base = { id: randomUUID(), name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 1,
      firstObservedTurn: 0, lastObservedTurn: 0, lastMentionedTurn: null };
    expect(castCharacterSchema.parse(base).photo).toBeUndefined();
    const withPhoto = castCharacterSchema.parse({ ...base, photo: { assetId: randomUUID(), source: "library" } });
    expect(withPhoto.photo?.source).toBe("library");
    expect(() => castCharacterSchema.parse({ ...base, photo: { assetId: randomUUID(), source: "ai" } })).toThrow();
  });
});
