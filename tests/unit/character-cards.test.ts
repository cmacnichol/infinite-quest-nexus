import { describe, expect, it } from "vitest";
import type { CastCharacter } from "@infinite-quest/contracts";
import { characterCard, characterFilterChips, type CharacterPolicyContext } from "../../packages/client-core/src/index.js";

const person = (changes: Partial<CastCharacter> = {}): CastCharacter => ({ id: "id", name: "Name", aliases: [], origin: { kind: "manual" } as CastCharacter["origin"], profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 0, lastObservedTurn: 4, lastMentionedTurn: null, ...changes });
const starting = (changes: Partial<CastCharacter> = {}) => person({ origin: { kind: "protagonist" } as CastCharacter["origin"], ...changes });
const context = { playMode: "storyteller", editing: true, generationActive: false, pointOfViewCharacterId: null, startingCharacterCastWrites: true } satisfies CharacterPolicyContext;

describe("character cards", () => {
  it("derives initials", () => {
    const initials = (name: string) => characterCard(person({ name }), undefined, context).initials;
    expect([initials("Mara Vey"), initials("Mara"), initials(""), initials("  the old  guard ")]).toEqual(["MV", "M", "?", "TO"]);
  });
  it("shows the role line", () => {
    expect(characterCard(person({ profile: { "story.role": "Scout" } }), undefined, context).role).toBe("Scout");
    expect(characterCard(person(), undefined, context).role).toBe("No role");
  });
  it("orders Starting Character badges Started as then Point of view", () => {
    expect(characterCard(starting({ pinned: true }), undefined, context).badges.map((b) => b.label)).toEqual(["Started as", "Point of view", "Pinned"]);
    expect(characterCard(person(), undefined, context).badges).toEqual([]);
  });
  it("shows a status badge only when not alive", () => {
    const label = (status?: string) => characterCard(person({ profile: status ? { "state.status": status } : {} }), undefined, context).badges.map((b) => b.label);
    expect(label("missing")).toEqual(["Missing"]);
    expect(label("alive")).toEqual([]);
    expect(label()).toEqual([]);
  });
  it("shows counts on review and conflict badges", () => {
    const labels = (attention: Parameters<typeof characterCard>[1]) => characterCard(person(), attention, context).badges.map((b) => b.label);
    expect(labels({ reviewCount: 3, conflictCount: 2 })).toEqual(["Needs review (3)", "Conflict (2)"]);
    expect(labels({ review: true, conflict: true })).toEqual(["Needs review", "Conflict"]);
  });
  it("reports last seen from the roster row", () => {
    expect(characterCard(person(), undefined, context).lastSeen).toBe("Last seen turn 4");
  });
});

describe("character filter chips", () => {
  it("has no Main chip and orders the rest", () => {
    expect(characterFilterChips(undefined, false).map((c) => c.value)).toEqual(["all", "recent", "pinned", "needs_review", "conflicts", "ignored"]);
    expect(characterFilterChips(5, false)[1]?.label).toBe("Recent · last 5 turns");
  });
  it("adds Removed only with lifecycle", () => {
    expect(characterFilterChips(undefined, true).at(-1)).toEqual({ value: "removed", label: "Removed" });
  });
});
