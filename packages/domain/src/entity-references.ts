import { extractEntities } from "./text.js";
import { castCharacterSchema, normalizeCastAlias, type CastCharacter } from "../../contracts/src/campaign-cast.js";

export type EntityReferenceSource = "world" | "character" | "campaign";

export type EntityReference = {
  id: string;
  displayName: string;
  aliases: string[];
  kind: string;
  source: EntityReferenceSource;
  /** Older world metadata remains useful after its campaign occurrence is admitted. */
  equivalentIds?: string[];
};

export type EntityReferenceMatch = {
  entity: EntityReference;
  matchedAlias: string;
};

export type EntityCatalogInput = {
  worldContent?: unknown;
  characterSnapshot?: unknown;
  characterProfile?: unknown;
  worldVersionId?: string;
  campaignCharacters?: readonly CastCharacter[];
  /** Lists the Starting Character as a campaign character. Used when somebody else holds the point of view. */
  includeStartingCharacter?: boolean;
  /** The character snapshot is that Starting Character. Both, and a world entry linked to them, become one entry that keeps every id. */
  snapshotIsStartingCharacter?: boolean;
};

type UnknownRecord = Record<string, unknown>;

const asRecord = (value: unknown): UnknownRecord | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : undefined;

const firstText = (record: UnknownRecord, keys: string[]): string => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
};

const textValues = (value: unknown): string[] => {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => typeof entry === "string" && entry.trim() ? [entry.trim()] : []);
};

/** Normalization used only for comparison; display spelling remains untouched. */
export function normalizeEntityTerm(value: string): string {
  return normalizeCastAlias(String(value ?? ""));
}

