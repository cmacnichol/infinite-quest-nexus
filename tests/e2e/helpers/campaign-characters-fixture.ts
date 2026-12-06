import { expect, type Locator, type Page, type Route } from "@playwright/test";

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

/** `flexible_scene` makes a Storyteller campaign, which shows *Available as point of view*; the default is a Game campaign. */
export async function routeCharactersApi(page: Page, turnControlStyle: "flexible_action" | "flexible_scene" = "flexible_action") {
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  let castRevision = 0;
  /** Set by `setGenerationPending`: sync status then reports a generation in progress, which locks open sections. */
  let pendingGeneration: unknown = null;
  const writes: Write[] = [];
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
  const character = (id: string) => {
    const person = characters[id];
    // The Starting Character's cast entry is seeded with its profile's role, so its card shows "Courier", not "No role".
    const authored = person.campaignProfile ? { "story.role": person.campaignProfile.story.role ?? "", "story.goals": person.campaignProfile.story.goals ?? "" }
      : id === ids.starting ? { "story.role": starting.profile.story?.role ?? "" } : {};
    return { ...person, profile: Object.fromEntries(Object.entries({ ...authored, ...observed[id], ...overrides[id] }).filter(([, value]) => value)) };
  };
  const detail = (id: string) => ({ character: character(id), revision: castRevision, boundary,
    observations: Object.entries(observed[id] ?? {}).map(([field, value]) => observation(id, field, value)),
    overrides: Object.entries(overrides[id] ?? {}).map(([field, value]) => ({ field, value, evidence: { kind: "user", editId: crypto.randomUUID(), effectiveTurnNumber: 1 } })),
    autoMatches: [], identityEvents: [], unresolvedCandidateIds: [], editorDestination: null, capabilities: { castEditing: true, castLifecycle: true } });
  const bump = (id: string) => { castRevision++; characters[id].revision++; return { character: character(id), revision: castRevision, boundary }; };
  const campaign = { id: campaignId, title: "Characters fixture", status: "active", activeTurnNumber: 1, createdAt: "2026-09-16T12:00:00.000Z", updatedAt: "2026-09-16T12:00:00.000Z", worldId, worldTitle: "Fixture world",
    worldVersionId: versionId, worldVersionNumber: 1, latestWorldVersionNumber: 1, worldUpdateAvailable: false, selectedCharacterId: null, selectedCharacterName: "", characterSnapshot: null, characterProfile: null,
    characterProfileRevision: 0, storyLengthProfile: "standard", storyContextBudgetTokens: 32000, characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: false,
    turnControlStyle, textProviderProfileId: null, imageProviderProfileId: null, costInformation: [] };
  const turn = { id: turnId, turnNumber: 1, action: "Look around.", narration: "Mara waits at the gate.", inputMode: "action", inputModeSource: "explicit", choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null,
    acceptedAt: "2026-09-16T12:00:00.000Z", chronicleRetrieval: null, reportedCost: null };
  const send = (route: Route, value: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
  const profileView = () => ({ campaignId, name: starting.name, profile: starting.profile, revision: starting.revision, characterId: null, storedProfile: null, inheritedFromSnapshot: false,
    legacyCharacterText: "Iven", rpgStats: [], defaultTriggers: [] });
  await page.route("**/api/v1/**", async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname, method = request.method();
    if (method !== "GET") writes.push({ method, path, body: request.postDataJSON() });
    if (path.includes("/cast")) {
      const tail = path.split("/cast/")[1];
      if (tail === "workspace-status") return send(route, { revision: castRevision, boundary, capabilities: { editing: true, discovery: true, autoMatch: true, backfill: false, context: true }, contextDisabledReason: null,
        counts: { identities: 0, details: 0, conflicts: 0 }, tracking: { enabled: true, state: "complete", activeTurnNumber: 1, coverageStartTurn: 1, trackedThroughTurn: 1, unresolvedCount: 0, firstGap: null } });
      if (tail === "discovery") return send(route, { enabled: true, state: "complete", activeTurnNumber: 1, coverageStartTurn: 1, trackedThroughTurn: 1, unresolvedCount: 0, firstGap: null });
      if (tail?.startsWith("scans")) return send(route, { scan: null, capabilities: { castBackfill: false } });
      if (tail === "candidates") return send(route, { revision: castRevision, boundary, nextCursor: null, candidates: [] });
      if (!tail) return send(route, { revision: castRevision, boundary, characters: Object.keys(characters).map(character), nextCursor: null, capabilities: { castEditing: true, castLifecycle: true } });
      const [id, action] = tail.split("/");
      if (!characters[id!]) return send(route, { code: "cast_not_found" }, 404);
      if (method === "GET" && !action) return send(route, detail(id!));
      const body = request.postDataJSON();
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
      if (method === "PUT") { const body = request.postDataJSON(); starting.name = body.name; starting.profile = body.profile; starting.revision++; return send(route, { campaignId, name: starting.name, profile: starting.profile, revision: starting.revision }); }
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
  return { writes, starting, overrides, characters, setGenerationPending };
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
