import { expect, type Locator, type Page, type Route } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { tsImport } from "tsx/esm/api";
import type { ZodType } from "zod";
import {
  applyCastPointOfViewAndAliasCommand, campaignSummarySchema, campaignUpdateSchema, castCandidateListSchema, castCandidateResolutionSchema, castEffectiveAliases, castMatchPageSchema,
  castWriteResultSchema, charactersWorkspaceStatusSchema, editStartingProfileResultSchema, editStartingProfileSchema, detachCastAttachmentResultSchema, detachCastAttachmentSchema, forgetCastAliasSchema, nonCharacterRuleListSchema, nonCharacterRuleRequestSchema,
  createSceneCharacterSchema, sceneSuggestionsRequestSchema, sceneSuggestionsResponseSchema, fleshOutPreviewRequestSchema, fleshOutPreviewResponseSchema, normalizeCastAlias, normalizeNonCharacterPhrase, resolveFleshOutSchema, type FleshOutReviewItem, pointOfViewSelectionSchema, resolveCastCandidateSchema, resolveCharacterMatching, reviewDecisionRequestSchema, reviewDecisionResultSchema, type CharacterMatchingSetting
} from "../../../packages/contracts/src/index.js";
import { createPhotoServer, type PhotoServer } from "./photo-server.js";
import type { SuggestibleIdentity } from "../../../packages/domain/src/campaign-cast-name-matching.js";

/** The server's own matching rules. Playwright's loader cannot follow the domain package's imports, so tsx loads it. */
const matchingRules = tsImport("../../../packages/domain/src/campaign-cast-name-matching.ts", import.meta.url) as Promise<typeof import("../../../packages/domain/src/campaign-cast-name-matching.js")>;

/**
 * A stateful API for one campaign with a Characters origin of each kind: the Starting Character (Iven), a
 * Starting Cast Character (Sera), a Discovered Character (Mara) and an Added Character (Tobin). Writes are
 * recorded and applied, so Undo and reload read back what was saved. Shared by the Story page (apps/web) and
 * web-next's story view journeys.
 */
export const campaignId = "11111111-1111-4111-8111-111111111111";
const worldId = "33333333-3333-4333-8333-333333333333";
const versionId = "44444444-4444-4444-8444-444444444444";
const turnId = "55555555-5555-4555-8555-555555555555";
export const ids = {
  starting: "66666666-6666-4666-8666-666666666666",
  startingCast: "77777777-7777-4777-8777-777777777777",
  discovered: "88888888-8888-4888-8888-888888888888",
  added: "99999999-9999-4999-8999-999999999999"
} as const;
export type Origin = keyof typeof ids;
export const names: Record<Origin, string> = { starting: "Iven", startingCast: "Sera", discovered: "Mara", added: "Tobin" };
/** Lifecycle on: the overflow menu holds Merge, Remove, Add to world draft and Ignore for every non-starting origin. */
export const NON_STARTING_ACTIONS = ["Merge", "Remove", "Add to world draft", "Ignore"];
/** Role sits in Identity for every non-starting origin; these are its value before and after an Identity edit. */
export const ROLE_EDITS: Record<Exclude<Origin, "starting">, { before: string; after: string }> = {
  startingCast: { before: "Guide", after: "Lighthouse keeper" },
  discovered: { before: "Gatekeeper", after: "Harbor guide" },
  added: { before: "Smith", after: "Armorer" }
};

export type Write = { method: string; path: string; body: any };

/** Two more characters of the review seed, with a shared last name. */
export const vanes = { aldous: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", elena: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2" } as const;
/** `characterMatching` null is a campaign from before automatic matching, which shows the upgrade notice. */
export type CharactersApiOptions = { review?: boolean; characterMatching?: CharacterMatchingSetting | null; fleshOut?: boolean; imageProvider?: boolean };
type Candidate = { id: string; state: "pending" | "resolved" | "dismissed"; decisionId: string; paragraph: number; quote: string; name: string; role?: string; undoneEvent?: string };
/** `confirmed` is what `learn_alias` stored when the user made the match; an automatic match has none. */
type Match = { eventId: string; characterId: string; paragraph: number; quote: string; confirmed?: string; detached: boolean };

/**
 * `flexible_scene` makes a Storyteller campaign, which shows *Available as point of view*; the default is a Game campaign.
 * `review` adds five passages in Needs attention, an automatic match (Aldous Vane) and a confirmed one that taught an alias (Mara).
 * `fleshOut` makes Tobin only a name, lets Flesh out answer for him, and gives Mara a finished automatic run that waits for an answer.
 * The suggestions come from the server's own rules: Mara (twice), Captain Holt and the crowd have one, and Vane is ambiguous.
 */