function compareDeterministically(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

// Fallback IDs were persisted using the host locale before query matching was
// made locale-independent. Keep that identity contract separate from matching
// so existing Turkish/Azeri-locale rows remain addressable after an upgrade.
function legacyFallbackIdTerm(value: string): string {
  return String(value ?? "")
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

function fallbackId(source: EntityReferenceSource, kind: string, displayName: string): string {
  const slug = legacyFallbackIdTerm(displayName)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "") || "unnamed";
  return `${source}:${legacyFallbackIdTerm(kind).replace(/\s+/gu, "-") || "entity"}:${slug}`;
}

function uniqueAliases(values: unknown[]): string[] {
  const seen = new Set<string>();
  return values.flatMap(textValues).filter((candidate) => {
    const normalized = normalizeEntityTerm(candidate);
    if (!normalized || seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

function toReference(
  value: unknown,
  source: EntityReferenceSource,
  defaultKind: string,
  additionalAliases: unknown[] = []
): EntityReference | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const displayName = firstText(record, ["name", "title", "label"]);
  if (!displayName) return undefined;
  const kind = firstText(record, ["kind", "type", "category"]) || defaultKind;
  const declaredId = firstText(record, ["id", "key"]);
  const id = declaredId ? `${source}:${declaredId}` : fallbackId(source, kind, displayName);
  const aliases = uniqueAliases([displayName, record.aliases, record.alias, ...additionalAliases]);
  return { id, displayName, aliases, kind, source };
}

function worldEntityValues(worldContent: unknown): unknown[] {
  const entities = asRecord(worldContent)?.entities;
  if (Array.isArray(entities)) return entities;
  const entityMap = asRecord(entities);
  if (!entityMap) return [];
  return Object.entries(entityMap).map(([key, value]) => {
    const record = asRecord(value);
    return record ? { key, ...record } : value;
  });
}

function profileAliases(characterProfile: unknown): string[] {
  const profile = asRecord(asRecord(characterProfile)?.profile);
  const identity = asRecord(profile?.identity);
  return textValues(identity?.aliases);
}

/**
 * Builds references only from the supplied pinned world version and campaign
 * character data. It deliberately performs no global lookup.
 */
export function buildScopedEntityCatalog(input: EntityCatalogInput): EntityReference[];
export function buildScopedEntityCatalog(worldContent: unknown, characterSnapshot?: unknown): EntityReference[];
export function buildScopedEntityCatalog(
  inputOrWorldContent: EntityCatalogInput | unknown,
  suppliedCharacterSnapshot?: unknown
): EntityReference[] {
  const possibleInput = asRecord(inputOrWorldContent);
  const isInput = suppliedCharacterSnapshot === undefined
    && Boolean(possibleInput)
    && (
      Object.hasOwn(possibleInput!, "worldContent")
      || Object.hasOwn(possibleInput!, "characterSnapshot")
      || Object.hasOwn(possibleInput!, "characterProfile")
      || Object.hasOwn(possibleInput!, "campaignCharacters")
    );
  const worldContent = isInput ? possibleInput?.worldContent : inputOrWorldContent;
  const characterSnapshot = isInput ? possibleInput?.characterSnapshot : suppliedCharacterSnapshot;
  const characterProfile = isInput ? possibleInput?.characterProfile : undefined;

  const world = asRecord(worldContent);
  const roster = Array.isArray(world?.playableCharacters) ? world.playableCharacters : [];
  const candidates = worldEntityValues(worldContent)
    .map((value) => {
      const entity = asRecord(value);
      const reference = toReference(value, "world", "entity");
      const linked = typeof entity?.linkedCharacterId === "string"
        ? roster.find((entry) => asRecord(entry)?.id === entity.linkedCharacterId) : undefined;
      const linkedRecord = asRecord(linked);
      if (!reference || !linkedRecord) return reference;
      const name = firstText(linkedRecord, ["name"]);
      if (!name) return reference;
      return { ...reference, displayName: name,
        aliases: uniqueAliases([name, profileAliases(linkedRecord)]),
        equivalentIds: [`world:${linkedRecord.id}`] };
    })
    .filter((value): value is EntityReference => Boolean(value));
  const characterSource = characterSnapshot ?? characterProfile;
  const character = toReference(
    characterSource,
    "character",
    "character",
    profileAliases(characterProfile)
  );
  if (character) candidates.push(character);

  const campaignCharacters = isInput && Array.isArray(possibleInput?.campaignCharacters)
    ? possibleInput.campaignCharacters.flatMap((value) => {
      const parsed = castCharacterSchema.safeParse(value);
      return parsed.success && (parsed.data.origin.kind !== "protagonist" || possibleInput.includeStartingCharacter === true) ? [parsed.data] : [];
    }) : [];
  const worldOrigin = (person: CastCharacter) => person.origin.kind === "world" ? person.origin : person.originProfile;
  // A hidden cast occurrence also holds its pinned world identity so it cannot reappear as a second catalog entry.
  for (const person of campaignCharacters) {
    const origin = worldOrigin(person);
    if ((!person.removed && !person.mergedIntoCharacterId) || !origin || origin.worldVersionId !== possibleInput?.worldVersionId) continue;
    const id = "world:" + origin.entityId;
    const index = candidates.findIndex(entry => entry.source === "world" && (entry.id === id || entry.equivalentIds?.includes(id)));
    if (index >= 0) candidates.splice(index, 1);
  }
  const visibleCharacters = campaignCharacters.filter(person => !person.removed && !person.mergedIntoCharacterId);
  const consumed = new Set<string>();
  for (const person of visibleCharacters) {
    if (consumed.has(person.id)) continue;
    const reference = toReference(person, "campaign", "character")!;
    if (person.origin.kind === "protagonist" && possibleInput?.snapshotIsStartingCharacter === true) {
      // Two entries with one name are ambiguous, and matching drops both.
      const rosterId = person.origin.selectedCharacterId === null ? null : `world:${person.origin.selectedCharacterId}`;
      const same = candidates.filter((entry) => entry.source === "character"
        || (rosterId !== null && entry.source === "world" && (entry.id === rosterId || entry.equivalentIds?.includes(rosterId))));
      reference.equivalentIds = [...new Set(same.flatMap((entry) => [entry.id, ...entry.equivalentIds ?? []]))];
      reference.aliases = uniqueAliases([...reference.aliases, ...same.flatMap((entry) => entry.aliases)]);
      same.forEach((entry) => candidates.splice(candidates.indexOf(entry), 1));
      candidates.push(reference);
      continue;
    }
    const origin = worldOrigin(person);
    if (origin && origin.worldVersionId === possibleInput?.worldVersionId) {
      const worldIndex = candidates.findIndex((entry) => entry.source === "world" && (entry.id === `world:${origin.entityId}` || entry.equivalentIds?.includes(`world:${origin.entityId}`)));
      const world = candidates[worldIndex];
      const ids = world ? [world.id, ...world.equivalentIds ?? []] : [`world:${origin.entityId}`];
      const occurrences = visibleCharacters.filter((entry) => {
        const value = worldOrigin(entry);
        return value?.worldVersionId === origin.worldVersionId && ids.includes(`world:${value.entityId}`);
      });
      const origins = occurrences.map((entry) => worldOrigin(entry)?.entityId ?? "");
      if (world && new Set(origins).size === origins.length) {
        reference.equivalentIds = [...ids, ...occurrences.filter((entry) => entry.id !== person.id).map((entry) => `campaign:${entry.id}`)];
        reference.aliases = uniqueAliases([...reference.aliases, ...world.aliases,
          ...occurrences.filter((entry) => entry.id !== person.id).flatMap((entry) => [entry.name, ...entry.aliases])]);
        occurrences.forEach((entry) => consumed.add(entry.id));
        candidates.splice(worldIndex, 1);
      }
    }
    candidates.push(reference);
  }

  const byScopedId = new Map<string, EntityReference>();
  for (const candidate of candidates) {
    if (!byScopedId.has(candidate.id)) byScopedId.set(candidate.id, candidate);
  }
  return [...byScopedId.values()];
}

type AliasCandidate = {
  alias: string;
  normalized: string;
  entity: EntityReference;
};

const unambiguousAliasesCache = new WeakMap<readonly EntityReference[], AliasCandidate[]>();

function unambiguousAliases(catalog: readonly EntityReference[]): AliasCandidate[] {
  let cached = unambiguousAliasesCache.get(catalog);
  if (cached) return cached;
  const aliases = new Map<string, AliasCandidate[]>();
  for (const entity of catalog) {
    for (const alias of entity.aliases) {
      const normalized = normalizeEntityTerm(alias);
      if (!normalized) continue;
      const entries = aliases.get(normalized) ?? [];
      if (!entries.some((entry) => entry.entity.id === entity.id)) {
        entries.push({ alias, normalized, entity });
      }
      aliases.set(normalized, entries);
    }
  }
  const result = [...aliases.values()]
    .filter((entries) => entries.length === 1)
    .map(([entry]) => entry!)
    .sort((left, right) => (
      right.normalized.length - left.normalized.length
      || compareDeterministically(left.normalized, right.normalized)
    ));
  unambiguousAliasesCache.set(catalog, result);
  return result;
}

const phrasePatternCache = new Map<string, RegExp>();

function phrasePattern(normalizedAlias: string): RegExp {
  let pattern = phrasePatternCache.get(normalizedAlias);
  if (pattern) {
    pattern.lastIndex = 0;
    return pattern;
  }
  const escaped = normalizedAlias
    .split(" ")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "gu");
  phrasePatternCache.set(normalizedAlias, pattern);
  return pattern;
}

/** Finds unambiguous, whole-phrase references, preferring the longest overlap. */
export function matchEntityReferences(
  text: string,
  catalog: readonly EntityReference[]
): EntityReferenceMatch[] {
  const normalizedText = normalizeEntityTerm(text);
  if (!normalizedText) return [];
  const occupied: Array<[number, number]> = [];
  const matchedEntities = new Set<string>();
  const matches: EntityReferenceMatch[] = [];
  for (const candidate of unambiguousAliases(catalog)) {
    for (const match of normalizedText.matchAll(phrasePattern(candidate.normalized))) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (occupied.some(([left, right]) => start < right && end > left)) continue;
      if (!matchedEntities.has(candidate.entity.id)) {
        matches.push({ entity: candidate.entity, matchedAlias: candidate.alias });
        matchedEntities.add(candidate.entity.id);
      }
      occupied.push([start, end]);
    }
  }
  return matches;
}

export function findEntityReferences(
  text: string,
  catalog: readonly EntityReference[]
): EntityReference[] {
  return matchEntityReferences(text, catalog).map((match) => match.entity);
}

/** Adds canonical names and aliases for entities already mentioned in the query. */
export function entityQueryTerms(
  query: string,
  catalog: readonly EntityReference[]
): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const { entity } of matchEntityReferences(query, catalog)) {
    for (const value of [entity.displayName, ...entity.aliases]) {
      const normalized = normalizeEntityTerm(value);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      terms.push(value);
    }
  }
  return terms;
}

