import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  convertInfiniteWorldsWorld,
  importInfiniteWorldsWorld,
  infiniteWorldsStoryToLegacyStory,
  parseInfiniteWorldsStory
} from "../../packages/domain/src/infinite-worlds.js";
import { infiniteWorldsImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { WORLD_CONTENT_SCHEMA_VERSION, worldImportRequestSchema } from "../../packages/contracts/src/world-library.js";
import { assessWorldCampaignReadiness } from "../../packages/domain/src/world-characters.js";
import { previewInfiniteWorldsImport } from "../legacy-api/src/infinite-worlds-import-service.js";

const unusedPortableWorld = {
  async exportWorld(): Promise<never> {
    throw new Error("Portable-world export should not be called during import preview.");
  },
  async previewWorldImport(): Promise<never> {
    throw new Error("Portable-world preview should not be called for this invalid source.");
  },
  async importWorld(): Promise<never> {
    throw new Error("Portable-world import should not be called during preview.");
  }
};

type ExportFixture = Record<string, unknown> & { possibleCharacters: Record<string, unknown>[] };
/** An invented export that fills every known field. Each call gives a fresh copy. */
const exportFixture = (): ExportFixture => JSON.parse(readFileSync("tests/fixtures/infinite-worlds-export.json", "utf8")) as ExportFixture;
const importable = (world: unknown) => worldImportRequestSchema.safeParse({ sourceName: "fixture.json", worldExport: world }).success;
const oneCharacter = { background: "A test setting.", possibleCharacters: [{ name: "Ansel" }] };

describe("Infinite Worlds import conversion", () => {
  it("retains every character with isolated percentile skills and trackers", () => {
    const converted = convertInfiniteWorldsWorld({
      title: "Sanitized Test World",
      background: "A generic test setting.",
      objective: "Resolve the test objective.",
      possibleCharacters: [
        { name: "First", skills: { Insight: 1 } },
        { name: "Second", description: "The selected test character.", skills: { Insight: 5 }, initialTrackedItemValues: [{ name: "Clue", value: "Unknown" }] }
      ],
      triggerEvents: [{ name: "Arrival", triggerOnStartOfGame: true, triggerEffects: ["Introduce the setting."] }]
    });

    expect(converted.format).toBe("infinite-quest-world");
    expect(converted.content.schemaVersion).toBe(WORLD_CONTENT_SCHEMA_VERSION);
    expect(converted.content.world).not.toHaveProperty("character");
    expect(converted.content.playableCharacters).toHaveLength(2);
    expect(converted.content.playableCharacters[0]).toMatchObject({ name: "First", rpgStats: [expect.objectContaining({ name: "Insight", value: 20 })] });
    expect(converted.content.playableCharacters[1]).toMatchObject({
      name: "Second",
      rpgStats: [expect.objectContaining({ name: "Insight", value: 99 })],
      defaultTriggers: [expect.objectContaining({ name: "Clue", value: "Unknown" })]
    });
    expect(converted.content.rpgStats).toEqual([]);
    expect(converted.content.eventTriggers).toHaveLength(1);
    expect(converted.content).not.toHaveProperty("turns");
  });

  it("rejects world exports without a structured character roster", () => {
    expect(() => convertInfiniteWorldsWorld({
      title: "Empty Roster",
      background: "A world without character options.",
      possibleCharacters: []
    })).toThrow("has no playable characters");
  });

  it("reports a zero-character world as an invalid preview", async () => {
    const request = infiniteWorldsImportRequestSchema.parse({
      sourceName: "empty-roster.json",
      sourceKind: "world_json",
      sourceText: JSON.stringify({ title: "Empty Roster", possibleCharacters: [] })
    });

    const preview = await previewInfiniteWorldsImport({} as never, request, unusedPortableWorld);

    expect(preview).toMatchObject({
      kind: "world_json",
      valid: false,
      characters: [],
      warnings: [expect.stringContaining("no playable characters")]
    });
  });

  it("reports invalid CYOA preview JSON without echoing source text", async () => {
    const marker = "PRIVATE_CYOA_PARSE_MARKER";
    const request = infiniteWorldsImportRequestSchema.parse({
      sourceName: "broken-cyoa.json",
      sourceKind: "cyoa_json",
      sourceText: `${marker}{`
    });

    const preview = await previewInfiniteWorldsImport({} as never, request, unusedPortableWorld);

    expect(preview).toMatchObject({
      kind: "cyoa_json",
      valid: false,
      warnings: ["Invalid Choose Your Own Adventure JSON structure."]
    });
    expect(JSON.stringify(preview)).not.toContain(marker);
  });

  it("parses story turns, reuses the next selected action, and removes mechanic leakage", () => {
    const parsed = parseInfiniteWorldsStory(`-- Story Background --
A sanitized test history.
-- Character --
Test Character
-- Turn 1 --
Outcome
-------
The character reaches the gate. A d20 roll succeeds.
-- Turn 2 --
Action
------
Open the gate
Outcome
-------
The gate opens into a quiet courtyard.`);
    const world = convertInfiniteWorldsWorld({ title: "Test", background: "Test", possibleCharacters: [{ name: "Test Character" }] }).content;
    const story = infiniteWorldsStoryToLegacyStory(parsed, world, "sanitized.txt");

    expect(story.turns).toHaveLength(2);
    expect(story.turns[0]?.choices).toEqual(["Open the gate"]);
    expect(story.turns[0]?.narration).not.toMatch(/d20|roll|succeeds/i);
    expect(story.fullHistory).not.toMatch(/d20|roll succeeds/i);
  });

  it("uses the selected roster character when converting matching story text", () => {
    const world = convertInfiniteWorldsWorld({
      title: "Roster Test",
      possibleCharacters: [
        { name: "First", description: "First description", skills: { FirstSkill: 2 } },
        { name: "Second", description: "Second description", skills: { SecondSkill: 4 } }
      ]
    }).content;
    const parsed = parseInfiniteWorldsStory(`-- Character --\nSecond\n-- Turn 1 --\nOutcome\n-------\nThe story begins.`);
    const second = world.playableCharacters[1]!;
    const story = infiniteWorldsStoryToLegacyStory(parsed, world, "matching.txt", second.id);
    expect(story.world.character).toContain("Second description");
    expect(story.rpgStats).toContainEqual(expect.objectContaining({ name: "SecondSkill", value: 80 }));
    expect(JSON.stringify(story.rpgStats)).not.toContain("FirstSkill");
    expect(story.storyImportProvenance).toMatchObject({ selectedCharacterId: second.id, selectedCharacterName: "Second" });
  });
});

describe("Infinite Worlds values that do not fit", () => {
  it("accepts an export that fills every known field", () => {
    const { world } = importInfiniteWorldsWorld(exportFixture());
    expect(importable(world)).toBe(true);
    expect(assessWorldCampaignReadiness(world.content)).toMatchObject({ ready: true });
  });

  it("shortens a long title and character name and says so", () => {
    const { world, report } = importInfiniteWorldsWorld({ ...oneCharacter, title: "Canal ".repeat(45), possibleCharacters: [{ name: "Mira ".repeat(50) }] });
    expect(importable(world)).toBe(true);
    expect(world.title.length).toBeLessThanOrEqual(200);
    expect(world.content.world.title).toBe(world.title);
    expect(world.content.playableCharacters[0]!.name.length).toBeLessThanOrEqual(200);
    expect(report.warnings).toEqual([expect.stringMatching(/^The title was shortened/u), expect.stringMatching(/^The name of character 1 was shortened/u)]);
  });

  it("keeps a long author style whole in the rules", () => {
    const authorStyle = `${"Quiet and precise. ".repeat(140)}END-OF-STYLE`;
    const { world } = importInfiniteWorldsWorld({ ...oneCharacter, title: "Style", authorStyle, instructions: "Lanterns matter." });
    expect(importable(world)).toBe(true);
    expect(world.content.world.tone.length).toBeLessThanOrEqual(2_000);
    expect(world.content.world.rules).toContain(`Full author style\n${authorStyle}`);
    expect(importInfiniteWorldsWorld({ ...oneCharacter, title: "Style", authorStyle: "Quiet." }).world.content.world.rules).toBe("");
  });

  it("imports long endings and triggers as rules a campaign can use", () => {
    const { world, report } = importInfiniteWorldsWorld({
      ...oneCharacter, title: "Long",
      triggerEvents: [{ name: "Fog ".repeat(80), triggerConditions: ["c".repeat(3_990)], triggerEffects: ["e".repeat(4_100)] }],
      victoryCondition: { condition: "c".repeat(3_995), text: "Light. ".repeat(700) }
    });
    expect(assessWorldCampaignReadiness(world.content)).toMatchObject({ ready: true, issues: [] });
    expect(world.content.eventTriggers).toHaveLength(2);
    expect(report.warnings).toHaveLength(5);
  });

  it("keeps both endings when an export has too many triggers", () => {
    const { world, report } = importInfiniteWorldsWorld({
      ...oneCharacter, title: "Many",
      triggerEvents: Array.from({ length: 201 }, (_, index) => ({ name: `Bell ${index}`, triggerEffects: ["It rings."] })),
      victoryCondition: { condition: "Every lantern burns", text: "Light." }, defeatCondition: { condition: "All are dark", text: "Dark." }
    });
    const labels = world.content.eventTriggers.map((trigger) => (trigger as { label: string }).label);
    expect(assessWorldCampaignReadiness(world.content)).toMatchObject({ ready: true });
    expect(labels).toHaveLength(200);
    expect(labels.slice(-2)).toEqual(["Victory condition", "Defeat condition"]);
    expect(report.warnings).toEqual(["Only 200 event rules fit. 3 triggers were left out."]);
  });

  it("writes source objects as words, never as raw JSON", () => {
    const { world } = importInfiniteWorldsWorld({
      ...oneCharacter, title: "Objects",
      triggerEvents: [
        { name: "Lamp", triggerConditions: [{ itemName: "Lamp", isLit: true }], triggerEffects: [{ setItem: { itemName: "Fog", level: 3 } }] },
        { name: "Bare", canTriggerMoreThanOnce: false }
      ]
    });
    const rules = JSON.stringify(world.content.eventTriggers.map((trigger) => [(trigger as { condition: string }).condition, (trigger as { effect: string }).effect]));
    expect(rules).toContain("item name: Lamp; is lit: true");
    expect(rules).toContain("set item: item name: Fog; level: 3");
    expect(rules).not.toMatch(/\{|\}/u);
  });

  it("makes no rule from an ending the author left empty", () => {
    const empty = { condition: "", text: "", alreadyFired: false };
    expect(importInfiniteWorldsWorld({ ...oneCharacter, title: "Open", victoryCondition: empty, defeatCondition: empty }).world.content.eventTriggers).toEqual([]);
  });

  it("never invents a genre, a tone or tracked-item text", () => {
    const plain = importInfiniteWorldsWorld({ title: "Plain", possibleCharacters: [{ name: "Ansel", description: "A clerk.", initialTrackedItemValues: [] }] }).world.content;
    expect(plain.world).toMatchObject({ genre: "", tone: "" });
    expect(JSON.stringify(plain)).not.toContain("Initial tracked item values");
    expect(importInfiniteWorldsWorld(exportFixture()).world.content.world.genre).toBe("gaslamp mystery");
  });
});
