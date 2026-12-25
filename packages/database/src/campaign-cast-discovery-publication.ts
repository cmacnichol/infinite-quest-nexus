import type { CastAutomation } from "../../domain/src/campaign-cast.js";
import { isReadingEarlierStory } from "./campaign-cast-auto-photo-repository.js";
import { automationCommands, newCharacterAutomation, queueAutomaticFleshOut } from "./campaign-cast-flesh-out-repository.js";
import { castCandidateResolutionSchema, castDiscoveryIdentitySnapshotSchema, castDiscoveryOutputSchemaFor, type CastDiscoveryIdentitySnapshot } from "../../contracts/src/campaign-cast-discovery.js";
import { type CastCharacter, type CastEvidence, type CastScope, type CastSnapshot, type CastTrackedField } from "../../contracts/src/campaign-cast.js";
import { buildCastDiscoverySource, validateCastDiscovery } from "../../domain/src/campaign-cast-discovery.js";
import { countCastFacts } from "../../domain/src/cast-fact-counts.js";
import { castCitationRanges, castSourceParagraphId } from "../../domain/src/campaign-cast-attachments.js";
import type { AuthoredSubject } from "../../domain/src/campaign-cast-profile-proposals.js";
import { assertStartingCharacterObservations, createAuthoredObservationSplitter, heldProposals, insertHeldDetailsWithClient, type HeldCastDetail } from "./campaign-cast-profile-proposal-split.js";
import { castDiscoveryCharacterHints, castDiscoveryWorldIdentities } from "../../domain/src/campaign-cast-world-identities.js";
import { projectCastFictionText } from "../../domain/src/character-fiction-authority.js";
import { normalizeEntityTerm } from "../../domain/src/entity-references.js";
import { stableStringify } from "../../domain/src/text.js";
import { randomUUID } from "node:crypto";
import { characterProfileSchema, playableCharacterSchema } from "../../contracts/src/world-library.js";
import { readActiveReviewDismissals, isReviewDismissed } from "./campaign-cast-review-decision-repository.js";
import { readCampaignMatchingSettings } from "./campaign-cast-matching-repository.js";
import { readFirstAppearanceDecision } from "./campaign-cast-first-appearance.js";
import { applyCastBatchWithClient, readCastOutfitsAtWithClient, readCastStatusesAtWithClient, initializeCastWithClient, seedCampaignCastWithClient } from "./campaign-cast-repository.js";
import { refreshCastChronicleMetadata } from "./campaign-cast-chronicle-metadata.js";
import type { CastDiscoveryClaim } from "./campaign-cast-job-repository.js";
import type { DatabaseClient } from "./pool.js";

export function compactCastDiscoveryCharacters(cast: CastCharacter[]) {
  const seedActivations = cast.flatMap(person => person.originProfile ? [{ characterId: person.id,
    seedEventId: person.originProfile.seedEventId, worldVersionId: person.originProfile.worldVersionId, entityId: person.originProfile.entityId }] : []);
  const characters = cast.filter(person => !person.mergedIntoCharacterId).map(({ originProfile: _origin, campaignProfile: _campaign, fieldSources: _sources, ...person }) => ({ ...person,
    name: projectCastFictionText(person.name, 200) || "Unnamed character",
    aliases: person.aliases.map(alias => projectCastFictionText(alias, 200)).filter(Boolean),
    profile: Object.fromEntries(Object.entries(person.profile).filter(([field]) => ["identity.pronouns", "story.role", "appearance.description"].includes(field))
      .map(([field, value]) => [field, projectCastFictionText(value)]).filter(([, value]) => value && !/\b(?:score|modifier|difficulty|target)\s*:?\s*[+-]?\d/iu.test(value))) }));
  // A name the reviewer omitted from the merge is free; only retained names still resolve to the target.
  const retainedByTarget = (targetId: string, name: string) => { const target = cast.find(person => person.id === targetId); return !!target && [target.name, ...target.aliases].some(value => normalizeEntityTerm(value) === normalizeEntityTerm(name)); };
  const historicalNames = cast.filter(person => person.mergedIntoCharacterId).flatMap(person => [person.name, ...person.aliases].filter(name => retainedByTarget(person.mergedIntoCharacterId!, name)).map(name => ({ characterId: person.mergedIntoCharacterId!, name })));
  return { characters, historicalNames, identityHints: castDiscoveryCharacterHints(cast.filter(person => !person.mergedIntoCharacterId)), seedActivations };
}