export function expandEntityQuery(
  query: string,
  catalog: readonly EntityReference[]
): string {
  const value = String(query ?? "").trim();
  const original = normalizeEntityTerm(value);
  const additions = entityQueryTerms(value, catalog)
    .filter((term) => normalizeEntityTerm(term) !== original);
  return [value, ...additions].filter(Boolean).join(" ");
}

/** Heuristic discoveries remain separate from stable, scoped identities. */
export function extractCapitalizationFallback(
  text: string,
  catalog: readonly EntityReference[] = [],
  limit = 32
): string[] {
  const known = new Set(catalog.flatMap((entity) => entity.aliases.map(normalizeEntityTerm)));
  return extractEntities(text, limit)
    .filter((value) => !known.has(normalizeEntityTerm(value)));
}

export function resolveEntityMetadata(
  text: string,
  catalog: readonly EntityReference[]
): { entityIds: string[]; entities: string[] } {
  const references = findEntityReferences(text, catalog);
  const displayNames = references.map((entity) => entity.displayName);
  return {
    entityIds: [...new Set(references.flatMap((entity) => [entity.id, ...entity.equivalentIds ?? []]))],
    entities: [...new Set([
      ...displayNames,
      ...extractCapitalizationFallback(text, catalog)
    ])].slice(0, 32)
  };
}
