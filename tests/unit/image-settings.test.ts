import { describe, expect, it } from "vitest";
import { illustrationConfigSchema, imageSizeConfiguration, imageSizeProblem, imageSizeSchema, providerImageDefaults } from "@infinite-quest/contracts";

describe("picture sizes", () => {
  it("takes width and height, or leaves the size to the provider", () => {
    expect(["1024x1024", "832x1216", "auto"].map((size) => imageSizeSchema.safeParse(size).success)).toEqual([true, true, true]);
    expect(["", "1024", "1024 x 1024", "wide", "1024x"].map((size) => imageSizeSchema.safeParse(size).success)).toEqual([false, false, false, false, false]);
    expect(illustrationConfigSchema.parse({}).size).toBe("1024x1024");
    expect(illustrationConfigSchema.parse({ size: "auto" }).size).toBe("auto");
  });

  it.each([
    ["gpt-image-1", "1536x864", /1024x1024, 1536x1024 or 1024x1536/],
    ["gpt-image-2.6-flare", "1000x1024", /divided by 16/],
    ["gpt-image-2.6-flare", "4096x2048", /3840 pixels/],
    ["gpt-image-2.6-flare", "3200x1024", /three times/],
    ["gpt-image-2.6-flare", "512x512", /655,360/],
    ["gpt-image-2.6-flare", "3840x3840", /8,294,400/]
  ])("says what is wrong with a size (%s, %s)", (model, size, reason) => { expect(imageSizeProblem(model, size)).toMatch(reason); });

  it.each([
    ["gpt-image-1", "1536x1024"], ["gpt-image-1", "auto"], ["gpt-image-2.6-sunburst", "3840x2160"], ["gpt-image-2.6-sunburst", "auto"],
    ["FLUX.2-klein-4B-4bit", "832x1216"], ["", "300x300"]
  ])("has nothing against a size that fits, or a model it does not know (%s, %s)", (model, size) => { expect(imageSizeProblem(model, size)).toBeNull(); });
});

describe("picture settings of a provider", () => {
  it.each(["1024x1024", "1536x1024", "auto"])("keeps the size %s", (size) => {
    expect(providerImageDefaults(imageSizeConfiguration(size)).size ?? "1024x1024").toBe(size);
  });

  it("stores the usual size as no value, and reads a Sogni profile the same way", () => {
    expect(imageSizeConfiguration("1024x1024")).toEqual({});
    expect(providerImageDefaults({ defaultWidth: 1280, defaultHeight: 720, defaultAspectRatio: "16:9", defaultQuality: "high", defaultOutputFormat: "jpeg", network: "fast" }))
      .toEqual({ size: "1280x720", aspectRatio: "16:9", quality: "high", outputFormat: "jpeg" });
  });

  it.each([null, undefined, "text", {}, { defaultWidth: 1024 }, { defaultWidth: "1024", defaultHeight: 1024 }, { defaultWidth: 1, defaultHeight: 1, defaultQuality: "ultra", defaultOutputFormat: "svg" }])
  ("gives nothing for a value it cannot use %#", (configuration) => { expect(providerImageDefaults(configuration)).toEqual({}); });
});
