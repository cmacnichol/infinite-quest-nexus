import { describe, expect, it } from "vitest";
import { characterProfileSchema, type CastDetail } from "../../packages/contracts/src/index.js";
import { campaignOrigin, campaignSubject, startingSubject, subjectFromLegacyContext, type StartingProfile } from "../../packages/client-core/src/characters/subject.js";

const id = "10000000-0000-4000-8000-000000000001";
const detail = (): CastDetail => ({ character: { id, name: "Mira", aliases: ["M"], origin: { kind: "manual" }, profile: {}, revision: 3, pinned: false, ignored: false, firstObservedTurn: 0, lastObservedTurn: 0, lastMentionedTurn: null }, revision: 4, boundary: { turnNumber: 20, timelineRevision: 0 }, observations: [], overrides: [], identityEvents: [], autoMatches: [], unresolvedCandidateIds: [], editorDestination: null });
const seeded = () => { const d = detail(), profile = characterProfileSchema.parse({ story: { role: "Guide" } }); d.character.originProfile = { seedEventId: id, worldVersionId: id, entityId: "mira", rosterName: "Mira", rosterAliases: [], legacyCharacterText: "", profile, evidence: { kind: "world", worldVersionId: id, sourcePath: "/x" } }; return d; };
const startingProfile = (): StartingProfile => ({ name: "Mira", profile: characterProfileSchema.parse({}), revision: 1 });

describe("character subject", () => {
  it("derives each campaign origin", () => {
    const protagonist = detail(); protagonist.character.origin = { kind: "protagonist", selectedCharacterId: null };
    const discovered = detail(); discovered.character.origin = { kind: "discovered" };
    expect(campaignOrigin(protagonist.character)).toBe("starting");
    expect(campaignOrigin(seeded().character)).toBe("startingCast");
    expect(campaignOrigin(detail().character)).toBe("added");
    expect(campaignOrigin(discovered.character)).toBe("discovered");
  });
  it("treats world provenance without an authored profile as Discovered", () => {
    const world = detail(); world.character.origin = { kind: "world", worldVersionId: id, entityId: "mira" };
    const historical = detail(); historical.character.origin = { kind: "historical_world", sourceWorldVersionId: id, entityId: "mira" };
    expect(campaignOrigin(world.character)).toBe("discovered");
    expect(campaignOrigin(historical.character)).toBe("discovered");
  });
  it("requires the profile for the Starting Character", () => {
    const d = detail(); d.character.origin = { kind: "protagonist", selectedCharacterId: null };
    expect(() => campaignSubject(d)).toThrow("The Starting Character needs its campaign profile.");
    const profile = startingProfile();
    expect(campaignSubject(d, profile)).toEqual({ host: "campaign", origin: "starting", profile, detail: d });
    expect(startingSubject(profile)).toEqual({ host: "campaign", origin: "starting", profile, detail: null });
    expect(campaignSubject(seeded())).toMatchObject({ host: "campaign", origin: "startingCast" });
  });
  it("maps legacy editor contexts", () => {
    expect(subjectFromLegacyContext("world-draft")).toEqual({ host: "world", origin: null });
    expect(subjectFromLegacyContext("campaign-main")).toEqual({ host: "campaign", origin: "starting" });
    expect(subjectFromLegacyContext("campaign-preset")).toEqual({ host: "campaign", origin: "startingCast" });
    expect(subjectFromLegacyContext("campaign-supporting")).toEqual({ host: "campaign", origin: "discovered" });
  });
});
