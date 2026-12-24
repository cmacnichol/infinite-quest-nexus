import { z } from "zod";

/** Width and height in pixels, or `auto`: the image provider chooses the size. */
export const imageSizeSchema = z.string().trim().regex(/^(?:auto|\d{2,5}x\d{2,5})$/, "Enter a picture size as width and height in pixels, such as 1024x1024.");
export const DEFAULT_IMAGE_SIZE = "1024x1024";
export const IMAGE_EDGE_MINIMUM = 64;
export const IMAGE_EDGE_MAXIMUM = 8192;

// Compatible servers may still offer the older GPT Image IDs.
const FIXED_SIZE_GPT_IMAGE_MODELS = new Set([
  "gpt-image-1", "gpt-image-1-mini", "gpt-image-1.5", "gpt-image-1.5-2025-12-16", "chatgpt-image-latest"
]);
const CUSTOM_SIZE_GPT_IMAGE_MODELS = new Set([
  "gpt-image-2", "gpt-image-2-2026-04-21",
  "gpt-image-2.5-sunburst", "gpt-image-2.5-sunburst-2026-09-08", "gpt-image-2.5-flare", "gpt-image-2.5-flare-2026-09-08",
  "gpt-image-2.6-sunburst", "gpt-image-2.6-flare"
]);

export const isGptImageModel = (model: string): boolean => FIXED_SIZE_GPT_IMAGE_MODELS.has(model) || CUSTOM_SIZE_GPT_IMAGE_MODELS.has(model);

/** What is wrong with a size for a GPT Image model of the OpenAI Images API. The limits of other models are not known here. */
export function imageSizeProblem(model: string, size: string): string | null {
  if (size === "auto" || !isGptImageModel(model)) return null;
  if (FIXED_SIZE_GPT_IMAGE_MODELS.has(model)) {
    return ["1024x1024", "1536x1024", "1024x1536"].includes(size) ? null : `${model} makes pictures of 1024x1024, 1536x1024 or 1024x1536 only.`;
  }
  const [width = 0, height = 0] = size.split("x").map(Number);
  const long = Math.max(width, height), short = Math.min(width, height), pixels = width * height;
  if (width % 16 || height % 16) return `${model} needs a width and a height that can be divided by 16.`;
  if (long > 3840) return `${model} makes pictures of up to 3840 pixels on a side.`;
  if (long > 3 * short) return `${model} makes pictures that are at most three times as long as they are wide.`;
  if (pixels < 655_360 || pixels > 8_294_400) return `${model} makes pictures of 655,360 to 8,294,400 pixels in total, such as 1024x1024.`;
  return null;
}

export type ProviderImageDefaults = Readonly<{
  size?: string;
  aspectRatio?: string;
  quality?: "auto" | "low" | "medium" | "high";
  outputFormat?: "png" | "jpeg" | "webp";
}>;

const defaultsSchema = z.object({
  defaultSizePreset: z.string().optional().catch(undefined),
  defaultWidth: z.number().int().min(IMAGE_EDGE_MINIMUM).max(IMAGE_EDGE_MAXIMUM).optional().catch(undefined),
  defaultHeight: z.number().int().min(IMAGE_EDGE_MINIMUM).max(IMAGE_EDGE_MAXIMUM).optional().catch(undefined),
  defaultAspectRatio: z.string().regex(/^\d{1,3}:\d{1,3}$/).optional().catch(undefined),
  defaultQuality: z.enum(["auto", "low", "medium", "high"]).optional().catch(undefined),
  defaultOutputFormat: z.enum(["png", "jpeg", "webp"]).optional().catch(undefined)
});

/** The picture settings saved on an image provider. A campaign starts with them until it saves its own. */
export function providerImageDefaults(configuration: unknown): ProviderImageDefaults {
  const saved = defaultsSchema.safeParse(configuration).data;
  if (!saved) return {};
  const size = saved.defaultSizePreset === "auto" ? "auto"
    : saved.defaultWidth && saved.defaultHeight ? `${saved.defaultWidth}x${saved.defaultHeight}` : undefined;
  return {
    ...(size ? { size } : {}),
    ...(saved.defaultAspectRatio ? { aspectRatio: saved.defaultAspectRatio } : {}),
    ...(saved.defaultQuality ? { quality: saved.defaultQuality } : {}),
    ...(saved.defaultOutputFormat ? { outputFormat: saved.defaultOutputFormat } : {})
  };
}

/** The keys that keep a size on an image provider. The usual size needs none. */
export function imageSizeConfiguration(size: string): Readonly<{ defaultSizePreset?: "auto"; defaultWidth?: number; defaultHeight?: number }> {
  if (size === "auto") return { defaultSizePreset: "auto" };
  if (size === DEFAULT_IMAGE_SIZE) return {};
  const [defaultWidth = 0, defaultHeight = 0] = size.split("x").map(Number);
  return { defaultWidth, defaultHeight };
}