/** Capture once per chunk, before the first physical extraction attempt. A caller that already has the cast passes it, and nothing is written. */
export async function captureCastDiscoveryIdentities(client: DatabaseClient, scope: CastScope, snapshot?: CastSnapshot, outfitsOf?: OutfitSource): Promise<CastDiscoveryIdentitySnapshot> {
  const cast = snapshot ?? await initializeCastWithClient(client, scope);
  const world = (await client.query(`SELECT c.world_version_id,c.selected_character_id,c.selected_character_world_id,w.world_id,w.content FROM campaigns c JOIN world_versions w ON w.id=c.world_version_id AND w.owner_user_id=c.owner_user_id
    WHERE c.id=$1 AND c.owner_user_id=$2`, [scope.campaignId, scope.ownerUserId])).rows[0];
  const origins = cast.characters.flatMap(person => [
    ...(person.origin.kind === "world" ? [{ characterId: person.id, worldVersionId: person.origin.worldVersionId, entityId: person.origin.entityId }] : []),
    ...(person.originProfile ? [{ characterId: person.id, worldVersionId: person.originProfile.worldVersionId, entityId: person.originProfile.entityId }] : []),
    ...(person.origin.kind === "protagonist" && (world.selected_character_world_id === null || world.selected_character_world_id === world.world_id) && world.selected_character_id
      ? [{ characterId: person.id, worldVersionId: world.world_version_id as string, entityId: world.selected_character_id as string }] : [])
  ]);
  const versions = [...new Set(origins.map(origin => origin.worldVersionId))];
  const scopedVersions = versions.length ? (await client.query<{ id: string }>(
    "SELECT id FROM world_versions WHERE owner_user_id=$1 AND world_id=$2 AND id=ANY($3::uuid[])",
    [scope.ownerUserId, world.world_id, versions])).rows : [];
  const sameWorldVersions = new Set(scopedVersions.map(version => version.id));
  const represented = origins.filter(origin => sameWorldVersions.has(origin.worldVersionId));
  const allWorldCharacters = castDiscoveryWorldIdentities(world.content);
  const worldCharacters = allWorldCharacters.filter(person => !represented.some(origin => [person.entityId, ...person.equivalentEntityIds ?? []].includes(origin.entityId)));
  const representedWorldCharacters = allWorldCharacters.flatMap(person => [...new Set(represented.filter(origin => [person.entityId, ...person.equivalentEntityIds ?? []].includes(origin.entityId)).map(origin => cast.characters.find(person => person.id === origin.characterId)?.mergedIntoCharacterId ?? origin.characterId))]
    .map(characterId => ({ ...person, characterId })));
  return castDiscoveryIdentitySnapshotSchema.parse({ revision: cast.revision, ...compactCastDiscoveryCharacters(cast.characters), worldVersionId: world.world_version_id, worldCharacters, representedWorldCharacters,
    ...(outfitsOf ? await captureOutfits(client, scope, cast.characters, outfitsOf) : {}) });
}

type OutfitSource = { turnId: string; turnNumber: number; chunkOrdinal: number };
/** The first part of a turn changes what people wore after the turn before, so a second reading of it finds the same. Later parts build on the earlier ones. */
const outfitTurn = (source: Omit<OutfitSource, "turnId">) => source.chunkOrdinal ? source.turnNumber : source.turnNumber - 1;

