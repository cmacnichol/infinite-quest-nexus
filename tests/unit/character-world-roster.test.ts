import { describe, expect, it } from "vitest";
import type { PlayableCharacter } from "@infinite-quest/contracts";
import {
  addPreset, applyRosterPlacement, duplicateNameOf, groupWorldRoster, placementNotes, rosterPlacement, worldPublishIssues
} from "../../packages/client-core/src/index.js";

const ch = (id: string, changes: Partial<PlayableCharacter> = {}): PlayableCharacter => ({
  id, name: id, characterText: "", campaignUse: "playable", startingCastDefault: true, alwaysInContext: false, rpgStats: [], defaultTriggers: [], source: {}, ...changes
} as PlayableCharacter);

describe("world roster model", () => {
  it("places each Character use and starting-cast default in the lists of the binding table", () => {
    const rows: [Partial<PlayableCharacter>, string[]][] = [
      [{ campaignUse: "playable", startingCastDefault: true }, ["canStartAs"]],
      [{ campaignUse: "playable", startingCastDefault: false }, ["canStartAs"]],
      [{ campaignUse: "both", startingCastDefault: true }, ["canStartAs", "startsInStory"]],
      [{ campaignUse: "both", startingCastDefault: false }, ["canStartAs", "availableToStory"]],
      [{ campaignUse: "supporting", startingCastDefault: true }, ["startsInStory"]],
      [{ campaignUse: "supporting", startingCastDefault: false }, ["availableToStory"]]
    ];
    for (const [changes, lists] of rows) {
      const groups = groupWorldRoster([ch("a", changes)]);
      expect(Object.entries(groups).filter(([, items]) => items.length).map(([list]) => list)).toEqual(lists);
    }
  });

  it("keeps authored order and roster index in every list", () => {
    const roster = [ch("a", { campaignUse: "supporting" }), ch("b", { campaignUse: "both" }), ch("c"), ch("d", { campaignUse: "both" })];
    const groups = groupWorldRoster(roster);
    expect(groups.canStartAs.map((i) => [i.entry.id, i.index])).toEqual([["b", 1], ["c", 2], ["d", 3]]);
    expect(groups.startsInStory.map((i) => [i.entry.id, i.index])).toEqual([["a", 0], ["b", 1], ["d", 3]]);
  });

  it("marks Both characters in each of their lists", () => {
    const groups = groupWorldRoster([ch("a", { campaignUse: "both" }), ch("b")]);
    expect(groups.canStartAs.map((i) => i.both)).toEqual([true, false]);
    expect(groups.startsInStory.map((i) => i.both)).toEqual([true]);
  });

  it("round-trips every valid placement through rosterPlacement and applyRosterPlacement", () => {
    const entry = ch("a", { startingCastDefault: false });
    for (const canStartAs of [true, false]) {
      for (const story of ["starts", "available", "none"] as const) {
        if (!canStartAs && story === "none") continue;
        const placement = { canStartAs, story };
        expect(rosterPlacement({ ...entry, ...applyRosterPlacement(entry, placement) })).toEqual(placement);
      }
    }
    expect(applyRosterPlacement(entry, { canStartAs: true, story: "none" }).startingCastDefault).toBe(false);
  });

  it("refuses a placement in no list", () => {
    expect(() => applyRosterPlacement(ch("a"), { canStartAs: false, story: "none" })).toThrow(new RangeError("A character must stay in at least one list"));
  });

  it("gives the Add preset of each list", () => {
    expect(addPreset("canStartAs")).toMatchObject({ campaignUse: "playable" });
    expect(addPreset("startsInStory")).toEqual({ campaignUse: "supporting", startingCastDefault: true });
    expect(addPreset("availableToStory")).toEqual({ campaignUse: "supporting", startingCastDefault: false });
  });

  it("returns the inline notes for each changed property and none for an unchanged one", () => {
    const a = { canStartAs: true, story: "none" } as const;
    expect(placementNotes(a, a)).toEqual([]);
    expect(placementNotes(a, { canStartAs: false, story: "starts" })).toEqual([
      "No longer offered as a Starting Character. Its mechanics are kept but hidden.",
      "Ticked by default in a new campaign's starting cast."
    ]);
    expect(placementNotes({ canStartAs: false, story: "available" }, { canStartAs: true, story: "none" })).toEqual([
      "Can be chosen as the Starting Character when a campaign is created. Mechanics apply.",
      "No longer offered in the starting cast."
    ]);
    expect(placementNotes({ canStartAs: false, story: "starts" }, { canStartAs: false, story: "available" })).toEqual(["Offered, unticked, in a new campaign's starting cast."]);
  });

  it("blocks publish without a Can start as character and warns on a name-only one", () => {
    expect(worldPublishIssues([ch("a", { campaignUse: "supporting" })]).blocking).toEqual([
      { code: "no-starting-character", message: "Add a character to Can start as before publishing" }
    ]);
    const issues = worldPublishIssues([
      ch("thin"),
      ch("repeated", { name: "Ansel", characterText: " Ansel " }),
      ch("rich", { characterText: "A guide" }),
      ch("guided", { profile: { story: { role: "Guide" } } as PlayableCharacter["profile"] }),
      ch("thinSupport", { campaignUse: "supporting" })
    ]);
    expect(issues.blocking).toEqual([]);
    expect(issues.warnings).toEqual(["thin", "repeated"].map((characterId) => ({ code: "thin-profile", characterId, message: "Only a name so far" })));
  });

  it("finds a duplicate name ignoring case and surrounding spaces, but not the character itself", () => {
    const roster = [ch("a", { name: "Mira" }), ch("b", { name: "Tom" })];
    expect(duplicateNameOf(roster, "  mIRA ")?.id).toBe("a");
    expect(duplicateNameOf(roster, "Mira", "a")).toBeNull();
    expect(duplicateNameOf(roster, "Zed")).toBeNull();
  });
});
