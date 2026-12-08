import { describe, expect, it } from "vitest";
import { worldContentSchema, type PlayableCharacter, type WorldContent } from "@infinite-quest/contracts";
import { addPreset, applyRosterPlacement, type WorldRosterList } from "../../packages/client-core/src/characters/world-roster.js";
import {
  STARTING_CAST_DEFAULT_LIMIT,
  buildCampaignCreateRequest,
  createCampaignCreationDraft,
  defaultStartingCastTick
} from "../../packages/client-core/src/campaign-creation-draft.js";
import { resolvePlayableCharacters } from "../../packages/domain/src/world-characters.js";
import { createPostgresWorldRepositoryAdapters } from "../../packages/database/src/world-repository.js";
import { runPostgresWorldCampaignCommandWithClient } from "../../packages/database/src/world-campaign-transaction.js";
import type { DatabaseClient } from "../../packages/database/src/pool.js";

const WORLD_ID = "11111111-1111-4111-8111-111111111111";
const VERSION_ID = "22222222-2222-4222-8222-222222222222";

function person(id: string, name: string, list: WorldRosterList, characterText = "A person."): PlayableCharacter {
  return { id, name, characterText, ...addPreset(list) } as PlayableCharacter;
}

function both(id: string, name: string, story: "starts" | "available"): PlayableCharacter {
  const base = person(id, name, "canStartAs");
  return { ...base, ...applyRosterPlacement(base, { canStartAs: true, story }) };
}

const contentOf = (characters: PlayableCharacter[]): WorldContent =>
  worldContentSchema.parse({ world: { title: "World" }, playableCharacters: characters });

/** The server's candidate list for a world version, read through the real repository with a stubbed database client. */
async function serverCandidates(content: WorldContent) {
  const client = { query: async () => ({ rows: [{ content }] }) } as unknown as DatabaseClient;
  const summary = await runPostgresWorldCampaignCommandWithClient(client, (transaction) =>
    createPostgresWorldRepositoryAdapters({} as never, { memory: {} as never }).campaigns.getWorldVersionPlayableCharacterSummary(transaction, {
      ownerUserId: "owner", worldVersionId: VERSION_ID
    } as never));
  return summary;
}

/** Ticks candidates as Nexus does when it opens campaign creation, using the shared default-tick rule. */
function tickCandidates(candidates: readonly { id: string; campaignUse?: string; startingCastDefault?: boolean }[], mainCharacterId: string) {
  let selectedCount = 0;
  return candidates.map((item) => {
    const { selected } = defaultStartingCastTick(item, { mainCharacterId, selectedCount });
    if (selected) selectedCount++;
    return { id: item.id, campaignUse: item.campaignUse, selected };
  }).filter((row) => row.campaignUse !== "playable" && row.id !== mainCharacterId);
}

const draftFor = (characters: PlayableCharacter[]) => ({
  ...createCampaignCreationDraft({
    world: { id: WORLD_ID, worldVersionId: VERSION_ID, title: "World", playableCharacters: resolvePlayableCharacters(contentOf(characters)) }
  }),
  title: "New campaign"
});

describe("campaign creation after authoring the three roster lists", () => {
  const roster = [
    person("start-1", "Pia", "canStartAs"),
    person("start-2", "Ona", "canStartAs"),
    person("cast-1", "Sela", "startsInStory"),
    person("avail-1", "Aron", "availableToStory"),
    both("both-1", "Bram", "starts"),
    both("both-2", "Xan", "available")
  ];

  it("offers Can start as characters, and only them, in the starting-character selector", async () => {
    const summary = await serverCandidates(contentOf(roster));
    expect(summary.characters.map((c) => c.id)).toEqual(["start-1", "start-2", "both-1", "both-2"]);
    const draft = draftFor(roster);
    expect(draft.selectedCharacterId).toBe("start-1");
    expect(buildCampaignCreateRequest({ ...draft, selectedCharacterId: "both-2" }).selectedCharacterId).toBe("both-2");
  });

  it("serves every roster character as a starting-cast candidate with its list fields", async () => {
    const { startingCastCandidates } = await serverCandidates(contentOf(roster));
    expect(startingCastCandidates.map((c) => [c.id, c.campaignUse, c.startingCastDefault])).toEqual([
      ["start-1", "playable", true],
      ["start-2", "playable", true],
      ["cast-1", "supporting", true],
      ["avail-1", "supporting", false],
      ["both-1", "both", true],
      ["both-2", "both", false]
    ]);
  });

  it("ticks Starts in the story characters by default and leaves Available to the story characters unticked", async () => {
    const { startingCastCandidates } = await serverCandidates(contentOf(roster));
    const rows = Object.fromEntries(tickCandidates(startingCastCandidates, "start-1").map((row) => [row.id, row.selected]));
    expect(rows).toEqual({ "cast-1": true, "avail-1": false, "both-1": true, "both-2": false });
  });

  it("leaves the chosen starting character out of the cast, and offers a Both character that is not chosen", async () => {
    const { startingCastCandidates } = await serverCandidates(contentOf(roster));
    expect(tickCandidates(startingCastCandidates, "both-1").map((row) => row.id)).toEqual(["cast-1", "avail-1", "both-2"]);
  });

  it("caps default ticks at 30 as before", async () => {
    const many = [person("main", "Main", "canStartAs"), ...Array.from({ length: 35 }, (_, i) => person(`c${i}`, `Cast ${i}`, "startsInStory"))];
    const { startingCastCandidates } = await serverCandidates(contentOf(many));
    const rows = tickCandidates(startingCastCandidates, "main");
    expect(STARTING_CAST_DEFAULT_LIMIT).toBe(30);
    expect(rows).toHaveLength(35);
    expect(rows.filter((row) => row.selected)).toHaveLength(30);
    expect(rows.slice(30).every((row) => !row.selected)).toBe(true);
    expect(defaultStartingCastTick({ id: "c31", campaignUse: "supporting", startingCastDefault: true }, { mainCharacterId: "main", selectedCount: 30 }))
      .toEqual({ selected: false, overLimit: true });
  });

  it("carries a chosen starting cast in the create request", () => {
    const startingCast = [{ characterId: "cast-1", alwaysInContext: false }, { characterId: "both-1", alwaysInContext: true }];
    expect(buildCampaignCreateRequest({ ...draftFor(roster), startingCast }).startingCast).toEqual(startingCast);
  });

  it("still offers a name-only Can start as character and lets it be chosen (a readiness warning, not a block)", () => {
    const nameOnly = person("thin", "Tam", "canStartAs", "");
    expect(resolvePlayableCharacters(contentOf([nameOnly])).map((c) => c.id)).toEqual(["thin"]);
    expect(buildCampaignCreateRequest(draftFor([nameOnly])).selectedCharacterId).toBe("thin");
  });
});
