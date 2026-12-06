import { z } from "zod";
import type { CastCharacter } from "../../packages/contracts/src/campaign-cast.js";
import type { CastIdentityPolicy } from "../../packages/contracts/src/campaign-cast-discovery.js";
import { buildCastDiscoverySource, validateCastDiscovery } from "../../packages/domain/src/campaign-cast-discovery.js";

export const castMatchingTopics = ["exact_name", "learned_alias", "name_part", "shared_surname", "honorific", "role_or_kinship", "ordinary_word", "world_namesake",
  "starting_character", "pronoun"] as const;

const key = z.string().min(1).max(100), names = z.array(z.string().min(1).max(200));
/** `attach:<roster id>`, a review item, a dropped phrase, or a new Cast member. */
const outcomeSchema = z.union([z.templateLiteral(["attach:", key]), z.enum(["review", "filter", "create"])]);
export type CastMatchingOutcome = z.infer<typeof outcomeSchema>;

const caseSchema = z.object({
  id: key, topic: z.enum(castMatchingTopics),
  roster: z.array(z.object({ id: key, name: z.string().min(1).max(200), aliases: names.optional(), learnedAliases: names.optional(), profile: z.record(z.string(), z.string()).optional(),
    startingCharacter: z.literal(true).optional(), ignored: z.literal(true).optional(), removed: z.literal(true).optional() }).strict()),
  /** World characters; `characterId` names the Cast member that represents one. */
  worldNames: z.array(z.object({ entityId: key, names: names.min(1), characterId: key.optional() }).strict()),
  rules: z.array(z.string().min(1).max(120)), pointOfView: key.optional(),
  narration: z.string().min(1),
  /** Hand-written model output: the identities only, without Observations. */
  output: z.array(z.object({ localKey: key, name: z.string().min(1).max(200), aliases: names.optional(), existingCharacterId: key.nullable(), quotes: z.array(z.string().min(1)).min(1) }).strict()).min(1),
  /** What a careful reader wants, per `localKey`. */
  expected: z.record(key, outcomeSchema),
  /** `confident_v3` does something else. The case still counts in the metrics. */
  knownWrong: z.literal(true).optional(), reason: z.string().min(1).optional()
}).strict();
export type CastMatchingCase = z.infer<typeof caseSchema>;
export const castMatchingFixtureSchema = z.object({ version: z.literal(1), cases: z.array(caseSchema) }).strict();

const uuid = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const worldVersionId = uuid(1);

/** Runs the discovery validator, the same function that publication calls, on one turn. */
export function castMatchingOutcomes(item: CastMatchingCase, identityPolicy: CastIdentityPolicy): Record<string, CastMatchingOutcome> {
  const idOf = new Map(item.roster.map((person, index) => [person.id, uuid(index + 100)])), rosterIdOf = new Map([...idOf].map(([id, value]) => [value, id]));
  const source = buildCastDiscoverySource({ scope: { ownerUserId: uuid(2), campaignId: uuid(3) }, turnId: uuid(4), turnNumber: 1, narrationRevision: 0, timelineRevision: 0, narration: item.narration });
  const knownCharacters: CastCharacter[] = item.roster.map(person => ({ id: idOf.get(person.id)!, name: person.name, aliases: person.aliases ?? [],
    origin: person.startingCharacter ? { kind: "protagonist", selectedCharacterId: null } : { kind: "discovered" }, profile: person.profile ?? {}, pinned: false, ignored: person.ignored === true,
    ...(person.removed ? { removed: true } : {}), ...(person.learnedAliases ? { learnedAliases: person.learnedAliases.map(alias => ({ alias, learnedFromTurn: 1 })) } : {}),
    revision: 1, firstObservedTurn: 0, lastObservedTurn: 0 }));
  const paragraphOf = (quote: string) => source.paragraphs.find(paragraph => paragraph.text.includes(quote))?.id ?? "p1";
  const owners = new Map(item.worldNames.flatMap(entity => entity.characterId ? [[entity.entityId, entity.characterId] as const] : []));
  const result = validateCastDiscovery({ source, knownCharacters, worldVersionId, identityPolicy, nonCharacterRules: item.rules,
    output: { version: 1, characters: item.output.map(({ localKey, name, aliases = [], existingCharacterId, quotes }) => ({ localKey, name, aliases,
      existingCharacterId: existingCharacterId === null ? null : idOf.get(existingCharacterId)!, identityEvidence: quotes.map(quote => ({ paragraphId: paragraphOf(quote), quote })), observations: [] })) },
    worldCharacters: item.worldNames.map(({ entityId, names: [name, ...aliases] }) => ({ entityId, name: name!, aliases })),
    worldIdentityOwners: [...owners].map(([entityId, characterId]) => ({ entityId, characterId: idOf.get(characterId)! })),
    ...(item.pointOfView ? { pointOfViewCharacterId: idOf.get(item.pointOfView)! } : {}) });
  const outcomes: Record<string, CastMatchingOutcome> = {};
  for (const { localKey } of result.rejected) outcomes[localKey] = "filter";
  for (const { candidate } of result.unresolved) outcomes[candidate.localKey] = "review";
  for (const accepted of result.accepted) {
    // Publication gives a represented world character's match to the Cast member that represents it.
    const target = accepted.existingCharacterId ? rosterIdOf.get(accepted.existingCharacterId)
      : accepted.resolvedOrigin.kind === "world" ? owners.get(accepted.resolvedOrigin.entityId) : undefined;
    outcomes[accepted.localKey] = target === undefined ? "create" : `attach:${target}`;
  }
  return outcomes;
}

/** One case is one turn. An attachment is wrong when the careful reader wants anything else. */
export function measureCastMatching(cases: readonly CastMatchingCase[], policy: CastIdentityPolicy): { turns: number; attached: number; wrongAttachments: number; reviewItems: number;
  reviewItemsPerTurn: number; filtered: number; created: number } {
  const all = cases.flatMap(item => Object.entries(castMatchingOutcomes(item, policy)).map(([localKey, outcome]) => ({ outcome, expected: item.expected[localKey] })));
  const attached = all.filter(({ outcome }) => outcome.startsWith("attach:")), count = (wanted: CastMatchingOutcome) => all.filter(({ outcome }) => outcome === wanted).length;
  const reviewItems = count("review");
  return { turns: cases.length, attached: attached.length, wrongAttachments: attached.filter(({ outcome, expected }) => outcome !== expected).length, reviewItems,
    reviewItemsPerTurn: cases.length ? reviewItems / cases.length : 0, filtered: count("filter"), created: count("create") };
}
