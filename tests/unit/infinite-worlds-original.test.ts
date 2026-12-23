import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { worldImportRequestSchema } from "../../packages/contracts/src/world-library.js";
import { importInfiniteWorldsWorld } from "../../packages/domain/src/infinite-worlds.js";
import { infiniteWorldsUnusedFields } from "../../packages/domain/src/infinite-worlds-original.js";
import { selectWorldFictionReferences } from "../../packages/domain/src/world-fiction-reference.js";
import { validateWorldSourceMaterialForContent } from "../../packages/domain/src/source-authoring.js";
import { castDiscoveryWorldIdentities } from "../../packages/domain/src/campaign-cast-world-identities.js";
import { characterProfileOrganizerSources } from "../../services/runtime/src/provider-character-organization-adapter.js";
import { buildBriefIllustrationStoryContext } from "../../services/runtime/src/illustration-segment-job-adapter.js";

type ExportFixture = Record<string, unknown> & { possibleCharacters: Record<string, unknown>[] };
const exportFixture = (): ExportFixture => JSON.parse(readFileSync("tests/fixtures/infinite-worlds-export.json", "utf8")) as ExportFixture;
const imported = (source: unknown) => importInfiniteWorldsWorld(source);
const storedText = (source: unknown) => imported(source).world.content.sourceMaterial?.documents[0]?.text ?? "";
const storedOriginal = (source: unknown) => JSON.parse(storedText(source)) as Record<string, any>;

