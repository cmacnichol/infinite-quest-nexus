import { describe, expect, it, vi } from "vitest";
import type { CastCharacter } from "../../packages/contracts/src/campaign-cast.js";
import {
  buildScopedEntityCatalog,
  entityQueryTerms,
  expandEntityQuery,
  extractCapitalizationFallback,
  findEntityReferences,
  normalizeEntityTerm,
  resolveEntityMetadata
} from "../../packages/domain/src/entity-references.js";

describe("scoped entity references", () => {
  it("uses the linked roster name and retained aliases while preserving the entity endpoint", () => {
    const worldContent = { entities: [{ id: "npc-1", kind: "npc", name: "Old name", linkedCharacterId: "roster-1" }],
      playableCharacters: [{ id: "roster-1", name: "New name", profile: { identity: { aliases: ["Kept name"] } } }] };
    const catalog = buildScopedEntityCatalog({ worldContent });
    expect(findEntityReferences("Old name", catalog)).toEqual([]);
    expect(resolveEntityMetadata("Kept name", catalog).entityIds).toEqual(["world:npc-1", "world:roster-1"]);
    expect(findEntityReferences("New name", catalog)).toHaveLength(1);
  });

  const supporting = (id: string, name: string, aliases: string[] = []): CastCharacter => ({
    id, name, aliases, origin: { kind: "discovered" }, profile: {}, pinned: false, ignored: false,
    revision: 1, firstObservedTurn: 1, lastObservedTurn: 1
  });
  it("folds entity and roster origins into one pinned campaign occurrence and keeps aliases ambiguous across people", () => {
    const version = "11111111-1111-4111-8111-111111111111";
    const worldContent = { entities: [{ id: "entity", kind: "npc", name: "Old", linkedCharacterId: "roster" },
      { id: "other", kind: "npc", name: "Other", alias: "Shared" }],
      playableCharacters: [{ id: "roster", name: "New", profile: { identity: { aliases: ["Shared"] } } }] };
    const first = { ...supporting("88888888-8888-4888-8888-888888888888", "Edited"), origin: { kind: "world" as const, worldVersionId: version, entityId: "entity" } };
    const second = { ...supporting("99999999-9999-4999-8999-999999999999", "New"), origin: { kind: "world" as const, worldVersionId: version, entityId: "roster" } };
    const catalog = buildScopedEntityCatalog({ worldContent, worldVersionId: version, campaignCharacters: [first, second] });
    expect(findEntityReferences("Shared", catalog)).toEqual([]);
    expect(resolveEntityMetadata("Edited", catalog).entityIds).toEqual([`campaign:${first.id}`, "world:entity", "world:roster", `campaign:${second.id}`]);
    expect(findEntityReferences("Old", catalog)).toEqual([]);
    const copied = buildScopedEntityCatalog({ worldContent, worldVersionId: version, campaignCharacters: [first, second] });
    expect(resolveEntityMetadata("Edited", copied)).toEqual(resolveEntityMetadata("Edited", catalog));
  });
  it("promotes admitted characters from heuristic names to stable campaign IDs", () => {
    const person = supporting("88888888-8888-4888-8888-888888888888", "Mara", ["The Watcher"]);
    expect(resolveEntityMetadata("Mara returns.", [])).toMatchObject({ entityIds: [], entities: ["Mara"] });
    const catalog = buildScopedEntityCatalog({ campaignCharacters: [person] });
    expect(findEntityReferences("Mara returns.", catalog).map((entry) => entry.id)).toEqual([`campaign:${person.id}`]);
    expect(resolveEntityMetadata("The Watcher returns.", catalog)).toEqual({ entityIds: [`campaign:${person.id}`], entities: ["Mara"] });
    expect(catalog[0]?.source).toBe("campaign");
  });
  it("leaves shared campaign aliases ambiguous and keeps the historical protagonist ID", () => {
    const one = supporting("88888888-8888-4888-8888-888888888888", "Mara", ["The Watcher"]);
    const two = supporting("99999999-9999-4999-8999-999999999999", "Iven", ["The Watcher"]);
    const hero = { ...supporting("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Ada"), origin: { kind: "protagonist" as const, selectedCharacterId: "hero" } };
    const catalog = buildScopedEntityCatalog({ characterSnapshot: { id: "hero", name: "Ada" }, campaignCharacters: [one, two, hero] });
    expect(findEntityReferences("The Watcher returns.", catalog)).toEqual([]);
    expect(findEntityReferences("Ada returns.", catalog).map((entry) => entry.id)).toEqual(["character:hero"]);
    expect(catalog.some((entry) => entry.id === `campaign:${hero.id}`)).toBe(false);
  });
  it("joins the Starting Character, their snapshot and a linked world entry into one entry that keeps every id", () => {
    const mara = supporting("88888888-8888-4888-8888-888888888888", "Mara");
    const hero = { ...supporting("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Ada Vane"), origin: { kind: "protagonist" as const, selectedCharacterId: "roster-ada" } };
    const worldContent = { playableCharacters: [{ id: "roster-ada", name: "Ada" }], entities: [{ id: "npc-ada", kind: "npc", name: "Ada", linkedCharacterId: "roster-ada" }, { id: "inn", kind: "place", name: "The Inn" }] };
    const input = { worldContent, characterSnapshot: { id: "roster-ada", name: "Ada" }, campaignCharacters: [mara, hero], includeStartingCharacter: true };
    const joined = buildScopedEntityCatalog({ ...input, snapshotIsStartingCharacter: true });
    expect(joined.map((entry) => entry.id)).toEqual(["world:inn", `campaign:${mara.id}`, `campaign:${hero.id}`]);
    expect(findEntityReferences("Ada waits.", joined)).toEqual([expect.objectContaining({ id: `campaign:${hero.id}`, equivalentIds: ["world:npc-ada", "world:roster-ada", "character:roster-ada"] })]);
    expect(findEntityReferences("Ada Vane waits.", joined)).toHaveLength(1);
    // A snapshot without an id is stored under a fallback id, and that is the one kept.
    expect(buildScopedEntityCatalog({ characterSnapshot: { name: "Ada" }, campaignCharacters: [hero], includeStartingCharacter: true, snapshotIsStartingCharacter: true })[0]!.equivalentIds)
      .toEqual(["character:character:ada"]);
    // Without the join the snapshot may be somebody else, such as the chosen character.
    expect(findEntityReferences("Ada waits.", buildScopedEntityCatalog(input))).toEqual([]);
  });
  it("deduplicates an established pinned-world occurrence while retaining historical retrieval IDs", () => {
    const person = { ...supporting("88888888-8888-4888-8888-888888888888", "Mara", ["The Watcher"]),
      origin: { kind: "world" as const, worldVersionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", entityId: "mara" } };
    const input = { worldContent: { entities: [{ id: "mara", name: "Mara", aliases: ["Gatekeeper"] }] },
      worldVersionId: person.origin.worldVersionId, campaignCharacters: [person] };
    const catalog = buildScopedEntityCatalog(input);
    expect(catalog).toHaveLength(1);
    expect(resolveEntityMetadata("Gatekeeper returns.", catalog).entityIds).toEqual([`campaign:${person.id}`, "world:mara"]);
    expect(findEntityReferences("The Watcher", catalog)).toHaveLength(1);
    expect(input.worldContent.entities[0]!.aliases).toEqual(["Gatekeeper"]);
    const foreignVersion = buildScopedEntityCatalog({ ...input, worldVersionId: "another-version" });
    expect(foreignVersion).toHaveLength(2);
    expect(findEntityReferences("Mara", foreignVersion)).toEqual([]);
  });
  it("tolerantly builds stable references from world entities and campaign character data", () => {
    const catalog = buildScopedEntityCatalog({
      worldContent: {
        entities: [
          { id: "faction-1", name: "The Ashen Guard", aliases: ["Ash Guard", "  Ash Guard  "], kind: "faction" },
          { key: "city-1", title: "Lumé Port", alias: "The Port", type: "location" },
          { label: "Nameless Wood" },
          null,
          { id: "invalid" }
        ]
      },
      characterSnapshot: { key: "hero-1", label: "Éowyn Vale", aliases: ["Shield Maiden"] },
      characterProfile: {
        name: "Éowyn Vale",
        profile: { identity: { aliases: ["The Fox", "Shield Maiden"] } }
      }
    });

    expect(catalog).toEqual([
      { id: "world:faction-1", displayName: "The Ashen Guard", aliases: ["The Ashen Guard", "Ash Guard"], kind: "faction", source: "world" },
      { id: "world:city-1", displayName: "Lumé Port", aliases: ["Lumé Port", "The Port"], kind: "location", source: "world" },
      { id: "world:entity:nameless-wood", displayName: "Nameless Wood", aliases: ["Nameless Wood"], kind: "entity", source: "world" },
      { id: "character:hero-1", displayName: "Éowyn Vale", aliases: ["Éowyn Vale", "Shield Maiden", "The Fox"], kind: "character", source: "character" }
    ]);
  });

  it("also accepts keyed entity maps and positional arguments", () => {
    const catalog = buildScopedEntityCatalog(
      { entities: { moon: { name: "Silver Moon", kind: "artifact" } } },
      { id: "hero", name: "Ada" }
    );
    expect(catalog.map(({ id, displayName }) => ({ id, displayName }))).toEqual([
      { id: "world:moon", displayName: "Silver Moon" },
      { id: "character:hero", displayName: "Ada" }
    ]);
  });

  it("normalizes Unicode compatibility forms, case, and whitespace", () => {
    expect(normalizeEntityTerm("  ＴHE\tCafé  ")).toBe("the café");
  });

  it("preserves locale-shaped persisted fallback IDs while query normalization stays stable", () => {
    const original = String.prototype.toLocaleLowerCase;
    const localeSpy = vi.spyOn(String.prototype, "toLocaleLowerCase")
      .mockImplementation(function (this: string) {
        return original.call(this, "tr");
      });
    try {
      const catalog = buildScopedEntityCatalog({ worldContent: { entities: [
        { name: "IRON GATE" }
      ] } });

      expect(catalog[0]?.id).toBe("world:entity:ıron-gate");
      expect(normalizeEntityTerm("IRON GATE")).toBe("iron gate");
    } finally {
      localeSpy.mockRestore();
    }
  });

  it("matches whole phrases longest-first", () => {
    const catalog = buildScopedEntityCatalog({ worldContent: { entities: [
      { id: "guard", name: "Guard" },
      { id: "red-guard", name: "Red Guard" }
    ] } });

    expect(findEntityReferences("The RED   GUARD arrived; guarded doors stayed shut.", catalog).map((entry) => entry.id))
      .toEqual(["world:red-guard"]);
  });

  it("does not resolve an alias shared by multiple scoped entities", () => {
    const catalog = buildScopedEntityCatalog({ worldContent: { entities: [
      { id: "north", name: "Northern Watch", alias: "the Watch" },
      { id: "south", name: "Southern Watch", aliases: ["the Watch"] }
    ] } });

    expect(findEntityReferences("Ask the Watch.", catalog)).toEqual([]);
    expect(findEntityReferences("Ask Northern Watch.", catalog).map((entry) => entry.id)).toEqual(["world:north"]);
  });

  it("expands queries only with aliases for entities actually mentioned", () => {
    const catalog = buildScopedEntityCatalog({ worldContent: { entities: [
      { id: "guard", name: "The Ashen Guard", aliases: ["Ash Guard", "Cinder Shields"] },
      { id: "port", name: "Lumé Port", alias: "The Port" }
    ] } });

    expect(entityQueryTerms("Where did the Ash Guard go?", catalog))
      .toEqual(["The Ashen Guard", "Ash Guard", "Cinder Shields"]);
    expect(expandEntityQuery("Where did the Ash Guard go?", catalog))
      .toBe("Where did the Ash Guard go? The Ashen Guard Ash Guard Cinder Shields");
  });

  it("expands equal-length Unicode entity names in locale-independent code-unit order", () => {
    const catalog = buildScopedEntityCatalog({ worldContent: { entities: [
      { id: "aether", name: "Äther" },
      { id: "zebra", name: "Zebra" }
    ] } });

    expect(expandEntityQuery("Seek Äther and Zebra", catalog))
      .toBe("Seek Äther and Zebra Zebra Äther");
  });

  it("returns capitalization-based discoveries separately from known references", () => {
    const catalog = buildScopedEntityCatalog({ worldContent: { entities: [
      { id: "guard", name: "Ashen Guard" }
    ] } });
    expect(extractCapitalizationFallback("Mara greeted the Ashen Guard beside River Gate.", catalog))
      .toEqual(["Mara", "River Gate"]);
  });

  it("keeps stable IDs separate from prompt-safe display names and discoveries", () => {
    const catalog = buildScopedEntityCatalog({ worldContent: { entities: [
      { id: "guard", name: "Ashen Guard", alias: "Cinder Shields" }
    ] } });
    expect(resolveEntityMetadata("Mara warned the Cinder Shields.", catalog)).toEqual({
      entityIds: ["world:guard"],
      entities: ["Ashen Guard", "Mara"]
    });
  });
});
