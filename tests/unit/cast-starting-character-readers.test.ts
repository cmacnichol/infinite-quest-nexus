import { describe, expect, it } from "vitest";
import { castArchiveNeedsV7, portableCampaignCastSchema } from "../../packages/contracts/src/campaign-cast.js";

// "Starting Character" is the protagonist-origin cast character.
const pov = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", manual = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const uuid = (n: number) => { const h = n.toString(16).padStart(2, "0"); return `${h.repeat(4)}-${h.repeat(2)}-4${h}${h[0]}-8${h}${h[0]}-${h.repeat(6)}`; };
const turnId = uuid(0x90), observationId = uuid(0x91), matchEventId = uuid(0x20);
const evidence = { kind: "turn", turnId, turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", quote: "Ari stood at the harbor." };
const characters = [
  { id: manual, origin: { kind: "manual" }, firstObservedTurn: 0 },
  { id: pov, origin: { kind: "protagonist", selectedCharacterId: null }, firstObservedTurn: 0 }
];
const observe = (characterId: string, field = "state.location", value = "harbor", extra: object = {}) => ({ observationId,
  command: { kind: "observe", characterId, field, value, mode: "fact", speakerCharacterId: null, evidence, supersedesObservationId: null, ...extra } });
const createManual = { id: uuid(0x10), effectiveTurnNumber: 0, revision: 1, commands: [{ characterId: manual, command: { kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } } }] };
type Event = { id: string; effectiveTurnNumber: number; revision: number; commands: unknown[]; attachment?: unknown };
const journal = (formatVersion: number, ...events: Omit<Event, "revision">[]) => ({ formatVersion, revision: events.length + 1, characters,
  events: [createManual, ...events.map((event, index) => ({ ...event, revision: index + 2 }))] });
