import { describe, expect, it } from "vitest";
import {
  applyCastPointOfViewAndAliasCommand, castBatchReceiptSchema, castCharacterSchema, castCommandSchema, castEffectiveAliases,
  castPointOfViewEligible, castRosterCharacterSchema, castStoredCommandSchema, type CastCharacter, type CastCommand
} from "../../packages/contracts/src/campaign-cast.js";

const characterId = "11111111-1111-4111-8111-111111111111";
const base = (origin: CastCharacter["origin"] = { kind: "manual" }): CastCharacter => ({ id: characterId, name: "Mara", aliases: ["The Smith"], origin, profile: {},
  pinned: false, ignored: false, revision: 1, firstObservedTurn: 0, lastObservedTurn: 0 });
const fold = (person: CastCharacter, commands: CastCommand[]) => {
  for (const command of commands) applyCastPointOfViewAndAliasCommand(person, command as Parameters<typeof applyCastPointOfViewAndAliasCommand>[1]);
  return person;
};

describe("cast Point-of-View Candidate and Learned alias journal shapes", () => {
  it("parses the three new commands and rejects unknown fields", () => {
    const commands = [
      { kind: "set_point_of_view_eligible", characterId, value: true },
      { kind: "learn_alias", characterId, alias: "Red Hood", turnNumber: 3 },
      { kind: "forget_alias", characterId, alias: "Red Hood" }
    ];
    for (const command of commands) {
      expect(castCommandSchema.parse(command)).toEqual(command);
      expect(castCommandSchema.safeParse({ ...command, extra: true }).success).toBe(false);
      expect(castStoredCommandSchema.safeParse({ command }).success).toBe(true);
    }
    expect(castCommandSchema.safeParse({ kind: "set_point_of_view_eligible", characterId, value: "yes" }).success).toBe(false);
    expect(castCommandSchema.safeParse({ kind: "set_point_of_view_eligible", characterId }).success).toBe(false);
    expect(castCommandSchema.safeParse({ kind: "learn_alias", characterId, alias: "Red Hood", turnNumber: 0 }).success).toBe(false);
    expect(castCommandSchema.safeParse({ kind: "learn_alias", characterId, alias: "Red Hood", turnNumber: 1.5 }).success).toBe(false);
    expect(castCommandSchema.safeParse({ kind: "learn_alias", characterId, alias: "", turnNumber: 1 }).success).toBe(false);
    expect(castCommandSchema.safeParse({ kind: "learn_alias", characterId, alias: "x".repeat(201), turnNumber: 1 }).success).toBe(false);
    expect(castCommandSchema.safeParse({ kind: "learn_alias", characterId, alias: "x".repeat(200), turnNumber: 1 }).success).toBe(true);
    expect(castCommandSchema.safeParse({ kind: "forget_alias", characterId, alias: "x".repeat(201) }).success).toBe(false);
    expect(castCommandSchema.safeParse({ kind: "forget_alias", characterId: "not-a-uuid", alias: "Red Hood" }).success).toBe(false);
  });

  it("projects eligibility: absent → false, last command wins, Starting Character always true", () => {
    const person = base();
    expect(person.pointOfViewEligible).toBeUndefined();
    expect(castPointOfViewEligible(person)).toBe(false);
    expect(applyCastPointOfViewAndAliasCommand(person, { kind: "set_point_of_view_eligible", characterId, value: true })).toBe(true);
    expect(castPointOfViewEligible(person)).toBe(true);
    fold(person, [{ kind: "set_point_of_view_eligible", characterId, value: false }]);
    expect(person.pointOfViewEligible).toBe(false);
    expect(castPointOfViewEligible(person)).toBe(false);
    const starting = base({ kind: "protagonist", selectedCharacterId: null });
    expect(castPointOfViewEligible(starting)).toBe(true);
    // Ruling 1: a stored value for the Starting Character is a projection no-op, never a rebuild failure.
    expect(applyCastPointOfViewAndAliasCommand(starting, { kind: "set_point_of_view_eligible", characterId, value: false })).toBe(false);
    expect(starting.pointOfViewEligible).toBeUndefined();
    expect(castPointOfViewEligible(starting)).toBe(true);
    expect(castPointOfViewEligible({ origin: { kind: "protagonist", selectedCharacterId: null }, pointOfViewEligible: false })).toBe(true);
    expect(castCharacterSchema.parse({ ...person }).pointOfViewEligible).toBe(false);
  });

  it("projects learned aliases in order with learnedFromTurn; duplicates and forget of unknown aliases are no-ops", () => {
    const person = fold(base(), [
      { kind: "learn_alias", characterId, alias: "Red Hood", turnNumber: 2 },
      { kind: "learn_alias", characterId, alias: "The Widow", turnNumber: 4 }
    ]);
    expect(person.learnedAliases).toEqual([{ alias: "Red Hood", learnedFromTurn: 2 }, { alias: "The Widow", learnedFromTurn: 4 }]);
    const before = structuredClone(person);
    for (const duplicate of ["  red   HOOD ", "mara", "THE SMITH", "the widow"]) {
      expect(applyCastPointOfViewAndAliasCommand(person, { kind: "learn_alias", characterId, alias: duplicate, turnNumber: 5 })).toBe(false);
    }
    expect(applyCastPointOfViewAndAliasCommand(person, { kind: "forget_alias", characterId, alias: "Unknown" })).toBe(false);
    // An authored alias is not a Learned alias; forget only removes learned entries.
    expect(applyCastPointOfViewAndAliasCommand(person, { kind: "forget_alias", characterId, alias: "The Smith" })).toBe(false);
    expect(person).toEqual(before);
    expect(applyCastPointOfViewAndAliasCommand(person, { kind: "forget_alias", characterId, alias: "RED hood" })).toBe(true);
    expect(person.learnedAliases).toEqual([{ alias: "The Widow", learnedFromTurn: 4 }]);
    fold(person, [{ kind: "forget_alias", characterId, alias: "The Widow" }]);
    expect(person.learnedAliases).toBeUndefined();
    fold(person, [{ kind: "learn_alias", characterId, alias: "Red Hood", turnNumber: 6 }]);
    expect(person.learnedAliases).toEqual([{ alias: "Red Hood", learnedFromTurn: 6 }]);
  });

  it("caps learned aliases at 20 entries without breaking the projection", () => {
    const person = fold(base(), Array.from({ length: 21 }, (_, index) => ({ kind: "learn_alias" as const, characterId, alias: `Alias ${index}`, turnNumber: 1 })));
    expect(person.learnedAliases).toHaveLength(20);
    expect(castCharacterSchema.safeParse(person).success).toBe(true);
    expect(castCharacterSchema.safeParse({ ...person, learnedAliases: [...person.learnedAliases!, { alias: "Overflow", learnedFromTurn: 1 }] }).success).toBe(false);
    expect(castCharacterSchema.safeParse({ ...person, learnedAliases: [{ alias: "Zero", learnedFromTurn: 0 }] }).success).toBe(false);
    expect(castCharacterSchema.safeParse({ ...person, learnedAliases: [{ alias: "Extra", learnedFromTurn: 1, source: "x" }] }).success).toBe(false);
  });

  it("castEffectiveAliases returns aliases then learned aliases without duplicates", () => {
    expect(castEffectiveAliases({ aliases: ["The Smith"] })).toEqual(["The Smith"]);
    expect(castEffectiveAliases({ aliases: ["The Smith", "the  smith"], learnedAliases: [
      { alias: "Red Hood", learnedFromTurn: 2 }, { alias: "THE SMITH", learnedFromTurn: 3 }, { alias: "red hood", learnedFromTurn: 4 }, { alias: "The Widow", learnedFromTurn: 5 }
    ] })).toEqual(["The Smith", "Red Hood", "The Widow"]);
  });

  it("castRosterCharacterSchema keeps pointOfViewEligible and learnedAliases", () => {
    const person = { ...base(), pointOfViewEligible: true, learnedAliases: [{ alias: "Red Hood", learnedFromTurn: 2 }] };
    expect(castRosterCharacterSchema.parse(person)).toMatchObject({ pointOfViewEligible: true, learnedAliases: [{ alias: "Red Hood", learnedFromTurn: 2 }] });
    const receipt = { eventId: characterId, revision: 1, characterIds: [], observationIds: [],
      result: { character: person, revision: 1, boundary: { turnNumber: 2, timelineRevision: 0 } } };
    expect(castBatchReceiptSchema.parse(receipt).result?.character).toMatchObject({ pointOfViewEligible: true, learnedAliases: [{ alias: "Red Hood", learnedFromTurn: 2 }] });
    expect(Object.keys(castRosterCharacterSchema.parse(base()))).not.toContain("pointOfViewEligible");
    expect(Object.keys(castRosterCharacterSchema.parse(base()))).not.toContain("learnedAliases");
  });
});