/** `outfit_v3`: whom the turn calls "you", and what everybody wore before it. */
async function captureOutfits(client: DatabaseClient, scope: CastScope, characters: readonly CastCharacter[], turn: OutfitSource) {
  const leader = await readSourcePointOfView(client, scope, turn.turnId, characters), person = characters.find((item) => item.id === leader);
  const outfits = await readCastOutfitsAtWithClient(client, scope, outfitTurn(turn));
  return { ...(leader ? { pointOfViewCharacterId: person?.mergedIntoCharacterId ?? leader } : {}),
    outfits: characters.filter((item) => !item.mergedIntoCharacterId).flatMap((item) => outfits.has(item.id) ? [{ characterId: item.id, clothing: outfits.get(item.id)! }] : []) };
}

/**
 * "You" in narration names the source turn's Point-of-View Character (D41). A turn from before R1b has none recorded: that was the Starting Character.
 * Without the source turn row there is no Point-of-View Character at all.
 */
async function readSourcePointOfView(client: DatabaseClient, scope: CastScope, turnId: string, characters: readonly Pick<CastCharacter, "id" | "origin">[]): Promise<string | undefined> {
  const turn = (await client.query<{ pov_character_id: string | null }>("SELECT pov_character_id FROM turns WHERE id=$1 AND campaign_id=$2 AND owner_user_id=$3",
    [turnId, scope.campaignId, scope.ownerUserId])).rows[0];
  return turn ? turn.pov_character_id ?? characters.find((person) => person.origin.kind === "protagonist")?.id : undefined;
}

