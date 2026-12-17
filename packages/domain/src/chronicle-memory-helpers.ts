import { createHash } from "node:crypto";
import { buildCanonicalFactProjection, canonicalFactDeduplicationKey } from "./canonical-facts.js";
import {
  buildScopedEntityCatalog,
  resolveEntityMetadata,
  type EntityCatalogInput,
  type EntityReference
} from "./entity-references.js";
import { estimateTokens, extractEntities, stableStringify, stripMechanicsLeakage, truncateAtBoundary } from "./text.js";

export type EmbeddingProviderFingerprintInput = Readonly<{
  providerType: string;
  baseUrl: string;
  model: string;
  configuration?: unknown;
  protocolVersion?: string;
}>;

export const CHRONICLE_EMBEDDING_PROTOCOL_VERSION = "chronicle-embedding-v1";

export type EmbeddingPrefixes = Readonly<{
  documentPrefix: string;
  queryPrefix: string;
  automatic: boolean;
}>;

export type ChronicleCanonicalFactInput = Readonly<{
  campaignId: string;
  turnId: string;
  canonicalFacts?: readonly string[];
  canonicalFactUpdates?: readonly Readonly<{
    content: string;
    supersedesFactIds?: readonly string[];
  }>[];
  entityCatalog: readonly EntityReference[];
}>;

export type ChronicleCanonicalFact = Readonly<{
  id: string;
  factIndex: number;
  content: string;
  normalizedContent: string;
  deduplicationKey: string;
  supersedesFactIds: readonly string[];
  entities: readonly string[];
  entityIds: readonly string[];
}>;

export function chronicleContentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function modelAwareEmbeddingPrefixes(
  model: string,
  documentPrefix: string | null,
  queryPrefix: string | null
): EmbeddingPrefixes {
  const nomic = /(?:^|[\/_-])nomic(?:[\/_-]|$)/i.test(model);
  return {
    documentPrefix: documentPrefix ?? (nomic ? "search_document: " : ""),
    queryPrefix: queryPrefix ?? (nomic ? "search_query: " : ""),
    automatic: documentPrefix === null && queryPrefix === null
  };
}

export function providerModelFingerprint(
  provider: EmbeddingProviderFingerprintInput,
  prefixes: EmbeddingPrefixes
): string {
  return chronicleContentHash(stableStringify({
    providerType: provider.providerType,
    baseUrl: provider.baseUrl.replace(/\/+$/, ""),
    model: provider.model,
    configuration: provider.configuration ?? {},
    protocolVersion: provider.protocolVersion ?? CHRONICLE_EMBEDDING_PROTOCOL_VERSION,
    documentPrefix: prefixes.documentPrefix,
    queryPrefix: prefixes.queryPrefix
  }));
}

export function embeddingEligibility(config: Readonly<{
  enabled: boolean;
  providerProfileId: string | null;
  model: string | null;
}>): Readonly<{ eligible: true }> | Readonly<{
  eligible: false;
  reason: "disabled" | "provider_not_configured" | "model_not_configured";
}> {
  if (!config.enabled) return { eligible: false, reason: "disabled" };
  if (!config.providerProfileId) return { eligible: false, reason: "provider_not_configured" };
  if (!config.model) return { eligible: false, reason: "model_not_configured" };
  return { eligible: true };
}

function stripBracketedMechanics(value: string): Readonly<{
  text: string;
  removedSegments: number;
}> {
  let removedSegments = 0;
  const text = value.replace(
    /\[\[?(?:roll|dice|check|score|target|modifier|difficulty)\b[^\]\r\n]{0,500}\]\]?/gi,
    () => {
      removedSegments += 1;
      return "";
    }
  ).replace(/[ \t]+(?=[.!?,;:]|$)/g, " ").trim();
  return { text, removedSegments };
}

export function sanitizeChronicleFictionString(value: unknown, maximumCharacters = 4000): string {
  if (typeof value !== "string") return "";
  const bracketed = stripBracketedMechanics(value);
  return truncateAtBoundary(stripMechanicsLeakage(bracketed.text).text, maximumCharacters);
}

export function sanitizeChronicleFictionValue(value: unknown, depth = 0): unknown {
  if (depth > 5) return undefined;
  if (typeof value === "string") return sanitizeChronicleFictionString(value, 2000);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 200).map((entry) => sanitizeChronicleFictionValue(entry, depth + 1));
  if (!value || typeof value !== "object") return undefined;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => {
    const normalizedKey = key.replaceAll(/[^a-z]/gi, "").toLocaleLowerCase();
    if (["stat", "stats", "statistic", "statistics"].includes(normalizedKey)
      || ["roll", "dice", "check", "score", "target", "modifier", "difficulty", "reasoning", "diagnostic", "private", "scratchpad"]
        .some((prefix) => normalizedKey.startsWith(prefix))) return [];
    const sanitized = sanitizeChronicleFictionValue(entry, depth + 1);
    return sanitized === undefined || sanitized === "" ? [] : [[key, sanitized]];
  }));
}

