import { describe, expect, it } from "vitest";
import type { PlayableCharacter, WorldContent } from "@infinite-quest/contracts";
import { addPreset, applyRosterPlacement, type WorldRosterList } from "../../packages/client-core/src/characters/world-roster.js";
import { buildCampaignCreateRequest, createCampaignCreationDraft } from "../../packages/client-core/src/campaign-creation-draft.js";
import { resolvePlayableCharacters, resolveWorldCharacters } from "../../packages/domain/src/world-characters.js";

const CAP = 30;

function person(id: string, name: string, list: WorldRosterList, text = "A person."): PlayableCharacter {
  return {
    id, name, characterText: text, profile: { identity: { aliases: [] }, story: { role: "Guide" } },
    rpgStats: [], defaultTriggers: [], source: {}, ...addPreset(list)
  } as unknown as PlayableCharacter;
}

function both(id: string, name: string, story: "starts" | "available"): PlayableCharacter {
  const base = person(id, name, "canStartAs");
  return { ...base, ...applyRosterPlacement(base, { canStartAs: true, story }) };
}

const asContent = (characters: PlayableCharacter[]) => ({ playableCharacters: characters }) as unknown as WorldContent;

/**
 * The candidate list the server serves for a world version (world-repository.ts), filtered and ticked as
 * Nexus does when it opens campaign creation (nexus.js castCandidates and the default-tick loop).
 */
function castCandidates(characters: PlayableCharacter[], mainCharacterId: string) {
  let selectedCount = 0;
  const rows = resolveWorldCharacters(asContent(characters)).map((c) => {
    const selected = c.campaignUse !== "playable" && c.id !== mainCharacterId && c.startingCastDefault === true && selectedCount < CAP;
    if (selected) selectedCount++;
    return { id: c.id, campaignUse: c.campaignUse, selected };
  });
  return rows.filter((item) => item.campaignUse !== "playable" && item.id !== mainCharacterId);
}

const playableOf = (characters: PlayableCharacter[]) => resolvePlayableCharacters(asContent(characters));
const draftFor = (characters: PlayableCharacter[]) => ({ ...createCampaignCreationDraft({
  world: { id: "11111111-1111-4111-8111-111111111111", worldVersionId: "22222222-2222-4222-8222-222222222222", title: "World", playableCharacters: playableOf(characters) }
}), title: "New campaign" });

describe("campaign creation after authoring the three roster lists", () => {
  const roster = [
    person("start-1", "Pia", "canStartAs"),
    person("start-2", "Ona", "canStartAs"),
    person("cast-1", "Sela", "startsInStory"),
    person("avail-1", "Aron", "availableToStory"),
    both("both-1", "Bram", "starts"),
    both("both-2", "Xan", "available")
  ];

  it("offers Can start as characters, and only them, in the starting-character selector", () => {
    expect(playableOf(roster).map((c) => c.id)).toEqual(["start-1", "start-2", "both-1", "both-2"]);
    const draft = draftFor(roster);
    expect(draft.selectedCharacterId).toBe("start-1");
    expect(buildCampaignCreateRequest({ ...draft, selectedCharacterId: "both-2" }).selectedCharacterId).toBe("both-2");
  });

  it("ticks Starts in the story characters by default and leaves Available to the story characters unticked", () => {
    const rows = Object.fromEntries(castCandidates(roster, "start-1").map((row) => [row.id, row.selected]));
    expect(rows).toEqual({ "cast-1": true, "avail-1": false, "both-1": true, "both-2": false });
  });

  it("leaves the chosen starting character out of the cast, and offers a Both character that is not chosen", () => {
    expect(castCandidates(roster, "both-1").map((row) => row.id)).toEqual(["cast-1", "avail-1", "both-2"]);
  });

  it("caps default ticks at 30 as before", () => {
    const many = [person("main", "Main", "canStartAs"), ...Array.from({ length: 35 }, (_, i) => person(`c${i}`, `Cast ${i}`, "startsInStory"))];
    const rows = castCandidates(many, "main");
    expect(rows).toHaveLength(35);
    expect(rows.filter((row) => row.selected)).toHaveLength(CAP);
    expect(rows.slice(CAP).every((row) => !row.selected)).toBe(true);
  });

  it("sends the ticked cast in the create request", () => {
    const draft = draftFor(roster);
    const startingCast = castCandidates(roster, draft.selectedCharacterId!).filter((row) => row.selected)
      .map((row) => ({ characterId: row.id, alwaysInContext: false }));
    expect(buildCampaignCreateRequest({ ...draft, startingCast }).startingCast).toEqual(startingCast);
  });

  it("still offers a name-only Can start as character and lets it be chosen (a readiness warning, not a block)", () => {
    const nameOnly = { ...person("thin", "Tam", "canStartAs", ""), profile: { identity: { aliases: [] } } } as unknown as PlayableCharacter;
    expect(playableOf([nameOnly]).map((c) => c.id)).toEqual(["thin"]);
    expect(buildCampaignCreateRequest({ ...draftFor([nameOnly]), title: "Thin start" }).selectedCharacterId).toBe("thin");
  });
});