export async function routeCharactersApi(page: Page, turnControlStyle: "flexible_action" | "flexible_scene" = "flexible_action", { review = false, characterMatching = "confident_v3", fleshOut = false, imageProvider = false }: CharactersApiOptions = {}) {
  const { isBlockedByNonCharacterRule, isTeachableForm, matchedForm, suggestCastIdentity } = await matchingRules;
  const boundary = { turnNumber: 1, timelineRevision: 0 }, sourceHash = "a".repeat(64);
  let castRevision = 0, reviewRevision = 0;
  /** Set by `setGenerationPending`: sync status then reports a generation in progress, which locks open sections. */
  let pendingGeneration: unknown = null;
  const writes: Write[] = [], photos: Record<string, PhotoServer> = {};
  const starting = { name: "Iven", revision: 0, profile: { identity: { aliases: [], pronouns: "" }, story: { role: "Courier", personality: "Quiet", goals: "" }, appearance: {}, unclassifiedNotes: "" } as any };
  const observation = (characterId: string, field: string, value: string) => ({ id: crypto.randomUUID(), characterId, field, value, mode: "fact", speakerCharacterId: null, supersedesObservationId: null,
    evidence: { kind: "turn", turnId, turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", quote: "Mara waits at the gate." } });
  /** Observed (story) values and the user's overrides on top, per cast character. */
  const observed: Record<string, Record<string, string>> = { [ids.starting]: {}, [ids.startingCast]: {}, [ids.discovered]: { "story.role": "Gatekeeper" }, [ids.added]: {} };
  const overrides: Record<string, Record<string, string>> = { [ids.starting]: { "story.goals": "Deliver the letter" }, [ids.startingCast]: {}, [ids.discovered]: {}, [ids.added]: { "story.role": "Smith" } };
  const seed = { story: { role: "Guide", goals: "Find home" } };
  const characters: Record<string, any> = {
    [ids.starting]: { id: ids.starting, name: "Iven", aliases: [], origin: { kind: "protagonist", selectedCharacterId: null }, pinned: false, ignored: false, revision: 0, firstObservedTurn: 0, lastObservedTurn: 1 },
    [ids.startingCast]: { id: ids.startingCast, name: "Sera", aliases: [], origin: { kind: "world", worldVersionId: versionId, entityId: "world-sera" }, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1,
      originProfile: { seedEventId: turnId, worldVersionId: versionId, entityId: "world-sera", rosterName: "Sera", rosterAliases: [], legacyCharacterText: "", profile: seed, evidence: { kind: "world", worldVersionId: versionId, sourcePath: "/playableCharacters/1" } },
      campaignProfile: structuredClone(seed), fieldSources: { "story.role": "authored", "story.goals": "authored" } },
    [ids.discovered]: { id: ids.discovered, name: "Mara", aliases: [], origin: { kind: "discovered" }, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 },
    [ids.added]: { id: ids.added, name: "Tobin", aliases: [], origin: { kind: "manual" }, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 }
  };
  const paragraphs = ["Mara waits at the gate."];
  const passage = (quote: string) => ({ paragraph: paragraphs.push(quote), quote });
  const candidates: Candidate[] = [], matches: Match[] = [];
  const discover = (id: string, name: string) => {
    characters[id] = { id, name, aliases: [], origin: { kind: "discovered" }, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 };
    observed[id] = {}; overrides[id] = {};
  };
  if (review) {
    discover(vanes.aldous, "Aldous Vane"); discover(vanes.elena, "Elena Vane");
    characters[ids.discovered].learnedAliases = [{ alias: "the gatekeeper", learnedFromTurn: 1 }];
    for (const [index, item] of [{ name: "Mara", ...passage("Mara lifts her lantern.") }, { name: "Mara", ...passage("Somewhere below, Mara laughs.") },
      { name: "Captain Holt", role: "Harbor captain", ...passage("Captain Holt, the harbor captain, ties up the launch.") }, { name: "the crowd", ...passage("Behind the cart, the crowd parts.") },
      { name: "Vane", ...passage("A letter for Vane lies on the table.") }].entries())
      candidates.push({ id: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb${index}`, state: "pending", decisionId: crypto.randomUUID(), ...item });
    matches.push({ eventId: crypto.randomUUID(), characterId: ids.discovered, confirmed: "the gatekeeper", detached: false, ...passage("At dusk the gatekeeper opens the small door.") },
      { eventId: crypto.randomUUID(), characterId: vanes.aldous, detached: false, ...passage("On the pier, Aldous leans on the rail.") });
  }
  const quoted = (characterId: string, quote: string) => [{ evidenceId: crypto.randomUUID(), characterId, turnId, turnNumber: 1, narrationRevision: 0, sourceHash, paragraphId: "p1", start: 0, end: quote.length, quote }];
  /** The automatic runs that wait for an answer. */
  let runs: FleshOutReviewItem[] = [];
  if (fleshOut) {
    overrides[ids.added] = {}; characters[ids.added].pointOfViewEligible = true;
    runs = [{ jobId: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1", characterId: ids.discovered, name: "Mara", proposals: [
      { path: "story.motivations", value: "Keep the gate shut until dawn", tag: "story", evidence: quoted(ids.discovered, "Mara waits at the gate.") },
      { path: "story.personality", value: "Patient and dry", tag: "suggested", evidence: [] }] }];
  }
  const runOf = (id: string) => runs.find(item => item.characterId === id);
  const tobin: FleshOutReviewItem["proposals"] = [
    { path: "story.role", value: "Smith", tag: "story", evidence: quoted(ids.added, "Tobin, the smith, lowers his hammer.") },
    { path: "story.motivations", value: "Pay off the forge", tag: "suggested", evidence: [] },
    { path: "appearance.eyes", value: "Grey", tag: "suggested", evidence: [] }];
  const cast = (): SuggestibleIdentity[] => Object.values(characters).map(person => ({ characterId: person.id, names: [person.name, ...person.aliases],
    learnedAliases: (person.learnedAliases ?? []).map((entry: { alias: string }) => entry.alias), ignored: person.ignored, removed: false }));
  const world = [{ entityId: "world-sera", names: ["Sera"], characterId: ids.startingCast }];
  const knownNames = () => [...cast().flatMap(person => [...person.names, ...person.learnedAliases ?? []]), ...world.flatMap(entity => entity.names)];
  /** What is in review, as the server counts it: not answered, not dismissed and not blocked by a Non-character rule. */
  const pending = () => candidates.filter(item => item.state === "pending" && !isBlockedByNonCharacterRule(item.name, campaign.nonCharacterRules, knownNames()));
  const proposal = (item: Candidate) => ({ localKey: item.undoneEvent ? `detach:${item.undoneEvent}` : item.id, name: item.name, aliases: [], existingCharacterId: null,
    identityEvidence: [{ paragraphId: `p${item.paragraph}`, quote: item.quote }],
    observations: item.role ? [{ field: "story.role", value: item.role, mode: "fact", speakerCharacterId: null, paragraphId: `p${item.paragraph}`, quote: item.quote }] : [] });
  const matchedName = (match: Match) => {
    const person = characters[match.characterId];
    return match.confirmed && match.confirmed !== person.name ? match.confirmed : matchedForm(match.quote, [person.name, ...castEffectiveAliases(person)]);
  };
  /** The alias a confirmed match taught, while its character still has it. */
  const heldAlias = (match: Match): string | null => characters[match.characterId].learnedAliases
    ?.find((entry: { alias: string }) => match.confirmed && normalizeCastAlias(entry.alias) === normalizeCastAlias(match.confirmed))?.alias ?? null;
  const character = (id: string) => {
    const person = characters[id];
    // The Starting Character's cast entry is seeded with its profile's role, so its card shows "Courier", not "No role".
    const authored = person.campaignProfile ? { "story.role": person.campaignProfile.story.role ?? "", "story.goals": person.campaignProfile.story.goals ?? "" }
      : id === ids.starting ? { "story.role": starting.profile.story?.role ?? "" } : {};
    return { ...person, profile: Object.fromEntries(Object.entries({ ...authored, ...observed[id], ...overrides[id] }).filter(([, value]) => value)) };
  };
  const startingProfile = () => ({ name: starting.name, profile: starting.profile, revision: starting.revision, inheritedFromSnapshot: false, legacyCharacterText: "Iven" });
  const detail = (id: string) => ({ character: character(id), revision: castRevision, boundary, ...(id === ids.starting ? { startingProfile: startingProfile() } : {}),
    observations: Object.entries(observed[id] ?? {}).map(([field, value]) => observation(id, field, value)),
    overrides: Object.entries(overrides[id] ?? {}).map(([field, value]) => ({ field, value, evidence: { kind: "user", editId: crypto.randomUUID(), effectiveTurnNumber: 1 } })),
    autoMatches: matches.filter(match => match.characterId === id && !match.detached).map(match => ({ eventId: match.eventId, characterId: id, basis: "unique_name",
      sourceRanges: [{ turnId, narrationRevision: 0, sourceHash, paragraphId: `p${match.paragraph}`, start: 0, end: match.quote.length }], observationIds: [], turnNumber: 1, quote: match.quote, ...(match.confirmed ? { confirmed: true } : {}) })),
    identityEvents: [], unresolvedCandidateIds: [], editorDestination: null, ...(runOf(id) ? { fleshOut: runOf(id) } : {}), capabilities: { castEditing: true, castLifecycle: true } });
  const bump = (id: string) => { castRevision++; characters[id].revision++; return { character: character(id), revision: castRevision, boundary }; };
  const settings: { characterMatching: CharacterMatchingSetting | null; nonCharacterRules: string[] } = { characterMatching, nonCharacterRules: [] };
  const campaign = { ...settings, id: campaignId, title: "Characters fixture", status: "active", activeTurnNumber: 1, createdAt: "2026-09-16T12:00:00.000Z", updatedAt: "2026-09-16T12:00:00.000Z", worldId, worldTitle: "Fixture world",
    worldVersionId: versionId, worldVersionNumber: 1, latestWorldVersionNumber: 1, worldUpdateAvailable: false, selectedCharacterId: null, selectedCharacterName: "", characterSnapshot: null, characterProfile: null,
    characterProfileRevision: 0, storyLengthProfile: "standard", storyContextBudgetTokens: 32000, characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: false,
    turnControlStyle, textProviderProfileId: null, imageProviderProfileId: null, costInformation: [] };
  const turn = { id: turnId, turnNumber: 1, action: "Look around.", narration: paragraphs.join("\n\n"), inputMode: "action", inputModeSource: "explicit", choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null,
    acceptedAt: "2026-09-16T12:00:00.000Z", chronicleRetrieval: null, reportedCost: null };
  const send = (route: Route, value: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
  /** Sends a value that the contract accepts, so this fixture cannot drift from the server. */
  const reply = (route: Route, schema: ZodType, value: unknown) => { schema.parse(value); return send(route, value); };
  const refuse = (route: Route, code: string, status = 409) => send(route, { code, error: "CampaignCastError", message: code, correlationId: "fixture", details: { code } }, status);
  /** Why the server refuses a fenced write, or null. */
  const refusal = (body: any, person?: { revision: number }) => body.expectedCastRevision !== castRevision || JSON.stringify(body.expectedBoundary) !== JSON.stringify(boundary)
    || body.expectedReviewRevision !== undefined && body.expectedReviewRevision !== reviewRevision || person && body.expectedCharacterRevision !== person.revision ? "cast_revision_conflict"
    : pendingGeneration ? "cast_generation_active" : null;
  /** Needs attention, Matched automatically, Learned aliases and the Not characters list. Null for any other request. */
  function matchingRoute(route: Route, method: string, tail: string, body: any): Promise<void> | null {
    const [first, second, third, fourth] = tail.split("/") as [string, string?, string?, string?];
    if (method === "GET" && tail === "candidates") return reply(route, castCandidateListSchema, { revision: castRevision, boundary, nextCursor: null, counts: { identities: pending().length, details: 0 }, ...(runs.length ? { fleshOut: runs } : {}),
      candidates: pending().map(item => {
        const undone = item.undoneEvent ? { characterId: matches.find(match => match.eventId === item.undoneEvent)?.characterId } : undefined;
        return { id: item.id, reason: undone ? "detached_attachment" : "identity_needs_review", reviewRevision, proposal: proposal(item),
          reviewDetails: proposal(item).observations.map((observation, observationIndex) => ({ observationIndex, observation })),
          suggestion: suggestCastIdentity({ form: item.name, proposedCharacterId: null, cast: cast(), world, undone }), source: { turnId, turnNumber: 1, narrationRevision: 0, sourceHash } };
      }) });
    if (first === "candidates" && third === "resolve") {
      const input = resolveCastCandidateSchema.parse(body), refused = refusal(body), item = pending().find(entry => entry.id === second);
      if (refused || !item) return refuse(route, refused ?? "cast_revision_conflict");
      const id = input.action === "attach" ? input.characterId : crypto.randomUUID();
      if (input.action === "create") discover(id, item.name);
      else {
        const everyName = cast().map(person => ({ characterId: person.characterId, names: [...person.names, ...person.learnedAliases ?? []] }));
        const alias = isTeachableForm(item.name, id, everyName, world) ? item.name : characters[id].name;
        applyCastPointOfViewAndAliasCommand(characters[id], { kind: "learn_alias", characterId: id, alias, turnNumber: 1 });
        matches.push({ eventId: crypto.randomUUID(), characterId: id, paragraph: item.paragraph, quote: item.quote, confirmed: alias, detached: false });
      }
      if (item.role) observed[id]!["story.role"] = item.role;
      item.state = "resolved";
      return reply(route, castCandidateResolutionSchema, { ...bump(id), candidateId: item.id, observationIds: [] });
    }
    if (first === "candidates" && third === "review-decisions") {
      const input = reviewDecisionRequestSchema.parse(body), refused = refusal(body), item = candidates.find(entry => entry.id === second);
      if (refused || item?.state !== (input.action === "restore" ? "dismissed" : "pending")) return refuse(route, refused ?? "cast_revision_conflict");
      item.state = input.action === "restore" ? "pending" : "dismissed"; reviewRevision++;
      return reply(route, reviewDecisionResultSchema, { decisionId: item.decisionId, candidateId: item.id, reviewRevision, revision: castRevision, boundary, disposition: input.action });
    }
    if (tail === "matches") return reply(route, castMatchPageSchema, { revision: castRevision, boundary, nextCursor: null,
      matches: matches.filter(match => !match.detached && (!match.confirmed || heldAlias(match) !== null)).reverse().map(match => ({ eventId: match.eventId, characterId: match.characterId,
        characterName: characters[match.characterId].name, characterRevision: characters[match.characterId].revision, kind: match.confirmed ? "confirmed" : "automatic", turnNumber: 1, quote: match.quote,
        matchedName: matchedName(match), learnedAlias: heldAlias(match) })) });
    if (second === "attachments" && fourth === "detach") {
      detachCastAttachmentSchema.parse(body);
      const refused = refusal(body, characters[first]), match = matches.find(entry => entry.eventId === third && entry.characterId === first && !entry.detached);
      if (refused || !match) return refuse(route, refused ?? "cast_invalid_request", refused ? 409 : 422);
      const name = matchedName(match), alias = heldAlias(match);
      match.detached = true;
      if (alias) applyCastPointOfViewAndAliasCommand(characters[first], { kind: "forget_alias", characterId: first, alias });
      candidates.push({ id: crypto.randomUUID(), state: "pending", decisionId: crypto.randomUUID(), paragraph: match.paragraph, quote: match.quote, name, undoneEvent: match.eventId });
      return reply(route, detachCastAttachmentResultSchema, { ...bump(first), detachedEventId: match.eventId });
    }
    if (second === "forget-alias") {
      const { alias } = forgetCastAliasSchema.parse(body), refused = refusal(body, characters[first]);
      if (refused) return refuse(route, refused);
      if (!applyCastPointOfViewAndAliasCommand(characters[first], { kind: "forget_alias", characterId: first, alias })) return refuse(route, "cast_invalid_request", 422);
      return reply(route, castWriteResultSchema, bump(first));
    }
    if (first !== "non-character-rules") return null;
    if (method === "POST") {
      // The server neither fences a rule nor refuses it during a generation.
      const { phrase } = nonCharacterRuleRequestSchema.parse(body), key = normalizeNonCharacterPhrase(phrase), others = campaign.nonCharacterRules.filter(rule => normalizeNonCharacterPhrase(rule) !== key);
      if (second === "remove") campaign.nonCharacterRules = others;
      else if (!isBlockedByNonCharacterRule(phrase, [phrase], knownNames())) return refuse(route, "cast_non_character_known_name", 422);
      else if (others.length === campaign.nonCharacterRules.length) campaign.nonCharacterRules = [...others, phrase];
    }
    return reply(route, nonCharacterRuleListSchema, { rules: campaign.nonCharacterRules });
  }
  const profileView = () => ({ campaignId, name: starting.name, profile: starting.profile, revision: starting.revision, characterId: null, storedProfile: null, inheritedFromSnapshot: false,
    legacyCharacterText: "Iven", rpgStats: [], defaultTriggers: [] });
  await page.route("**/api/v1/**", async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname, method = request.method();
    if (method !== "GET") writes.push({ method, path, body: request.headers()["content-type"]?.startsWith("multipart/") ? null : request.postDataJSON() });
    if (path.includes("/cast")) {
      const tail = path.split("/cast/")[1];
      const photo = /^([^/]+)\/(photos|photo(?:\/.*)?)$/u.exec(tail ?? "");
      if (photo && characters[photo[1]!]) {
        const person = characters[photo[1]!], server = photos[person.id] ??= createPhotoServer({ provider: imageProvider });
        const answer = server.answer(method, photo[2]!, request);
        if (answer.changed) { if (server.current) person.photo = { assetId: server.current.assetId, source: server.current.source }; else delete person.photo; }
        return send(route, method === "GET" || answer.job ? answer.json : { photo: server.current ? { characterId: person.id, assetId: server.current.assetId, source: server.current.source, setAt: server.current.setAt } : null }, answer.status);
      }
      const matching = tail ? matchingRoute(route, method, tail, method === "GET" ? null : request.postDataJSON()) : null;
      if (matching) return matching;
      if (tail === "workspace-status") return reply(route, charactersWorkspaceStatusSchema, { revision: castRevision, boundary, capabilities: { editing: true, discovery: true, autoMatch: true, backfill: false, context: true }, contextDisabledReason: null,
        counts: { identities: pending().length, details: 0, conflicts: 0, fleshOut: runs.length }, newCharacters: { autoFleshOut: campaign.autoFleshOutNewCharacters, autoPhoto: campaign.autoPhotoNewCharacters }, automaticCalls: { fleshOut: fleshOut ? 1 : 0, photo: 0 }, characterMatching: resolveCharacterMatching(true, campaign.characterMatching), tracking: { enabled: true, state: "complete", activeTurnNumber: 1, coverageStartTurn: 1, trackedThroughTurn: 1, unresolvedCount: pending().length, firstGap: null } });
      if (tail === "point-of-view") {
        const eligible = Object.keys(characters).map(character).filter(person => person.origin.kind === "protagonist" || person.pointOfViewEligible);
        return reply(route, pointOfViewSelectionSchema, { playMode: turnControlStyle === "flexible_scene" ? "story_only" : "game", available: turnControlStyle === "flexible_scene", unavailableReason: null,
          startingCharacterId: ids.starting, selectedCharacterId: ids.starting, fallback: null,
          candidates: eligible.map(person => ({ characterId: person.id, name: person.name, startingCharacter: person.origin.kind === "protagonist", status: null, thin: fleshOut && person.id === ids.added && !Object.keys(person.profile).length, lastKnownLocation: null, photoAssetId: person.photo?.assetId ?? null })) });
      }
      if (tail === "discovery") return send(route, { enabled: true, state: "complete", activeTurnNumber: 1, coverageStartTurn: 1, trackedThroughTurn: 1, unresolvedCount: pending().length, firstGap: null });
      if (tail?.startsWith("scans")) return send(route, { scan: null, capabilities: { castBackfill: false } });
      if (!tail) return send(route, { revision: castRevision, boundary, characters: url.searchParams.get("filter") === "conflicts" ? [] : Object.keys(characters).map(character), nextCursor: null, capabilities: { castEditing: true, castLifecycle: true } });
      const [id, action] = tail.split("/");
      if (id === "scene-suggestions") {
        const refused = refusal(sceneSuggestionsRequestSchema.parse(request.postDataJSON()));
        return refused ? refuse(route, refused) : reply(route, sceneSuggestionsResponseSchema, { boundary, castRevision, suggestions: [{ name: "Corin Vale", role: "Ferry pilot", personality: "Talks to the river more than to people." }] });
      }
      if (id === "scene-characters") {
        const input = createSceneCharacterSchema.parse(request.postDataJSON()), refused = refusal(input), created = crypto.randomUUID();
        if (refused) return refuse(route, refused);
        characters[created] = { id: created, name: input.suggestion.name, aliases: [], origin: { kind: "manual" }, pinned: true, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 };
        observed[created] = {}; overrides[created] = { "story.role": input.suggestion.role, "story.personality": input.suggestion.personality };
        castWriteResultSchema.parse(bump(created)); return send(route, { character: character(created), revision: castRevision, boundary }, 201);
      }
      if (id === "flesh-out") {
        const input = resolveFleshOutSchema.parse(request.postDataJSON()), refused = refusal(input), run = runs.find(item => item.jobId === action);
        if (refused || !run) return refuse(route, refused ?? "cast_revision_conflict");
        runs = runs.filter(item => item !== run);
        for (const item of input.accept) overrides[run.characterId]![item.path] = item.value as string;
        return reply(route, castWriteResultSchema, bump(run.characterId));
      }
      if (!characters[id!]) return send(route, { code: "cast_not_found" }, 404);
      if (method === "GET" && !action) return send(route, detail(id!));
      if (method === "PUT" && action === "starting-profile") {
        const input = editStartingProfileSchema.parse(request.postDataJSON()), refused = refusal(input);
        if (refused || input.expectedProfileRevision !== starting.revision) return refuse(route, refused ?? "cast_revision_conflict");
        starting.name = input.name; starting.profile = input.profile; starting.revision++; characters[id!].name = input.name;
        for (const item of input.situation ?? []) { if (item.action === "set") overrides[id!]![item.field] = item.value; else delete overrides[id!]![item.field]; }
        return reply(route, editStartingProfileResultSchema, { ...bump(id!), startingProfile: startingProfile() });
      }
      if (action === "flesh-out-preview") {
        fleshOutPreviewRequestSchema.parse(request.postDataJSON());
        return reply(route, fleshOutPreviewResponseSchema, { boundary, castRevision, characterRevision: characters[id!].revision, profileRevision: null, proposals: tobin, omitted: [] });
      }
      const body = request.postDataJSON(), refused = refusal(body, characters[id!]);
      if (refused) return refuse(route, refused);
      if (action === "automation") { characters[id!].automation = { autoFleshOut: body.autoFleshOut === true, autoPhoto: false }; return reply(route, castWriteResultSchema, bump(id!)); }
      if (method === "PATCH" && !action) {
        for (const [field, value] of Object.entries(body.setOverrides ?? {})) overrides[id!]![field] = value as string;
        for (const field of body.clearOverrides ?? []) delete overrides[id!]![field];
        for (const key of ["pinned", "ignored", "name", "aliases", "pointOfViewEligible"]) if (key in body) characters[id!][key] = body[key];
        return send(route, bump(id!));
      }
      if (method === "POST" && action === "authored-profile") {
        const person = characters[id!];
        for (const [field, value] of Object.entries(body.set ?? {})) { person.campaignProfile.story[field.split(".")[1]!] = value; person.fieldSources[field] = "campaign_edit"; }
        for (const field of body.reset ?? []) { person.campaignProfile.story[field.split(".")[1]!] = (seed.story as any)[field.split(".")[1]!] ?? ""; person.fieldSources[field] = "authored"; }
        return send(route, bump(id!));
      }
      return send(route, { code: "unsupported" }, 400);
    }
    if (path === "/api/v1/session") return send(route, { user: { id: worldId, displayName: "Fixture owner", settings: { autoSubmitTurnChoices: true, continuousReading: false, defaultTurnControlStyle: "flexible_action" } }, authentication: "deferred" });
    if (path === "/api/v1/meta") return send(route, { application: { name: "Infinite Quest Nexus", version: "test", commit: null, builtAt: null }, capabilities: { castEditing: true, systemArchive: false } });
    if (path === "/api/v1/providers") return send(route, { providers: [{ id: versionId, name: "Fixture text", providerType: "openai_compatible", providerRole: "text", enabled: true, isDefault: true }] });
    if (path === `/api/v1/campaigns/${campaignId}` && method === "PATCH") { Object.assign(campaign, campaignUpdateSchema.parse(request.postDataJSON())); return reply(route, campaignSummarySchema, campaign); }
    if (path === "/api/v1/campaigns") return send(route, { campaigns: [campaign] });
    if (path.endsWith("/sync-status")) return send(route, { ...campaign, campaign, world: { id: worldId, title: "Fixture world", versionNumber: 1, genre: "test", tone: "quiet", premise: "Fixture premise", backgroundStory: "", character: "Iven", firstAction: "Look around.", rules: "", playableCharacters: [] },
      playerConfig: { selectedCharacterId: null, selectedCharacterName: "", characterSnapshot: null, characterProfile: null, characterProfileRevision: 0, rpgStats: [], trackers: [], eventTriggers: [], useRpgStats: false, suppressEventTriggers: false },
      pendingGeneration, generationRecovery: null, syncToken: "fixture-1", turnWindowMode: "replace", turns: { campaignId, turns: [turn], nextCursor: null } });
    if (path.endsWith("/turns")) return send(route, { campaignId, turns: [turn], nextCursor: null });
    if (path.endsWith("/state")) return send(route, { campaignId, activeTurnNumber: 1, revision: 1, viewedTurnNumber: 1, isCurrent: true, updatedAt: "2026-09-16T12:00:00.000Z", canonicalFacts: [], openThreads: [], continuitySummary: "", scratchpad: "", rpgStats: [], trackers: [], eventTriggers: [], pendingEventTriggers: [], recordedResolution: null });
    if (path.endsWith("/story-memory")) return send(route, { level: "standard", reviewMode: "observe", availableLevels: ["off", "standard", "enhanced", "max"] });
    if (path.endsWith("/character-profile/organize")) return send(route, { candidate: { ...starting.profile, story: { ...starting.profile.story, motivations: "Keep the letter safe" } },
      evidence: [{ path: "story.motivations", source: "Personality", quote: "Quiet" }], unassignedText: [], conflicts: [], warnings: [], protocolVersion: "fixture-1" });
    if (path.endsWith("/character-profile")) {
      if (method === "PUT") { const body = request.postDataJSON(); starting.name = body.name; starting.profile = body.profile; starting.revision++; bump(ids.starting); return send(route, { campaignId, name: starting.name, profile: starting.profile, revision: starting.revision }); }
      return send(route, profileView());
    }
    if (path.endsWith("/memory/metrics")) return send(route, { turns: 1, estimatedCompleteHistoryTokens: 10, memoryCount: 0, embeddedMemories: 0, semanticHealth: { indexedMemories: 0, jobStatus: "idle" } });
    if (path.endsWith("/cost-summary")) return send(route, { hasReportedCosts: false, totals: [] });
    if (path.endsWith("/memory/embedding-config")) return send(route, { enabled: false, retrievalImplementation: "disabled", retrievalShadowEnabled: false, model: null, documentPrefix: null, queryPrefix: null, batchSize: 1 });
    // A complete, disabled illustration config and empty reads: a partial config fails the client contract and the story
    // view shows "Illustrations are unavailable. The server returned invalid illustration data."
    if (path.endsWith("/illustration-config")) return send(route, { enabled: false, sourcePolicy: "off", matchingScope: "campaign", confidenceProfile: "balanced", repetitionWindow: 5, providerProfileId: null,
      model: "disabled", size: "1024x1024", aspectRatio: "1:1", quality: "standard", outputFormat: "png", maxAttempts: 3, segmentWordCount: 500, imagesPerSegment: 1, segmentPromptMode: "direct",
      refinementPrompt: "No image generation is configured for this fixture.", defaultRefinementPrompt: "No image generation is configured for this fixture.", updatedAt: null });
    if (path.endsWith("/illustration-segments")) return send(route, { segments: [] });
    if (path.endsWith("/image-jobs")) return send(route, { jobs: [] });
    if (path.includes("context-preview")) return send(route, { selectedCompression: "none", retrieval: { mode: "local" }, budget: { estimatedSelectedTokens: 0, configuredTokens: 32000, truncated: false }, scopes: { chronicle: [] } });
    return send(route, {});
  });
  const setGenerationPending = (pending: boolean) => {
    pendingGeneration = pending ? { id: crypto.randomUUID(), status: "generating", action: "Look", expectedTurnNumber: 2, createdAt: "2026-09-16T12:00:00.000Z", updatedAt: "2026-09-16T12:00:00.000Z", operationKind: "append", replacementTurnId: null } : null;
  };
  return { writes, photos, starting, observed, overrides, characters, campaign, setGenerationPending };
}

const legacyOrigin = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}`;

/** The Story page, served from source. */
export async function openStoryPage(page: Page) {
  const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
  await page.route(`${legacyOrigin}/story/${campaignId}*`, route => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(`${legacyOrigin}/story/${campaignId}`);
  await expect(page.locator("#storyTitle")).toHaveText("Characters fixture");
}

/** The campaign's editor in Nexus, on its Overview tab. */
export async function openNexusCampaign(page: Page) {
  await page.route(`**/worlds/${worldId}`, route => route.fulfill({ json: { versions: [{ id: versionId, versionNumber: 1 }] } }));
  await page.goto(`${legacyOrigin}/nexus/index.html#campaigns`);
  await page.locator(`#campaignList [data-campaign-id="${campaignId}"]`).click();
}

export const section = (dialog: Locator, name: string) => dialog.locator(`.character-page-section[data-section="${name}"]`);

export async function openCard(dialog: Locator, origin: Origin) {
  await dialog.locator(`.cast-roster-card[data-character-id="${ids[origin]}"]`).getByRole("button", { name: names[origin], exact: true }).click();
  await expect(dialog.locator(".character-page h1")).toHaveText(names[origin]);
}

export async function expectMoreActions(dialog: Locator, expected: string[]) {
  const more = dialog.getByRole("button", { name: "More actions", exact: true });
  if (!expected.length) { await expect(more).toHaveCount(0); return; }
  await more.click();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await expect(dialog.getByRole("menu").getByRole("menuitem")).toHaveText(expected);
  await more.click();
  await expect(dialog.getByRole("menu")).toHaveCount(0);
}

/** The selector, the **Point of view** badge and *Available as point of view* stay in step. Both Story pages run it. */
export async function pointOfViewInCharacters(page: Page, openCharacters: () => Promise<Locator>): Promise<void> {
  const selector = page.locator("#pointOfViewSelect"), close = (dialog: Locator) => dialog.getByRole("button", { name: "Close", exact: true }).first().click();
  const badge = (dialog: Locator, origin: Origin) => dialog.locator(`.cast-roster-card[data-character-id="${ids[origin]}"] .cast-badge`, { hasText: "Point of view" });
  const save = async (dialog: Locator, checked: boolean) => {
    const identity = dialog.locator('[data-section="Identity"]');
    await identity.getByRole("button", { name: "Edit", exact: true }).click();
    await identity.getByLabel("Available as point of view", { exact: true }).setChecked(checked);
    await identity.getByRole("button", { name: "Save", exact: true }).click();
  };
  await expect(selector.locator("option")).toHaveText([/^Iven/u]);
  let dialog = await openCharacters();
  await expect(badge(dialog, "starting")).toHaveCount(1);
  await dialog.locator(`.cast-roster-card[data-character-id="${ids.discovered}"] button`).first().click();
  await save(dialog, true);
  await expect(dialog.locator('[data-section="Identity"]').getByRole("status")).toContainText("Saved Available as point of view.");
  await close(dialog);
  // Closing the panel reads the list again.
  await selector.selectOption(ids.discovered);
  dialog = await openCharacters();
  await expect(badge(dialog, "discovered")).toHaveCount(1);
  await expect(badge(dialog, "starting")).toHaveCount(0);
  await dialog.locator(`.cast-roster-card[data-character-id="${ids.discovered}"] button`).first().click();
  await save(dialog, false);
  await expect(dialog.getByRole("alertdialog")).toContainText("Mara is the current point of view. The next turn will follow Iven instead.");
  await dialog.getByRole("button", { name: "Save anyway", exact: true }).click();
  await expect(dialog.locator('[data-section="Identity"]').getByRole("status")).toContainText("Saved Available as point of view.");
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await expect(badge(dialog, "starting")).toHaveCount(1);
  await close(dialog);
  await expect(selector).toHaveValue(ids.starting);
  await expect(page.locator("#pointOfViewNotice")).toHaveText("Mara is no longer available as point of view. The next turn follows Iven.");
}

/** Status, features and older appearance text on a Discovered Character's page. Both Story pages run it. */
export async function statusAndDetailsInCharacters(api: Awaited<ReturnType<typeof routeCharactersApi>>, openCharacters: () => Promise<Locator>): Promise<void> {
  Object.assign(api.observed[ids.discovered]!, { "state.status": "dead", "appearance.distinguishingFeatures": "a scar; a raven tattoo", "appearance.description": "Tall and grey" });
  const dialog = await openCharacters();
  await openCard(dialog, "discovered");
  const story = section(dialog, "Story"), appearance = section(dialog, "Appearance");
  const status = story.locator('[data-path="state.status"]'), older = appearance.locator('[data-path="appearance.description"]');
  await expect(status).toContainText("Dead");
  await expect(status).toContainText("“Mara waits at the gate.”");
  await story.getByRole("button", { name: "Edit", exact: true }).click();
  await status.getByRole("combobox").selectOption("alive");
  await story.getByRole("button", { name: "Save", exact: true }).click();
  await expect(story.getByRole("status")).toContainText("Saved Status.");
  expect(api.writes.at(-1)!.body.setOverrides).toEqual({ "state.status": "alive" });
  await expect(status).toContainText("Alive");
  await story.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(story.getByRole("status")).toContainText("Undone.");
  await expect(status).toContainText("Dead");

  await expect(appearance.locator('[data-path="appearance.distinguishingFeatures"]')).toContainText("a raven tattoo");
  await expect(older).toContainText("Other visual details (older text)");
  await expect(older).toContainText("Tall and grey");
  await appearance.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(older.locator("input, textarea")).toHaveCount(0);
  await older.getByRole("button", { name: "Remove this text", exact: true }).click();
  await expect(appearance.getByRole("status")).toContainText("Saved");
  expect(api.writes.at(-1)!.body.setOverrides).toEqual({ "appearance.description": "" });
  await expect(appearance).not.toContainText("Tall and grey");

  // Nothing is recorded for this character, so no status is shown.
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await openCard(dialog, "added");
  await expect(section(dialog, "Story")).not.toContainText("Alive");
}
