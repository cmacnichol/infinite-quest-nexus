import sharp from "sharp";
import { CampaignCastError } from "../../../packages/application/src/campaign-cast/index.js";
import { CAST_PHOTO_MAXIMUM_BYTES, CAST_PHOTO_MAXIMUM_EDGE } from "../../../packages/contracts/src/campaign-cast-photos.js";
import { normalizePrivateImageArtifact, type PrivateNormalizedImageArtifact } from "./private-image-normalization.js";

const FORMATS = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" } as const;
type Format = keyof typeof FORMATS;
/** Largest stored side. A Campaign Archive refuses a picture above 20 MB, and an uncompressible PNG of this size stays below it. */
const STORED_EDGE = 2048;

/** The file's first bytes decide, never its name or its stated type. */
function formatOf(bytes: Buffer): Format | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "jpeg";
  return bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP" ? "webp" : null;
}

/** An animated PNG announces itself before its first picture. The decoder shows it as a still picture, so it has to be found here. */
function isAnimatedPng(bytes: Buffer): boolean {
  const animation = bytes.indexOf("acTL", 8, "latin1"), picture = bytes.indexOf("IDAT", 8, "latin1");
  return animation !== -1 && (picture === -1 || animation < picture);
}

/**
 * Checks an uploaded file and encodes it again, which removes its metadata, such as the place it was taken.
 * The size comes from the header, so a small file that expands to a huge picture is refused before it is decoded.
 */
export async function prepareUploadedPhoto(input: Uint8Array): Promise<PrivateNormalizedImageArtifact> {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (bytes.byteLength > CAST_PHOTO_MAXIMUM_BYTES) throw new CampaignCastError("cast_photo_too_large");
  const format = formatOf(bytes);
  if (!format || format === "png" && isAnimatedPng(bytes)) throw new CampaignCastError("cast_photo_type");
  const limits = { failOn: "error" as const, limitInputPixels: CAST_PHOTO_MAXIMUM_EDGE ** 2, sequentialRead: true };
  let header;
  // Without the limit here, so that too many pixels and an unreadable file get their own answers. Nothing is decoded yet.
  try { header = await sharp(bytes, { ...limits, limitInputPixels: false }).metadata(); } catch { throw new CampaignCastError("cast_photo_unreadable"); }
  if (header.format !== format || !header.width || !header.height) throw new CampaignCastError("cast_photo_unreadable");
  if ((header.pages ?? 1) > 1) throw new CampaignCastError("cast_photo_type");
  if (header.width > CAST_PHOTO_MAXIMUM_EDGE || header.height > CAST_PHOTO_MAXIMUM_EDGE) throw new CampaignCastError("cast_photo_dimensions");
  let encoded: Buffer;
  try {
    encoded = await sharp(bytes, limits).rotate().resize({ width: STORED_EDGE, height: STORED_EDGE, fit: "inside", withoutEnlargement: true })
      .toFormat(format, format === "png" ? {} : { quality: 90 }).toBuffer();
  } catch { throw new CampaignCastError("cast_photo_unreadable"); }
  return normalizePrivateImageArtifact({ bytes: encoded, declaredMimeType: FORMATS[format], maximumBytes: 20 * 1024 * 1024, maximumPixels: STORED_EDGE ** 2, diagnosticPrefix: "portable_import_image" });
}