describe("the stored Infinite Worlds original", () => {
  it("keeps the whole export in a form the archives accept", () => {
    const { world, report } = imported(exportFixture());
    expect(report.original).toBe("whole");
    expect(storedOriginal(exportFixture())).toEqual(exportFixture());
    expect(validateWorldSourceMaterialForContent(world.content)).toBe(world.content);
    expect(worldImportRequestSchema.parse({ sourceName: "x.json", worldExport: world }).worldExport.content.sourceMaterial).toEqual(world.content.sourceMaterial);
  });

  it("removes credential-shaped keys at any depth before it stores the text", () => {
    const source = exportFixture();
    Object.assign(source, { apiKey: "SECRET-ONE", nested: { list: [{ access_token: "SECRET-TWO", keep: "yes" }] } });
    expect(storedText(source)).not.toContain("SECRET");
    expect(storedOriginal(source).nested).toEqual({ list: [{ keep: "yes" }] });
  });

  it("keeps only the plain address of a signed link", () => {
    const source = exportFixture();
    source.previewImage = "https://user:SECRET@images.example.test/cover.webp?signature=SECRET#SECRET";
    source.designNotes = "See https://example.test/a?b=c for the map.";
    expect(storedOriginal(source)).toMatchObject({ previewImage: "https://images.example.test/cover.webp", designNotes: "See https://example.test/a?b=c for the map." });
    expect(storedText(source)).not.toContain("SECRET");
  });

  it("stores less when the export is large, and says what is lost", () => {
    const pretty = imported({ ...exportFixture(), bells: Array.from({ length: 30_000 }, () => 1) });
    expect(pretty.report).toMatchObject({ original: "whole", warnings: [expect.stringContaining("narration")] });

    const large = { ...exportFixture(), background: "Water. ".repeat(28_000), instructions: "Light. ".repeat(20_000) };
    expect(imported(large).report).toMatchObject({ original: "unused_parts", warnings: ["The original file is too large to keep with the world. Only the parts that stories do not use were kept."] });
    expect(storedOriginal(large)).toMatchObject({ designNotes: exportFixture().designNotes, harbourBells: "Three bells mean fog.", possibleCharacters: [{ name: "Mira Vale", portrait: "https://images.example.test/mira-small.webp" }, {}, {}] });
    expect(storedOriginal(large)).not.toHaveProperty("background");

    const huge = imported({ ...large, title: "Canal ".repeat(50), designNotes: "Note. ".repeat(40_000) });
    expect(huge.world.content).not.toHaveProperty("sourceMaterial");
    expect(huge.report.original).toBe("none");
    expect(huge.report.warnings.at(-1)).toBe("The original file is too large to keep with the world. What stories do not use is lost. Shortened or left-out text is lost.");
    expect(worldImportRequestSchema.safeParse({ sourceName: "x.json", worldExport: huge.world }).success).toBe(true);
  });

  it.each([
    ["a list of triggers", (trigger: unknown) => [trigger, { name: "Bells", triggerEffects: ["Bells ring."] }], [{ name: "Fog", extraLore: "The fog is breath." }]],
    // The import reads a list only, so it uses nothing of a single trigger.
    ["a single trigger", (trigger: unknown) => trigger, { name: "Fog", triggerEffects: ["Fog rises."], extraLore: "The fog is breath." }]
  ])("still holds every part it names when only the unused parts of a large export fit, with %s", (_label, shape, triggers) => {
    const source = {
      ...exportFixture(), background: "Water. ".repeat(30_000),
      possibleCharacters: [{ name: "Mira Vale", description: "A pilot.", secretName: "Heron" }],
      triggerEvents: shape({ name: "Fog", triggerEffects: ["Fog rises."], extraLore: "The fog is breath." })
    };
    const { report } = imported(source), stored = storedOriginal(source);
    expect(report.original).toBe("unused_parts");
    expect(report.unknown).toEqual(["harbourBells", "possibleCharacters.secretName", "triggerEvents.extraLore"]);
    expect(infiniteWorldsUnusedFields(stored)).toEqual({ kept: report.kept, unknown: report.unknown });
    expect(stored.triggerEvents).toEqual(triggers);
  });

  it("names what was only stored and what was not recognised, without empty values", () => {
    const source = exportFixture();
    source.triggerEvents = [{ name: "Fog", triggerEffects: ["Fog rises."], canTriggerMoreThanOnce: true }];
    source.possibleCharacters[2]!.secretName = "Heron";
    expect(imported(source).report).toMatchObject({
      kept: ["design notes", "source version", "content warnings", "art style", "image model instructions", "picture descriptions", "cover picture", "portraits"],
      unknown: ["harbourBells", "possibleCharacters.secretName", "triggerEvents.canTriggerMoreThanOnce"]
    });
    expect(imported({ title: "Plain", possibleCharacters: [{ name: "Ansel" }], designNotes: " ", mature: false, extra: [], other: { a: "" } }).report).toEqual({ kept: [], unknown: [], original: "whole", warnings: [] });
  });

  it("bounds the lists that a strange export can fill", () => {
    const odd = Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`odd${index}`, 1]));
    const { unknown } = imported({ title: "Odd", possibleCharacters: [{ name: "Ansel" }], ...odd }).report;
    expect(unknown).toHaveLength(50);
    expect(unknown).toContain("351 more");
  });
});

describe("design notes never reach a model", () => {
  const marker = "DESIGN-NOTE-MARKER";
  const { content } = imported(exportFixture()).world;

  it("starts from an original that holds the marker", () => { expect(JSON.stringify(content)).toContain(marker); });

  it.each([
    ["the profile organizer", () => content.playableCharacters.map((character) => characterProfileOrganizerSources(character, content))],
    ["character tracking", () => castDiscoveryWorldIdentities(content)],
    ["world references for a story", () => selectWorldFictionReferences({
      worldVersionId: "version", worldContent: { ...content, entities: [{ id: "mira", type: "npc", name: "Mira Vale", description: "A pilot." }] },
      direction: "Ask Mira Vale about the harbour council and the ninth canal bargain", currentScene: "", openThreads: [], selectedCharacterAliases: []
    })],
    ["illustration segments", () => buildBriefIllustrationStoryContext({ worldContent: content, campaignTitle: "C", characterProfile: null, characterSnapshot: content.playableCharacters[0], artStyle: "ink", previousNarration: "", precedingExcerpt: "" } as never)]
  ])("keeps the marker out of %s", (_label, build) => {
    const request = JSON.stringify(build());
    expect(request).toContain("Mira Vale");
    expect(request).not.toContain(marker);
  });
});