export function sanitizeChronicleMemoryLines(values: readonly string[] | undefined, limit = 100): string[] {
  return [...new Set((values ?? []).flatMap((value) => {
    const sanitized = sanitizeChronicleFictionString(value, 4000);
    return sanitized ? [sanitized] : [];
  }))].slice(0, limit);
}

export function buildChronicleEntityCatalog(input: EntityCatalogInput): EntityReference[] {
  return buildScopedEntityCatalog(input);
}

export function openThreadFictionDocument(threads: readonly string[], ordinal: number): string {
  return [`Open story threads after turn ${ordinal}`, ...threads.map((thread) => `- ${thread}`)].join("\n");
}

export function acceptedTurnFictionDocument(
  turn: Readonly<{ inputMode: "action" | "scene"; intent: string; acceptedNarration: string }>, ordinal: number
): string {
  return [
    `Turn ${ordinal}`,
    turn.intent ? `${turn.inputMode === "scene" ? "Story Direction (intent)" : "Player action"}: ${turn.intent}` : "",
    turn.acceptedNarration ? `Narration: ${turn.acceptedNarration}` : ""
  ].filter(Boolean).join("\n");
}

/** Reuse the indexer's field boundaries. A direction can itself contain a narration label. */
export function acceptedTurnFictionSource(turn: Readonly<{ action: unknown; narration: unknown; inputMode?: unknown }>) {
  const bracketedAction = stripBracketedMechanics(typeof turn.action === "string" ? turn.action.trim() : "");
  const bracketedNarration = stripBracketedMechanics(typeof turn.narration === "string" ? turn.narration.trim() : "");
  const action = stripMechanicsLeakage(bracketedAction.text);
  const narration = stripMechanicsLeakage(bracketedNarration.text);
  return {
    acceptedTurn: { inputMode: turn.inputMode === "scene" ? "scene" as const : "action" as const, intent: action.text, acceptedNarration: narration.text },
    sanitized: action.changed || narration.changed
      || bracketedAction.removedSegments > 0 || bracketedNarration.removedSegments > 0,
    removedMechanicsSegments: action.removedSegments + narration.removedSegments
      + bracketedAction.removedSegments + bracketedNarration.removedSegments
  };
}

export function buildAcceptedTurnFictionMemory(
  turn: Readonly<{ accepted: boolean; action: unknown; narration: unknown }> & Record<string, unknown>,
  ordinal: number
): Readonly<{
  content: string;
  tokenEstimate: number;
  entities: readonly string[];
  sanitized: boolean;
  removedMechanicsSegments: number;
}> | null {
  if (!turn.accepted) return null;
  const { acceptedTurn, sanitized, removedMechanicsSegments } = acceptedTurnFictionSource(turn);
  const content = acceptedTurnFictionDocument(acceptedTurn, ordinal);
  return {
    content,
    tokenEstimate: estimateTokens(content),
    entities: extractEntities(`${acceptedTurn.intent}\n${acceptedTurn.acceptedNarration}`),
    sanitized,
    removedMechanicsSegments
  };
}

export function combineCanonicalChronicleFacts(input: Pick<ChronicleCanonicalFactInput, "canonicalFacts" | "canonicalFactUpdates">): { content: string; supersedesFactIds: string[] }[] {
  const structured = (input.canonicalFactUpdates ?? []).flatMap((update) => {
    const content = sanitizeChronicleFictionString(update.content, 4000);
    return content ? [{ content, supersedesFactIds: [...new Set(update.supersedesFactIds ?? [])].slice(0, 100) }] : [];
  });
  const source = [
    ...structured,
    ...sanitizeChronicleMemoryLines(input.canonicalFacts).map((content) => ({ content, supersedesFactIds: [] as string[] }))
  ];
  const updates = new Map<string, { content: string; supersedesFactIds: string[] }>();
  for (const update of source) {
    const key = canonicalFactDeduplicationKey(update.content);
    const existing = updates.get(key);
    if (!existing) {
      updates.set(key, update);
      continue;
    }
    existing.supersedesFactIds = [...new Set([...existing.supersedesFactIds, ...update.supersedesFactIds])];
  }
  return [...updates.values()];
}

export function buildCanonicalChronicleFacts(input: ChronicleCanonicalFactInput): ChronicleCanonicalFact[] {
  const ordered = combineCanonicalChronicleFacts(input);
  return buildCanonicalFactProjection(ordered.map((update, factIndex) => ({
    campaignId: input.campaignId,
    sourceTurnId: input.turnId,
    factIndex,
    content: update.content
  }))).map((projection, index) => {
    const metadata = resolveEntityMetadata(projection.content, input.entityCatalog);
    return {
      ...projection,
      supersedesFactIds: ordered[index]?.supersedesFactIds ?? [],
      entities: metadata.entities,
      entityIds: metadata.entityIds
    };
  });
}