const event = (n: number, ...commands: unknown[]): Omit<Event, "revision"> => ({ id: uuid(0x30 + n), effectiveTurnNumber: 1, commands });
const matchEvent = (characterId = pov): Omit<Event, "revision"> => ({ id: matchEventId, effectiveTurnNumber: 1, commands: [observe(characterId)],
  attachment: { eventId: matchEventId, characterId, basis: "unique_name", observationIds: [observationId],
    sourceRanges: [{ turnId, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", start: 0, end: 3 }] } });
const detach = (characterId = pov) => event(1, { command: { kind: "detach", characterId, eventId: matchEventId } });
const factEvent = (extra: object = {}) => ({ id: uuid(0x40), effectiveTurnNumber: 1, commands: [observe(pov, "state.location", "harbor", extra)] });
const retract = event(2, { command: { kind: "retract_observation", characterId: pov, observationId } });
const restore = event(3, { command: { kind: "restore_observation", characterId: pov, observationId, retractionEventId: retract.id } });
const pin = event(4, { command: { kind: "pin", characterId: pov, value: true } });
const accepts = (value: unknown) => expect(portableCampaignCastSchema.safeParse(value).success).toBe(true);
const refuses = (value: unknown) => expect(portableCampaignCastSchema.safeParse(value).success).toBe(false);

describe("cast archive readers for Starting Character shapes", () => {
  it("accepts an Automatic match attachment and its detach on the Starting Character at v7", () => {
    accepts(journal(7, matchEvent()));
    accepts(journal(7, matchEvent(), detach()));
    // The detach must still target a registered attachment of the same character.
    refuses(journal(7, matchEvent(), { ...detach(), commands: [{ command: { kind: "detach", characterId: pov, eventId: uuid(0x77) } }] }));
    refuses(journal(7, detach()));
  });

  it("refuses those shapes at v6", () => {
    refuses(journal(6, matchEvent()));
    refuses(journal(6, matchEvent(), detach()));
    refuses(journal(6, factEvent(), retract));
    refuses(journal(6, factEvent(), retract, restore));
    refuses(journal(6, pin));
    // The same shapes on another origin stay valid at v6.
    const created = { ...createManual };
    accepts({ formatVersion: 6, revision: 3, characters, events: [created, { ...matchEvent(manual), revision: 2 }, { ...detach(manual), revision: 3 }] });
  });

  it("accepts retract and restore of a Starting Character turn fact at v7", () => {
    accepts(journal(7, factEvent(), retract));
    accepts(journal(7, factEvent(), retract, restore));
    // Existing retraction rules still apply: fact mode, turn evidence, single-command event.
    refuses(journal(7, factEvent({ mode: "claim" }), retract));
    refuses(journal(7, factEvent({ speakerCharacterId: manual }), retract));
    refuses(journal(7, factEvent(), { ...retract, commands: [...retract.commands, { command: { kind: "pin", characterId: pov, value: true } }] }));
    refuses(journal(7, factEvent(), restore));
    refuses(journal(7, factEvent(), retract, retract));
  });

  it("accepts pin on the Starting Character at v7", () => {
    accepts(journal(7, pin));
    accepts(journal(7, pin, event(5, { command: { kind: "pin", characterId: pov, value: false } })));
  });

  describe("still refuses ignore, identity, remove, merge and stable-field override on the Starting Character", () => {
    const mergeCommand = (characterId: string, sourceCharacterId: string) => ({ kind: "merge", characterId, sourceCharacterId, reviewedAliases: [], choices: {},
      aliasChanges: { priorTargetAliases: [], added: [], removed: [] } });
    const cases: [string, unknown[]][] = [
      ["ignore", [event(6, { command: { kind: "ignore", characterId: pov, value: true } })]],
      ["identity", [event(6, { command: { kind: "identity", characterId: pov, name: "Changed", aliases: [] } })]],
      ["remove", [event(6, { command: { kind: "remove", characterId: pov } })]],
      ["restore", [event(6, { command: { kind: "restore", characterId: pov } })]],
      ["merge into the Starting Character", [event(6, { command: mergeCommand(pov, manual) }, { command: { kind: "identity", characterId: pov, name: "Ari", aliases: [] } })]],
      ["merge the Starting Character into another", [event(6, { command: mergeCommand(manual, pov) }, { command: { kind: "identity", characterId: manual, name: "Mara", aliases: [] } })]],
      ["stable-field override", [event(6, { command: { kind: "override", characterId: pov, field: "story.background", value: "orphan" } })]],
      ["stable-field clear_override", [event(6, { command: { kind: "clear_override", characterId: pov, field: "story.background" } })]]
    ];
    for (const [name, events] of cases) it(name, () => refuses(journal(7, ...(events as Omit<Event, "revision">[]))));
  });

  it("castArchiveNeedsV7 is false for a journal whose only Starting Character commands are observe, mention and situation overrides", () => {
    const quiet = journal(6, factEvent(),
      event(7, { command: { kind: "mention", characterId: pov, evidence } }),
      event(8, { command: { kind: "override", characterId: pov, field: "state.location", value: "dock" } }),
      event(9, { command: { kind: "clear_override", characterId: pov, field: "state.location" } }));
    accepts(quiet);
    const parsed = portableCampaignCastSchema.parse(quiet);
    expect(castArchiveNeedsV7(parsed.events, parsed.characters)).toBe(false);
    // The same shapes on another origin do not need v7 either.
    const other = portableCampaignCastSchema.parse({ formatVersion: 6, revision: 3, characters,
      events: [createManual, { ...matchEvent(manual), revision: 2 }, { ...event(10, { command: { kind: "pin", characterId: manual, value: true } }), revision: 3 }] });
    expect(castArchiveNeedsV7(other.events, other.characters)).toBe(false);
  });

  it("castArchiveNeedsV7 is true when any Starting Character match, detach, retraction or pin appears", () => {
    for (const events of [[matchEvent()], [matchEvent(), detach()], [factEvent(), retract], [factEvent(), retract, restore], [pin]]) {
      const parsed = portableCampaignCastSchema.parse(journal(7, ...events));
      expect(castArchiveNeedsV7(parsed.events, parsed.characters)).toBe(true);
    }
  });
});
