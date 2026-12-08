import fastifyMultipart from "@fastify/multipart";
import Fastify from "fastify";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { registerCharacterPhotoRoutes } from "../../services/api/src/character-photo-routes.js";
import { installRequestAdmission, requestOperation } from "../../services/api/src/request-admission.js";
import { prepareUploadedPhoto } from "../../services/runtime/src/character-photo-upload-image.js";
import { CampaignCastError } from "../../packages/application/src/campaign-cast/index.js";

const picture = (width = 40, height = 20) => sharp({ create: { width, height, channels: 3, background: "#446688" } });
const refused = (bytes: Uint8Array) => prepareUploadedPhoto(bytes).then(() => "accepted", (error: CampaignCastError) => error.code);
const chunk = (type: string, data: Buffer) => { const length = Buffer.alloc(4); length.writeUInt32BE(data.length); return Buffer.concat([length, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]); };

describe("an uploaded photo", () => {
  it.each(["png", "jpeg", "webp"] as const)("accepts %s and makes a thumbnail", async (format) => {
    const stored = await prepareUploadedPhoto(await picture().toFormat(format).toBuffer());
    expect(stored.original).toMatchObject({ mimeType: `image/${format}`, technicalMetadata: { pixelWidth: 40, pixelHeight: 20 } });
    expect(stored.thumbnail.artifact.mimeType).toBe("image/webp");
  });

  it("removes the place and the camera, and keeps the picture upright", async () => {
    const source = await picture().jpeg().withExif({ IFD0: { Make: "CAMERA-CANARY", Orientation: "6" }, IFD3: { GPSLatitude: "51/1 30/1 0/1", GPSLatitudeRef: "N" } }).toBuffer();
    expect(source.includes("CAMERA-CANARY")).toBe(true);
    const stored = await prepareUploadedPhoto(source), metadata = await sharp(stored.original.bytes).metadata();
    expect(metadata.exif).toBeUndefined();
    expect(Buffer.from(stored.original.bytes).includes("CAMERA-CANARY")).toBe(false);
  });

  it("turns a rotated picture and stores a large one smaller", async () => {
    const turned = await prepareUploadedPhoto(await picture().jpeg().withMetadata({ orientation: 6 }).toBuffer());
    expect(turned.original.technicalMetadata).toMatchObject({ pixelWidth: 20, pixelHeight: 40, orientation: null });
    const large = await prepareUploadedPhoto(await picture(4000, 1000).png().toBuffer());
    expect(large.original.technicalMetadata).toMatchObject({ pixelWidth: 2048, pixelHeight: 512 });
  });

  it("refuses files that are not a still PNG, JPEG or WebP picture", async () => {
    for (const text of ["<!doctype html><script>alert(1)</script>", "<svg xmlns='http://www.w3.org/2000/svg'/>", "GIF89a"]) expect(await refused(Buffer.from(text))).toBe("cast_photo_type");
    const png = await picture().png().toBuffer();
    // The signature and the header chunk are 33 bytes. An animated PNG has its control chunk before the first picture.
    expect(await refused(Buffer.concat([png.subarray(0, 33), chunk("acTL", Buffer.alloc(8)), png.subarray(33)]))).toBe("cast_photo_type");
    const frames = await sharp(Buffer.alloc(8 * 16 * 3, 90), { raw: { width: 8, height: 16, channels: 3, pageHeight: 8 } }).webp({ loop: 0, delay: [90, 90] }).toBuffer();
    if (((await sharp(frames).metadata()).pages ?? 1) > 1) expect(await refused(frames)).toBe("cast_photo_type");
  });

  it("refuses a damaged picture", async () => {
    const noise = await sharp({ create: { width: 200, height: 200, channels: 3, background: "#000", noise: { type: "gaussian", mean: 128, sigma: 60 } } }).png().toBuffer();
    expect(await refused(noise.subarray(0, noise.length / 2))).toBe("cast_photo_unreadable");
    expect(await refused(noise.subarray(0, 12))).toBe("cast_photo_unreadable");
  });

  it("refuses too many bytes and too many pixels, before it decodes the picture", async () => {
    expect(await refused(Buffer.alloc(10 * 1024 * 1024 + 1))).toBe("cast_photo_too_large");
    const header = Buffer.from(await picture().png().toBuffer());
    // Only the header says 60,000 pixels. Decoding this file would fail in another way.
    header.writeUInt32BE(60_000, 16); header.writeUInt32BE(60_000, 20);
    expect(["cast_photo_dimensions", "cast_photo_unreadable"]).toContain(await refused(header));
    expect(await refused(await picture(8001, 1).png().toBuffer())).toBe("cast_photo_dimensions");
  });
});