export async function applyValidatedCastDiscovery(client: DatabaseClient, claim: CastDiscoveryClaim, livePresetsEnabled = false) {
  if (!claim.output) throw new Error("Discovery output is missing.");
  const row = (await client.query("SELECT effective_narration,correction_revision FROM effective_turn_narrations WHERE turn_id=$1 AND campaign_id=$2 AND owner_user_id=$3", [claim.source.turnId, claim.scope.campaignId, claim.scope.ownerUserId])).rows[0];
  if (!row || row.correction_revision !== claim.source.narrationRevision) throw new Error("Discovery source changed.");
  const fullSource = buildCastDiscoverySource({ ...claim.source, narration: row.effective_narration });
  if (fullSource.sourceHash !== claim.source.sourceHash) throw new Error("Discovery source changed.");
  const captured = claim.identities;
  const identityPolicy = claim.execution.admission?.identityPolicy ?? "strict";
  const factPolicy = claim.execution.admission?.factPolicy ?? "strict";
  const validationWorldCharacters = [...captured.worldCharacters, ...(captured.representedWorldCharacters ?? [])];
  const worldIdentityOwners = (captured.representedWorldCharacters ?? []).map(({ entityId, characterId }) => ({ entityId, characterId }));
  let current = await initializeCastWithClient(client, claim.scope);
  // Read at publication and under the campaign lock, so every rule saved before this transaction applies.
  const { nonCharacterRules } = await readCampaignMatchingSettings(client, claim.scope);
  const output = castDiscoveryOutputSchemaFor(factPolicy).parse(claim.output);
  const resolvedOutput = { ...output, characters: output.characters.map(candidate => {
    if (candidate.existingCharacterId) return candidate;
    const terms = [candidate.name, ...candidate.aliases].map(normalizeEntityTerm);
    const historical = [...new Set((captured.historicalNames ?? []).filter(item => terms.includes(normalizeEntityTerm(item.name))).map(item => item.characterId))];
    const matches = captured.characters.filter(person => [person.name, ...person.aliases].some(name => terms.includes(normalizeEntityTerm(name)))).map(person => person.id);
    const ids = [...new Set([...historical, ...matches])];
    return historical.length && ids.length === 1 ? { ...candidate, existingCharacterId: ids[0]! } : candidate;
  }) };
  const capturedPointOfView = await readSourcePointOfView(client, claim.scope, claim.source.turnId, captured.characters);
  // The sources of a scan are older than the current cast, so a death counts only from its own turn on.
  const currentStatuses = output.characters.some(candidate => candidate.observations.some(observation => observation.field === "state.status"))
    ? await readCastStatusesAtWithClient(client, claim.scope, claim.source.turnNumber) : undefined;
  // Read now and not taken from the captured identities: an earlier part of this turn may have changed somebody's clothes since.
  const currentOutfits = factPolicy === "outfit_v3" ? await readCastOutfitsAtWithClient(client, claim.scope, outfitTurn({ turnNumber: claim.source.turnNumber, chunkOrdinal: claim.chunkOrdinal })) : undefined;
  const first = validateCastDiscovery({ source: claim.source, output: resolvedOutput, factPolicy, currentStatuses, currentOutfits, knownCharacters: captured.characters,
    worldCharacters: validationWorldCharacters, worldVersionId: captured.worldVersionId, identityPolicy, identityHints: captured.identityHints, historicalNames: captured.historicalNames,
    nonCharacterRules, worldIdentityOwners, ...(capturedPointOfView ? { pointOfViewCharacterId: capturedPointOfView } : {}) });
  const pinned = (await client.query(`SELECT c.world_version_id,w.world_id,w.content FROM campaigns c JOIN world_versions w ON w.id=c.world_version_id AND w.owner_user_id=c.owner_user_id WHERE c.id=$1 AND c.owner_user_id=$2`, [claim.scope.campaignId, claim.scope.ownerUserId])).rows[0];
  const capturedWorld = (await client.query("SELECT world_id FROM world_versions WHERE id=$1 AND owner_user_id=$2", [captured.worldVersionId, claim.scope.ownerUserId])).rows[0];
  const roster = (Array.isArray(pinned.content?.playableCharacters) ? pinned.content.playableCharacters : []).map((entry: unknown) => playableCharacterSchema.safeParse(entry)).map((entry: ReturnType<typeof playableCharacterSchema.safeParse>) => entry.success ? entry.data : null);
  const currentWorldIdentities = castDiscoveryWorldIdentities(pinned.content);
  const rejected = [...first.rejected], unresolved = [...first.unresolved];
  const activeDismissals = await readActiveReviewDismissals(client, claim.scope, current.characters);
  const characterIds: string[] = [], observationIds: string[] = [];
  type JudgedFacts = Parameters<typeof countCastFacts>[0]["dropped"][number];
  const droppedFacts: JudgedFacts[] = [], heldFacts: JudgedFacts[] = [];
  /** People whose clothes changed in a way that no recorded outfit shows. Pictures then trust the story over the record. */
  const unclearOutfits = new Set<string>();
  let accepted = 0;
  /** Situation fields and unauthored characters record Observations; lasting changes to an authored profile become proposals. */
  const splitAuthored = createAuthoredObservationSplitter(client, claim.scope);
  const subjectFor = (id: string | null | undefined): AuthoredSubject | null => {
    const person = current.characters.find(item => item.id === id);
    const target = current.characters.find(item => item.id === person?.mergedIntoCharacterId) ?? person;
    return target ? { origin: target.origin, campaignProfile: target.campaignProfile ? characterProfileSchema.parse(target.campaignProfile) : undefined } : null;
  };
  const evidence = (citation: { paragraphId: string; quote: string }): Extract<CastEvidence, { kind: "turn" }> => ({ kind: "turn", turnId: claim.source.turnId,
    turnNumber: claim.source.turnNumber, narrationRevision: claim.source.narrationRevision, sourceHash: claim.source.sourceHash,
    paragraphId: castSourceParagraphId(citation.paragraphId), quote: citation.quote });
  const holdDetails = async (id: string, candidate: typeof first.accepted[number], held: HeldCastDetail[], proposal: Omit<typeof first.accepted[number], "resolvedOrigin" | "identityBasis" | "review" | "dropped" | "outfit">) => {
    if (!held.length) return;
    const person = current.characters.find(item => item.id === id);
    const target = current.characters.find(item => item.id === person?.mergedIntoCharacterId) ?? person;
    if (!target) return;
    heldFacts.push(...held.map(item => ({ localKey: candidate.localKey, facts: [item.observation], reason: item.reason })));
    await insertHeldDetailsWithClient(client, { scope: claim.scope, jobId: claim.id, chunkOrdinal: claim.chunkOrdinal, localKey: candidate.localKey,
      source: claim.source, proposal, character: target, revision: current.revision, boundary: current.boundary, held });
  };
  for (const candidate of first.accepted) {
    const { resolvedOrigin, identityBasis, review, dropped, outfit, ...supported } = candidate;
    droppedFacts.push(...dropped.map(item => ({ localKey: candidate.localKey, facts: [item.observation], reason: item.reason })));
    // An identity that is held after all keeps every fact a person may still decide.
    const proposal = { ...supported, observations: [...supported.observations, ...review.map(item => item.observation)] };
    const { clothing: _clothing, ...originalProposal } = { clothing: null, ...output.characters.find(item => item.localKey === candidate.localKey)! };
    if (isReviewDismissed(activeDismissals, claim.source, { kind: "identity", proposal: originalProposal })) continue;
    const notDismissed = (observation: typeof supported.observations[number]) =>
      !isReviewDismissed(activeDismissals, claim.source, { kind: "detail", proposal: originalProposal, observation });
    const representedId = resolvedOrigin.kind === "world" ? captured.representedWorldCharacters?.find(person => [person.entityId, ...person.equivalentEntityIds ?? []].includes(resolvedOrigin.entityId))?.characterId : undefined;
    if (resolvedOrigin.kind === "world" && captured.worldVersionId !== pinned.world_version_id) {
      const before = validationWorldCharacters.filter(person => person.entityId === resolvedOrigin.entityId).map(person => ({ entityId: person.entityId, ...(person.equivalentEntityIds ? { equivalentEntityIds: person.equivalentEntityIds } : {}), name: person.name, aliases: person.aliases, ...(person.identityHints ? { identityHints: person.identityHints } : {}) }));
      const after = currentWorldIdentities.filter(person => person.entityId === resolvedOrigin.entityId);
      const terms = [candidate.name, ...candidate.aliases].map(normalizeEntityTerm);
      const collisions = currentWorldIdentities.filter(person => [person.name, ...person.aliases].some(name => terms.includes(normalizeEntityTerm(name))));
      if (capturedWorld?.world_id !== pinned.world_id || before.length !== 1 || after.length !== 1 || collisions.length !== 1 || stableStringify(before[0]) !== stableStringify(after[0])) {
        unresolved.push({ candidate: proposal, code: "identity_changed" }); continue;
      }
    }
    const matchedId = candidate.existingCharacterId ?? representedId;
    const prior = captured.characters.find((person) => person.id === matchedId);
    const now = current.characters.find((person) => person.id === matchedId);
    const capturedSeed = captured.seedActivations?.find(item => item.characterId === prior?.id)?.seedEventId ?? prior?.originProfile?.seedEventId;
    if (prior && (!now || (!now.mergedIntoCharacterId && stableStringify([prior.name, prior.aliases, prior.origin, capturedSeed]) !== stableStringify([now.name, now.aliases.filter(alias => prior.aliases.includes(alias)), now.origin, now.originProfile?.seedEventId])))) {
      unresolved.push({ candidate: proposal, code: "identity_changed" }); continue;
    }
    // Manual value overrides do not erase old evidence or turn an identity hint into a new model assertion.
    // Recheck identity collisions against today's roster, retaining the captured hint values for the same IDs.
    // A full name follows its person through a merge. A confident_v3 name part does not: as an alias it would skip the uniqueness check.
    // A taught form follows as a Learned alias, so one taught word keeps its own checks.
    const isCandidateName = (name: string) => normalizeEntityTerm(name) === normalizeEntityTerm(candidate.name);
    const followsMerge = identityPolicy !== "confident_v3" || !!now && [now.name, ...now.aliases].some(isCandidateName);
    const followingAliases = identityPolicy === "confident_v3" && !followsMerge ? (now?.learnedAliases ?? []).filter(entry => isCandidateName(entry.alias)) : [];
    const reconciled = current.characters.filter(person => !person.mergedIntoCharacterId).map((person) => ({ ...person,
      aliases: followsMerge && now?.mergedIntoCharacterId === person.id && ![person.name, ...person.aliases].some(isCandidateName)
        ? [...person.aliases.slice(0, 19), candidate.name] : person.aliases,
      ...(followingAliases.length && now?.mergedIntoCharacterId === person.id ? { learnedAliases: [...person.learnedAliases ?? [], ...followingAliases] } : {}),
      profile: captured.characters.find((old) => old.id === person.id)?.profile ?? person.profile }));
    const effectiveNow = now?.mergedIntoCharacterId ?? now?.id;
    const pointOfViewNow = current.characters.find(person => person.id === capturedPointOfView);
    const currentPointOfView = pointOfViewNow?.mergedIntoCharacterId ?? pointOfViewNow?.id ?? capturedPointOfView;
    // The outfit is built again from the reported change, so that it is judged against today's cast like every other fact.
    const again = { ...proposal, existingCharacterId: effectiveNow ?? proposal.existingCharacterId, ...(factPolicy === "outfit_v3"
      ? { observations: proposal.observations.filter(item => item.field !== "state.clothing"), clothing: outfit?.change ?? null } : {}) };
    const checked = validateCastDiscovery({ source: claim.source, factPolicy, currentStatuses, currentOutfits, output: { version: output.version, characters: [again] }, knownCharacters: reconciled,
      worldCharacters: validationWorldCharacters, worldVersionId: captured.worldVersionId, identityPolicy, identityHints: captured.identityHints, historicalNames: captured.historicalNames,
      nonCharacterRules, worldIdentityOwners, ...(currentPointOfView ? { pointOfViewCharacterId: currentPointOfView } : {}) });
    const recheck = checked.accepted[0];
    if (!recheck) { rejected.push(...checked.rejected); unresolved.push(...checked.unresolved); continue; }
    droppedFacts.push(...recheck.dropped.map(item => ({ localKey: candidate.localKey, facts: [item.observation], reason: item.reason })));
    // Today's cast can make a fact ambiguous or put it behind a death, but never proves more than the captured cast did.
    const same = (a: unknown, b: unknown) => stableStringify(a) === stableStringify(b);
    const eligibleObservations = supported.observations.filter(observation => notDismissed(observation) && recheck.observations.some(item => same(item, observation)));
    const reviewed: HeldCastDetail[] = recheck.review.filter(item => notDismissed(item.observation));
    let characterId = candidate.existingCharacterId;
    if (outfit?.unclear && effectiveNow) unclearOutfits.add(effectiveNow);
    if (!characterId && resolvedOrigin.kind === "world") {
      characterId = current.characters.find((person) => person.id === representedId || (person.origin.kind === "world"
        && person.origin.worldVersionId === resolvedOrigin.worldVersionId && person.origin.entityId === resolvedOrigin.entityId))?.id ?? null;
    }
    const automatic = identityBasis === "unique_name" || identityBasis === "unique_world_name";
    const sourceRanges = castCitationRanges(fullSource, candidate.identityEvidence);
    if (automatic && !sourceRanges) {
      unresolved.push({ candidate: proposal, code: "identity_changed" }); continue;
    }
    const key = `discovery:${claim.id}:${claim.chunkOrdinal}:${candidate.localKey}`;
    if (!characterId && resolvedOrigin.kind === "world") {
      const index = roster.findIndex((entry: ReturnType<typeof playableCharacterSchema.parse> | null) => entry?.id === resolvedOrigin.entityId), entry = roster[index];
      if (entry) {
        const old = validationWorldCharacters.filter(person => person.entityId === entry.id);
        const nowIdentities = currentWorldIdentities.filter(person => person.entityId === entry.id);
        const detached = Boolean((await client.query(`SELECT 1 FROM campaign_cast_events seed JOIN campaign_cast_events undo ON undo.campaign_id=seed.campaign_id AND undo.owner_user_id=seed.owner_user_id
          WHERE seed.campaign_id=$1 AND seed.owner_user_id=$2 AND seed.attachment IS NOT NULL
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(seed.payload) p WHERE p->'command'->>'kind'='seed_profile' AND p->'command'->>'entityId'=$3)
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(undo.payload) p WHERE p->'command'->>'kind'='detach' AND p->'command'->>'eventId'=seed.id::text) LIMIT 1`, [claim.scope.campaignId, claim.scope.ownerUserId, entry.id])).rowCount);
        const decision = await readFirstAppearanceDecision(client, claim.scope, { frozenPermission: claim.execution.admission?.castPresetsEnabled === true,
          livePermission: livePresetsEnabled, sourceWorldId: capturedWorld?.world_id ?? "", rosterCharacterId: entry.id,
          identityStillSupported: old.length === 1 && nowIdentities.length === 1 && stableStringify(old[0]) === stableStringify(nowIdentities[0]),
          unique: nowIdentities.length === 1, detached });
        if (decision === "review") { unresolved.push({ candidate: proposal, code: "identity_changed" }); continue; }
        if (decision === "protagonist") { characterId = current.characters.find(person => person.origin.kind === "protagonist")?.id ?? null; if (!characterId) { unresolved.push({ candidate: proposal, code: "identity_changed" }); continue; } }
        if (decision === "seed") {
          if (!sourceRanges) { unresolved.push({ candidate: proposal, code: "identity_changed" }); continue; }
          characterId = randomUUID();
          const seedSplit = await splitAuthored({ origin: { kind: "world", worldVersionId: pinned.world_version_id, entityId: entry.id },
            campaignProfile: entry.profile ?? characterProfileSchema.parse({ unclassifiedNotes: entry.characterText }) }, eligibleObservations);
          const receipt = await seedCampaignCastWithClient(client, claim.scope, { characterId, worldVersionId: pinned.world_version_id, entry, index, boundary: current.boundary,
            idempotencyKey: `${key}:seed`, narrationAlias: candidate.name,
            attachment: { basis: "unique_world_name", sourceRanges }, evidenceCommands: [
              ...candidate.identityEvidence.map(citation => ({ kind: "mention" as const, characterId: characterId!, evidence: evidence(citation) })),
              ...seedSplit.observe.map(observation => ({ kind: "observe" as const, characterId: characterId!, field: observation.field, value: observation.value,
                mode: observation.mode, speakerCharacterId: observation.speakerCharacterId, evidence: evidence(observation), supersedesObservationId: null }))
            ] });
          characterIds.push(characterId); observationIds.push(...receipt.observationIds); accepted++;
          current = await initializeCastWithClient(client, claim.scope);
          await holdDetails(characterId, candidate, [...heldProposals(seedSplit.propose), ...reviewed], proposal); continue;
        }
      }
    }
    let automation: CastAutomation | null = null;
    if (!characterId) {
      if (resolvedOrigin.kind === "discovered") automation = await newCharacterAutomation(client, claim.scope, { discoveryJobId: claim.id });
      const receipt = await applyCastBatchWithClient(client, claim.scope, { boundary: current.boundary, idempotencyKey: `${key}:identity`,
        commands: [{ kind: "create", name: candidate.name, aliases: candidate.aliases, origin: resolvedOrigin, evidence: evidence(candidate.identityEvidence[0]!) }] },
      { deferMetadataRefresh: true });
      characterId = receipt.characterIds[0]!; characterIds.push(characterId);
    }
    const subject = subjectFor(characterId);
    const split = subject ? await splitAuthored(subject, eligibleObservations) : { observe: eligibleObservations, propose: [] };
    assertStartingCharacterObservations(subject, split.observe);
    const receipt = await applyCastBatchWithClient(client, claim.scope, { boundary: current.boundary, idempotencyKey: `${key}:observations`, commands: [
      // Every range of an attachment needs a command that cites it.
      ...(automatic ? candidate.identityEvidence : candidate.identityEvidence.slice(0, 1)).map(citation => ({ kind: "mention" as const, characterId: characterId!, evidence: evidence(citation) })),
      ...split.observe.map((observation) => ({ kind: "observe" as const, characterId: characterId!, field: observation.field, value: observation.value,
        mode: observation.mode, speakerCharacterId: observation.speakerCharacterId, evidence: evidence(observation), supersedesObservationId: null })),
      ...automationCommands(characterId, automation)
    ] }, automatic && sourceRanges ? { suppressRetractedFacts: true, attachment: { characterId, basis: identityBasis, sourceRanges } } : { suppressRetractedFacts: true });
    // The turns that a scan still reads may tell what the run would otherwise make up. Its end starts what waits here.
    if (automation?.autoFleshOut && !await isReadingEarlierStory(client, claim.scope)) await queueAutomaticFleshOut(client, claim.scope, characterId);
    observationIds.push(...receipt.observationIds);
    accepted++;
    current = await initializeCastWithClient(client, claim.scope);
    await holdDetails(characterId, candidate, [...heldProposals(split.propose), ...reviewed], proposal);
  }
  // Refresh once using the complete roster, so shared aliases remain ambiguous.
  if (characterIds.length) await refreshCastChronicleMetadata(client, claim.scope, current);
  for (const item of unresolved) {
    const original = current.characters.find(person => person.id === item.candidate.existingCharacterId);
    const target = current.characters.find(person => person.id === (original?.mergedIntoCharacterId ?? original?.id));
    if (target?.removed) continue;
    heldFacts.push({ localKey: item.candidate.localKey, facts: item.candidate.observations, reason: item.code });
    // Only a whole outfit can wait for a person. A single garment of somebody unknown is lost for the same reason. Without one, this counts nothing.
    if (!item.candidate.observations.some(fact => fact.field === "state.clothing")) droppedFacts.push({ localKey: item.candidate.localKey, facts: [{ field: "state.clothing" }], reason: item.code });
    await client.query(`INSERT INTO campaign_cast_discovery_candidates(owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(job_id,chunk_ordinal,local_key) DO NOTHING`,
    [claim.scope.ownerUserId, claim.scope.campaignId, claim.id, claim.chunkOrdinal, item.candidate.localKey, JSON.stringify(claim.source), JSON.stringify(item.candidate), item.code]);
  }
  const recorded = observationIds.length ? (await client.query<{ field: CastTrackedField }>("SELECT field FROM campaign_cast_observations WHERE id=ANY($1::uuid[]) AND campaign_id=$2 AND owner_user_id=$3",
    [observationIds, claim.scope.campaignId, claim.scope.ownerUserId])).rows.map(item => item.field) : [];
  // A change of clothes counts as one fact. One that people already wore adds nothing, so it is no lost fact either.
  const unchanged = new Set(first.accepted.filter(person => person.outfit?.unchanged).map(person => person.localKey));
  const proposed = output.characters.map(person => "clothing" in person && person.clothing && (person.clothing.wears.length || person.clothing.tookOff.length) && !unchanged.has(person.localKey)
    ? { localKey: person.localKey, observations: [...person.observations, { field: "state.clothing" as const }] } : person);
  const facts = countCastFacts({ proposed, dropped: droppedFacts, held: heldFacts, rejected, recorded });
  return { characterIds, observationIds, validationSummary: { accepted, unresolved: unresolved.length, rejected, facts, ...(unclearOutfits.size ? { unclearOutfits: [...unclearOutfits] } : {}),
    worldIdentitySnapshot: { worldVersionId: captured.worldVersionId, identities: validationWorldCharacters.map(person => ({ entityId: person.entityId,
      name: person.name, aliases: person.aliases, ...(person.identityHints ? { identityHints: person.identityHints } : {}) })) } } };
}
