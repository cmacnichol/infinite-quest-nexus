import { describe, expect, it } from "vitest";
import { findCastMentions, sentenceInitial } from "../../packages/domain/src/campaign-cast-mentions.js";
import { buildCastDiscoverySource } from "../../packages/domain/src/campaign-cast-discovery.js";
import type { CastCharacter } from "../../packages/contracts/src/campaign-cast.js";
const uuid = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`;
const person = (n: number, name: string, aliases: string[] = []): CastCharacter => ({ id: uuid(n), name, aliases,
  origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 1, firstObservedTurn: 0, lastObservedTurn: 0 });
const source = (narration: string) => buildCastDiscoverySource({ scope: { ownerUserId: uuid(8), campaignId: uuid(9) },
  turnId: uuid(10), turnNumber: 1, narrationRevision: 0, timelineRevision: 0, narration });
describe("lexical cast mentions", () => {
  it.each([
    { label: "retained duplicate name", text: "Mara waits.", target: person(1, "Mara"), oldName: "Mara", extra: [], expected: [uuid(1)] },
    { label: "retained alias", text: "Mary waits.", target: person(1, "Mara", ["Mary"]), oldName: "Mary", extra: [], expected: [uuid(1)] },
    { label: "omitted name", text: "Mary waits.", target: person(1, "Mara"), oldName: "Mary", extra: [], expected: [] },
    { label: "reused omitted name", text: "Mary waits.", target: person(1, "Mara"), oldName: "Mary", extra: [person(3, "Mary")], expected: [uuid(3)] }
  ])("uses effective merge identities for $label", ({ text, target, oldName, extra, expected }) => {
    const merged = { ...person(2, oldName), mergedIntoCharacterId: target.id };
    expect(findCastMentions(source(text), [target, merged, ...extra]).map(item => item.characterId)).toEqual(expected);
  });

  it.each([
    ["Mara sees Mara.", [person(1, "Mara")], ["Mara", "Mara"]],
    ["I hope so. Hope waits.", [person(1, "Hope")], []],
    ["They said Hope would come.", [person(1, "Hope")], ["Hope"]],
    ["Mara Venn nods; Mara smiles.", [person(1, "Mara", ["Mara Venn"])], ["Mara Venn", "Mara"]],
    ["Émara Mara!", [person(1, "Mara")], ["Mara"]],
    ["Captain waits.", [person(1, "Captain")], []],
    ["Mara waits.", [person(1, "Mara"), { ...person(2, "Other", ["Mara"]), ignored: true }], []],
    ["Mara waits.", [{ ...person(1, "Mara"), origin: { kind: "protagonist", selectedCharacterId: null } }], []]
  ])("matches only unambiguous bounded names in %s", (text, people, quotes) => {
    const found = findCastMentions(source(text), people as CastCharacter[]);
    expect(found.map((item) => item.quote)).toEqual(quotes);
    for (const match of found) expect(text.slice(match.start, match.end)).toBe(match.quote);
  });

  it("returns an ordinary word at the start of a sentence only when a reader asks for it", () => {
    const text = source("Hope waits."), people = [person(1, "Hope")];
    expect(findCastMentions(text, people)).toEqual([]);
    expect(findCastMentions(text, people, null, { atSentenceStart: true })).toMatchObject([{ characterId: people[0]!.id, quote: "Hope", start: 0 }]);
  });
});

describe("the character who led the turn", () => {
  const alden: CastCharacter = { ...person(1, "Alden"), origin: { kind: "protagonist", selectedCharacterId: null } }, mara = person(2, "Mara");
  const named = (leader: string | null, people = [alden, mara]) => findCastMentions(source("Then Mara greets Alden."), people, leader).map((item) => item.characterId);
  it("records the Starting Character in a turn led by someone else, and never the leader", () => {
    expect(named(mara.id)).toEqual([alden.id]);
    expect(named(null)).toEqual([mara.id]);
    expect(named(alden.id)).toEqual([mara.id]);
  });
  it("skips the target when the recorded leader was merged", () => {
    expect(named(uuid(3), [alden, mara, { ...person(3, "Marin"), mergedIntoCharacterId: mara.id }])).toEqual([alden.id]);
  });
});

describe("sentence start", () => {
  it.each([["", true], ["   ", true], ["“", true], ["He left. ", true], ["He left… (", true], ["He said: “", true], ["Stop! — ", true], ["He left.\n\n", true],
    ["He ", false], ["He left — ", false], ["He saw “", false], ["Stop.) ", false]])("after %j is %s", (before, expected) => expect(sentenceInitial(`${before}Hope`, before.length)).toBe(expected));
  it("stays fast on a long run of dashes or spaces that ends no sentence", () => {
    // Linear work takes milliseconds here; quadratic work takes minutes, so only that can reach the timeout.
    for (const run of ["-", " "]) {
      const text = `${run.repeat(1_000_000)}x Hope ${run.repeat(1_000_000)}Hope`;
      expect([sentenceInitial(text, 1_000_002), sentenceInitial(text, text.length - 4)]).toEqual([false, false]);
    }
  }, 60_000);
});

describe("Learned aliases in lexical mentions", () => {
  const learned = (n: number, name: string, alias: string) => ({ ...person(n, name), learnedAliases: [{ alias, learnedFromTurn: 1 }] });
  it("records a mention for a Learned alias", () => {
    expect(findCastMentions(source("Then the Grey Fox nods."), [learned(1, "Aldous Vane", "the Grey Fox")]))
      .toEqual([{ characterId: uuid(1), paragraphId: "p1", quote: "the Grey Fox", start: 5, end: 17 }]);
  });
  it("records none when two characters share it", () => {
    expect(findCastMentions(source("Then the Grey Fox nods."), [learned(1, "Aldous Vane", "the Grey Fox"), learned(2, "Elena Marsh", "the grey fox")])).toEqual([]);
    expect(findCastMentions(source("Then the Grey Fox nods."), [learned(1, "Aldous Vane", "the Grey Fox"), person(2, "the Grey Fox")])).toEqual([]);
  });
  it("finds every stored spelling that differs only in case", () => {
    const text = source("Then the Grey Fox nods. Then The grey fox leaves.");
    const expected = [{ quote: "the Grey Fox", start: 5 }, { quote: "The grey fox", start: 29 }];
    expect(findCastMentions(text, [{ ...person(1, "Aldous Vane"), aliases: ["the Grey Fox", "The grey fox"] }])).toMatchObject(expected);
    expect(findCastMentions(text, [{ ...learned(1, "Aldous Vane", "The grey fox"), aliases: ["the Grey Fox"] }])).toMatchObject(expected);
    expect(findCastMentions(text, [learned(1, "the Grey Fox", "The grey fox")])).toMatchObject(expected);
  });
});

describe("campaignCharacterTracking at commit and correction", () => {
  it("fails closed when the caller passes no installation flags", async () => {
    const { campaignCharacterTracking } = await import("../../packages/database/src/campaign-cast-mentions.js");
    for (const setting of [null, "off", "track", "track_and_use"] as const) {
      expect(campaignCharacterTracking(undefined, setting)).toMatchObject({ discovery: false, mentions: false, castContext: false, pointOfView: false });
    }
  });
});