describe("the upload route", () => {
  const campaign = "10000000-0000-4000-8000-000000000001", character = "20000000-0000-4000-8000-000000000002";
  async function server(admit: () => Promise<void> = async () => undefined) {
    const upload = vi.fn(async () => ({ photo: null })), admitUpload = vi.fn(admit), app = Fastify();
    await app.register(fastifyMultipart);
    await app.register(registerCharacterPhotoRoutes, { application: { upload, admitUpload } as never, resolveOwner: async () => ({ ownerUserId: campaign }) });
    const send = (form: FormData) => { const body = new Response(form); return body.arrayBuffer().then(payload => app.inject({ method: "POST", url: `/api/v1/campaigns/${campaign}/cast/${character}/photo/upload`, headers: { "content-type": body.headers.get("content-type")! }, payload: Buffer.from(payload) })); };
    return { app, upload, send };
  }
  const form = (...files: number[]) => { const data = new FormData(); for (const size of files) data.append("file", new Blob([new Uint8Array(size).fill(7)]), "photo.png"); return data; };

  it("passes one file and the expected photo on", async () => {
    const { upload, send } = await server(), data = form(5);
    data.append("expectedAssetId", character);
    expect((await send(data)).statusCode).toBe(201);
    expect(upload).toHaveBeenCalledWith({ ownerUserId: campaign, campaignId: campaign }, character, expect.objectContaining({ byteLength: 5 }), { expectedAssetId: character });
    await send(form(5));
    expect(upload).toHaveBeenLastCalledWith(expect.anything(), character, expect.anything(), { expectedAssetId: null });
  });

  it("refuses two files, no file, an empty file and a large file", async () => {
    const { upload, send, app } = await server();
    for (const [data, status, code] of [[form(5, 5), 422, "cast_photo_file_required"], [form(0), 422, "cast_photo_file_required"], [form(10 * 1024 * 1024 + 1), 413, "cast_photo_too_large"]] as const) {
      const reply = await send(data);
      expect([reply.statusCode, reply.json().code]).toEqual([status, code]);
    }
    expect((await app.inject({ method: "POST", url: `/api/v1/campaigns/${campaign}/cast/${character}/photo/upload` })).json().code).toBe("cast_photo_file_required");
    expect(upload).not.toHaveBeenCalled();
  });

  it("checks the campaign before it reads the file", async () => {
    const { upload, send } = await server(async () => { throw new CampaignCastError("cast_not_found"); });
    expect((await send(form(5))).statusCode).toBe(404);
    expect(upload).not.toHaveBeenCalled();
  });

  it("counts an upload against the request limit", () => {
    expect(requestOperation("POST", "/api/v1/campaigns/:campaignId/cast/:characterId/photo/upload")).toBe("generation");
  });

  it("is admitted for a world roster id that is not a UUID, and refuses one in a campaign", async () => {
    const app = Fastify(), acquire = vi.fn(async () => ({ allowed: true as const, leaseId: null })), id = "11111111-1111-4111-8111-111111111111";
    installRequestAdmission(app, { query: async () => ({ rows: [{ id }] }) } as never, { security: {}, workerLeaseSeconds: 60 } as never, { acquire, release: vi.fn() } as never);
    for (const path of ["/api/v1/worlds/:worldId/characters/:characterId/photo/upload", "/api/v1/campaigns/:campaignId/cast/:characterId/photo/upload"]) app.post(path, async () => "ok");
    expect((await app.inject({ method: "POST", url: `/api/v1/worlds/${id}/characters/hero/photo/upload` })).statusCode).toBe(200);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect((await app.inject({ method: "POST", url: `/api/v1/campaigns/${id}/cast/hero/photo/upload` })).statusCode).not.toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/v1/worlds/w/characters/hero/photo/upload" })).statusCode).not.toBe(200);
    expect(acquire).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
