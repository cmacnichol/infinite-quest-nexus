import { usesYieldingStateEdits } from "../../contracts/src/story-prompt.js";
import type { StoryMemoryPolicySnapshot } from "../../contracts/src/story-memory-policy.js";
import { observationFieldConflicts } from "./campaign-cast-observation-decision-repository.js";
import { activeRetractionEvents, activeRetractedObservationIds } from "../../domain/src/campaign-cast-observation-decisions.js";
import { observationDecisionRequestSchema, observationDecisionPreviewSchema, observationDecisionResultSchema, type ObservationDecisionRequest, type ObservationDecisionPreview, type ObservationDecisionResult } from "../../contracts/src/campaign-cast-observation-decisions.js";
import { castPromoteSchema, castPromoteResultSchema, type CastPromotionPreview } from "../../contracts/src/campaign-cast-promotion.js";
import { castMergeRequestSchema, castUnmergePreviewSchema, castUnmergeRequestSchema } from "../../contracts/src/campaign-cast-merge.js";
import { castMergeAuthoredValue, castMergeNeedsUnavailableWriter, previewCastMerge } from "../../domain/src/campaign-cast-merge.js";
import { worldCharacterValue, type WorldCharacterValue } from "../../domain/src/campaign-cast-promotion.js";
import { editAuthoredCastProfileSchema, castFromWorldPreviewQuerySchema, castFromWorldSchema, type EditAuthoredCastProfile, type CastFromWorld, type CastFromWorldPreviewQuery, type CastFromWorldPreview } from "../../contracts/src/campaign-cast-authored.js";
import { isCastFeatureList, joinCastFeatures, type CastTrackedField, castMatchQuerySchema, detachCastAttachmentSchema, forgetCastAliasSchema, normalizeCastAlias } from "../../contracts/src/campaign-cast.js";
import { isBlockedByNonCharacterRule } from "../../domain/src/campaign-cast-name-matching.js";
import { buildCastDiscoverySource, supportsCastDraftFact, extractCastDraftFactSpan } from "../../domain/src/campaign-cast-discovery.js";
import { castMatchConfirmation, castMatchedName, castRangesOverlap, heldLearnedAlias, isConfirmationMarker, isMatchHeldByMerge, projectCastAttachments } from "../../domain/src/campaign-cast-attachments.js";
import { randomUUID } from "node:crypto";
import { refreshCastChronicleMetadata } from "./campaign-cast-chronicle-metadata.js";
import { castContextFictionFieldSchema, castContextStatusFictionFieldSchema, castGenerationSnapshotSchema, castGenerationSnapshotFingerprint, POINT_OF_VIEW_SITUATION_VALUE_MAX_LENGTH, POINT_OF_VIEW_SITUATION_VERSION, pointOfViewSituationSchema, type CastGenerationSnapshot, type PointOfViewSituation } from "../../contracts/src/campaign-cast-context.js";
import { readCastDiscoveryStatus } from "./campaign-cast-status-repository.js";
import { NON_CHARACTER_RULE_LIMIT, characterMatchingSettingSchema, characterTrackingSettingSchema, effectiveCharacterTrackingLevel, nonCharacterRuleRequestSchema, normalizeNonCharacterPhrase, resolveCharacterMatching, resolveCharacterTracking, type CharacterMatchingSetting, type CharacterTrackingSetting, type NonCharacterRuleList } from "../../contracts/src/campaign-character-settings.js";
import { createCastReviewDecisionRepository } from "./campaign-cast-review-decision-repository.js";
import { countCastReviewItems, readCastKnownNames, readCastReviewItems } from "./campaign-cast-review-read.js";
import { readCampaignMatchingSettings, readCastMatchPage, readCastMatchSources } from "./campaign-cast-matching-repository.js";
import { linkWorldCharacterPhoto, readCastPhotos, readCurrentPhotoAssetId } from "./campaign-cast-photo-repository.js";
import { withWorldCharacterPhotos, worldCharacterPhoto } from "../../domain/src/world-character-photos.js";
import { createCastCandidateRepository } from "./campaign-cast-candidate-repository.js";
import { z } from "zod";
import {
  castBatchSchema, castBatchReceiptSchema, castBoundarySchema, castCharacterSchema, castAliasDelta, applyCastAliasDelta,
  CAST_POV_SITUATION_FIELDS, applyCastPointOfViewAndAliasCommand, castAuthoredPathSchema, castFieldSchema, castCommandSchema, stateEditReplacement, castAttachmentSchema, castObservationSchema, castOriginSchema, castScopeSchema, castSnapshotSchema,
  type CastBatch, type CastBatchReceipt, type CastBoundary, type CastCharacter, type CastCommand,
  type StateEditPrecedence, type CastDetail, type CastEvidence, type CastObservation, type CastOverride, type CastProfile, type CastScope, type CastSnapshot, type CastDraftEvidenceFence
} from "../../contracts/src/campaign-cast.js";
import { castLifecycleChangeSchema, castWriteResultSchema as lifecycleWriteResultSchema, createCastCharacterSchema, editCastCharacterSchema, type CreateCastCharacter, type EditCastCharacter, type CastWriteResult } from "../../contracts/src/campaign-cast.js";
import { type CastFleshOutContext, CampaignCastError, type CampaignCastRepositoryPort, type CampaignCastWritePort } from "../../application/src/campaign-cast/index.js";
import { castAuthoredFieldLimit, castEvidenceOrder, isCastUpdatingPath, isSeededFixedCandidateHidden, projectCastAutomation, projectCastProfile, resolveSeededCastProfile, validateCastFiction } from "../../domain/src/campaign-cast.js";
import { writeStartingCharacterProfile } from "./starting-profile-repository.js";
import { editStartingProfileSchema, startingProfileViewSchema, type StartingProfileView } from "../../contracts/src/campaign-cast.js";
import { effectiveCampaignCharacter } from "../../domain/src/world-characters.js";
import { castCharacterAuthority } from "../../domain/src/point-of-view-authority.js";
import { checkFleshOutProposal, fleshOutEligiblePaths, fleshOutProfile, profileValue } from "../../domain/src/cast-flesh-out.js";
import { characterProfileSchema, worldContentSchema, worldPointOfViewEligible, type CharacterProfile, type PlayableCharacter } from "../../contracts/src/world-library.js";
import { characterFictionAuthority, projectCastFictionText, projectCastName } from "../../domain/src/character-fiction-authority.js";
import { normalizeEntityTerm } from "../../domain/src/entity-references.js";
import { buildScopedEntityCatalog } from "../../domain/src/entity-references.js";
import { castDiscoveryWorldIdentities } from "../../domain/src/campaign-cast-world-identities.js";
import { sha256, stableStringify, truncateAtBoundary } from "../../domain/src/text.js";
import { withTransaction, type DatabaseClient, type DatabasePool } from "./pool.js";
import { queueAutomaticPhoto } from "./campaign-cast-auto-photo-repository.js";
import { automationCommands, newCharacterAutomation, queueAutomaticFleshOut, readFleshOutJob, readFleshOutReviewItems, resolveFleshOutJob } from "./campaign-cast-flesh-out-repository.js";
import { castAutomationRequestSchema, createSceneCharacterSchema, resolveFleshOutSchema } from "../../contracts/src/campaign-cast-flesh-out.js";
import { readPointOfViewSelection } from "./point-of-view-repository.js";
import { keepReplacedWorldPhotos } from "./world-character-photo-repository.js";
import { addScenePin, endScenePin } from "./campaign-cast-scene-pin-repository.js";
import { isNewSceneName } from "../../domain/src/cast-scene.js";

const ordinal = z.number().int().nonnegative();
const campaignSchema = z.object({ active_turn_number: ordinal, world_version_id: z.uuid(),
  selected_character_id: z.string().nullable(), selected_character_world_id: z.uuid().nullable(), character_profile: z.unknown(), character_profile_revision: ordinal, character_snapshot: z.unknown() });
type Campaign = z.infer<typeof campaignSchema>;
const stateSchema = z.object({ revision: ordinal, timeline_revision: ordinal });
type State = z.infer<typeof stateSchema>;
const storedCommandSchema = z.object({ command: castCommandSchema, characterId: z.uuid().optional(), observationId: z.uuid().optional() }).strict();
type StoredCommand = z.infer<typeof storedCommandSchema>;
const eventSchema = z.object({ id: z.uuid(), effective_turn_number: ordinal,
  payload: z.array(storedCommandSchema), receipt: castBatchReceiptSchema, attachment: castAttachmentSchema.nullable().optional() });
const characterRowSchema = z.object({ id: z.uuid(), origin: castOriginSchema, first_observed_turn: ordinal });

async function lockCampaign(client: DatabaseClient, scope: CastScope): Promise<Campaign> {
  await client.query("SELECT 1 FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE", [scope.campaignId, scope.ownerUserId]);
  return readCampaign(client, scope);
}

/** Lock-free. Read after the lock, not with it: see `readStartingProfile`. */
async function readCampaign(client: DatabaseClient, scope: CastScope): Promise<Campaign> {
  const row = (await client.query(`SELECT c.active_turn_number,c.world_version_id,c.selected_character_id,c.selected_character_world_id,c.character_snapshot,
      starting.character_profile,starting.character_profile_revision
    FROM campaigns c JOIN campaign_starting_profiles starting ON starting.campaign_id=c.id AND starting.owner_user_id=c.owner_user_id
    WHERE c.id=$1 AND c.owner_user_id=$2`, [scope.campaignId, scope.ownerUserId])).rows[0];
  if (!row) throw new CampaignCastError("cast_not_found");
  return campaignSchema.parse(row);
}

async function readState(client: DatabaseClient, scope: CastScope): Promise<State | null> {
  const result = await client.query("SELECT revision,timeline_revision FROM campaign_cast_state WHERE campaign_id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId]);
  return result.rows[0] ? stateSchema.parse(result.rows[0]) : null;
}

/**
 * Creates the campaign's cast state and its Starting Character (protagonist-origin) cast row when they are
 * missing, and returns the Starting Character's cast id. The campaign row must already exist.
 */
export async function ensureStartingCharacterCastRow(client: DatabaseClient, rawScope: CastScope): Promise<string> {
  const scope = castScopeSchema.parse(rawScope);
  await client.query("INSERT INTO campaign_cast_state(owner_user_id,campaign_id) VALUES($1,$2) ON CONFLICT(campaign_id) DO NOTHING", [scope.ownerUserId, scope.campaignId]);
  await client.query(`INSERT INTO campaign_cast_characters(owner_user_id,campaign_id,origin,first_observed_turn)
    SELECT c.owner_user_id,c.id,jsonb_build_object('kind','protagonist','selectedCharacterId',c.selected_character_id),0
    FROM campaigns c WHERE c.id=$1 AND c.owner_user_id=$2
    ON CONFLICT(campaign_id) WHERE origin->>'kind'='protagonist' DO NOTHING`, [scope.campaignId, scope.ownerUserId]);
  const row = await client.query<{ id: string }>("SELECT id FROM campaign_cast_characters WHERE campaign_id=$1 AND owner_user_id=$2 AND origin->>'kind'='protagonist'", [scope.campaignId, scope.ownerUserId]);
  if (!row.rows[0]) throw new CampaignCastError("cast_not_found");
  return row.rows[0].id;
}

async function initialize(client: DatabaseClient, scope: CastScope, _campaign: Campaign): Promise<State> {
  await ensureStartingCharacterCastRow(client, scope);
  return (await readState(client, scope))!;
}

/** The profile as the Starting Character's editor shows it. */
function startingProfileView(stored: unknown, revision: number, characterSnapshot: unknown): StartingProfileView {
  const effective = effectiveCampaignCharacter(stored, characterSnapshot);
  return { revision, name: effective.name, profile: effective.profile ?? characterProfileSchema.parse({}),
    inheritedFromSnapshot: stored === null && effective.profile !== null, legacyCharacterText: effective.legacyGuidance };
}

function assertBoundary(campaign: Campaign, state: State | null, boundary: CastBoundary, writing = false): void {
  if (boundary.timelineRevision !== (state?.timeline_revision ?? 0) || boundary.turnNumber > campaign.active_turn_number
    || (writing && boundary.turnNumber !== campaign.active_turn_number)) throw new Error("Cast boundary changed.");
}

function assertNoRemovedNames(characters: CastCharacter[], names: string[]): void {
  const terms = new Set(names.map(normalizeEntityTerm));
  if (characters.some(person => person.removed && [person.name, ...person.aliases].some(value => terms.has(normalizeEntityTerm(value))))) {
    throw new CampaignCastError("cast_character_removed");
  }
}

type TurnSource = { turnNumber: number; correctionRevision: number; narration: string; hash: string };
/**
 * Sources read while projecting one journal. A projection checks every observation and mention against
 * its turn, and a long campaign repeats the same turn hundreds of times, so each turn or world version is
 * read and hashed once per projection. Never share one across transactions: the sources can change.
 */
export type CastEvidenceSources = { turns: Map<string, Promise<TurnSource | null>>; worlds: Map<string, Promise<unknown>> };
export const createCastEvidenceSources = (): CastEvidenceSources => ({ turns: new Map(), worlds: new Map() });

export async function evidenceIsCurrent(client: DatabaseClient, scope: CastScope, campaign: Campaign, evidence: CastEvidence,
  sources: CastEvidenceSources = createCastEvidenceSources()): Promise<boolean> {
  if (evidence.kind === "user") return false;
  if (evidence.kind === "historical_world") return true;
  if (evidence.kind === "turn") {
    if (evidence.invalidated) return false;
    let pending = sources.turns.get(evidence.turnId);
    if (!pending) {
      pending = client.query(`SELECT turn_number,correction_revision,effective_narration FROM effective_turn_narrations
        WHERE turn_id=$1 AND campaign_id=$2 AND owner_user_id=$3`, [evidence.turnId, scope.campaignId, scope.ownerUserId]).then((result) => {
        const row = result.rows[0];
        return row ? { turnNumber: row.turn_number, correctionRevision: row.correction_revision, narration: row.effective_narration, hash: sha256(row.effective_narration) } : null;
      });
      sources.turns.set(evidence.turnId, pending);
    }
    const source = await pending;
    return Boolean(source && source.turnNumber === evidence.turnNumber && source.turnNumber <= campaign.active_turn_number
      && source.correctionRevision === evidence.narrationRevision && source.hash === evidence.sourceHash
      && source.narration.includes(evidence.quote));
  }
  // Retained evidence can refer to an earlier immutable version after transfer.
  // New observations are restricted to the pinned version at the write boundary.
  let content = sources.worlds.get(evidence.worldVersionId);
  if (!content) {
    content = client.query("SELECT content FROM world_versions WHERE id=$1 AND owner_user_id=$2", [evidence.worldVersionId, scope.ownerUserId]).then((result) => result.rows[0]?.content);
    sources.worlds.set(evidence.worldVersionId, content);
  }
  let value: unknown = await content;
  for (const key of evidence.sourcePath.slice(1).split("/").map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return false;
    value = (value as Record<string, unknown>)[key];
  }
  return value !== undefined && value !== null;
}

function protagonistProfile(campaign: Campaign): { name: string; aliases: string[]; profile: CastProfile } {
  const authority = characterFictionAuthority(campaign.character_profile, campaign.character_snapshot);
  const profile: CastProfile = {};
  if (authority.profile) {
    const source = authority.profile;
    const fields = ["role", "background", "personality", "motivations", "goals", "voiceAndMannerisms"] as const;
    for (const field of fields) if (source.story[field]) profile[`story.${field}`] = truncateAtBoundary(source.story[field], 2000);
    if (source.identity.pronouns) profile["identity.pronouns"] = truncateAtBoundary(source.identity.pronouns, 2000);
    const appearance = Object.values(source.appearance).flat().filter(Boolean).join("; ");
    if (appearance) profile["appearance.description"] = truncateAtBoundary(appearance, 2000);
  }
  // The player writes this name freely, so it must never make the whole cast unreadable. Aliases that are not fiction are left out.
  const valid = (value: string) => { try { validateCastFiction(value); return true; } catch { return false; } };
  const name = truncateAtBoundary(authority.name, 200);
  return { name: (valid(name) ? name : projectCastName(authority.name)) || "Unnamed character",
    aliases: (authority.profile?.identity.aliases ?? []).slice(0, 20).map((alias) => truncateAtBoundary(alias, 200)).filter(valid), profile };
}

/** Always projects retained authority. A cached profile never hides a corrected source. */
async function projectJournal(client: DatabaseClient, scope: CastScope, campaign: Campaign, state: State | null, boundary: CastBoundary,
  journal?: z.infer<typeof eventSchema>[], stateEditPrecedence?: StateEditPrecedence) {
  assertBoundary(campaign, state, boundary);
  const characterRows = (await client.query("SELECT id,origin,first_observed_turn FROM campaign_cast_characters WHERE campaign_id=$1 AND owner_user_id=$2 ORDER BY created_at,id", [scope.campaignId, scope.ownerUserId])).rows.map((row) => characterRowSchema.parse(row));
  const events = journal ?? (await client.query("SELECT id,effective_turn_number,payload,receipt,attachment FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 ORDER BY sequence", [scope.campaignId, scope.ownerUserId])).rows.map((row) => eventSchema.parse(row));
  const retractedObservationIds = activeRetractedObservationIds(events.filter(event => event.effective_turn_number <= boundary.turnNumber));
  const attachmentProjection = projectCastAttachments(events, boundary.turnNumber);
  const observations = (await client.query(`SELECT id,character_id AS "characterId",field,value,mode,
    speaker_character_id AS "speakerCharacterId",evidence,supersedes_observation_id AS "supersedesObservationId"
    FROM campaign_cast_observations WHERE campaign_id=$1 AND owner_user_id=$2 ORDER BY sequence`, [scope.campaignId, scope.ownerUserId])).rows.map((row) => castObservationSchema.parse(row));
  const sources = createCastEvidenceSources();
  const current: CastObservation[] = [];
  for (const observation of observations) {
    if (!attachmentProjection.suppressedObservationIds.has(observation.id) && castEvidenceOrder(observation.evidence)[0] <= boundary.turnNumber && await evidenceIsCurrent(client, scope, campaign, observation.evidence, sources)) current.push(observation);
  }
  // A correction invalidates a dependent supersession chain, not user edits.
  const validIds = new Set(current.map((observation) => observation.id));
  for (let changed = true; changed;) {
    changed = false;
    for (const observation of current) if (validIds.has(observation.id) && observation.supersedesObservationId && !validIds.has(observation.supersedesObservationId)) {
      validIds.delete(observation.id); changed = true;
    }
  }
  // Resolve lifecycle at the requested boundary before replaying merge-owned edits.
  const lifecycle = new Map<string, { target: string; source: string; order: number }>();
  const undoneMerges = new Set<string>();
  for (const [order, event] of events.entries()) if (event.effective_turn_number <= boundary.turnNumber) for (const { command } of event.payload) {
    if (command.kind === "merge") lifecycle.set(event.id, { target: command.characterId, source: command.sourceCharacterId, order });
    if (command.kind === "unmerge") { lifecycle.delete(command.mergeEventId); undoneMerges.add(command.mergeEventId); }
  }
  const effectiveId = (id: string): string => {
    const visited = new Set<string>();
    while (!visited.has(id)) {
      visited.add(id);
      const merge = [...lifecycle.values()].find(item => item.source === id);
      if (!merge) break;
      id = merge.target;
    }
    return id;
  };
  const people = new Map<string, CastCharacter>();
  const mentions: { characterId: string; turnNumber: number; lexical: boolean }[] = [];
  for (const event of events) for (const { command } of event.payload) if (!attachmentProjection.detachedEventIds.has(event.id) && event.effective_turn_number <= boundary.turnNumber && command.kind === "mention"
    && command.evidence.turnNumber <= boundary.turnNumber && await evidenceIsCurrent(client, scope, campaign, command.evidence, sources)) {
    if (command.kindOfMention === "lexical" && command.sourceRange && attachmentProjection.detached.some((attachment) =>
      attachment.characterId === command.characterId && attachment.sourceRanges.some((range) => castRangesOverlap(range, command.sourceRange!)))) continue;
    mentions.push({ characterId: command.characterId, turnNumber: command.evidence.turnNumber, lexical: command.kindOfMention === "lexical" });
  }
  const overrides = new Map<string, Map<string, CastOverride>>();
  const goalCutoffs = new Map<string, number>();
  const authoredEvidenceByCharacter = new Map<string, Map<string, string>>();
  const authoredEditsByCharacter = new Map<string, Set<string>>();
  for (const row of characterRows) {
    if (row.origin.kind !== "protagonist") continue;
    people.set(row.id, { id: row.id, origin: row.origin, ...protagonistProfile(campaign), pinned: false, ignored: false,
      revision: 0, firstObservedTurn: 0, lastObservedTurn: 0 });
  }
  for (const event of events) for (const stored of event.payload) {
    const command = stored.command;
    if (undoneMerges.has(event.id) && command.kind !== "merge") continue;
    if (command.kind === "detach") {
      if (event.effective_turn_number <= boundary.turnNumber) {
        const person = people.get(command.characterId);
        if (person) person.revision++;
      }
      continue;
    }
    if (command.kind === "observe" || command.kind === "mention") continue;
    if (command.kind === "create") {
      const evidence = command.evidence;
      const row = characterRows.find((row) => row.id === stored.characterId);
      if (!row || row.origin.kind === "protagonist") throw new Error("Invalid persisted cast identity.");
      let firstTurn = row.first_observed_turn;
      if (evidence && !await evidenceIsCurrent(client, scope, campaign, evidence, sources)) {
        // A later explicit correction or fresh observation can independently
        // retain the same identity. Do not resurrect the invalid earlier source.
        const supportingTurns = current.filter((item) => item.characterId === row.id && validIds.has(item.id))
          .map((item) => castEvidenceOrder(item.evidence)[0]);
        supportingTurns.push(...mentions.filter((item) => item.characterId === row.id && !item.lexical).map((item) => item.turnNumber));
        // A Learned alias is not an edit of the character: a confirmed match supports it through its mention, while that is current.
        for (const edit of events) if (edit.effective_turn_number <= boundary.turnNumber && edit.payload.some((item) =>
          item.command.kind !== "create" && item.command.kind !== "observe" && item.command.kind !== "mention" && item.command.kind !== "detach" && item.command.kind !== "learn_alias" && item.command.kind !== "forget_alias" && item.command.kind !== "seed_profile" && item.command.kind !== "edit_authored_profile" && item.command.characterId === row.id
          // The setting a character starts with is written beside its evidence. Only a player's own choice stands alone.
          && !(item.command.kind === "set_automation" && edit.payload.some((entry) => entry.command.kind !== "set_automation"))
          && !(item.command.kind === "pin" && edit.payload.some((entry) => entry.command.kind === "seed_profile" && entry.command.characterId === row.id)))) supportingTurns.push(edit.effective_turn_number);
        if (!supportingTurns.length) continue;
        firstTurn = Math.min(...supportingTurns);
      }
      if (firstTurn > boundary.turnNumber) continue;
      people.set(row.id, castCharacterSchema.parse({ id: row.id, name: command.name, aliases: command.aliases,
        origin: row.origin, profile: {}, pinned: false, ignored: false, revision: 1, firstObservedTurn: firstTurn, lastObservedTurn: firstTurn }));
      continue;
    }
    const sameEventCreate = command.kind === "seed_profile" && event.payload.some((item) => item.command.kind === "create" && item.characterId === command.characterId);
    if (event.effective_turn_number > boundary.turnNumber && !sameEventCreate) continue;
    const person = people.get(command.characterId);
    if (!person) continue;
    if (command.kind === "seed_profile") {
      if (attachmentProjection.detachedEventIds.has(event.id)) continue;
      const { kind: _kind, characterId: _characterId, ...seed } = command;
      person.originProfile = { ...seed, seedEventId: event.id };
      person.campaignProfile = structuredClone(command.profile);
      goalCutoffs.delete(person.id);
      const paths = [...castAuthoredPathSchema.options, "story.goals", "appearance.summary", "identity.aliases", "name"];
      authoredEvidenceByCharacter.set(person.id, new Map(paths.map(path => [path, event.id])));
      authoredEditsByCharacter.set(person.id, new Set());
      person.revision++;
      continue;
    }
    if (command.kind === "edit_authored_profile") {
      if (!person.originProfile || person.originProfile.seedEventId !== command.seedEventId || !person.campaignProfile) continue;
      const updated = structuredClone(person.campaignProfile) as Record<string, any>;
      const original = person.originProfile.profile as Record<string, any>;
      const sources = authoredEvidenceByCharacter.get(person.id)!;
      const editedPaths = authoredEditsByCharacter.get(person.id)!;
      for (const path of command.reset) {
        editedPaths.delete(path);
        sources.set(path, command.seedEventId);
        const [section, key] = path.split(".");
        if (key) updated[section!][key] = structuredClone(original[section!][key]);
        else updated[section!] = structuredClone(original[section!]);
      }
      for (const [path, value] of Object.entries(command.set)) {
        // The iteration order retains the most recently edited appearance component for the joined summary.
        sources.delete(path);
        editedPaths.add(path);
        sources.set(path, event.id);
        const [section, key] = path.split(".");
        if (key) updated[section!][key] = value; else updated[section!] = value;
      }
      person.campaignProfile = characterProfileSchema.parse(updated);
      const latestAppearanceEdit = [...sources].filter(([path]) => path.startsWith("appearance.") && editedPaths.has(path)).at(-1);
      sources.set("appearance.summary", latestAppearanceEdit?.[1] ?? command.seedEventId);
      if (command.restoreAuthoredGoals) {
        goalCutoffs.set(person.id, event.effective_turn_number);
        overrides.get(person.id)?.delete("story.goals");
      }
      person.revision++;
      continue;
    }
    if (command.kind === "merge" || command.kind === "unmerge") {
      const sourceId = command.kind === "merge" ? command.sourceCharacterId
        : events.find(item => item.id === command.mergeEventId)?.payload.find(item => item.command.kind === "merge")?.command;
      const source = typeof sourceId === "string" ? sourceId : sourceId?.kind === "merge" ? sourceId.sourceCharacterId : undefined;
      if (source && people.has(source)) people.get(source)!.revision++;
      person.revision++;
      continue;
    }
    if (command.kind === "set_automation") {
      person.automation = projectCastAutomation([{ kind: "set_automation", characterId: person.id, ...person.automation }, command]);
      person.revision++;
      continue;
    }
    if (command.kind === "set_starting_profile") {
      // Its content reaches the projection through protagonistProfile. Here it only counts as a change of that row.
      if (person.origin.kind !== "protagonist") throw new Error("Invalid persisted cast identity.");
      person.revision++;
      continue;
    }
    if (command.kind === "remove" || command.kind === "restore") { person.removed = command.kind === "remove"; person.revision++; continue; }
    if (command.kind === "set_point_of_view_eligible" || command.kind === "learn_alias" || command.kind === "forget_alias") {
      // A Learned alias is never visible before the turn that taught it, even if its event is stored at an earlier boundary.
      if (command.kind === "learn_alias" && (command.turnNumber > boundary.turnNumber || isConfirmationMarker(command, event.payload))) continue;
      if (applyCastPointOfViewAndAliasCommand(person, command)) person.revision++;
      continue;
    }
    const fields = overrides.get(person.id) ?? new Map<string, CastOverride>();
    if (command.kind === "override") fields.set(command.field, { field: command.field, value: command.value,
      evidence: { kind: "user", editId: event.id, effectiveTurnNumber: event.effective_turn_number } });
    if (command.kind === "clear_override") fields.delete(command.field);
    if (command.kind === "identity") {
      person.name = command.name;
      if (command.aliasChanges) {
        person.aliases = applyCastAliasDelta(person.aliases, command.aliasChanges);
      } else person.aliases = command.aliases;
    }
    if (command.kind === "pin") person.pinned = command.value;
    if (command.kind === "ignore") person.ignored = command.value;
    overrides.set(person.id, fields);
    person.revision++;
  }
  for (const person of people.values()) {
    const resolved = effectiveId(person.id);
    person.mergedIntoCharacterId = resolved === person.id ? null : resolved;
    person.removed ??= false;
    person.activeMerges = [...lifecycle.entries()].filter(([, merge]) => merge.target === person.id).map(([mergeEventId, merge]) => ({
      mergeEventId, sourceCharacterId: merge.source, sourceName: people.get(merge.source)?.name ?? "Unknown",
      canUndo: ![...lifecycle.values()].some(later => later.order > merge.order && (later.target === merge.target || later.source === merge.target || later.target === merge.source || later.source === merge.source))
    }));
  }
  const details: CastGenerationSnapshot["details"] = [];
  for (const person of people.values()) {
    const own = current.filter((observation) => (person.mergedIntoCharacterId ? observation.characterId === person.id : effectiveId(observation.characterId) === person.id) && validIds.has(observation.id))
      .map(observation => person.mergedIntoCharacterId ? observation : { ...observation, characterId: effectiveId(observation.characterId),
        speakerCharacterId: observation.speakerCharacterId ? effectiveId(observation.speakerCharacterId) : null });
    const ownMentions = mentions.filter((item) => (person.mergedIntoCharacterId ? item.characterId === person.id : effectiveId(item.characterId) === person.id) && !item.lexical);
    const lexicalMentions = mentions.filter((item) => (person.mergedIntoCharacterId ? item.characterId === person.id : effectiveId(item.characterId) === person.id) && item.lexical);
    if (!person.mergedIntoCharacterId) person.firstObservedTurn = Math.min(person.firstObservedTurn,
      ...characterRows.filter(row => effectiveId(row.id) === person.id).map(row => row.first_observed_turn));
    person.lastMentionedTurn = lexicalMentions.length ? Math.max(...lexicalMentions.map((item) => item.turnNumber)) : null;
    person.lastObservedTurn = Math.max(person.firstObservedTurn, ...own.map((observation) => castEvidenceOrder(observation.evidence)[0]), ...ownMentions.map((item) => item.turnNumber));
    person.revision += own.length + ownMentions.length;
    details.push({ characterId: person.id, observations: own, overrides: [...(overrides.get(person.id)?.values() ?? [])] });
    const ownOverrides = [...(overrides.get(person.id)?.values() ?? [])];
    if (person.campaignProfile) {
      const resolved = resolveSeededCastProfile({ profile: characterProfileSchema.parse(person.campaignProfile), observations: own, overrides: ownOverrides, retractedObservationIds, ...(stateEditPrecedence ? { stateEditPrecedence } : {}),
        ...(goalCutoffs.has(person.id) ? { restoreGoalsAfterTurn: goalCutoffs.get(person.id)! } : {}) });
      person.profile = resolved.profile; person.fieldSources = resolved.sources;
      for (const path of castAuthoredPathSchema.options) {
        const [section, key] = path.split(".");
        const raw = key ? (person.campaignProfile[section!] as Record<string, unknown>)[key] : person.campaignProfile[section!];
        if ((typeof raw === "string" && raw.trim()) || (Array.isArray(raw) && raw.length)) {
          person.fieldSources[path] = authoredEditsByCharacter.get(person.id)?.has(path) ? "campaign_edit" : "authored";
        } else person.fieldSources[path] ??= "none";
      }
    } else {
      const eligible = person.origin.kind === "protagonist" ? new Set<string>(CAST_POV_SITUATION_FIELDS) : null;
      const projected = projectCastProfile({ observations: eligible ? own.filter(item => eligible.has(item.field)) : own, overrides: eligible ? ownOverrides.filter(item => eligible.has(item.field)) : ownOverrides, retractedObservationIds, ...(stateEditPrecedence ? { stateEditPrecedence } : {}) });
      person.profile = eligible ? { ...person.profile, ...projected } : projected;
      if (person.activeMerges?.length && !ownOverrides.some(item => item.field === "appearance.description")) {
        const superseded = new Set(own.map(item => item.supersedesObservationId).filter(Boolean));
        const latest = own.filter(item => item.field === "appearance.description" && item.mode === "fact" && !superseded.has(item.id) && !retractedObservationIds.has(item.id))
          .sort((a, b) => { const left = castEvidenceOrder(a.evidence), right = castEvidenceOrder(b.evidence); return left[0] - right[0] || left[1] - right[1]; }).at(-1);
        if (latest) person.profile["appearance.description"] = latest.value;
      }
      const overridden = new Set(ownOverrides.filter(item => stateEditPrecedence === "locked" || stateEditReplacement(item, own, retractedObservationIds) === null).map(item => item.field));
      if (!eligible || Object.keys(projected).length) {
        person.fieldSources = Object.fromEntries(Object.keys(projected).map(field => [field, overridden.has(field as CastOverride["field"]) ? "override" : "observation"]));
      }
    }
    validateCastFiction(person.name);
    person.aliases.forEach(validateCastFiction);
  }
  return { people, details, retractedObservationIds, authoredEvidenceByCharacter, observationOrder: new Map(observations.map((item, index) => [item.id, index])), goalCutoffs, journal: events };
}

async function snapshotProjection(client: DatabaseClient, scope: CastScope, campaign: Campaign, state: State | null, boundary: CastBoundary, stateEditPrecedence?: StateEditPrecedence) {
  const { people, ...projection } = await projectJournal(client, scope, campaign, state, boundary, undefined, stateEditPrecedence);
  const snapshot = castSnapshotSchema.parse({ revision: state?.revision ?? 0, boundary, characters: [...people.values()] });
  return { ...projection, snapshot };
}

async function previewUnmerge(client: DatabaseClient, scope: CastScope, campaign: Campaign, state: State,
  projection: Awaited<ReturnType<typeof snapshotProjection>>, targetId: string, mergeEventId: string,
  invalidCode: "cast_invalid_request" | "cast_merge_invalid") {
  const { snapshot: before, journal } = projection;
  const target = before.characters.find(person => person.id === targetId);
  if (target?.removed) throw new CampaignCastError("cast_character_removed");
  const merge = target?.activeMerges?.find(item => item.mergeEventId === mergeEventId && item.canUndo);
  const source = before.characters.find(person => person.id === merge?.sourceCharacterId);
  if (!target || !source || !merge) throw new CampaignCastError(invalidCode);
  const eventId = randomUUID(), revision = state.revision + 1;
  const hypothetical = eventSchema.parse({ id: eventId, effective_turn_number: before.boundary.turnNumber,
    payload: [{ command: { kind: "unmerge", characterId: targetId, mergeEventId } }],
    receipt: { eventId, revision, characterIds: [], observationIds: [] } });
  const { people } = await projectJournal(client, scope, campaign, { ...state, revision }, before.boundary, [...journal, hypothetical]);
  return castUnmergePreviewSchema.parse({ target: people.get(targetId), source: people.get(source.id),
    revision: before.revision, boundary: before.boundary, expectedCharacterRevision: target.revision, expectedSourceCharacterRevision: source.revision });
}

function reviewedUndoIdentity(target: CastCharacter, reviewed: string[] | undefined): CastCommand[] {
  if (!reviewed) {
    if (target.aliases.length > 20) throw new CampaignCastError("cast_merge_invalid");
    return [];
  }
  const selected = new Set(reviewed.map(normalizeEntityTerm));
  if (selected.size !== reviewed.length || reviewed.some(alias => !target.aliases.includes(alias))) throw new CampaignCastError("cast_merge_invalid");
  if (target.aliases.length <= 20) {
    if (target.aliases.some(alias => !reviewed.includes(alias))) throw new CampaignCastError("cast_merge_invalid");
    return [];
  }
  const identity = { kind: "identity" as const, characterId: target.id, name: target.name };
  if (!target.activeMerges?.length) return [{ ...identity, aliases: reviewed }];
  // An earlier active merge may later restore more aliases. Record only these
  // exclusions, so undoing that merge still replays them independently. Both
  // the pre-merge target and subsequent edits contribute at most 20 aliases.
  const commands: CastCommand[] = [];
  let remaining = target.aliases;
  const excluded = castAliasDelta(remaining, reviewed).removed;
  for (let offset = 0; offset < excluded.length; offset += 20) {
    const aliasChanges = { added: [], removed: excluded.slice(offset, offset + 20) };
    remaining = applyCastAliasDelta(remaining, aliasChanges);
    commands.push({ ...identity, aliases: remaining, aliasChanges });
  }
  return commands;
}

async function snapshot(client: DatabaseClient, scope: CastScope, campaign: Campaign, state: State | null, boundary: CastBoundary): Promise<CastSnapshot> {
  return (await snapshotProjection(client, scope, campaign, state, boundary)).snapshot;
}

/**
 * Add or remove one Non-character rule. Both are idempotent by normalized phrase, so neither needs revision fences.
 * An added phrase must not be a known name anywhere in the campaign or its world: the rule could never apply.
 */
async function changeNonCharacterRules(pool: DatabasePool, editingEnabled: boolean, rawScope: CastScope, rawRequest: unknown, action: "add" | "remove"): Promise<NonCharacterRuleList> {
  const scope = castScopeSchema.parse(rawScope), { phrase } = nonCharacterRuleRequestSchema.parse(rawRequest);
  return withTransaction(pool, async (client) => {
    const campaign = await lockCampaign(client, scope);
    if (!editingEnabled) throw new CampaignCastError("cast_editing_disabled");
    const key = normalizeNonCharacterPhrase(phrase);
    const { nonCharacterRules: rules } = await readCampaignMatchingSettings(client, scope);
    const stored = rules.some(rule => normalizeNonCharacterPhrase(rule) === key);
    if (stored === (action === "add")) return { rules };
    if (action === "add") {
      if (rules.length >= NON_CHARACTER_RULE_LIMIT) throw new CampaignCastError("cast_invalid_request");
      const state = await initialize(client, scope, campaign);
      const known = await readCastKnownNames(client, scope, await snapshot(client, scope, campaign, state, { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision }));
      if (!isBlockedByNonCharacterRule(phrase, [phrase], known)) throw new CampaignCastError("cast_non_character_known_name");
    }
    const next = action === "add" ? [...rules, phrase] : rules.filter(rule => normalizeNonCharacterPhrase(rule) !== key);
    await client.query("UPDATE campaigns SET non_character_rules=$3::jsonb WHERE id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId, JSON.stringify(next)]);
    return { rules: next };
  });
}

/** Reader-only: photo links live outside the journal, so write receipts never carry them. A link whose character is absent is ignored. A merged character shows its target's photo. */
async function withCastPhotos(client: DatabaseClient, scope: CastScope, value: CastSnapshot): Promise<CastSnapshot> {
  const photos = new Map((await readCastPhotos(client, scope)).map(photo => [photo.characterId, photo]));
  if (!photos.size) return value;
  const mergedInto = new Map(value.characters.map(person => [person.id, person.mergedIntoCharacterId]));
  const shownAs = (id: string) => { const seen = new Set<string>(); for (let next = mergedInto.get(id); next && !seen.has(next); next = mergedInto.get(next)) { seen.add(next); id = next; } return id; };
  return { ...value, characters: value.characters.map(person => {
    const photo = photos.get(shownAs(person.id));
    return photo ? { ...person, photo: { assetId: photo.assetId, source: photo.source } } : person;
  }) };
}

function eligibleDraftObservations(observations: CastObservation[], retractedObservationIds: ReadonlySet<string>): CastObservation[] {
  const superseded = new Set(observations.flatMap(item => item.supersedesObservationId ? [item.supersedesObservationId] : []));
  return observations.filter(item => !superseded.has(item.id) && !retractedObservationIds.has(item.id));
}

async function collectDraftEvidence(client: DatabaseClient, scope: CastScope, boundary: CastBoundary, character: CastCharacter,
  observations: CastObservation[], retractedObservationIds: ReadonlySet<string>): Promise<import("../../contracts/src/campaign-cast.js").CastDraftPreviewResponse["evidence"]> {
  const candidates = eligibleDraftObservations(observations, retractedObservationIds).reverse().filter(item => item.evidence.kind === "turn" && item.mode === "fact" && item.speakerCharacterId === null).slice(0, 40);
  const events = (await client.query("SELECT id,effective_turn_number,payload,receipt,attachment FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND effective_turn_number <= $3 ORDER BY sequence DESC", [scope.campaignId, scope.ownerUserId, boundary.turnNumber])).rows.map(row => eventSchema.parse(row));
  const attachments = projectCastAttachments([...events].reverse(), boundary.turnNumber);
  const mentions: { eventId: string; evidence: Extract<CastEvidence, { kind: "turn" }>; range?: import("../../contracts/src/campaign-cast.js").CastSourceRange; allRanges?: import("../../contracts/src/campaign-cast.js").CastSourceRange[] }[] = [];
  for (const event of events) {
    if (attachments.detachedEventIds.has(event.id)) continue;
    for (const { command } of event.payload) if (!event.attachment && command.kind === "mention" && command.characterId === character.id && command.evidence.kind === "turn" && !command.evidence.invalidated) {
      if (command.sourceRange && attachments.detached.some(item => item.characterId === character.id && item.sourceRanges.some(range => castRangesOverlap(range, command.sourceRange!)))) continue;
      mentions.push({ eventId: event.id, evidence: command.evidence, ...(command.sourceRange ? { range: command.sourceRange } : {}) });
    }
    const attachment = attachments.active.find(item => item.eventId === event.id && item.characterId === character.id);
    if (attachment) for (const range of attachment.sourceRanges) mentions.push({ eventId: event.id, range, allRanges: attachment.sourceRanges,
      evidence: { kind: "turn", turnId: range.turnId, turnNumber: event.effective_turn_number, narrationRevision: range.narrationRevision, sourceHash: range.sourceHash, paragraphId: range.paragraphId, quote: "" } });
    if (mentions.length >= 40) break;
  }
  if (!candidates.length && !mentions.length) return [];
  const ids = [...new Set([...candidates.flatMap(item => item.evidence.kind === "turn" ? [item.evidence.turnId] : []), ...mentions.flatMap(item => [item.evidence.turnId, ...(item.allRanges ?? []).map(range => range.turnId)])])];
  const rows = (await client.query(`SELECT turn_id,turn_number,correction_revision,effective_narration FROM effective_turn_narrations
    WHERE turn_id=ANY($1::uuid[]) AND campaign_id=$2 AND owner_user_id=$3`, [ids, scope.campaignId, scope.ownerUserId])).rows;
  const byTurn = new Map(rows.map(row => [row.turn_id, row]));
  const evidence: import("../../contracts/src/campaign-cast.js").CastDraftPreviewResponse["evidence"] = [];
  let size = 0;
  const overlapsRetraction = (source: Extract<CastEvidence, { kind: "turn" }>, paragraph: string, span: { start: number; end: number }) => observations.some(observation => {
    const retracted = observation.evidence;
    if (!retractedObservationIds.has(observation.id) || retracted.kind !== "turn" || retracted.turnId !== source.turnId
      || retracted.narrationRevision !== source.narrationRevision || retracted.sourceHash !== source.sourceHash || retracted.paragraphId !== source.paragraphId || !retracted.quote) return false;
    for (let start = paragraph.indexOf(retracted.quote); start >= 0; start = paragraph.indexOf(retracted.quote, start + 1)) {
      if (start < span.end && start + retracted.quote.length > span.start) return true;
    }
    return false;
  });
  for (const observation of candidates) {
    const e = observation.evidence;
    if (e.kind !== "turn") continue;
    const row = byTurn.get(e.turnId);
    if (!row || row.turn_number !== e.turnNumber || row.correction_revision !== e.narrationRevision || sha256(row.effective_narration) !== e.sourceHash) continue;
    const source = buildCastDiscoverySource({ scope, timelineRevision: boundary.timelineRevision, turnId: e.turnId, turnNumber: e.turnNumber, narrationRevision: e.narrationRevision, narration: row.effective_narration });
    const paragraph = source.paragraphs.find(item => item.id === e.paragraphId)?.text;
    if (!paragraph || !supportsCastDraftFact({ paragraph, quote: e.quote, names: [character.name, ...character.aliases], field: observation.field, value: observation.value })) continue;
    const start = paragraph.indexOf(e.quote);
    if (start < 0 || size + e.quote.length > 24000 || overlapsRetraction(e, paragraph, { start, end: start + e.quote.length })) continue;
    evidence.push({ evidenceId: observation.id, characterId: character.id, turnId: e.turnId, turnNumber: e.turnNumber, narrationRevision: e.narrationRevision, sourceHash: e.sourceHash, paragraphId: e.paragraphId, start, end: start + e.quote.length, quote: e.quote });
    size += e.quote.length;
  }
  for (const mention of mentions) {
    const e = mention.evidence, row = byTurn.get(e.turnId);
    if (mention.allRanges?.some(range => { const row = byTurn.get(range.turnId); return !row || row.turn_number > boundary.turnNumber || row.correction_revision !== range.narrationRevision || sha256(row.effective_narration) !== range.sourceHash; })) continue;
    if (!row || row.turn_number > boundary.turnNumber || row.correction_revision !== e.narrationRevision || sha256(row.effective_narration) !== e.sourceHash) continue;
    const source = buildCastDiscoverySource({ scope, timelineRevision: boundary.timelineRevision, turnId: e.turnId, turnNumber: row.turn_number, narrationRevision: e.narrationRevision, narration: row.effective_narration });
    const paragraph = source.paragraphs.find(item => item.id === e.paragraphId)?.text;
    if (!paragraph || (mention.range ? !paragraph.slice(mention.range.start, mention.range.end).trim() : !paragraph.includes(e.quote))) continue;
    const span = extractCastDraftFactSpan(paragraph, [character.name, ...character.aliases]);
    if (!span || span.quote.length > 1000 || size + span.quote.length > 24000 || evidence.some(item => item.evidenceId === mention.eventId)) continue;
    if (overlapsRetraction(e, paragraph, span)) continue;
    evidence.push({ evidenceId: mention.eventId, characterId: character.id, turnId: e.turnId, turnNumber: row.turn_number, narrationRevision: e.narrationRevision, sourceHash: e.sourceHash, paragraphId: e.paragraphId, ...span });
    size += span.quote.length;
  }
  return evidence.sort((a, b) => b.turnNumber - a.turnNumber).slice(0, 40);
}

/**
 * Lock-free. One character's situation fields (the Starting Character's by default) at `boundary` under "yield" precedence (D35), each dated by its
 * evidence. Null when that character has no cast row. A value with no Observation or State Edit behind it
 * (such as a profile mirror) is left out.
 */
export async function readPointOfViewSituationWithClient(client: DatabaseClient, rawScope: CastScope,
  options: { boundary: CastBoundary; characterId?: string }): Promise<PointOfViewSituation | null> {
  const scope = castScopeSchema.parse(rawScope), boundary = castBoundarySchema.parse(options.boundary);
  const campaign = await readCampaign(client, scope), state = await readState(client, scope);
  const projected = await snapshotProjection(client, scope, campaign, state, boundary, "yield");
  const person = projected.snapshot.characters.find(item => options.characterId === undefined ? item.origin.kind === "protagonist" : item.id === options.characterId);
  return person ? pointOfViewSituation(projected, person, boundary) : null;
}

/** Lock-free. The current cast as the prompt reads it, and each character's situation from the same projection. */
export async function readPointOfViewCastWithClient(client: DatabaseClient, rawScope: CastScope) {
  const scope = castScopeSchema.parse(rawScope);
  const campaign = await readCampaign(client, scope), state = await readState(client, scope);
  const boundary = { turnNumber: campaign.active_turn_number, timelineRevision: state?.timeline_revision ?? 0 };
  const projected = await snapshotProjection(client, scope, campaign, state, boundary, "yield");
  return { activeTurnNumber: campaign.active_turn_number, startingAuthority: characterFictionAuthority(campaign.character_profile, campaign.character_snapshot),
    characters: projected.snapshot.characters, situation: (person: CastCharacter) => pointOfViewSituation(projected, person, boundary) };
}

/** The latest fact that holds a projected value. Mirrors projectCastProfile: a superseded death (or user-evidenced status) still holds the status. */
function currentFieldObservation(observations: readonly CastObservation[], retracted: ReadonlySet<string>, field: string, value: string): CastObservation | undefined {
  const superseded = new Set(observations.flatMap(item => item.supersedesObservationId ? [item.supersedesObservationId] : []));
  return observations.filter(item => item.field === field && (item.value === value || isCastFeatureList(field)) && item.mode === "fact" && !retracted.has(item.id)
    && (!superseded.has(item.id) || field === "state.status" && (item.value === "dead" || item.evidence.kind === "user")))
    .sort((a, b) => { const left = castEvidenceOrder(a.evidence), right = castEvidenceOrder(b.evidence); return left[0] - right[0] || left[1] - right[1]; }).at(-1);
}

function pointOfViewSituation(projected: Awaited<ReturnType<typeof snapshotProjection>>, person: CastCharacter, boundary: CastBoundary): PointOfViewSituation {
  const detail = projected.details.find(item => item.characterId === person.id);
  const observations = detail?.observations ?? [];
  const fields: PointOfViewSituation["fields"] = [];
  for (const field of CAST_POV_SITUATION_FIELDS) {
    const raw = person.profile[field], source = person.fieldSources?.[field];
    if (raw === undefined) continue;
    let evidence: CastEvidence | undefined;
    if (source === "override") evidence = detail?.overrides.find(item => item.field === field)?.evidence;
    if (source === "observation") evidence = currentFieldObservation(observations, projected.retractedObservationIds, field, raw)?.evidence;
    const value = projectCastFictionText(raw);
    if (!value || (evidence?.kind !== "turn" && evidence?.kind !== "user")) continue;
    fields.push({ field, value, source: evidence.kind === "user" ? "user_edit" : "observation", turnNumber: castEvidenceOrder(evidence)[0] });
  }
  return pointOfViewSituationSchema.parse({ version: POINT_OF_VIEW_SITUATION_VERSION, characterId: person.id,
    name: projectCastFictionText(person.name, 200) || "Unnamed character", asOfTurn: boundary.turnNumber, fields });
}

const STRUCTURED_APPEARANCE = [["appearance.ancestryOrSpecies", "ancestry or species"], ["appearance.apparentAge", "apparent age"], ["appearance.genderPresentation", "gender presentation"],
  ["appearance.build", "build"], ["appearance.skinOrComplexion", "skin"], ["appearance.face", "face"], ["appearance.eyes", "eyes"], ["appearance.hair", "hair"],
  ["appearance.distinguishingFeatures", "distinguishing features"], ["appearance.otherVisualDetails", "other details"]] as const satisfies readonly (readonly [CastTrackedField, string])[];

/** Caller owns the transaction. Lock and read retained authority without initializing cast rows. */
export async function captureCastGenerationSnapshotWithClient(client: DatabaseClient, rawScope: CastScope,
  options: { discoveryEnabled: boolean; boundary?: CastBoundary; turnNumber?: number; version?: CastGenerationSnapshot["version"]; contextProtocol?: StoryMemoryPolicySnapshot["contextProtocol"]; pointOfViewCharacterId?: string }): Promise<{ snapshot: CastGenerationSnapshot; fingerprint: string; pointOfViewCharacter?: CastCharacter }> {
  const scope = castScopeSchema.parse(rawScope);
  const campaign = await lockCampaign(client, scope), state = await readState(client, scope);
  const boundary = options.boundary ?? { turnNumber: options.turnNumber ?? campaign.active_turn_number, timelineRevision: state?.timeline_revision ?? 0 };
  const precedence: StateEditPrecedence = usesYieldingStateEdits(options.contextProtocol) ? "yield" : "locked";
  const projected = await snapshotProjection(client, scope, campaign, state, boundary, precedence);
  const status = await readCastDiscoveryStatus(client, scope, options.discoveryEnabled, projected.snapshot);
  const coverageStartTurn = status.coverageStartTurn !== null && status.coverageStartTurn <= boundary.turnNumber ? status.coverageStartTurn : null;
  const trackedThroughTurn = coverageStartTurn === null || status.trackedThroughTurn === null ? null : Math.min(status.trackedThroughTurn, boundary.turnNumber);
  const modern = options.version !== undefined && options.version !== "cast-context-v1";
  const fictionFields = options.version === "cast-context-v3" ? castContextStatusFictionFieldSchema : castContextFictionFieldSchema;
  // After a switch the Starting Character can be sent as a Supporting Character. Its authored fields live in the campaign
  // profile and have no journal evidence, so they are captured here with the profile revision as their source.
  const starting = options.pointOfViewCharacterId === undefined ? undefined : {
    authority: characterFictionAuthority(campaign.character_profile, campaign.character_snapshot),
    evidenceId: `starting-profile:${campaign.character_profile_revision}`
  };
  const fiction = modern ? projected.snapshot.characters.filter(person => !person.removed && !person.mergedIntoCharacterId).map(person => {
    const detail = projected.details.find(item => item.characterId === person.id)!;
    const authoredEvidence = projected.authoredEvidenceByCharacter.get(person.id);
    const authoredSource = (path: string) => (path === "appearance.summary"
      ? Object.entries(person.fieldSources ?? {}).some(([key, source]) => key.startsWith("appearance.") && source === "campaign_edit")
      : person.fieldSources?.[path as keyof typeof person.fieldSources] === "campaign_edit") ? "campaign_edit" : "authored";
    const sourceId = (id: string | undefined, path: string) => id ? `${id}:${path}` : undefined;
    const fields: { field: string; value: string; source: string; evidenceKind?: "turn" | "user" | "world" | "historical_world"; evidenceId?: string; effectiveTurn?: number; truncated?: true }[] = [];
    const add = (field: string, raw: unknown, source: string, evidenceId?: string, effectiveTurn?: number, evidenceKind?: "turn" | "user" | "world" | "historical_world") => {
      const value = projectCastFictionText(raw);
      if (value && evidenceId) fields.push({ field, value, source, ...(evidenceKind ? { evidenceKind } : {}), ...(evidenceId ? { evidenceId } : {}), ...(effectiveTurn !== undefined ? { effectiveTurn } : {}) });
    };
    for (const [field, raw] of Object.entries(person.profile)) {
      // Tracked fields outside this version's fiction enum are not captured. Only v3 takes state.status; widening v2 would break rollback.
      if (!fictionFields.safeParse(field).success) continue;
      const override = detail.overrides.find(item => item.field === field);
      const source: string = person.fieldSources?.[field as keyof typeof person.fieldSources] ?? (override ? "override" : "observation");
      const value = raw;
      const observation = currentFieldObservation(detail.observations, projected.retractedObservationIds, field, value);
      const evidence = source === "override" ? override?.evidence : source === "observation" ? observation?.evidence : undefined;
      if (starting && person.origin.kind === "protagonist" && !person.fieldSources?.[field as keyof typeof person.fieldSources]) {
        // The appearance summary below replaces this mirror of the same profile.
        if (field !== "appearance.description") add(field, value, "authored", sourceId(starting.evidenceId, field));
        continue;
      }
      const evidenceId = sourceId(evidence?.kind === "user" ? evidence.editId : source === "observation" ? observation?.id : authoredEvidence?.get(field), field);
      add(field, value, source, evidenceId, evidence ? castEvidenceOrder(evidence)[0] : undefined, evidence?.kind);
      if (field === "story.goals" && source === "override" && value.trim().length > 600) { const sent = fields.at(-1); if (sent?.field === field) sent.truncated = true; }
    }
    const isStarting = starting !== undefined && person.origin.kind === "protagonist";
    if (options.version === "cast-context-v3" && !isStarting && !person.campaignProfile) {
      // Without an authored profile, the recorded looks are single fields. They are sent as the one summary that authored looks use.
      const looks = STRUCTURED_APPEARANCE.flatMap(([field, label]) => {
        const value = projectCastFictionText(person.profile[field]), override = detail.overrides.find(item => item.field === field);
        if (override?.evidence.kind === "user") return value ? [{ text: `${label}: ${value}`, evidence: override.evidence, id: override.evidence.editId, edited: true }] : [];
        const observation = currentFieldObservation(detail.observations, projected.retractedObservationIds, field, person.profile[field] ?? "");
        return value && observation ? [{ text: `${label}: ${value}`, evidence: observation.evidence, id: observation.id, edited: false }] : [];
      });
      const latest = [...looks].sort((left, right) => castEvidenceOrder(left.evidence)[0] - castEvidenceOrder(right.evidence)[0]).at(-1);
      // One value has one authority. It is the player's only when the player wrote all of it.
      if (latest) add("appearance.summary", looks.map(item => item.text).join("; "), looks.every(item => item.edited) ? "override" : "observation",
        sourceId(latest.id, "appearance.summary"), castEvidenceOrder(latest.evidence)[0], latest.evidence.kind);
    }
    const profile = isStarting ? starting.authority.profile : person.campaignProfile;
    if (profile) {
      const addAuthored = (path: string, value: unknown) => isStarting ? add(path, value, "authored", sourceId(starting.evidenceId, path))
        : add(path, value, authoredSource(path), sourceId(authoredEvidence?.get(path), path));
      const appearance = ["ancestryOrSpecies", "apparentAge", "genderPresentation", "build", "skinOrComplexion", "face", "eyes", "hair", "distinguishingFeatures", "clothing", "equipmentAndAccessories", "otherVisualDetails"].flatMap(key => { const value = (profile.appearance as Record<string, unknown>)[key]; return Array.isArray(value) ? value : [value]; }).map(value => projectCastFictionText(value, 20_000)).filter(Boolean).join(", ");
      addAuthored("appearance.summary", appearance);
      for (const key of ["keyRelationships", "fearsAndConflicts", "narrativeHooks", "otherGuidance"] as const) addAuthored(`story.${key}`, profile.story[key]);
      addAuthored("unclassifiedNotes", profile.unclassifiedNotes);
    } else if (isStarting) add("legacyGuidance", starting.authority.characterText, "authored", sourceId(starting.evidenceId, "legacyGuidance"));
    return { characterId: person.id, fields };
  }) : undefined;
  const visible = projected.snapshot.characters.filter(person => !person.removed && !person.mergedIntoCharacterId)
    .map(({ removed, mergedIntoCharacterId, activeMerges, ...person }) => person);
  const visibleIds = new Set(visible.map(person => person.id));
  const characters = modern ? visible.map(person => {
    const { originProfile: _origin, campaignProfile: _profile, ...rest } = person;
    const profile = Object.fromEntries(Object.entries(person.profile).map(([key, value]) => [key, projectCastFictionText(value)]).filter(([, value]) => value));
    const origin = person.origin.kind === "world" || person.origin.kind === "historical_world"
      ? { ...person.origin, entityId: projectCastFictionText(person.origin.entityId, 200) || "unknown" }
      : person.origin.kind === "protagonist" ? { ...person.origin, selectedCharacterId: person.origin.selectedCharacterId === null ? null : projectCastFictionText(person.origin.selectedCharacterId, 200) || "unknown" }
        : person.origin;
    return { ...rest, origin, name: projectCastFictionText(person.name, 200) || "Unnamed character", aliases: person.aliases.map(alias => projectCastFictionText(alias, 200)).filter(Boolean), profile };
  }) : visible;
  const value = castGenerationSnapshotSchema.parse({ ...projected.snapshot, characters, ...(fiction ? { fiction } : {}), ...(!modern ? { retractedObservationIds: [...projected.retractedObservationIds].sort() } : {}), version: options.version ?? "cast-context-v1", scope,
    worldVersionId: campaign.world_version_id, coverageStartTurn, trackedThroughTurn,
    discoveryStatus: !options.discoveryEnabled ? "off" : trackedThroughTurn === boundary.turnNumber ? "current"
      : status.state === "failed" && status.firstGap && status.firstGap.turnNumber <= boundary.turnNumber ? "failed" : "pending",
    details: projected.details.filter(detail => visibleIds.has(detail.characterId)).map((detail) => modern ? { characterId: detail.characterId, observations: [], overrides: [] } : ({ ...detail, observations: detail.observations.filter(observation => !observation.speakerCharacterId || visibleIds.has(observation.speakerCharacterId)).map((observation) => ({ ...observation,
      evidence: observation.evidence.kind === "world" && observation.evidence.worldVersionId !== campaign.world_version_id
        ? { kind: "historical_world", sourceWorldVersionId: observation.evidence.worldVersionId, sourcePath: observation.evidence.sourcePath }
        : observation.evidence })) })) });
  // The captured snapshot drops campaign profiles, so the chosen character's complete row is returned beside it.
  const pointOfViewCharacter = options.pointOfViewCharacterId === undefined ? undefined : visible.find(person => person.id === options.pointOfViewCharacterId);
  return { snapshot: value, fingerprint: castGenerationSnapshotFingerprint(value), ...(pointOfViewCharacter ? { pointOfViewCharacter } : {}) };
}

async function cacheSnapshot(client: DatabaseClient, scope: CastScope, value: CastSnapshot): Promise<void> {
  await client.query("DELETE FROM campaign_cast_profiles WHERE campaign_id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId]);
  for (const person of value.characters) if (person.origin.kind !== "protagonist") {
    await client.query(`INSERT INTO campaign_cast_profiles(owner_user_id,campaign_id,character_id,revision,profile)
      VALUES($1,$2,$3,$4,$5)`, [scope.ownerUserId, scope.campaignId, person.id, value.revision, JSON.stringify(person.profile)]);
  }
}

/** Project the cast, now or at an earlier turn, without taking locks or initializing state. */
export async function readCastSnapshotWithClient(client: DatabaseClient, scope: CastScope, turnNumber?: number): Promise<CastSnapshot> {
  return (await readCastProjection(client, scope, turnNumber)).snapshot;
}

/**
 * Each character's status from evidence up to a turn. A merged character has its target's. This is not the snapshot at
 * that turn: a character added later can still be in an older source.
 */
export async function readCastStatusesAtWithClient(client: DatabaseClient, scope: CastScope, turnNumber: number): Promise<Map<string, string>> {
  const { snapshot: cast, details, retractedObservationIds } = await readCastProjection(client, scope);
  const until = <T extends { field: string; evidence: CastEvidence }>(items: readonly T[]) => items.filter((item) => item.field === "state.status" && castEvidenceOrder(item.evidence)[0] <= turnNumber);
  const statuses = new Map(details.map((item) => [item.characterId, projectCastProfile({ observations: until(item.observations), overrides: until(item.overrides), retractedObservationIds })["state.status"]]));
  return new Map(cast.characters.flatMap((person) => {
    const status = statuses.get(person.mergedIntoCharacterId ?? person.id);
    return status ? [[person.id, status] as const] : [];
  }));
}

/**
 * What each character wore as of one turn: the recorded clothing, or else what they usually wear. Under `outfit_v3` a turn says what
 * came and went, so this is what it changes.
 */
export async function readCastOutfitsAtWithClient(client: DatabaseClient, scope: CastScope, turnNumber: number): Promise<Map<string, string>> {
  const { cast, recordedAt } = await readClothingRecords(client, scope), recorded = recordedAt(turnNumber);
  const starting = (await client.query<{ character_profile: unknown; character_snapshot: unknown }>(`SELECT starting.character_profile, campaign.character_snapshot FROM campaigns campaign
    JOIN campaign_starting_profiles starting ON starting.campaign_id=campaign.id AND starting.owner_user_id=campaign.owner_user_id
    WHERE campaign.id=$1 AND campaign.owner_user_id=$2`, [scope.campaignId, scope.ownerUserId])).rows[0];
  const usually = (person: CastCharacter) => (person.origin.kind === "protagonist"
    ? effectiveCampaignCharacter(starting?.character_profile, starting?.character_snapshot).profile : castCharacterAuthority(person).profile)?.appearance.clothing;
  return new Map(cast.characters.flatMap((person) => {
    const target = cast.characters.find((other) => other.id === person.mergedIntoCharacterId) ?? person;
    const clothing = projectCastFictionText(recorded.get(target.id)?.text || usually(target) || "", 2000);
    return clothing ? [[person.id, clothing] as const] : [];
  }));
}

/** The recorded clothing of a character as of one turn, with the turn that it comes from. `edited`: a person wrote it. */
export type CastClothingRecord = Readonly<{ text: string; turnNumber: number; edited: boolean }>;
/** The answer reads any turn, because a picture needs what people wore before a turn and what was written during it. */
export async function readCastClothingRecordsWithClient(client: DatabaseClient, scope: CastScope): Promise<(turnNumber: number) => Map<string, CastClothingRecord>> {
  const { cast, recordedAt } = await readClothingRecords(client, scope);
  return (turnNumber) => {
    const recorded = recordedAt(turnNumber);
    return new Map(cast.characters.flatMap((person) => {
      const record = recorded.get(person.mergedIntoCharacterId ?? person.id);
      return record ? [[person.id, record] as const] : [];
    }));
  };
}

async function readClothingRecords(client: DatabaseClient, scope: CastScope) {
  const { snapshot: cast, details, retractedObservationIds } = await readCastProjection(client, scope);
  const until = <T extends { field: string; evidence: CastEvidence }>(items: readonly T[], turnNumber: number) => items.filter((item) => item.field === "state.clothing" && castEvidenceOrder(item.evidence)[0] <= turnNumber);
  const recordedAt = (turnNumber: number) => new Map(details.flatMap((item) => {
    const observations = until(item.observations, turnNumber), overrides = until(item.overrides, turnNumber);
    const text = projectCastProfile({ observations, overrides, retractedObservationIds })["state.clothing"];
    // The value does not say where it comes from, so this is the newest entry that has it.
    const sources = [...observations.filter((entry) => !retractedObservationIds.has(entry.id)), ...overrides].filter((entry) => entry.value === text).map((entry) => entry.evidence);
    const newest = sources.sort((a, b) => castEvidenceOrder(a)[0] - castEvidenceOrder(b)[0] || Number(a.kind === "user") - Number(b.kind === "user")).at(-1);
    return text && newest ? [[item.characterId, { text, turnNumber: castEvidenceOrder(newest)[0], edited: newest.kind === "user" }] as const] : [];
  }));
  return { cast, recordedAt };
}

/** The current cast and its journal, without a lock or a write. */
async function readCastProjection(client: DatabaseClient, scope: CastScope, turnNumber?: number) {
  const campaign = await readCampaign(client, scope), state = await readState(client, scope);
  return snapshotProjection(client, scope, campaign, state, { turnNumber: turnNumber ?? campaign.active_turn_number, timelineRevision: state?.timeline_revision ?? 0 });
}

/** Lifecycle callers already own a transaction; never open a nested pool transaction. */
export async function initializeCastWithClient(client: DatabaseClient, rawScope: CastScope): Promise<CastSnapshot> {
  const scope = castScopeSchema.parse(rawScope), campaign = await lockCampaign(client, scope);
  const state = await initialize(client, scope, campaign);
  return snapshot(client, scope, campaign, state, { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision });
}

export async function rebuildCastWithClient(client: DatabaseClient, scope: CastScope, turnNumber?: number): Promise<CastSnapshot> {
  const campaign = await lockCampaign(client, scope), state = await readState(client, scope);
  const value = await snapshot(client, scope, campaign, state,
    { turnNumber: turnNumber ?? campaign.active_turn_number, timelineRevision: state?.timeline_revision ?? 0 });
  if (turnNumber === undefined) {
    await cacheSnapshot(client, scope, value);
    await refreshCastChronicleMetadata(client, scope, value);
  }
  return value;
}

async function assertSupportingCharacter(client: DatabaseClient, scope: CastScope, id: string, allowProtagonistEvidence = false): Promise<void> {
  const result = await client.query("SELECT origin FROM campaign_cast_characters WHERE id=$1 AND campaign_id=$2 AND owner_user_id=$3", [id, scope.campaignId, scope.ownerUserId]);
  if (!result.rows[0]) throw new Error("Cast character not found.");
  if (!allowProtagonistEvidence && castOriginSchema.parse(result.rows[0].origin).kind === "protagonist") throw new Error("Use the existing protagonist profile authority.");
}

async function applyCommand(client: DatabaseClient, scope: CastScope, campaign: Campaign, eventId: string, boundary: CastBoundary, stored: StoredCommand, trustedAuthored = false, earliestEvidenceTurn?: number): Promise<void> {
  const command = stored.command;
  if (command.kind === "create") {
    if (command.origin.kind === "historical_world" || command.evidence?.kind === "historical_world") throw new Error("Historical provenance is import-only.");
    if (command.origin.kind === "protagonist") throw new Error("Protagonist identity is initialized by the server.");
    validateCastFiction(command.name); command.aliases.forEach(validateCastFiction);
    if (command.origin.kind === "manual" && command.evidence) throw new Error("Manual identity evidence is the server event.");
    if (command.origin.kind === "discovered" && command.evidence?.kind !== "turn") throw new Error("Discovered identity requires accepted turn evidence.");
    if (command.origin.kind !== "manual" && (!command.evidence || !await evidenceIsCurrent(client, scope, campaign, command.evidence))) throw new Error("Invalid cast identity evidence.");
    if (command.origin.kind === "world") {
      if (command.origin.worldVersionId !== campaign.world_version_id) throw new Error("Invalid cast world origin.");
      const world = (await client.query("SELECT content FROM world_versions WHERE id=$1 AND owner_user_id=$2", [campaign.world_version_id, scope.ownerUserId])).rows[0]?.content;
      const entityId = command.origin.entityId;
      if (!buildScopedEntityCatalog({ worldContent: world }).some((entity) => entity.id === `world:${entityId}` || entity.equivalentIds?.includes(`world:${entityId}`))
        && !castDiscoveryWorldIdentities(world).some((person) => person.entityId === entityId)) throw new Error("World identity not found.");
    }
    // A lag-published seed belongs to the turn that established it, not the turn publication ran.
    const first = command.evidence?.kind === "turn" ? command.evidence.turnNumber : command.origin.kind === "world" ? earliestEvidenceTurn ?? boundary.turnNumber : boundary.turnNumber;
    await client.query("INSERT INTO campaign_cast_characters(id,owner_user_id,campaign_id,origin,first_observed_turn) VALUES($1,$2,$3,$4,$5)",
      [stored.characterId, scope.ownerUserId, scope.campaignId, JSON.stringify(command.origin), first]);
    return;
  }
  // The Starting Character holds evidence, Learned aliases, and State Edits on its situation fields only; its stable fields stay with the campaign profile.
  // Retract, restore and detach pass here because each is gated by its dedicated workflow, and applyCastBatchWithClient refuses all three:
  // observationDecision admits retract and restore for situation-field observations only; detachAttachment admits a detach of its own match only.
  await assertSupportingCharacter(client, scope, command.characterId, command.kind === "observe" || command.kind === "mention"
    || command.kind === "retract_observation" || command.kind === "restore_observation" || command.kind === "detach"
    || command.kind === "learn_alias" || command.kind === "forget_alias" || command.kind === "set_starting_profile"
    || command.kind === "set_automation" && command.autoFleshOut === undefined
    || (command.kind === "override" || command.kind === "clear_override") && (CAST_POV_SITUATION_FIELDS as readonly string[]).includes(command.field));
  // Seed and authored-profile writes require the dedicated fenced workflow (3E).
  // Until that workflow is installed, generic batch callers cannot create authority.
  if (!trustedAuthored && (command.kind === "seed_profile" || command.kind === "edit_authored_profile")) throw new Error("Authored cast writes require the dedicated workflow.");
  if (command.kind === "detach") {
    const target = (await client.query(`SELECT attachment FROM campaign_cast_events WHERE id=$1 AND campaign_id=$2 AND owner_user_id=$3 AND id<>$4`,
      [command.eventId, scope.campaignId, scope.ownerUserId, eventId])).rows[0];
    const attachment = target?.attachment && castAttachmentSchema.parse(target.attachment);
    if (!attachment || attachment.characterId !== command.characterId) throw new Error("Invalid cast attachment target.");
    const prior = (await client.query(`SELECT 1 FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND id<>$3
      AND payload @> $4::jsonb LIMIT 1`, [scope.campaignId, scope.ownerUserId, eventId,
      JSON.stringify([{ command: { kind: "detach", characterId: command.characterId, eventId: command.eventId } }])])).rows[0];
    if (prior) throw new Error("Cast attachment already detached.");
    return;
  }
  if (command.kind === "mention") {
    if (command.kindOfMention === "lexical") {
      const range = command.sourceRange!;
      const source = (await client.query(`SELECT turn_number,correction_revision,effective_narration FROM effective_turn_narrations
        WHERE turn_id=$1 AND campaign_id=$2 AND owner_user_id=$3`, [range.turnId, scope.campaignId, scope.ownerUserId])).rows[0];
      if (!source || range.turnId !== command.evidence.turnId || range.narrationRevision !== command.evidence.narrationRevision
        || range.sourceHash !== command.evidence.sourceHash || range.paragraphId !== command.evidence.paragraphId) throw new Error("Invalid lexical cast mention.");
      const parsed = buildCastDiscoverySource({ scope, timelineRevision: boundary.timelineRevision, turnId: range.turnId,
        turnNumber: source.turn_number, narrationRevision: source.correction_revision, narration: source.effective_narration });
      if (parsed.paragraphs.find((item) => item.id === range.paragraphId)?.text.slice(range.start, range.end) !== command.evidence.quote) throw new Error("Invalid lexical cast range.");
    }
    if (!await evidenceIsCurrent(client, scope, campaign, command.evidence)) throw new Error("Invalid cast mention evidence.");
    return;
  }
  if (command.kind === "identity") { validateCastFiction(command.name); command.aliases.forEach(validateCastFiction); }
  if (command.kind === "learn_alias") validateCastFiction(command.alias);
  if (command.kind === "override") validateCastFiction(command.value);
  if (command.kind !== "observe") return;
  if (command.evidence.kind === "historical_world") throw new Error("Historical provenance is import-only.");
  validateCastFiction(command.value);
  if (command.evidence.kind === "world" && command.evidence.worldVersionId !== campaign.world_version_id) throw new Error("Invalid cast world evidence.");
  if (!await evidenceIsCurrent(client, scope, campaign, command.evidence)) throw new Error("Invalid or stale cast observation evidence.");
  if (command.speakerCharacterId) {
    const speaker = await client.query("SELECT id FROM campaign_cast_characters WHERE id=$1 AND campaign_id=$2 AND owner_user_id=$3", [command.speakerCharacterId, scope.campaignId, scope.ownerUserId]);
    if (!speaker.rows[0]) throw new Error("Cast speaker not found.");
  }
  const existing = (await client.query(`SELECT id,character_id AS "characterId",field,value,mode,speaker_character_id AS "speakerCharacterId",
    evidence,supersedes_observation_id AS "supersedesObservationId" FROM campaign_cast_observations
    WHERE character_id=$1 AND campaign_id=$2 AND owner_user_id=$3 ORDER BY sequence`, [command.characterId, scope.campaignId, scope.ownerUserId])).rows.map((row) => castObservationSchema.parse(row));
  const { kind: _kind, ...fields } = command;
  const observation = castObservationSchema.parse({ ...fields, id: stored.observationId });
  if (observation.supersedesObservationId) {
    const prior = existing.find((item) => item.id === observation.supersedesObservationId);
    if (!prior || !await evidenceIsCurrent(client, scope, campaign, prior.evidence)) throw new Error("Invalid cast supersession evidence.");
  }
  projectCastProfile({ observations: [...existing, observation], overrides: [] });
  await client.query(`INSERT INTO campaign_cast_observations(id,owner_user_id,campaign_id,character_id,event_id,field,value,mode,speaker_character_id,evidence,supersedes_observation_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [observation.id, scope.ownerUserId, scope.campaignId, observation.characterId,
    eventId, observation.field, observation.value, observation.mode, observation.speakerCharacterId, JSON.stringify(observation.evidence), observation.supersedesObservationId]);
}

async function persistBatch(client: DatabaseClient, scope: CastScope, campaign: Campaign, state: State,
  batch: CastBatch, requestHash: string, publicCharacterId?: string, deferMetadataRefresh = false, attachmentInput?: { characterId: string; basis: "unique_name" | "unique_world_name"; sourceRanges: import("../../contracts/src/campaign-cast.js").CastSourceRange[] }, trustedAuthored = false, eventId = randomUUID(), validatedObservationDecision = false,
  /** The cast before an undo. Only an undo may take away the last support of a character, who then leaves the cast. */
  beforeUndo?: CastSnapshot,
  /** Set by `appendStartingProfileWithClient` only. The event is stored at turn 0, so a rewind keeps it. Everything else uses the batch's turn. */
  startingProfile = false): Promise<CastBatchReceipt> {
  if (!validatedObservationDecision && batch.commands.some(command => command.kind === "retract_observation" || command.kind === "restore_observation"))
    throw new Error("Observation decisions require the dedicated workflow.");
  if (!startingProfile && batch.commands.some(command => command.kind === "set_starting_profile")) throw new Error("Starting Character profile writes require the dedicated workflow.");
  const payload: StoredCommand[] = batch.commands.map((command) => ({ command,
    ...(command.kind === "create" ? { characterId: publicCharacterId ?? randomUUID() } : {}),
    ...(command.kind === "observe" ? { observationId: randomUUID() } : {}) }));
  const receipt: CastBatchReceipt = { eventId, revision: state.revision + 1,
    characterIds: payload.flatMap((item) => item.characterId ? [item.characterId] : []),
    observationIds: payload.flatMap((item) => item.observationId ? [item.observationId] : []) };
  await client.query(`INSERT INTO campaign_cast_events(id,owner_user_id,campaign_id,effective_turn_number,timeline_revision,idempotency_key,request_hash,payload,receipt)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [receipt.eventId, scope.ownerUserId, scope.campaignId, startingProfile ? 0 : batch.boundary.turnNumber,
    batch.boundary.timelineRevision, batch.idempotencyKey, requestHash, JSON.stringify(payload), JSON.stringify(receipt)]);
  const evidenceTurns = batch.commands.flatMap(command => (command.kind === "mention" || command.kind === "observe") && command.evidence.kind === "turn" ? [command.evidence.turnNumber] : []);
  const earliestEvidenceTurn = evidenceTurns.length ? Math.min(...evidenceTurns) : undefined;
  for (const stored of payload) await applyCommand(client, scope, campaign, receipt.eventId, batch.boundary, stored, trustedAuthored, earliestEvidenceTurn);
  for (const command of batch.commands) if (command.kind === "seed_profile" && command.evidence.kind === "world") await linkWorldCharacterPhoto(client, scope, command);
  if (attachmentInput) {
    const attachment = castAttachmentSchema.parse({ ...attachmentInput, eventId: receipt.eventId, observationIds: receipt.observationIds });
    if (batch.commands.some((command) => command.kind !== "create" && command.characterId !== attachment.characterId)
      || payload.some((item) => item.command.kind === "create" && item.characterId !== attachment.characterId)) throw new Error("Invalid cast attachment scope.");
    for (const range of attachment.sourceRanges) {
      const row = (await client.query(`SELECT turn_number,correction_revision,effective_narration FROM effective_turn_narrations
        WHERE turn_id=$1 AND campaign_id=$2 AND owner_user_id=$3`, [range.turnId, scope.campaignId, scope.ownerUserId])).rows[0];
      if (!row || row.correction_revision !== range.narrationRevision || sha256(row.effective_narration) !== range.sourceHash) throw new Error("Invalid cast attachment source.");
      const source = buildCastDiscoverySource({ scope, timelineRevision: batch.boundary.timelineRevision, turnId: range.turnId, turnNumber: row.turn_number, narrationRevision: range.narrationRevision, narration: row.effective_narration });
      const paragraph = source.paragraphs.find((item) => item.id === range.paragraphId)?.text;
      const quote = paragraph?.slice(range.start, range.end);
      if (!quote || !batch.commands.some((command) => (command.kind === "create" || command.kind === "observe" || command.kind === "mention")
        && command.evidence?.kind === "turn" && command.evidence.turnId === range.turnId
        && command.evidence.narrationRevision === range.narrationRevision && command.evidence.sourceHash === range.sourceHash
        && command.evidence.paragraphId === range.paragraphId && command.evidence.quote === quote)) throw new Error("Invalid cast attachment range.");
    }
    await client.query("UPDATE campaign_cast_events SET attachment=$2 WHERE id=$1", [receipt.eventId, JSON.stringify(attachment)]);
  }
  await client.query("UPDATE campaign_cast_state SET revision=$3 WHERE campaign_id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId, receipt.revision]);
  const value = await snapshot(client, scope, campaign, { ...state, revision: receipt.revision }, batch.boundary);
  await cacheSnapshot(client, scope, value);
  const someoneLeft = beforeUndo?.characters.some((person) => !value.characters.some((item) => item.id === person.id));
  if (!deferMetadataRefresh && (someoneLeft || batch.commands.some((command) => ["create", "identity", "merge", "unmerge", "remove", "restore", "set_starting_profile"].includes(command.kind)))) {
    await refreshCastChronicleMetadata(client, scope, value);
  }
  // The checkbox that a new character starts with, or a first appearance value, starts an automatic portrait.
  const touched = new Set([...receipt.characterIds, ...batch.commands.flatMap(command => "characterId" in command && command.characterId ? [command.characterId] : [])]);
  for (const person of value.characters) if (touched.has(person.id)) await queueAutomaticPhoto(client, scope, person,
    person.origin.kind === "protagonist" ? startingProfileView(campaign.character_profile ?? null, campaign.character_profile_revision, campaign.character_snapshot) : null);
  if (publicCharacterId) {
    const remaining = value.characters.find((person) => person.id === publicCharacterId);
    const character = structuredClone((remaining ?? beforeUndo?.characters.find((person) => person.id === publicCharacterId))!);
    // Before lifecycle authority exists, keep persisted receipts readable by older replicas.
    if (!batch.commands.some(command => ["merge", "unmerge", "remove", "restore"].includes(command.kind))
      && !value.characters.some(person => person.removed || person.mergedIntoCharacterId || person.activeMerges?.length)) {
      delete character.removed; delete character.mergedIntoCharacterId; delete character.activeMerges;
    }
    if (!remaining && beforeUndo) {
      for (const command of batch.commands) if (command.kind === "forget_alias" && command.characterId === character.id) applyCastPointOfViewAndAliasCommand(character, command);
      character.removed = true;
    }
    receipt.result = { character, revision: value.revision, boundary: value.boundary };
    await client.query("UPDATE campaign_cast_events SET receipt=$2 WHERE id=$1", [receipt.eventId, JSON.stringify(receipt)]);
  }
  return receipt;
}

/**
 * Appends the Starting Character's profile to the cast journal. Only `starting-profile-repository` calls it: the edit
 * record belongs to the same write.
 */
export async function appendStartingProfileWithClient(client: DatabaseClient, rawScope: CastScope,
  input: Omit<Extract<CastCommand, { kind: "set_starting_profile" }>, "kind" | "characterId">,
  /** Identifies the API request, so that sending it again returns the stored result. */
  requestHash?: string,
  /** The first profile of a new campaign also starts what the campaign's settings do for a new character. */
  isNew = false): Promise<{ castRevision: number; result?: CastWriteResult | undefined }> {
  const scope = castScopeSchema.parse(rawScope), campaign = await lockCampaign(client, scope);
  const characterId = await ensureStartingCharacterCastRow(client, scope), state = (await readState(client, scope))!;
  const batch = castBatchSchema.parse({ boundary: { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision },
    idempotencyKey: `starting-profile:${input.profileRevision}`, commands: [{ kind: "set_starting_profile", characterId, ...input },
      ...(isNew ? automationCommands(characterId, await newCharacterAutomation(client, scope, "authored")) : [])] });
  // The projection reads the profile from the campaign, so give it the one this event stores.
  const written = { ...campaign, character_profile: input.campaignProfile, character_profile_revision: input.profileRevision };
  const receipt = await persistBatch(client, scope, written, state, batch, requestHash ?? sha256(stableStringify(batch)),
    requestHash ? characterId : undefined, false, undefined, false, undefined, false, undefined, true);
  return { castRevision: receipt.revision, result: receipt.result };
}

// Filter only imported discovery evidence; explicit edits and confirmations retain their own semantics.
function suppressRetractedDiscoveryFacts(batch: CastBatch, projected: Awaited<ReturnType<typeof snapshotProjection>>): CastBatch {
  const effective = (id: string | null) => {
    if (!id) return null;
    const person = projected.snapshot.characters.find(item => item.id === id);
    return person?.mergedIntoCharacterId ?? id;
  };
  const commands = batch.commands.filter(command => {
    if (command.kind !== "observe" || command.mode !== "fact" || command.evidence.kind !== "turn") return true;
    const characterId = effective(command.characterId);
    const detail = projected.details.find(item => item.characterId === characterId);
    return !detail?.observations.some(observation => projected.retractedObservationIds.has(observation.id)
      && observation.field === command.field && observation.value === command.value && observation.mode === command.mode
      && effective(observation.speakerCharacterId) === effective(command.speakerCharacterId)
      && stableStringify(observation.evidence) === stableStringify(command.evidence));
  });
  return { ...batch, commands };
}

export async function retractedDiscoveryFactFilterWithClient(client: DatabaseClient, scope: CastScope, boundary: CastBoundary) {
  const campaign = await lockCampaign(client, scope), state = await readState(client, scope);
  const projected = await snapshotProjection(client, scope, campaign, state, boundary);
  return (command: CastCommand) => suppressRetractedDiscoveryFacts({ boundary, idempotencyKey: "eligibility", commands: [command] }, projected).commands.length > 0;
}
/** Discovery publication and its receipt share the caller's transaction. */
export async function applyCastBatchWithClient(client: DatabaseClient, rawScope: CastScope, rawBatch: CastBatch,
  options: { suppressRetractedFacts?: boolean; deferMetadataRefresh?: boolean; attachment?: { characterId: string; basis: "unique_name" | "unique_world_name"; sourceRanges: import("../../contracts/src/campaign-cast.js").CastSourceRange[] } } = {}): Promise<CastBatchReceipt> {
  const scope = castScopeSchema.parse(rawScope), batch = castBatchSchema.parse(rawBatch);
  if (batch.commands.some(command => ["merge", "unmerge", "remove", "restore", "retract_observation", "restore_observation", "detach"].includes(command.kind)
    || command.kind === "identity" && command.aliasChanges)) throw new Error("Lifecycle cast writes require the dedicated workflow.");
  // A Learned alias is taught only by a match for the same character. Forgetting one and Point-of-View eligibility have their own workflows.
  if (batch.commands.some(command => command.kind === "set_point_of_view_eligible" || command.kind === "forget_alias"
    || command.kind === "learn_alias" && command.characterId !== options.attachment?.characterId)) throw new Error("Point-of-View and Learned alias cast writes are not available.");
  const campaign = await lockCampaign(client, scope);
  const state = await initialize(client, scope, campaign);
  const requestHash = sha256(stableStringify(options.attachment ? { batch, attachment: options.attachment } : batch));
  const prior = (await client.query("SELECT request_hash,receipt FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3", [scope.campaignId, scope.ownerUserId, batch.idempotencyKey])).rows[0];
  if (prior) {
    if (prior.request_hash !== requestHash) throw new Error("Cast idempotency key reused with different content.");
    return castBatchReceiptSchema.parse(prior.receipt);
  }
  assertBoundary(campaign, state, batch.boundary, true);
  const manualCreates = batch.commands.filter(command => command.kind === "create" && command.origin.kind === "manual");
  if (manualCreates.length) {
    const current = await snapshot(client, scope, campaign, state, batch.boundary);
    for (const command of manualCreates) if (command.kind === "create") assertNoRemovedNames(current.characters, [command.name, ...command.aliases]);
  }
  const eligibleBatch = options.suppressRetractedFacts ? suppressRetractedDiscoveryFacts(batch, await snapshotProjection(client, scope, campaign, state, batch.boundary)) : batch;
  if (!eligibleBatch.commands.length) throw new CampaignCastError("cast_invalid_request");
  return persistBatch(client, scope, campaign, state, eligibleBatch, requestHash, undefined, options.deferMetadataRefresh, options.attachment);
}

/** For a Starting Character whose portrait no profile write starts: one with only free text, or one of an imported story. */
export async function startNewCharacterPortrait(client: DatabaseClient, scope: CastScope, characterId: string, boundary: CastBoundary = { turnNumber: 0, timelineRevision: 0 }): Promise<void> {
  const commands = automationCommands(characterId, await newCharacterAutomation(client, scope, "authored"));
  if (commands.length) await applyCastBatchWithClient(client, scope, { boundary, idempotencyKey: `new-character:${characterId}`, commands });
}

/** Seed a roster entry in the caller's campaign transaction with one preallocated identity. */
export async function seedCampaignCastWithClient(client: DatabaseClient, rawScope: CastScope, input: {
  characterId: string; worldVersionId: string; entry: PlayableCharacter; index: number; boundary: CastBoundary;
  idempotencyKey: string; alwaysInContext?: boolean; narrationAlias?: string;
  attachment?: { basis: "unique_name" | "unique_world_name"; sourceRanges: import("../../contracts/src/campaign-cast.js").CastSourceRange[] };
  evidenceCommands?: CastCommand[];
  /** Starting Cast seeding at campaign creation: copy the entry's Available as point of view (Add from world copies it in its
   * own flow). Discovery publication and review seeding leave it unset, so those characters start unchecked (§7.6). */
  copyPointOfViewEligible?: boolean;
}): Promise<CastBatchReceipt> {
  const scope = castScopeSchema.parse(rawScope), campaign = await lockCampaign(client, scope), state = await initialize(client, scope, campaign);
  if (campaign.world_version_id !== input.worldVersionId) throw new CampaignCastError("cast_world_preview_changed");
  validateCastFiction(input.entry.name);
  const profile = structuredClone(input.entry.profile ?? characterProfileSchema.parse({ unclassifiedNotes: input.entry.characterText }));
  const identity = castDiscoveryWorldIdentities({ playableCharacters: [input.entry] })[0];
  if (!identity || identity.name !== input.entry.name) throw new CampaignCastError("cast_world_character_unavailable");
  const aliases = identity.aliases;
  profile.identity.aliases = aliases;
  const identityAliases = [...aliases];
  if (input.narrationAlias && identityAliases.length < 20 && ![input.entry.name, ...identityAliases].some((name) => normalizeEntityTerm(name) === normalizeEntityTerm(input.narrationAlias!))) {
    try { validateCastFiction(input.narrationAlias); identityAliases.push(input.narrationAlias); } catch { /* Invalid narrated aliases are omitted. */ }
  }
  const evidence = { kind: "world" as const, worldVersionId: input.worldVersionId, sourcePath: `/playableCharacters/${input.index}` };
  const commands: CastCommand[] = [
    { kind: "create", name: input.entry.name, aliases: identityAliases, origin: { kind: "world", worldVersionId: input.worldVersionId, entityId: input.entry.id }, evidence },
    { kind: "seed_profile", characterId: input.characterId, worldVersionId: input.worldVersionId, entityId: input.entry.id,
      rosterName: input.entry.name, rosterAliases: aliases, legacyCharacterText: input.entry.characterText, profile, evidence },
    ...(input.alwaysInContext ? [{ kind: "pin" as const, characterId: input.characterId, value: true }] : []),
    // The world entry's value (stored, else defaulted from Character use) is written only when true; absent reads as false.
    ...(input.copyPointOfViewEligible && worldPointOfViewEligible(input.entry) ? [{ kind: "set_point_of_view_eligible" as const, characterId: input.characterId, value: true }] : []),
    ...(input.evidenceCommands ?? [])
  ];
  const batch = castBatchSchema.parse({ boundary: input.boundary, idempotencyKey: input.idempotencyKey, commands });
  const attachment = input.attachment ? { characterId: input.characterId, ...input.attachment } : undefined;
  const hash = sha256(stableStringify({ batch, characterId: input.characterId, attachment }));
  const prior = (await client.query("SELECT request_hash,receipt FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3", [scope.campaignId, scope.ownerUserId, batch.idempotencyKey])).rows[0];
  if (prior) { if (prior.request_hash !== hash) throw new CampaignCastError("cast_idempotency_conflict"); return castBatchReceiptSchema.parse(prior.receipt); }
  assertBoundary(campaign, state, batch.boundary, true);
  // Read after the hash: the setting may change before a repeated request, and that must not make it another request.
  const automation = automationCommands(input.characterId, await newCharacterAutomation(client, scope, "authored"));
  return persistBatch(client, scope, campaign, state, { ...batch, commands: [...batch.commands, ...automation] }, hash, input.characterId, false, attachment, true);
}

/** The automatic run's read. The caller's transaction holds the campaign row. */
export async function readCastFleshOutContextWithClient(client: DatabaseClient, scope: CastScope, id: string): Promise<CastFleshOutContext> {
  const campaign = await lockCampaign(client, scope);
  return fleshOutContext(client, scope, campaign, await initialize(client, scope, campaign), id);
}
async function fleshOutContext(client: DatabaseClient, scope: CastScope, campaign: Campaign, state: State, id: string): Promise<CastFleshOutContext> {
  const boundary = { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision };
  const projected = await snapshotProjection(client, scope, campaign, state, boundary);
  const character = projected.snapshot.characters.find(item => item.id === id);
  if (!character) throw new CampaignCastError("cast_not_found");
  if (character.removed) throw new CampaignCastError("cast_character_removed");
  if (character.mergedIntoCharacterId) throw new CampaignCastError("cast_character_merged");
  const observations = projected.details.find(item => item.characterId === id)?.observations ?? [], { latestSceneLeaderId, ...source } = await readSceneSource(client, scope);
  const person = (found: CastCharacter | undefined) => projected.snapshot.characters.find(item => item.id === found?.mergedIntoCharacterId) ?? found;
  // A turn from before the point of view was recorded was the Starting Character's.
  const first = projected.snapshot.characters.find(item => item.origin.kind === "protagonist"), leader = projected.snapshot.characters.find(item => item.id === latestSceneLeaderId) ?? first;
  return { character, boundary, castRevision: state.revision, evidence: await collectDraftEvidence(client, scope, boundary, character, observations, projected.retractedObservationIds),
    observedPaths: [...new Set(eligibleDraftObservations(observations, projected.retractedObservationIds).map(item => item.field))],
    starting: character.origin.kind === "protagonist" ? startingProfileView(campaign.character_profile ?? null, campaign.character_profile_revision, campaign.character_snapshot) : null,
    you: { world: person(first)?.name ?? null, latestScene: person(leader)?.name ?? null }, ...source };
}
/** The campaign's text provider, and what the suggestions may read about the world, the style and the latest scene. */
async function readSceneSource(client: DatabaseClient, scope: CastScope) {
  const source = (await client.query<{ text_provider_profile_id: string | null; content: unknown; story_style: string | null; latest_scene: string | null; leader_id: string | null }>(
    `SELECT c.text_provider_profile_id,w.content,
        (SELECT o.content FROM prompt_template_overrides o WHERE o.owner_user_id=c.owner_user_id AND o.prompt_key='story_system' AND (o.campaign_id=c.id OR o.campaign_id IS NULL) ORDER BY o.campaign_id NULLS LAST LIMIT 1) AS story_style,
        (SELECT n.effective_narration FROM effective_turn_narrations n WHERE n.campaign_id=c.id AND n.owner_user_id=c.owner_user_id AND n.turn_number=c.active_turn_number LIMIT 1) AS latest_scene,
        (SELECT t.pov_character_id FROM effective_turn_narrations n JOIN turns t ON t.id=n.turn_id WHERE n.campaign_id=c.id AND n.owner_user_id=c.owner_user_id AND n.turn_number=c.active_turn_number LIMIT 1) AS leader_id
      FROM campaigns c JOIN world_versions w ON w.id=c.world_version_id AND w.owner_user_id=c.owner_user_id WHERE c.id=$1 AND c.owner_user_id=$2`, [scope.campaignId, scope.ownerUserId])).rows[0];
  return { textProviderProfileId: source?.text_provider_profile_id ?? null, worldContent: source?.content ?? null, storyStyle: source?.story_style ?? "", latestScene: source?.latest_scene ?? "", latestSceneLeaderId: source?.leader_id ?? null };
}

async function verifyDraftFences(client: DatabaseClient, scope: CastScope, campaign: Campaign, state: State, boundary: CastBoundary,
  person: CastCharacter, fences: CastDraftEvidenceFence[] | undefined, edits: Record<string, unknown>, starting: CharacterProfile | null = null): Promise<void> {
  if (!fences?.length) return;
  const fail = (): never => { throw new CampaignCastError("cast_draft_evidence_changed"); };
  const projected = await snapshotProjection(client, scope, campaign, state, boundary);
  const observations = projected.details.find(item => item.characterId === person.id)?.observations ?? [];
  const eligible = await collectDraftEvidence(client, scope, boundary, person, observations, projected.retractedObservationIds);
  if (new Set(fences.map(item => item.path)).size !== fences.length) fail();
  for (const fence of fences) {
    const checked = checkFleshOutProposal({ path: fence.path, value: fence.value, hasProfile: fleshOutProfile(person, starting) !== null, names: [person.name, ...person.aliases], pronouns: undefined, evidence: fence.evidence,
      eligiblePaths: fleshOutEligiblePaths(person, starting, eligibleDraftObservations(observations, projected.retractedObservationIds).map(item => item.field)) });
    const edited = edits[fence.path];
    if (!checked.ok || (Array.isArray(edited) ? joinCastFeatures(edited) : edited) !== fence.value) fail();
    for (const evidence of fence.evidence) {
      const current = eligible.find(item => item.evidenceId === evidence.evidenceId);
      if (!current || stableStringify(current) !== stableStringify(evidence) || !supportsCastDraftFact({ paragraph: current.quote, quote: current.quote, names: [person.name, ...person.aliases], field: fence.path, value: fence.value })) fail();
    }
  }
}
export async function applyAuthoredProfileEditWithClient(client: DatabaseClient, rawScope: CastScope, rawId: string, rawRequest: EditAuthoredCastProfile, editingEnabled: boolean | undefined): Promise<CastWriteResult> {
  const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId), request = editAuthoredCastProfileSchema.parse(rawRequest);
  const campaign = await lockCampaign(client, scope);
  if (!editingEnabled) throw new CampaignCastError("cast_editing_disabled");
  const state = await initialize(client, scope, campaign), hash = sha256(stableStringify({ operation: "authored-profile", id, request }));
  const prior = (await client.query("SELECT request_hash,receipt FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3", [scope.campaignId, scope.ownerUserId, request.idempotencyKey])).rows[0];
  if (prior) {
    if (prior.request_hash !== hash) throw new CampaignCastError("cast_idempotency_conflict");
    const receipt = castBatchReceiptSchema.parse(prior.receipt);
    if (!receipt.result) throw new CampaignCastError("cast_idempotency_conflict");
    return receipt.result;
  }
  if (request.draftEvidenceFences?.length && (state.revision !== request.expectedCastRevision || state.timeline_revision !== request.expectedBoundary.timelineRevision || campaign.active_turn_number !== request.expectedBoundary.turnNumber)) {
    const boundary = { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision };
    const person = (await snapshot(client, scope, campaign, state, boundary)).characters.find(item => item.id === id);
    if (!person) throw new CampaignCastError("cast_draft_evidence_changed");
    await verifyDraftFences(client, scope, campaign, state, boundary, person, request.draftEvidenceFences, { ...request.set, ...request.setOverrides });
  }
  if (state.revision !== request.expectedCastRevision || state.timeline_revision !== request.expectedBoundary.timelineRevision
    || campaign.active_turn_number !== request.expectedBoundary.turnNumber) throw new CampaignCastError("cast_revision_conflict");
  if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2
    AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
  const person = (await snapshot(client, scope, campaign, state, request.expectedBoundary)).characters.find((item) => item.id === id);
  if (!person) throw new CampaignCastError("cast_not_found");
  // Its profile has its own save, `editStartingProfile`.
  if (person.origin.kind === "protagonist") throw new CampaignCastError("cast_starting_character_fixed");
  await verifyDraftFences(client, scope, campaign, state, request.expectedBoundary, person, request.draftEvidenceFences, { ...request.set, ...request.setOverrides });
  if (person.revision !== request.expectedCharacterRevision) throw new CampaignCastError("cast_revision_conflict");
  if (!person.originProfile || !person.campaignProfile) throw new CampaignCastError("cast_not_seeded");
  const allowed = ["story.goals", "state.location", "state.condition", "state.clothing", "state.status", "appearance.description"];
  const invalidOverrides = [...Object.keys(request.setOverrides ?? {}), ...(request.clearOverrides ?? [])].filter(path => !allowed.includes(path));
  if (invalidOverrides.length) throw new CampaignCastError("cast_invalid_field_class", invalidOverrides.map(path => ({ path, code: "invalid_field_class" })));
  const updated = structuredClone(person.campaignProfile) as Record<string, any>;
  for (const [path, value] of Object.entries(request.set ?? {})) {
    try {
      const [section, key] = path.split(".");
      const old = key ? updated[section!][key] : updated[section!];
      if (path === "appearance.distinguishingFeatures" ? !Array.isArray(value) : typeof value !== "string") throw new Error("Invalid authored field type.");
      if (typeof value === "string" && value.length > castAuthoredFieldLimit(path)) throw new Error("Invalid authored field length.");
      const values = Array.isArray(value) ? value : [value];
      values.forEach(validateCastFiction);
      if ((typeof old === "string" && old.trim() || Array.isArray(old) && old.length) && (Array.isArray(value) ? !value.length : !value.trim())) throw new Error("Cannot blank an authored field.");
      if (key) updated[section!][key] = value; else updated[section!] = value;
    } catch { throw new CampaignCastError("cast_invalid_request", [{ path, code: "invalid_value" }]); }
  }
  try { characterProfileSchema.parse(updated); } catch { throw new CampaignCastError("cast_invalid_request"); }
  if (request.restoreAuthoredGoals && !person.campaignProfile?.story.goals?.trim()) throw new CampaignCastError("cast_invalid_request", [{ path: "story.goals", code: "no_authored_goal" }]);
  for (const [path, value] of Object.entries(request.setOverrides ?? {})) {
    try { validateCastFiction(value); } catch { throw new CampaignCastError("cast_invalid_request", [{ path, code: "invalid_fiction" }]); }
  }
  try { if (request.name) validateCastFiction(request.name); } catch { throw new CampaignCastError("cast_invalid_request", [{ path: "name", code: "invalid_fiction" }]); }
  try { request.aliases?.forEach(validateCastFiction); } catch { throw new CampaignCastError("cast_invalid_request", [{ path: "identity.aliases", code: "invalid_fiction" }]); }
  const commands: CastCommand[] = [];
  if (Object.keys(request.set ?? {}).length || request.reset?.length || request.restoreAuthoredGoals) commands.push({ kind: "edit_authored_profile", characterId: id,
    seedEventId: person.originProfile.seedEventId, set: request.set ?? {}, reset: request.reset ?? [], ...(request.restoreAuthoredGoals ? { restoreAuthoredGoals: true } : {}) });
  if (request.resetIdentity || request.name !== undefined || request.aliases !== undefined) {
    const aliases = request.resetIdentity ? person.originProfile.rosterAliases : request.aliases ?? person.aliases;
    commands.push({ kind: "identity", characterId: id,
      name: request.resetIdentity ? person.originProfile.rosterName : request.name ?? person.name, aliases,
      ...(person.activeMerges?.length ? { aliasChanges: castAliasDelta(person.aliases, aliases) } : {}) });
  }
  for (const [field, value] of Object.entries(request.setOverrides ?? {})) commands.push(castCommandSchema.parse(
    value === "" && field !== "appearance.description" ? { kind: "clear_override", characterId: id, field }
      : { kind: "override", characterId: id, field, value }));
  for (const field of request.clearOverrides ?? []) commands.push({ kind: "clear_override", characterId: id, field });
  if (request.pinned !== undefined) { commands.push({ kind: "pin", characterId: id, value: request.pinned }); await endScenePin(client, scope, id); }
  if (request.ignored !== undefined) commands.push({ kind: "ignore", characterId: id, value: request.ignored });
  return (await persistBatch(client, scope, campaign, state, { boundary: request.expectedBoundary, idempotencyKey: request.idempotencyKey, commands }, hash, id, false, undefined, true)).result!;
}

export function createPostgresCampaignCastRepository(pool: DatabasePool, options: { lifecycleEnabled?: boolean; castPresetsEnabled?: boolean; editingEnabled?: boolean; discoveryEnabled?: boolean; backfillEnabled?: boolean; castAutoMatchEnabled?: boolean; castContextEnabled?: boolean; storyMemoryCapability?: "r1" | "r2" | "r3" | null } = {}): CampaignCastRepositoryPort & CampaignCastWritePort & { previewObservationDecision(scope: CastScope, characterId: string, observationId: string, request: ObservationDecisionRequest): Promise<ObservationDecisionPreview>; applyObservationDecision(scope: CastScope, characterId: string, observationId: string, request: ObservationDecisionRequest): Promise<ObservationDecisionResult> } {
  async function write(rawScope: CastScope, characterId: string | null, raw: CreateCastCharacter | EditCastCharacter): Promise<CastWriteResult> {
    const scope = castScopeSchema.parse(rawScope);
    return withTransaction(pool, (client) => writeWithClient(client, scope, characterId, raw));
  }
  async function writeWithClient(client: DatabaseClient, scope: CastScope, characterId: string | null, raw: CreateCastCharacter | EditCastCharacter): Promise<CastWriteResult> {
    const request = characterId ? editCastCharacterSchema.parse(raw) : createCastCharacterSchema.parse(raw);
    const campaign = await lockCampaign(client, scope);
    if (!options.editingEnabled) throw new CampaignCastError("cast_editing_disabled");
    const state = await initialize(client, scope, campaign);
    const requestHash = sha256(stableStringify({ characterId, request }));
    const prior = (await client.query("SELECT request_hash,receipt FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3", [scope.campaignId, scope.ownerUserId, request.idempotencyKey])).rows[0];
    if (prior) {
      if (prior.request_hash !== requestHash) throw new CampaignCastError("cast_idempotency_conflict");
      const receipt = castBatchReceiptSchema.parse(prior.receipt);
      if (!receipt.result) throw new CampaignCastError("cast_idempotency_conflict");
      return receipt.result;
    }
    if (characterId && (request as EditCastCharacter).draftEvidenceFences?.length && (state.revision !== request.expectedCastRevision || state.timeline_revision !== request.expectedBoundary.timelineRevision || campaign.active_turn_number !== request.expectedBoundary.turnNumber)) {
      const edit = request as EditCastCharacter, boundary = { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision };
      const person = (await snapshot(client, scope, campaign, state, boundary)).characters.find(item => item.id === characterId);
      if (!person) throw new CampaignCastError("cast_draft_evidence_changed");
      await verifyDraftFences(client, scope, campaign, state, boundary, person, edit.draftEvidenceFences, edit.setOverrides ?? {});
    }
    if (state.revision !== request.expectedCastRevision || state.timeline_revision !== request.expectedBoundary.timelineRevision
      || campaign.active_turn_number !== request.expectedBoundary.turnNumber) throw new CampaignCastError("cast_revision_conflict");
    const active = await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2
      AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId]);
    if (active.rows.length) throw new CampaignCastError("cast_generation_active");
    const commands: CastCommand[] = [];
    const targetId = characterId ?? randomUUID(), automation = characterId ? null : await newCharacterAutomation(client, scope, "player");
    if (characterId) {
      const edit = request as EditCastCharacter;
      const current = await snapshot(client, scope, campaign, state, request.expectedBoundary);
      const person = current.characters.find((person) => person.id === characterId);
      if (!person) throw new CampaignCastError("cast_not_found");
      if (person.removed) throw new CampaignCastError("cast_character_removed");
      if (person.mergedIntoCharacterId) throw new CampaignCastError("cast_character_merged");
      // Ignore and identity reassignment are never available to the Starting Character. Its State Edits are limited to the
      // situation fields; its stable fields belong to the campaign character profile.
      if (person.origin.kind === "protagonist") {
        // It is always a Point-of-View Candidate and its value is never stored (D-R13): false is refused, true is a no-op.
        if (edit.pointOfViewEligible === false || edit.ignored !== undefined || edit.name !== undefined || edit.aliases !== undefined) throw new CampaignCastError("cast_starting_character_fixed");
        const situation: readonly string[] = CAST_POV_SITUATION_FIELDS, touched = [...Object.keys(edit.setOverrides ?? {}), ...(edit.clearOverrides ?? [])];
        if (edit.pointOfViewEligible && edit.pinned === undefined && !touched.length) return { character: person, revision: current.revision, boundary: current.boundary };
        if (edit.pinned !== undefined || !touched.length || touched.some(field => !situation.includes(field))) throw new CampaignCastError("cast_starting_character_fixed");
        // Its goals reach the story only through the Point-of-View block, which sends at most 600 characters.
        if ((edit.setOverrides?.["story.goals"]?.length ?? 0) > POINT_OF_VIEW_SITUATION_VALUE_MAX_LENGTH)
          throw new CampaignCastError("cast_invalid_request", [{ path: "story.goals", code: "too_big" }]);
      }
      await verifyDraftFences(client, scope, campaign, state, request.expectedBoundary, person, edit.draftEvidenceFences, edit.setOverrides ?? {});
      if (person.revision !== edit.expectedCharacterRevision) throw new CampaignCastError("cast_revision_conflict");
      if (person.originProfile) {
        const invalid = [...Object.keys(edit.setOverrides ?? {}), ...(edit.clearOverrides ?? [])].filter(field =>
          !["story.goals", "state.location", "state.condition", "state.clothing", "state.status", "appearance.description"].includes(field));
        if (invalid.length) throw new CampaignCastError("cast_fixed_field_override", invalid.map(path => ({ path, code: "fixed_field" })));
      }
      if (edit.name !== undefined || edit.aliases !== undefined) {
        const aliases = edit.aliases ?? person.aliases;
        commands.push({ kind: "identity", characterId, name: edit.name ?? person.name, aliases,
          ...(person.activeMerges?.length ? { aliasChanges: castAliasDelta(person.aliases, aliases) } : {}) });
      }
      for (const field of edit.clearOverrides ?? []) commands.push({ kind: "clear_override", characterId, field });
      if (edit.pinned !== undefined) { commands.push({ kind: "pin", characterId, value: edit.pinned }); await endScenePin(client, scope, characterId); }
      if (edit.ignored !== undefined) commands.push({ kind: "ignore", characterId, value: edit.ignored });
      // The Starting Character's value is never stored: false was refused above, true alone returned the current detail, and a
      // true sent with situation State Edits is skipped here, so only the State Edits are written.
      if (edit.pointOfViewEligible !== undefined && person.origin.kind !== "protagonist") commands.push({ kind: "set_point_of_view_eligible", characterId, value: edit.pointOfViewEligible });
    } else {
      const create = request as CreateCastCharacter;
      const current = await snapshot(client, scope, campaign, state, request.expectedBoundary);
      assertNoRemovedNames(current.characters, [create.name, ...create.aliases]);
      commands.push({ kind: "create", name: create.name, aliases: create.aliases, origin: { kind: "manual" } });
      commands.push(...automationCommands(targetId, automation));
    }
    for (const [field, value] of Object.entries(characterId ? (request as EditCastCharacter).setOverrides ?? {} : (request as CreateCastCharacter).profile)) {
      commands.push(castCommandSchema.parse({ kind: "override", characterId: targetId, field, value }));
    }
    try {
      for (const command of commands) {
        if (command.kind === "create" || command.kind === "identity") { validateCastFiction(command.name); command.aliases.forEach(validateCastFiction); }
        if (command.kind === "override") validateCastFiction(command.value);
      }
    } catch { throw new CampaignCastError("cast_invalid_request"); }
    const { result } = await persistBatch(client, scope, campaign, state, { boundary: request.expectedBoundary,
      idempotencyKey: request.idempotencyKey, commands }, requestHash, targetId);
    if (automation?.autoFleshOut) await queueAutomaticFleshOut(client, scope, targetId);
    return result!;
  }
  /** The checks every change of one character shares. `prior` is the answer an earlier request with the same key got. */
  async function openWrite(client: DatabaseClient, scope: CastScope, request: { expectedCastRevision: number; expectedBoundary: CastBoundary; idempotencyKey: string }, hash: string) {
    const campaign = await lockCampaign(client, scope);
    if (!options.editingEnabled) throw new CampaignCastError("cast_editing_disabled");
    const state = await initialize(client, scope, campaign);
    const stored = (await client.query("SELECT request_hash,receipt FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3", [scope.campaignId, scope.ownerUserId, request.idempotencyKey])).rows[0];
    if (stored) {
      const prior = castBatchReceiptSchema.parse(stored.receipt).result;
      if (stored.request_hash !== hash || !prior) throw new CampaignCastError("cast_idempotency_conflict");
      return { campaign, state, prior };
    }
    if (state.revision !== request.expectedCastRevision || state.timeline_revision !== request.expectedBoundary.timelineRevision
      || campaign.active_turn_number !== request.expectedBoundary.turnNumber) throw new CampaignCastError("cast_revision_conflict");
    if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2
      AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
    return { campaign, state, prior: null };
  }
  async function readEditable(client: DatabaseClient, scope: CastScope, campaign: Campaign, state: State, id: string) {
    const person = (await snapshot(client, scope, campaign, state, { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision })).characters.find(item => item.id === id);
    if (!person) throw new CampaignCastError("cast_not_found");
    if (person.removed) throw new CampaignCastError("cast_character_removed");
    if (person.mergedIntoCharacterId) throw new CampaignCastError("cast_character_merged");
    return person;
  }
  async function editAuthoredProfile(rawScope: CastScope, rawId: string, rawRequest: EditAuthoredCastProfile): Promise<CastWriteResult> {
    const scope = castScopeSchema.parse(rawScope);
    return withTransaction(pool, client => applyAuthoredProfileEditWithClient(client, scope, rawId, rawRequest, options.editingEnabled));
  }
  async function worldPreviewWithClient(client: DatabaseClient, scope: CastScope, campaign: Campaign, state: State, input: CastFromWorldPreviewQuery) {
    const row = (await client.query("SELECT world_id,content FROM world_versions WHERE id=$1 AND owner_user_id=$2", [campaign.world_version_id, scope.ownerUserId])).rows[0];
    if (!row) throw new CampaignCastError("cast_not_found");
    const content = worldContentSchema.parse(row.content), index = content.playableCharacters.findIndex((item) => item.id === input.characterId);
    const entry = content.playableCharacters[index];
    if (!entry || entry.id === campaign.selected_character_id && (campaign.selected_character_world_id === null || campaign.selected_character_world_id === row.world_id) || !["supporting", "both"].includes(entry.campaignUse)) throw new CampaignCastError("cast_world_character_unavailable");
    const boundary = { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision };
    const projected = await snapshotProjection(client, scope, campaign, state, boundary);
    const seededVersions = projected.snapshot.characters.flatMap(({ originProfile }) =>
      originProfile?.evidence.kind === "world" && originProfile.entityId === entry.id ? [originProfile.worldVersionId] : []);
    if (seededVersions.length && (await client.query(
      "SELECT 1 FROM world_versions WHERE owner_user_id=$1 AND world_id=$2 AND id=ANY($3::uuid[]) LIMIT 1",
      [scope.ownerUserId, row.world_id, seededVersions])).rowCount) throw new CampaignCastError("cast_world_character_unavailable");
    const retained = (await client.query("SELECT id,effective_turn_number,payload,receipt,attachment FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND effective_turn_number <= $3 ORDER BY sequence", [scope.campaignId, scope.ownerUserId, boundary.turnNumber])).rows.map(event => eventSchema.parse(event));
    const detached = projectCastAttachments(retained, boundary.turnNumber).detachedEventIds;
    const detachedSeeds = retained.filter(event => detached.has(event.id)).flatMap(event => event.payload.flatMap(({ command }) =>
      command.kind === "seed_profile" && command.entityId === entry.id ? [{ characterId: command.characterId, worldVersionId: command.worldVersionId }] : []));
    const representedOrigins = projected.snapshot.characters.flatMap(person => !person.originProfile && person.origin.kind === "world" && person.origin.entityId === entry.id
      ? [{ characterId: person.id, worldVersionId: person.origin.worldVersionId }] : []);
    const priorIdentities = [...detachedSeeds, ...representedOrigins];
    const sourceVersions = priorIdentities.length ? (await client.query<{ id: string }>("SELECT id FROM world_versions WHERE owner_user_id=$1 AND world_id=$2 AND id=ANY($3::uuid[])",
      [scope.ownerUserId, row.world_id, priorIdentities.map(seed => seed.worldVersionId)])).rows : [];
    const rosterTargets = new Set(priorIdentities.filter(seed => sourceVersions.some(version => version.id === seed.worldVersionId)).map(seed => seed.characterId));
    const allCast = projected.snapshot.characters;
    const matched = allCast.filter((person) => person.origin.kind !== "protagonist"
      && (rosterTargets.has(person.id) || [person.name, ...person.aliases].some((name) => normalizeEntityTerm(name) === normalizeEntityTerm(entry.name))));
    // A merged-away record resolves to its target and is never seeded directly.
    const resolvedMatches = [...new Map(matched.map(person => { const resolved = allCast.find(item => item.id === person.mergedIntoCharacterId) ?? person; return [resolved.id, resolved] as const; })).values()];
    if (resolvedMatches.some(person => person.removed)) throw new CampaignCastError("cast_character_removed");
    if (matched.some(person => person.mergedIntoCharacterId) && resolvedMatches.some(person => person.originProfile)) throw new CampaignCastError("cast_world_character_unavailable");
    const matches = resolvedMatches.filter(person => !person.originProfile);
    const target = input.targetCastCharacterId ? projected.snapshot.characters.find((person) => person.id === input.targetCastCharacterId) : undefined;
    if (input.targetCastCharacterId && (!target || !matches.some((person) => person.id === target.id))) throw new CampaignCastError("cast_world_character_unavailable");
    const profile = structuredClone(entry.profile ?? characterProfileSchema.parse({ unclassifiedNotes: entry.characterText }));
    const identity = castDiscoveryWorldIdentities({ playableCharacters: [entry] })[0];
    if (!identity || identity.name !== entry.name) throw new CampaignCastError("cast_invalid_request", [{ path: "name", code: "invalid_fiction" }]);
    if (profile.identity.aliases.some(alias => !identity.aliases.includes(alias))) throw new CampaignCastError("cast_invalid_request", [{ path: "identity.aliases", code: "invalid_fiction" }]);
    const overrides = target ? projected.details.find((detail) => detail.characterId === target.id)?.overrides ?? [] : [];
    const handEdits: Record<string, string> = {};
    const changes: CastFromWorldPreview["changes"] = [];
    for (const field of ["identity.pronouns", "story.role", "story.background", "story.personality", "story.motivations", "story.voiceAndMannerisms"] as const) {
      const [section, key] = field.split(".") as ["identity" | "story", string];
      const proposed = (profile[section] as Record<string, unknown>)[key] as string;
      const override = overrides.find((item) => item.field === field)?.value;
      if (!proposed.trim() && override?.trim()) handEdits[field] = override;
      changes.push({ path: field, old: target?.profile[field] ?? null, proposed: proposed.trim() ? proposed : override ?? "", effect: proposed.trim() ? "world" : override?.trim() ? "preserve_edit" : "discoverable" });
    }
    changes.push({ path: "authoredProfile", old: target?.campaignProfile ?? null, proposed: profile, effect: "apply" });
    const updating = overrides.filter(item => ["story.goals", "state.location", "state.condition", "state.clothing", "appearance.description"].includes(item.field));
    changes.push({ path: "overrides", old: overrides, proposed: updating, effect: "preserve" });
    changes.push({ path: "identity", old: target ? { name: target.name, aliases: target.aliases } : null, proposed: { name: target?.name ?? entry.name, aliases: target?.aliases ?? profile.identity.aliases }, effect: target ? "preserve" : "create" });
    const core = { worldVersionId: campaign.world_version_id, characterId: entry.id, ...(target ? { targetCastCharacterId: target.id, characterRevision: target.revision } : {}),
      eligibleTargets: matches.map(({ id, name, revision }) => ({ id, name, revision })), castRevision: state.revision, boundary, choices: [], changes };
    return { preview: { ...core, previewFingerprint: sha256(stableStringify(core)) } satisfies CastFromWorldPreview, entry, index, profile, target, handEdits };
  }
  async function fromWorldPreview(rawScope: CastScope, rawInput: CastFromWorldPreviewQuery): Promise<CastFromWorldPreview> {
    if (!options.castPresetsEnabled) throw new CampaignCastError("cast_presets_disabled");
    const scope = castScopeSchema.parse(rawScope), input = castFromWorldPreviewQuerySchema.parse(rawInput);
    return withTransaction(pool, async (client) => { const campaign = await lockCampaign(client, scope), state = await initialize(client, scope, campaign); return (await worldPreviewWithClient(client, scope, campaign, state, input)).preview; });
  }
  async function fromWorld(rawScope: CastScope, rawInput: CastFromWorld): Promise<CastWriteResult> {
    const scope = castScopeSchema.parse(rawScope), request = castFromWorldSchema.parse(rawInput);
    return withTransaction(pool, async (client) => {
      const campaign = await lockCampaign(client, scope);
      if (!options.editingEnabled) throw new CampaignCastError("cast_editing_disabled");
      const state = await initialize(client, scope, campaign), hash = sha256(stableStringify({ operation: "from-world", request }));
      const prior = (await client.query("SELECT request_hash,receipt FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3", [scope.campaignId, scope.ownerUserId, request.idempotencyKey])).rows[0];
      if (prior) { if (prior.request_hash !== hash) throw new CampaignCastError("cast_idempotency_conflict"); const receipt = castBatchReceiptSchema.parse(prior.receipt); if (!receipt.result) throw new CampaignCastError("cast_idempotency_conflict"); return receipt.result; }
      if (!options.castPresetsEnabled) throw new CampaignCastError("cast_presets_disabled");
      if (state.revision !== request.expectedCastRevision || state.timeline_revision !== request.expectedBoundary.timelineRevision || campaign.active_turn_number !== request.expectedBoundary.turnNumber || campaign.world_version_id !== request.expectedWorldVersionId) throw new CampaignCastError("cast_world_preview_changed");
      if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2 AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
      let recomputed: Awaited<ReturnType<typeof worldPreviewWithClient>>;
      try { recomputed = await worldPreviewWithClient(client, scope, campaign, state, { characterId: request.characterId, ...(request.targetCastCharacterId ? { targetCastCharacterId: request.targetCastCharacterId } : {}) }); }
      catch (error) { if (error instanceof CampaignCastError && (error.code === "cast_world_character_unavailable" || error.code === "cast_invalid_request")) throw new CampaignCastError("cast_world_preview_changed"); throw error; }
      const { preview, entry, index, profile, target, handEdits } = recomputed;
      if (preview.previewFingerprint !== request.previewFingerprint || target?.revision !== request.expectedCharacterRevision || !target && preview.eligibleTargets.length) throw new CampaignCastError("cast_world_preview_changed");
      const id = target?.id ?? randomUUID(), eventId = randomUUID();
      const aliases = profile.identity.aliases.filter((alias) => { try { validateCastFiction(alias); return true; } catch { return false; } });
      profile.identity.aliases = aliases;
      // Preserve authored World text in full; provider-bound capture applies its own fiction projection.
      const evidence = { kind: "world" as const, worldVersionId: campaign.world_version_id, sourcePath: `/playableCharacters/${index}` };
      const commands: CastCommand[] = [];
      if (!target) commands.push({ kind: "create", name: entry.name, aliases, origin: { kind: "world", worldVersionId: campaign.world_version_id, entityId: entry.id }, evidence });
      commands.push({ kind: "seed_profile", characterId: id, worldVersionId: campaign.world_version_id, entityId: entry.id, rosterName: entry.name, rosterAliases: aliases, legacyCharacterText: entry.characterText, profile, evidence });
      if (Object.keys(handEdits).length) commands.push(castCommandSchema.parse({ kind: "edit_authored_profile", characterId: id, seedEventId: eventId, set: handEdits, reset: [] }));
      if (request.alwaysInContext) commands.push({ kind: "pin", characterId: id, value: true });
      // Add from world copies the entry's Available as point of view, as Starting Cast seeding does (Ruling 13): the stored
      // value, else defaulted from Character use, written only when true. A supporting entry leaves the character's value as it is.
      // A stored untick on an existing character stays.
      if (worldPointOfViewEligible(entry) && target?.pointOfViewEligible !== false) commands.push({ kind: "set_point_of_view_eligible", characterId: id, value: true });
      if (!target) commands.push(...automationCommands(id, await newCharacterAutomation(client, scope, "authored")));
      return (await persistBatch(client, scope, campaign, state, { boundary: request.expectedBoundary, idempotencyKey: request.idempotencyKey, commands }, hash, id, false, undefined, true, eventId)).result!;
    });
  }
  async function promotionRosterId(client: DatabaseClient, scope: CastScope, worldId: string, person: CastCharacter,
    journal: z.infer<typeof eventSchema>[], boundary: CastBoundary): Promise<string | undefined> {
    const seed = person.originProfile;
    if (seed) {
      if (seed.evidence.kind !== "world") return;
      const source = await client.query("SELECT 1 FROM world_versions WHERE id=$1 AND world_id=$2 AND owner_user_id=$3",
        [seed.worldVersionId, worldId, scope.ownerUserId]);
      return source.rows.length ? seed.entityId : undefined;
    }
    const origin = person.origin;
    if (origin.kind !== "world") return;
    const created = journal.find(event => event.payload.some(item => item.command.kind === "create" && item.characterId === person.id));
    if (!created || projectCastAttachments(journal, boundary.turnNumber).detachedEventIds.has(created.id)) return;
    const command = created.payload.find(item => item.characterId === person.id && item.command.kind === "create")?.command;
    if (command?.kind !== "create") return;

    const version = await client.query("SELECT content FROM world_versions WHERE id=$1 AND world_id=$2 AND owner_user_id=$3",
      [origin.worldVersionId, worldId, scope.ownerUserId]);
    const source = worldContentSchema.safeParse(version.rows[0]?.content);
    if (!source.success) return;
    // A world origin may identify either an entity or a roster entry. Only a
    // roster reference or an explicit entity link authorizes Replace by ID.
    const roster = source.data.playableCharacters;
    const pointer = command.evidence?.kind === "world" ? command.evidence.sourcePath : undefined;
    const rosterIndex = pointer?.match(/^\/playableCharacters\/(\d+)(?:\/|$)/u);
    if (rosterIndex) return roster[Number(rosterIndex[1])]?.id === origin.entityId ? origin.entityId : undefined;
    const entity = source.data.entities.find(item => item && typeof item === "object" && "id" in item && item.id === origin.entityId);
    if (entity && typeof entity === "object") {
      return "linkedCharacterId" in entity && typeof entity.linkedCharacterId === "string"
        && roster.some(entry => entry.id === entity.linkedCharacterId) ? entity.linkedCharacterId : undefined;
    }
    if (pointer?.startsWith("/entities/")) return;
    return roster.find(entry => entry.id === origin.entityId)?.id;
  }

  async function promotionContext(client: DatabaseClient, scope: CastScope, id: string, worldId: string) {
    const campaign = await lockCampaign(client, scope), state = await readState(client, scope) ?? { revision: 0, timeline_revision: 0 };
    const draft = (await client.query(`SELECT w.status, wd.revision, wd.content FROM worlds w JOIN world_drafts wd
      ON wd.world_id=w.id AND wd.owner_user_id=w.owner_user_id WHERE w.id=$1 AND w.owner_user_id=$2 FOR UPDATE OF w, wd`, [worldId, scope.ownerUserId])).rows[0];
    if (!draft || draft.status === "archived") throw new CampaignCastError("cast_world_character_unavailable");
    const boundary = { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision };
    if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2
      AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
    const projection = await snapshotProjection(client, scope, campaign, state, boundary);
    const person = projection.snapshot.characters.find(item => item.id === id);
    if (!person) throw new CampaignCastError("cast_not_found");
    if (person.origin.kind === "protagonist") throw new CampaignCastError("cast_starting_character_fixed");
    if (person.removed || person.mergedIntoCharacterId) throw new CampaignCastError("cast_character_removed");
    const content = worldContentSchema.parse(draft.content);
    const candidates = new Map<string, ({ sourcePath: string } & WorldCharacterValue)[]>();
    const add = (destination: string, sourcePath: string, value: unknown) => {
      if (destination !== "name" && destination !== "identity.aliases" && destination !== "story.goals" && !castAuthoredPathSchema.safeParse(destination).success) return;
      const offered = worldCharacterValue(destination, value);
      if (!offered) return;
      const entries = candidates.get(destination) ?? [];
      if (entries.some(entry => stableStringify(entry.value) === stableStringify(offered.value))) return;
      entries.push({ sourcePath, ...offered }); candidates.set(destination, entries);
    };
    add("name", "name", person.name); add("identity.aliases", "identity.aliases", person.aliases);
    if (person.campaignProfile) for (const [section, value] of Object.entries(person.campaignProfile)) {
      if (section === "unclassifiedNotes") add(section, `authored.${section}`, value);
      else if (value && typeof value === "object" && !Array.isArray(value)) for (const [key, field] of Object.entries(value)) {
        if (section !== "identity" || key !== "aliases") add(`${section}.${key}`, `authored.${section}.${key}`, field);
      }
    }
    for (const [path, value] of Object.entries(person.profile)) {
      const destination = path === "appearance.description" ? "appearance.otherVisualDetails" : path;
      const source = person.fieldSources?.[path as keyof NonNullable<typeof person.fieldSources>];
      if (source === "authored" || source === "campaign_edit" || source === "none") continue;
      if (destination.startsWith("identity.") || destination.startsWith("story.") || destination.startsWith("appearance.")) {
        add(destination, `${source === "override" ? "current" : "observed"}.${path}`, value);
      }
    }
    const destinations = [...candidates].map(([path, values]) => ({ path, candidates: values,
      tickedByDefault: path !== "story.goals" && values.length === 1 && !values[0]!.unselectableReason, requiredOnAdd: path === "name" }));
    const originId = await promotionRosterId(client, scope, worldId, person, projection.journal, boundary);
    const name = normalizeEntityTerm(person.name);
    const matches = content.playableCharacters
      .filter(entry => entry.id === originId || normalizeEntityTerm(entry.name) === name)
      .map(entry => ({ characterId: entry.id, name: entry.name }));
    const preview: CastPromotionPreview = { worldId, draftRevision: draft.revision, characterRevision: person.revision,
      castRevision: state.revision, boundary, destinations, matches };
    return { campaign, state, draft, person, content, preview };
  }
  const statusCache = new Map<string, { fingerprint: string; value: Awaited<ReturnType<NonNullable<CampaignCastWritePort["workspaceRead"]>>> }>();
  async function observationDecision(rawScope: CastScope, rawId: string, rawObservationId: string, rawRequest: ObservationDecisionRequest, apply: boolean) {
    const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId), observationId = z.uuid().parse(rawObservationId), request = observationDecisionRequestSchema.parse(rawRequest);
    return withTransaction(pool, async client => {
      const campaign = await lockCampaign(client, scope);
      if (!options.editingEnabled) throw new CampaignCastError("cast_editing_disabled");
      const state = await readState(client, scope);
      if (!state) throw new CampaignCastError("cast_not_found");
      const hash = sha256(stableStringify({ operation: "observation-decision", id, observationId, request }));
      if (apply) {
        const prior = (await client.query("SELECT request_hash,receipt FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3", [scope.campaignId, scope.ownerUserId, request.idempotencyKey])).rows[0];
        if (prior) {
          if (prior.request_hash !== hash) throw new CampaignCastError("cast_idempotency_conflict");
          const receipt = castBatchReceiptSchema.parse(prior.receipt);
          if (!receipt.result) throw new CampaignCastError("cast_idempotency_conflict");
          return observationDecisionResultSchema.parse({ ...receipt.result, observationId, disposition: request.action === "retract" ? "retracted" : "restored", decisionEventId: receipt.eventId });
        }
      }
      if (state.revision !== request.expectedCastRevision || state.timeline_revision !== request.expectedBoundary.timelineRevision || campaign.active_turn_number !== request.expectedBoundary.turnNumber) throw new CampaignCastError("cast_revision_conflict");
      if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2 AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
      const projected = await snapshotProjection(client, scope, campaign, state, request.expectedBoundary);
      const person = projected.snapshot.characters.find(item => item.id === id);
      if (!person) throw new CampaignCastError("cast_not_found");
      if (person.removed) throw new CampaignCastError("cast_character_removed");
      if (person.mergedIntoCharacterId) throw new CampaignCastError("cast_character_merged");
      const detail = projected.details.find(item => item.characterId === id)!;
      const source = detail.observations.find(item => item.id === observationId);
      // The Starting Character accepts retract and restore only on its situation fields; every other field stays with the profile authority.
      // An unknown or detached observation falls through to cast_invalid_request below, as for every other origin.
      if (person.origin.kind === "protagonist" && source && !(CAST_POV_SITUATION_FIELDS as readonly string[]).includes(source.field)) throw new CampaignCastError("cast_starting_character_fixed");
      if (person.revision !== request.expectedCharacterRevision) throw new CampaignCastError("cast_revision_conflict");
      if (!source || source.mode !== "fact" || source.evidence.kind !== "turn") throw new CampaignCastError("cast_invalid_request");
      if (isSeededFixedCandidateHidden(person.campaignProfile && characterProfileSchema.parse(person.campaignProfile), source.field) || person.originProfile && !["story.goals", "state.location", "state.condition", "state.clothing", "appearance.description"].includes(source.field)) throw new CampaignCastError("cast_fixed_field_override");
      const activeEvent = activeRetractionEvents(projected.journal.filter(event => event.effective_turn_number <= request.expectedBoundary.turnNumber)).get(observationId);
      if (request.action === "retract" ? Boolean(activeEvent) : !activeEvent || activeEvent !== request.retractionEventId) throw new CampaignCastError("cast_invalid_request");
      const command: CastCommand = request.action === "retract" ? { kind: "retract_observation", characterId: id, observationId } : { kind: "restore_observation", characterId: id, observationId, retractionEventId: request.retractionEventId };
      const eventId = randomUUID(), hypothetical = eventSchema.parse({ id: eventId, effective_turn_number: request.expectedBoundary.turnNumber, payload: [{ command }], receipt: { eventId, revision: state.revision + 1, characterIds: [], observationIds: [] } });
      const after = await projectJournal(client, scope, campaign, { ...state, revision: state.revision + 1 }, request.expectedBoundary, [...projected.journal, hypothetical]);
      const changed = after.people.get(id)!;
      const preview = observationDecisionPreviewSchema.parse({ field: source.field, currentValue: person.profile[source.field] ?? null, projectedValue: changed.profile[source.field] ?? null,
        currentConflict: observationFieldConflicts(person, detail.observations, detail.overrides, projected.retractedObservationIds, source.field),
        projectedConflict: observationFieldConflicts(changed, detail.observations, detail.overrides, after.retractedObservationIds, source.field), source, castRevision: state.revision, characterRevision: person.revision, boundary: request.expectedBoundary });
      if (!apply) return preview;
      const receipt = await persistBatch(client, scope, campaign, state, { boundary: request.expectedBoundary, idempotencyKey: request.idempotencyKey, commands: [command] }, hash, id, false, undefined, false, eventId, true);
      return observationDecisionResultSchema.parse({ ...receipt.result, observationId, disposition: request.action === "retract" ? "retracted" : "restored", decisionEventId: eventId });
    });
  }
  return {
    async previewObservationDecision(scope, characterId, observationId, request) { return observationDecision(scope, characterId, observationId, request, false) as Promise<ObservationDecisionPreview>; },
    async applyObservationDecision(scope, characterId, observationId, request) { return observationDecision(scope, characterId, observationId, request, true) as Promise<ObservationDecisionResult>; },
    async promotionPreview(rawScope, rawId, rawWorldId) {
      if (!options.lifecycleEnabled) throw new CampaignCastError("cast_lifecycle_disabled");
      if (!options.editingEnabled) throw new CampaignCastError("cast_editing_disabled");
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId), worldId = z.uuid().parse(rawWorldId);
      return withTransaction(pool, async client => (await promotionContext(client, scope, id, worldId)).preview);
    },
    async promote(rawScope, rawId, rawRequest) {
      if (!options.lifecycleEnabled) throw new CampaignCastError("cast_lifecycle_disabled");
      if (!options.editingEnabled) throw new CampaignCastError("cast_editing_disabled");
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId), request = castPromoteSchema.parse(rawRequest);
      return withTransaction(pool, async client => {
        await lockCampaign(client, scope);
        // Serialize receipt checks for a draft, including concurrent first submissions.
        const draft = (await client.query(`SELECT w.status FROM worlds w JOIN world_drafts d ON d.world_id=w.id AND d.owner_user_id=w.owner_user_id
          WHERE w.id=$1 AND w.owner_user_id=$2 FOR UPDATE OF w, d`, [request.worldId, scope.ownerUserId])).rows[0];
        if (!draft || draft.status === "archived") throw new CampaignCastError("cast_world_character_unavailable");
        const fingerprint = sha256(stableStringify({ scope, id, request }));
        const receipt = (await client.query(`SELECT request_fingerprint,result FROM campaign_cast_promotion_receipts
          WHERE owner_user_id=$1 AND world_id=$2 AND idempotency_key=$3`, [scope.ownerUserId, request.worldId, request.idempotencyKey])).rows[0];
        if (receipt) {
          if (receipt.request_fingerprint !== fingerprint) throw new CampaignCastError("cast_idempotency_conflict");
          return castPromoteResultSchema.parse(receipt.result);
        }
        const context = await promotionContext(client, scope, id, request.worldId);
        if (context.draft.revision !== request.expectedDraftRevision || context.state.revision !== request.expectedCastRevision
          || context.person.revision !== request.expectedCharacterRevision || context.preview.boundary.turnNumber !== request.expectedBoundary.turnNumber
          || context.preview.boundary.timelineRevision !== request.expectedBoundary.timelineRevision) throw new CampaignCastError("cast_promotion_conflict");
        if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2
          AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
        const target = request.mode === "replace" ? context.content.playableCharacters.find(item => item.id === request.targetCharacterId) : undefined;
        if (request.mode === "replace" && (!target || !context.preview.matches.some(match => match.characterId === target.id))) {
          throw new CampaignCastError("cast_world_character_unavailable");
        }
        const character = target ? structuredClone(target) : { id: randomUUID(), name: "", characterText: "", profile: characterProfileSchema.parse({}), campaignUse: "supporting" as const, startingCastDefault: false, alwaysInContext: false, rpgStats: [], defaultTriggers: [], source: {} };
        const profile = structuredClone(character.profile ?? characterProfileSchema.parse({ unclassifiedNotes: character.characterText })) as Record<string, any>;
        for (const selection of request.selections) {
          const field = context.preview.destinations.find(item => item.path === selection.destinationPath);
          const choice = field?.candidates.find(item => item.sourcePath === selection.sourcePath);
          if (!choice || choice.unselectableReason) throw new CampaignCastError("cast_invalid_request", [{ path: selection.destinationPath, code: choice?.unselectableReason ?? "unavailable" }]);
          if (selection.destinationPath === "name") character.name = String(choice.value);
          else if (selection.destinationPath === "unclassifiedNotes") profile.unclassifiedNotes = choice.value;
          else { const [section, key] = selection.destinationPath.split("."); if (!section || !key || !profile[section] || !(key in profile[section])) throw new CampaignCastError("cast_invalid_request", [{ path: selection.destinationPath, code: "unavailable" }]); profile[section][key] = choice.value; }
        }
        character.profile = characterProfileSchema.parse(profile);
        if (!target) character.source = { type: "campaign-promotion" };
        const characters = target ? context.content.playableCharacters.map(item => item.id === target.id ? character : item) : [...context.content.playableCharacters, character];
        const promoted = worldContentSchema.parse({ ...context.content, playableCharacters: characters });
        // The photo goes along. A replaced entry keeps its own when the character has none.
        const photo = await readCurrentPhotoAssetId(client, scope, id);
        const content = photo ? withWorldCharacterPhotos(promoted, new Map(promoted.playableCharacters.map(entry => [entry.id, entry.id === character.id ? photo : worldCharacterPhoto(promoted, entry)]))) : promoted;
        await keepReplacedWorldPhotos(client, { ownerUserId: scope.ownerUserId, worldId: request.worldId }, context.content, content);
        const result = { worldId: request.worldId, draftRevision: context.draft.revision + 1, characterId: character.id };
        await client.query("UPDATE world_drafts SET content=$3,revision=$4,updated_at=now() WHERE world_id=$1 AND owner_user_id=$2", [request.worldId, scope.ownerUserId, JSON.stringify(content), result.draftRevision]);
        await client.query("INSERT INTO campaign_cast_promotion_receipts(owner_user_id,world_id,idempotency_key,request_fingerprint,result) VALUES($1,$2,$3,$4,$5)", [scope.ownerUserId, request.worldId, request.idempotencyKey, fingerprint, JSON.stringify(result)]);
        return result;
      });
    },
    async changeRemoval(rawScope, rawId, action, input) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId);
      const request = castLifecycleChangeSchema.parse(input);
      if (!options.editingEnabled || !options.lifecycleEnabled) throw new CampaignCastError("cast_lifecycle_disabled");
      return withTransaction(pool, async client => {
        const campaign = await lockCampaign(client, scope), state = await initialize(client, scope, campaign);
        const hash = sha256(stableStringify({ operation: action, id, request }));
        const prior = (await client.query("SELECT request_hash,receipt FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3",
          [scope.campaignId, scope.ownerUserId, request.idempotencyKey])).rows[0];
        if (prior) {
          if (prior.request_hash !== hash) throw new CampaignCastError("cast_idempotency_conflict");
          return lifecycleWriteResultSchema.parse(prior.receipt.result);
        }
        if (state.revision !== request.expectedCastRevision || state.timeline_revision !== request.expectedBoundary.timelineRevision
          || campaign.active_turn_number !== request.expectedBoundary.turnNumber) throw new CampaignCastError("cast_revision_conflict");
        const active = await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2
          AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId]);
        if (active.rows.length) throw new CampaignCastError("cast_generation_active");
        const person = (await snapshot(client, scope, campaign, state, request.expectedBoundary)).characters.find(item => item.id === id);
        if (!person) throw new CampaignCastError("cast_not_found");
        if (person.origin.kind === "protagonist") throw new CampaignCastError("cast_starting_character_fixed");
        if (person.mergedIntoCharacterId) throw new CampaignCastError("cast_character_merged");
        if (person.revision !== request.expectedCharacterRevision || Boolean(person.removed) !== (action === "restore")) throw new CampaignCastError("cast_revision_conflict");
        const receipt = await persistBatch(client, scope, campaign, state, { commands: [{ kind: action, characterId: id }],
          boundary: request.expectedBoundary, idempotencyKey: request.idempotencyKey }, hash, id);
        return receipt.result!;
      });
    },
    async draftPreviewContext(rawScope, rawId, request) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId);
      return withTransaction(pool, async client => {
        const campaign = await lockCampaign(client, scope), state = await readState(client, scope) ?? { revision: 0, timeline_revision: 0 };
        if (!options.editingEnabled) throw new CampaignCastError("cast_editing_disabled");
        if (state.revision !== request.expectedCastRevision || state.timeline_revision !== request.expectedBoundary.timelineRevision || campaign.active_turn_number !== request.expectedBoundary.turnNumber) throw new CampaignCastError("cast_revision_conflict");
        if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2 AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
        const context = await fleshOutContext(client, scope, campaign, state, id);
        if (request.expectedCharacterRevision !== undefined && context.character.revision !== request.expectedCharacterRevision) throw new CampaignCastError("cast_revision_conflict");
        return context;
      });
    },
    async sceneContext(rawScope, request) {
      const scope = castScopeSchema.parse(rawScope);
      return withTransaction(pool, async client => {
        const campaign = await lockCampaign(client, scope);
        if (!options.editingEnabled) throw new CampaignCastError("cast_editing_disabled");
        const state = await initialize(client, scope, campaign);
        if (state.revision !== request.expectedCastRevision || state.timeline_revision !== request.expectedBoundary.timelineRevision || campaign.active_turn_number !== request.expectedBoundary.turnNumber) throw new CampaignCastError("cast_revision_conflict");
        if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2 AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
        const cast = await snapshot(client, scope, campaign, state, request.expectedBoundary);
        // The scene is where the next turn's character is, by the rules the selector uses.
        const { selectedCharacterId } = await readPointOfViewSelection(client, scope, { castEditingEnabled: true, castContextEnabled: options.castContextEnabled === true, storyMemoryCapability: options.storyMemoryCapability ?? null });
        return { boundary: request.expectedBoundary, castRevision: state.revision, knownNames: await readCastKnownNames(client, scope, cast),
          nonCharacterRules: (await readCampaignMatchingSettings(client, scope)).nonCharacterRules,
          location: cast.characters.find(person => person.id === selectedCharacterId)?.profile["state.location"] ?? "", ...await readSceneSource(client, scope) };
      });
    },
    /** Auto flesh out never runs for this character: it has just been written. */
    async createSceneCharacter(rawScope, raw) {
      const scope = castScopeSchema.parse(rawScope), request = createSceneCharacterSchema.parse(raw), { name, role, personality } = request.suggestion;
      const hash = sha256(stableStringify({ operation: "scene-character", request }));
      return withTransaction(pool, async client => {
        const { campaign, state, prior } = await openWrite(client, scope, request, hash);
        if (prior) return prior;
        const cast = await snapshot(client, scope, campaign, state, request.expectedBoundary), { nonCharacterRules } = await readCampaignMatchingSettings(client, scope);
        if (!isNewSceneName(name, await readCastKnownNames(client, scope, cast), nonCharacterRules)) throw new CampaignCastError("cast_invalid_request", [{ path: "suggestion.name", code: "known_name" }]);
        try { [name, role, personality].forEach(validateCastFiction); } catch { throw new CampaignCastError("cast_invalid_request"); }
        const characterId = randomUUID();
        const { result } = await persistBatch(client, scope, campaign, state, { boundary: request.expectedBoundary, idempotencyKey: request.idempotencyKey, commands: [
          { kind: "create", name, aliases: [], origin: { kind: "manual" } }, { kind: "override", characterId, field: "story.role", value: role },
          { kind: "override", characterId, field: "story.personality", value: personality }, { kind: "pin", characterId, value: true },
          ...automationCommands(characterId, await newCharacterAutomation(client, scope, "authored"))] }, hash, characterId);
        await addScenePin(client, scope, characterId);
        return result!;
      });
    },
    editAuthoredProfile, fromWorldPreview, fromWorld,
    async worldChoices(rawScope) {
      if (!options.castPresetsEnabled) throw new CampaignCastError("cast_presets_disabled");
      const scope = castScopeSchema.parse(rawScope);
      return withTransaction(pool, async client => {
        const campaign = await lockCampaign(client, scope), state = await initialize(client, scope, campaign);
        const row = (await client.query("SELECT world_id,content FROM world_versions WHERE id=$1 AND owner_user_id=$2", [campaign.world_version_id, scope.ownerUserId])).rows[0];
        if (!row) throw new CampaignCastError("cast_not_found");
        const pin = worldContentSchema.parse(row.content);
        const { snapshot } = await snapshotProjection(client, scope, campaign, state, { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision });
        const seeds = snapshot.characters.flatMap(person => person.originProfile?.evidence.kind === "world" ? [person.originProfile] : []);
        const versions = await client.query("SELECT id FROM world_versions WHERE owner_user_id=$1 AND world_id=$2 AND id=ANY($3::uuid[])", [scope.ownerUserId, row.world_id, seeds.map(seed => seed.worldVersionId)]);
        const sameWorld = new Set(versions.rows.map(version => version.id));
        const represented = new Set(seeds.filter(seed => sameWorld.has(seed.worldVersionId)).map(seed => seed.entityId));
        if (campaign.selected_character_id && (!campaign.selected_character_world_id || campaign.selected_character_world_id === row.world_id)) represented.add(campaign.selected_character_id);
        return { characters: pin.playableCharacters.filter(entry => entry.campaignUse !== "playable" && !represented.has(entry.id))
          .map(entry => ({ characterId: entry.id, name: entry.name, alwaysInContext: entry.alwaysInContext })) };
      });
    },
    async mergePreview(scope, targetId, sourceId) {
      if (!options.lifecycleEnabled || !options.editingEnabled) throw new CampaignCastError("cast_lifecycle_disabled");
      let [target, source] = await Promise.all([this.detail(scope, targetId), this.detail(scope, sourceId)]);
      if (target.revision !== source.revision || stableStringify(target.boundary) !== stableStringify(source.boundary)) throw new CampaignCastError("cast_revision_conflict");
      const latest = await this.current(scope);
      if (latest.revision !== target.revision || stableStringify(latest.boundary) !== stableStringify(target.boundary)) throw new CampaignCastError("cast_revision_conflict");
      if (target.character.origin.kind === "protagonist" || source.character.origin.kind === "protagonist") throw new CampaignCastError("cast_starting_character_fixed");
      if (target.character.id === source.character.id || target.character.removed || source.character.removed || target.character.mergedIntoCharacterId || source.character.mergedIntoCharacterId) throw new CampaignCastError("cast_merge_invalid");
      if (!target.character.originProfile && source.character.originProfile) [target, source] = [source, target];
      const projected = await withTransaction(pool, async client => {
        const campaign = await lockCampaign(client, scope), state = await initialize(client, scope, campaign);
        if (state.revision !== target.revision || campaign.active_turn_number !== target.boundary.turnNumber || state.timeline_revision !== target.boundary.timelineRevision) throw new CampaignCastError("cast_revision_conflict");
        return snapshotProjection(client, scope, campaign, state, target.boundary);
      });
      const preview = previewCastMerge(target.character, source.character, target.observations, source.observations, projected.observationOrder, projected.goalCutoffs.get(target.character.id));
      if (castMergeNeedsUnavailableWriter(target.character, source.character, preview, target.observations)) throw new CampaignCastError("cast_merge_invalid");
      return { target, source, ...preview };
    },
    async unmergePreview(rawScope, rawId, rawEventId) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId), eventId = z.uuid().parse(rawEventId);
      return withTransaction(pool, async client => {
        if (!options.lifecycleEnabled || !options.editingEnabled) throw new CampaignCastError("cast_lifecycle_disabled");
        const campaign = await lockCampaign(client, scope), state = await readState(client, scope);
        if (!state) throw new CampaignCastError("cast_not_found");
        const boundary = { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision };
        const projection = await snapshotProjection(client, scope, campaign, state, boundary);
        return previewUnmerge(client, scope, campaign, state, projection, id, eventId, "cast_invalid_request");
      });
    },
    async merge(rawScope, rawId, rawRequest) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId), request = castMergeRequestSchema.parse(rawRequest);
      return withTransaction(pool, async client => {
        if (!options.lifecycleEnabled || !options.editingEnabled) throw new CampaignCastError("cast_lifecycle_disabled");
        const campaign = await lockCampaign(client, scope), state = await initialize(client, scope, campaign);
        const hash = sha256(stableStringify({ operation: "merge", id, request }));
        const prior = (await client.query("SELECT request_hash,receipt FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3", [scope.campaignId, scope.ownerUserId, request.idempotencyKey])).rows[0];
        if (prior) { if (prior.request_hash !== hash) throw new CampaignCastError("cast_idempotency_conflict"); return castBatchReceiptSchema.parse(prior.receipt).result!; }
        if (state.revision !== request.expectedCastRevision || state.timeline_revision !== request.expectedBoundary.timelineRevision || campaign.active_turn_number !== request.expectedBoundary.turnNumber) throw new CampaignCastError("cast_revision_conflict");
        if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2 AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
        const projection = await snapshotProjection(client, scope, campaign, state, request.expectedBoundary), current = projection.snapshot;
        const target = current.characters.find(person => person.id === id), source = current.characters.find(person => person.id === request.sourceCharacterId);
        if (!target || !source) throw new CampaignCastError("cast_not_found");
        if (target.revision !== request.expectedCharacterRevision || source.revision !== request.expectedSourceCharacterRevision) throw new CampaignCastError("cast_revision_conflict");
        if (target.origin.kind === "protagonist" || source.origin.kind === "protagonist") throw new CampaignCastError("cast_starting_character_fixed");
        if (id === source.id || target.removed || source.removed || target.mergedIntoCharacterId || source.mergedIntoCharacterId || (!target.originProfile && source.originProfile)) throw new CampaignCastError("cast_merge_invalid");
        const preview = previewCastMerge(target, source, projection.details.find(item => item.characterId === target.id)?.observations, projection.details.find(item => item.characterId === source.id)?.observations, projection.observationOrder, projection.goalCutoffs.get(target.id)), allowed = new Set(preview.aliasCandidates.map(normalizeEntityTerm));
        if (castMergeNeedsUnavailableWriter(target, source, preview, projection.details.find(item => item.characterId === target.id)?.observations)) throw new CampaignCastError("cast_merge_invalid");
        const keys = request.reviewedAliases.map(normalizeEntityTerm);
        if (new Set(keys).size !== keys.length || keys.some(key => !allowed.has(key))) throw new CampaignCastError("cast_merge_invalid");
        try { request.reviewedAliases.forEach(validateCastFiction); } catch { throw new CampaignCastError("cast_merge_invalid"); }
        const mergeChoices: Partial<Record<string, "source" | "target">> = request.choices;
        if (preview.fields.some(field => field.choiceRequired && !mergeChoices[field.path]
          || mergeChoices[field.path] !== undefined && !field.allowedChoices.includes(mergeChoices[field.path]!))) throw new CampaignCastError("cast_merge_invalid");
        const old = new Set(target.aliases.map(normalizeEntityTerm)), next = new Set(keys);
        const commands: CastCommand[] = [{ kind: "merge", characterId: id, sourceCharacterId: source.id, reviewedAliases: request.reviewedAliases, choices: request.choices,
          aliasChanges: { priorTargetAliases: target.aliases, added: request.reviewedAliases.filter(alias => !old.has(normalizeEntityTerm(alias))), removed: target.aliases.filter(alias => !next.has(normalizeEntityTerm(alias))) } },
          { kind: "identity", characterId: id, name: target.name, aliases: request.reviewedAliases }];
        for (const field of preview.fields) {
          if (!castFieldSchema.safeParse(field.path).success && !(target.originProfile && castAuthoredPathSchema.safeParse(field.path).success)) continue;
          const choice = mergeChoices[field.path] ?? field.defaultChoice;
          const value = choice === "source" ? field.source : field.target;
          const stable = !["story.goals", "state.location", "state.condition", "state.clothing", "appearance.description"].includes(field.path);
          const preserveStableChoice = stable && value !== null && (field.choiceRequired || choice === "source" && value !== field.target);
          const preserveSourceManual = choice === "source" && value !== null && ["override", "campaign_edit"].includes(source.fieldSources?.[field.path] ?? "");
          if (value !== null && (preserveStableChoice || preserveSourceManual)) {
            if (target.originProfile && castAuthoredPathSchema.safeParse(field.path).success) {
              commands.push({ kind: "edit_authored_profile", characterId: id, seedEventId: target.originProfile.seedEventId,
                set: { [field.path]: castMergeAuthoredValue(field.path, value) }, reset: [] });
            } else commands.push({ kind: "override", characterId: id, field: castFieldSchema.parse(field.path), value: z.string().parse(value) });
          }
        }
        return (await persistBatch(client, scope, campaign, state, { boundary: request.expectedBoundary, idempotencyKey: request.idempotencyKey, commands }, hash, id, false, undefined, true)).result!;
      });
    },
    async unmerge(rawScope, rawId, rawRequest) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId), request = castUnmergeRequestSchema.parse(rawRequest);
      return withTransaction(pool, async client => {
        if (!options.lifecycleEnabled || !options.editingEnabled) throw new CampaignCastError("cast_lifecycle_disabled");
        const campaign = await lockCampaign(client, scope), state = await initialize(client, scope, campaign);
        const hash = sha256(stableStringify({ operation: "unmerge", id, request }));
        const prior = (await client.query("SELECT request_hash,receipt FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3", [scope.campaignId, scope.ownerUserId, request.idempotencyKey])).rows[0];
        if (prior) { if (prior.request_hash !== hash) throw new CampaignCastError("cast_idempotency_conflict"); return castBatchReceiptSchema.parse(prior.receipt).result!; }
        if (state.revision !== request.expectedCastRevision || state.timeline_revision !== request.expectedBoundary.timelineRevision || campaign.active_turn_number !== request.expectedBoundary.turnNumber) throw new CampaignCastError("cast_revision_conflict");
        if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2 AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
        const projection = await snapshotProjection(client, scope, campaign, state, request.expectedBoundary);
        const preview = await previewUnmerge(client, scope, campaign, state, projection, id, request.mergeEventId, "cast_merge_invalid");
        if (preview.expectedCharacterRevision !== request.expectedCharacterRevision || preview.expectedSourceCharacterRevision !== request.expectedSourceCharacterRevision) throw new CampaignCastError("cast_revision_conflict");
        const commands: CastCommand[] = [{ kind: "unmerge", characterId: id, mergeEventId: request.mergeEventId },
          ...reviewedUndoIdentity(preview.target, request.reviewedAliases)];
        return (await persistBatch(client, scope, campaign, state, { boundary: request.expectedBoundary, idempotencyKey: request.idempotencyKey, commands }, hash, id)).result!;
      });
    },
    async detachAttachment(rawScope, rawCharacterId, rawEventId, rawRequest) {
      const scope = castScopeSchema.parse(rawScope), characterId = z.uuid().parse(rawCharacterId), eventId = z.uuid().parse(rawEventId);
      const request = detachCastAttachmentSchema.parse(rawRequest);
      return withTransaction(pool, async (client) => {
        const campaign = await lockCampaign(client, scope);
        if (!options.editingEnabled) throw new CampaignCastError("cast_editing_disabled");
        const state = await initialize(client, scope, campaign);
        const hash = sha256(stableStringify({ characterId, eventId, request }));
        const prior = (await client.query("SELECT request_hash,receipt FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3", [scope.campaignId, scope.ownerUserId, request.idempotencyKey])).rows[0];
        if (prior) {
          if (prior.request_hash !== hash) throw new CampaignCastError("cast_idempotency_conflict");
          const receipt = castBatchReceiptSchema.parse(prior.receipt);
          if (!receipt.result) throw new CampaignCastError("cast_idempotency_conflict");
          return { ...receipt.result, detachedEventId: eventId };
        }
        if (state.revision !== request.expectedCastRevision || state.timeline_revision !== request.expectedBoundary.timelineRevision
          || campaign.active_turn_number !== request.expectedBoundary.turnNumber) throw new CampaignCastError("cast_revision_conflict");
        if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2
          AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
        const current = await snapshot(client, scope, campaign, state, request.expectedBoundary);
        const person = current.characters.find((item) => item.id === characterId);
        if (!person) throw new CampaignCastError("cast_not_found");
        // The Starting Character may undo a match, checked below against the target event.
        if (person.revision !== request.expectedCharacterRevision) throw new CampaignCastError("cast_revision_conflict");
        const target = (await client.query("SELECT attachment,payload FROM campaign_cast_events WHERE id=$1 AND campaign_id=$2 AND owner_user_id=$3", [eventId, scope.campaignId, scope.ownerUserId])).rows[0];
        if (target && isMatchHeldByMerge(target.payload, person)) throw new CampaignCastError("cast_merge_invalid");
        const historicalId = target?.attachment && castAttachmentSchema.parse(target.attachment).characterId;
        const historical = current.characters.find(item => item.id === historicalId);
        if (!historicalId || (historical?.mergedIntoCharacterId ?? historicalId) !== characterId) throw new CampaignCastError("cast_invalid_request");
        for (const range of castAttachmentSchema.parse(target.attachment).sourceRanges) {
          const source = (await client.query(`SELECT correction_revision,effective_narration FROM effective_turn_narrations
            WHERE turn_id=$1 AND campaign_id=$2 AND owner_user_id=$3`, [range.turnId, scope.campaignId, scope.ownerUserId])).rows[0];
          if (!source || source.correction_revision !== range.narrationRevision || sha256(source.effective_narration) !== range.sourceHash)
            throw new CampaignCastError("cast_revision_conflict");
        }
        // Undoing a confirmed match also forgets the alias it taught, unless that alias was forgotten since and taught again by another turn.
        const payload = z.array(storedCommandSchema).parse(target.payload);
        const taught = heldLearnedAlias(castMatchConfirmation(payload), historical);
        try {
          const receipt = await persistBatch(client, scope, campaign, state, { boundary: request.expectedBoundary,
            idempotencyKey: request.idempotencyKey, commands: [{ kind: "detach", characterId: historicalId, eventId },
              ...(taught ? [{ kind: "forget_alias" as const, characterId: historicalId, alias: taught }] : [])] }, hash, characterId, false, undefined, false, undefined, false, current);
          // Reconstruct identity-only review from retained current source; the candidate is operational,
          // while the event and its receipt remain the durable undo authority.
          const attachment = castAttachmentSchema.parse(target.attachment);
          const range = attachment.sourceRanges[0]!;
          const row = (await client.query(`SELECT turn_number,correction_revision,effective_narration FROM effective_turn_narrations
            WHERE turn_id=$1 AND campaign_id=$2 AND owner_user_id=$3`, [range.turnId, scope.campaignId, scope.ownerUserId])).rows[0];
          if (row && row.correction_revision === range.narrationRevision && sha256(row.effective_narration) === range.sourceHash) {
            const source = buildCastDiscoverySource({ scope, timelineRevision: state.timeline_revision, turnId: range.turnId,
              turnNumber: row.turn_number, narrationRevision: range.narrationRevision, narration: row.effective_narration });
            const quote = source.paragraphs.find((item) => item.id === range.paragraphId)?.text.slice(range.start, range.end);
            // The passage returns under the form it was matched by.
            const matchedName = (text: string) => castMatchedName(text, payload, [person, ...(historical && historical !== person ? [historical] : [])]);
            if (quote) await client.query(`INSERT INTO campaign_cast_discovery_candidates(owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason)
              VALUES($1,$2,NULL,0,$3,$4,$5,'detached_attachment') ON CONFLICT DO NOTHING`, [scope.ownerUserId, scope.campaignId,
              `detach:${eventId}`, JSON.stringify(source), JSON.stringify({ localKey: `detach:${eventId}`, name: matchedName(quote),
                aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: range.paragraphId, quote }], observations: [] })]);
          }
          return { ...receipt.result!, detachedEventId: eventId };
        } catch (error) {
          if (error instanceof Error && error.message === "Cast attachment already detached.") throw new CampaignCastError("cast_invalid_request");
          throw error;
        }
      });
    },
    async editStartingProfile(rawScope, rawCharacterId, rawRequest) {
      const scope = castScopeSchema.parse(rawScope), characterId = z.uuid().parse(rawCharacterId);
      const request = editStartingProfileSchema.parse(rawRequest), next = { name: request.name, profile: request.profile };
      return withTransaction(pool, async (client) => {
        const campaign = await lockCampaign(client, scope);
        // The profile stays editable when cast editing is off, its State Edits do not.
        if (!options.editingEnabled && (request.situation?.length || request.draftEvidenceFences?.length)) throw new CampaignCastError("cast_editing_disabled");
        const state = await initialize(client, scope, campaign);
        const boundary = { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision };
        const projected = await snapshotProjection(client, scope, campaign, state, boundary);
        const person = projected.snapshot.characters.find((item) => item.id === characterId);
        if (!person) throw new CampaignCastError("cast_not_found");
        if (person.origin.kind !== "protagonist") throw new CampaignCastError("cast_not_starting_character");
        // The situation event holds the request's key. The profile event's key is its revision, so it is found by that and the request's hash.
        const hash = sha256(stableStringify({ startingProfile: characterId, request })), profileKey = `starting-profile:${request.expectedProfileRevision + 1}`;
        const prior = (await client.query("SELECT idempotency_key,request_hash,receipt FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=ANY($3)",
          [scope.campaignId, scope.ownerUserId, [request.idempotencyKey, profileKey]])).rows;
        const own = prior.find((row) => row.idempotency_key === request.idempotencyKey), profileEvent = prior.find((row) => row.idempotency_key === profileKey && row.request_hash === hash);
        if (own && own.request_hash !== hash) throw new CampaignCastError("cast_idempotency_conflict");
        if (own || profileEvent) {
          const result = castBatchReceiptSchema.parse((own ?? profileEvent).receipt).result;
          if (!result) throw new CampaignCastError("cast_idempotency_conflict");
          // Without a profile event the request held the profile as it was then. The campaign may hold a later one now. Revision 0 reads the world snapshot.
          return { ...result, startingProfile: profileEvent ? startingProfileView(next, request.expectedProfileRevision + 1, campaign.character_snapshot)
            : startingProfileView(request.expectedProfileRevision === 0 ? null : next, request.expectedProfileRevision, campaign.character_snapshot) };
        }
        if (state.revision !== request.expectedCastRevision || stableStringify(boundary) !== stableStringify(request.expectedBoundary)
          || campaign.character_profile_revision !== request.expectedProfileRevision) throw new CampaignCastError("cast_revision_conflict");
        if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2
          AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
        const shown = startingProfileView(campaign.character_profile ?? null, campaign.character_profile_revision, campaign.character_snapshot);
        const details = projected.details.find((item) => item.characterId === characterId);
        const commands = (request.situation ?? []).flatMap((change): CastCommand[] => {
          const edit = details?.overrides.find((item) => item.field === change.field);
          if (change.action === "clear") return edit ? [{ kind: "clear_override", characterId, field: change.field }] : [];
          // Its goals reach the story only through the Point-of-View block, which sends at most 600 characters.
          if (change.field === "story.goals" && change.value.length > POINT_OF_VIEW_SITUATION_VALUE_MAX_LENGTH) throw new CampaignCastError("cast_invalid_request", [{ path: change.field, code: "too_big" }]);
          const command = castCommandSchema.safeParse({ kind: "override", characterId, field: change.field, value: change.value });
          try { validateCastFiction(change.value); } catch { throw new CampaignCastError("cast_invalid_request", [{ path: change.field, code: "invalid_fiction" }]); }
          if (!command.success) throw new CampaignCastError("cast_invalid_request", [{ path: change.field, code: "invalid_value" }]);
          // The same value is a change only when a later story fact has replaced the edit.
          return edit?.value === change.value && !stateEditReplacement(edit, details!.observations, projected.retractedObservationIds) ? [] : [command.data];
        });
        await verifyDraftFences(client, scope, campaign, state, boundary, person, request.draftEvidenceFences,
          Object.fromEntries((request.draftEvidenceFences ?? []).map((fence) => [fence.path, profileValue(next.profile, fence.path)])), shown.profile);
        const unchanged = stableStringify({ name: shown.name, profile: shown.profile }) === stableStringify(next);
        const profileWrite = unchanged ? null : await writeStartingCharacterProfile(client, scope, next, request.editSource, request.organizerProtocolVersion, hash);
        const written = await readCampaign(client, scope), current = (await readState(client, scope))!;
        const startingProfile = startingProfileView(written.character_profile ?? null, written.character_profile_revision, written.character_snapshot);
        if (commands.length) return { ...(await persistBatch(client, scope, written, current, { boundary, idempotencyKey: request.idempotencyKey, commands }, hash, characterId)).result!, startingProfile };
        return { ...(profileWrite?.result ?? { character: person, revision: state.revision, boundary }), startingProfile };
      });
    },
    async fleshOutReview(rawScope, rawId) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId);
      if (!(await pool.query("SELECT 1 FROM campaign_cast_flesh_out_jobs WHERE campaign_id=$1 AND owner_user_id=$2 AND character_id=$3 AND status='ready'", [scope.campaignId, scope.ownerUserId, id])).rowCount) return null;
      return withTransaction(pool, async (client) => {
        const campaign = await lockCampaign(client, scope), state = await initialize(client, scope, campaign);
        return (await readFleshOutReviewItems(client, scope, await snapshot(client, scope, campaign, state, { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision }))).find(item => item.characterId === id) ?? null;
      });
    },
    async setAutomation(rawScope, rawId, rawRequest) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId), request = castAutomationRequestSchema.parse(rawRequest);
      return withTransaction(pool, async (client) => {
        const hash = sha256(stableStringify({ automation: id, request })), { campaign, state, prior } = await openWrite(client, scope, request, hash);
        if (prior) return prior;
        const person = await readEditable(client, scope, campaign, state, id);
        if (person.revision !== request.expectedCharacterRevision) throw new CampaignCastError("cast_revision_conflict");
        // Their values are written by a person already, so the automatic run is for characters the story or the player added.
        if (request.autoFleshOut !== undefined && (person.origin.kind !== "discovered" && person.origin.kind !== "manual" || person.originProfile)) throw new CampaignCastError("cast_invalid_request");
        const { autoFleshOut, autoPhoto } = request;
        const receipt = await persistBatch(client, scope, campaign, state, { boundary: request.expectedBoundary, idempotencyKey: request.idempotencyKey,
          commands: [{ kind: "set_automation", characterId: id, ...(autoFleshOut !== undefined ? { autoFleshOut } : {}), ...(autoPhoto !== undefined ? { autoPhoto } : {}) }] }, hash, id);
        if (autoFleshOut) await queueAutomaticFleshOut(client, scope, id);
        return receipt.result!;
      });
    },
    async resolveFleshOut(rawScope, rawJobId, rawRequest) {
      const scope = castScopeSchema.parse(rawScope), jobId = z.uuid().parse(rawJobId), request = resolveFleshOutSchema.parse(rawRequest);
      return withTransaction(pool, async (client) => {
        await lockCampaign(client, scope);
        const job = await readFleshOutJob(client, scope, jobId), dismissalHash = sha256(stableStringify({ dismissFleshOut: jobId, request }));
        if (!job) throw new CampaignCastError("cast_not_found");
        if (job.status === "resolved") {
          if (job.dismissal?.requestHash === dismissalHash) return job.dismissal.result;
          const stored = (await client.query("SELECT receipt FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3", [scope.campaignId, scope.ownerUserId, request.idempotencyKey])).rows[0];
          const prior = stored && castBatchReceiptSchema.parse(stored.receipt).result;
          if (prior?.character.id === job.characterId) return prior;
        }
        const { campaign, state } = await openWrite(client, scope, request, "");
        if (job.status !== "ready") throw new CampaignCastError("cast_revision_conflict");
        const person = await readEditable(client, scope, campaign, state, job.characterId);
        if (!request.accept.length) {
          const result = { character: person, revision: state.revision, boundary: request.expectedBoundary };
          await resolveFleshOutJob(client, jobId, { requestHash: dismissalHash, result });
          return result;
        }
        await resolveFleshOutJob(client, jobId);
        const { observedPaths } = await fleshOutContext(client, scope, campaign, state, person.id);
        // The run was made for a character without a profile. One who was linked to a world character since then has one.
        const open = [...new Set([...fleshOutEligiblePaths(person, null, observedPaths), ...fleshOutEligiblePaths({ ...person, campaignProfile: undefined }, null, observedPaths).filter(isCastUpdatingPath)])];
        const closed = request.accept.filter(({ path }) => !open.includes(path) || !job.proposals.some(item => item.path === path));
        if (closed.length) throw new CampaignCastError("cast_invalid_request", closed.map(({ path }) => ({ path, code: "unavailable" })));
        const textOf = (value: string | string[]) => Array.isArray(value) ? joinCastFeatures(value) : value;
        // A story value the player left as it was still has to stand on its quote. An edited one is the player's own.
        const draftEvidenceFences = request.accept.flatMap(({ path, value }) => {
          const proposal = job.proposals.find(item => item.path === path)!;
          return proposal.tag === "story" && textOf(value) === textOf(proposal.value) ? [{ path, value: textOf(value), evidence: proposal.evidence }] : [];
        });
        const { accept, ...base } = request, values = Object.fromEntries(accept.map(({ path, value }) => [path, value]));
        const edit = { ...base, expectedCharacterRevision: person.revision, ...(draftEvidenceFences.length ? { draftEvidenceFences } : {}) };
        // A profile holds the fixed fields. What the story keeps up to date is a State Edit for every character.
        const only = (updating: boolean) => Object.fromEntries(Object.entries(values).filter(([path]) => isCastUpdatingPath(path) === updating));
        return person.campaignProfile ? applyAuthoredProfileEditWithClient(client, scope, person.id, editAuthoredCastProfileSchema.parse({ ...edit, set: only(false), setOverrides: only(true) }), options.editingEnabled)
          : writeWithClient(client, scope, person.id, editCastCharacterSchema.parse({ ...edit, setOverrides: values }));
      });
    },
    async forgetAlias(rawScope, rawCharacterId, rawRequest) {
      const scope = castScopeSchema.parse(rawScope), characterId = z.uuid().parse(rawCharacterId);
      const request = forgetCastAliasSchema.parse(rawRequest);
      return withTransaction(pool, async (client) => {
        const campaign = await lockCampaign(client, scope);
        if (!options.editingEnabled) throw new CampaignCastError("cast_editing_disabled");
        const state = await initialize(client, scope, campaign);
        const hash = sha256(stableStringify({ forgetAlias: characterId, request }));
        const prior = (await client.query("SELECT request_hash,receipt FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3", [scope.campaignId, scope.ownerUserId, request.idempotencyKey])).rows[0];
        if (prior) {
          const receipt = castBatchReceiptSchema.parse(prior.receipt);
          if (prior.request_hash !== hash || !receipt.result) throw new CampaignCastError("cast_idempotency_conflict");
          return receipt.result;
        }
        if (state.revision !== request.expectedCastRevision || state.timeline_revision !== request.expectedBoundary.timelineRevision
          || campaign.active_turn_number !== request.expectedBoundary.turnNumber) throw new CampaignCastError("cast_revision_conflict");
        if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2
          AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
        const person = (await snapshot(client, scope, campaign, state, request.expectedBoundary)).characters.find((item) => item.id === characterId);
        if (!person) throw new CampaignCastError("cast_not_found");
        if (person.removed) throw new CampaignCastError("cast_character_removed");
        if (person.mergedIntoCharacterId) throw new CampaignCastError("cast_character_merged");
        if (person.revision !== request.expectedCharacterRevision) throw new CampaignCastError("cast_revision_conflict");
        if (!person.learnedAliases?.some(entry => normalizeCastAlias(entry.alias) === normalizeCastAlias(request.alias))) throw new CampaignCastError("cast_invalid_request");
        const receipt = await persistBatch(client, scope, campaign, state, { boundary: request.expectedBoundary, idempotencyKey: request.idempotencyKey,
          commands: [{ kind: "forget_alias", characterId, alias: request.alias }] }, hash, characterId);
        return receipt.result!;
      });
    },
    async matches(rawScope, rawQuery) {
      const scope = castScopeSchema.parse(rawScope), query = castMatchQuerySchema.parse(rawQuery);
      return withTransaction(pool, async (client) => {
        await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const { snapshot: current, journal } = await readCastProjection(client, scope);
        return readCastMatchPage(client, scope, current, journal, query);
      });
    },
    async readNonCharacterRules(rawScope) {
      return { rules: (await readCampaignMatchingSettings(pool, castScopeSchema.parse(rawScope))).nonCharacterRules };
    },
    addNonCharacterRule: (scope, request) => changeNonCharacterRules(pool, options.editingEnabled === true, scope, request, "add"),
    removeNonCharacterRule: (scope, request) => changeNonCharacterRules(pool, options.editingEnabled === true, scope, request, "remove"),
    create: (scope, request) => write(scope, null, request),
    edit: (scope, id, request) => write(scope, z.uuid().parse(id), request),
    discoveryStatus: (scope) => readCastDiscoveryStatus(pool, scope, options.discoveryEnabled === true),
    ...createCastCandidateRepository(pool, options.editingEnabled === true, options.castPresetsEnabled === true),
    ...createCastReviewDecisionRepository(pool, options.editingEnabled === true),
    async workspaceRead(rawScope, statusOnly = false) {
      const scope = castScopeSchema.parse(rawScope);
      return withTransaction(pool, async (client) => {
        const cacheKey = `${scope.ownerUserId}:${scope.campaignId}`;
        // Poll unchanged workspaces with indexed scope reads only. Triggers bump
        // operational revision; authority and source changes retain their own fences.
        const readFingerprint = async () => {
          const row = (await client.query(`SELECT c.active_turn_number,c.world_version_id,starting.character_profile_revision,
            c.selected_character_id,c.character_tracking,c.character_matching,c.non_character_rules,c.auto_flesh_out_new_characters,c.auto_photo_new_characters,
            (SELECT jsonb_build_array(count(*),count(dispatched_at),max(updated_at)) FROM campaign_cast_flesh_out_jobs j WHERE j.campaign_id=c.id) AS flesh_out_jobs,
            (SELECT jsonb_build_array(count(*),count(dispatched_at)+COALESCE(sum(earlier_calls),0),max(updated_at)) FROM campaign_cast_auto_photos a WHERE a.campaign_id=c.id) AS auto_photos,
            (SELECT jsonb_build_array(count(*),max(set_at),max(superseded_at)) FROM campaign_cast_character_photos p WHERE p.campaign_id=c.id) AS photos,
            s.revision,s.timeline_revision,s.workspace_revision,e.capability, (SELECT revision FROM campaign_cast_review_sequences r WHERE r.campaign_id=c.id AND r.owner_user_id=c.owner_user_id) AS review_revision
            FROM campaigns c JOIN campaign_starting_profiles starting ON starting.campaign_id=c.id AND starting.owner_user_id=c.owner_user_id
            LEFT JOIN campaign_cast_state s ON s.campaign_id=c.id AND s.owner_user_id=c.owner_user_id
            LEFT JOIN campaign_story_memory_enrollments e ON e.campaign_id=c.id AND e.owner_user_id=c.owner_user_id
            WHERE c.id=$1 AND c.owner_user_id=$2`, [scope.campaignId, scope.ownerUserId])).rows[0];
          if (!row) throw new CampaignCastError("cast_not_found");
          trackingSetting = characterTrackingSettingSchema.nullable().parse(row.character_tracking);
          matchingSetting = characterMatchingSettingSchema.nullable().parse(row.character_matching);
          newCharacters = { autoFleshOut: row.auto_flesh_out_new_characters, autoPhoto: row.auto_photo_new_characters };
          automaticCalls = { fleshOut: row.flesh_out_jobs[1], photo: row.auto_photos[1] };
          return stableStringify(row);
        };
        let trackingSetting: CharacterTrackingSetting | null = null, matchingSetting: CharacterMatchingSetting | null = null;
        let newCharacters = { autoFleshOut: false, autoPhoto: false }, automaticCalls = { fleshOut: 0, photo: 0 };
        const fastFingerprint = await readFingerprint(), cached = statusCache.get(cacheKey);
        if (statusOnly && cached?.fingerprint === fastFingerprint) return cached.value;
        const campaign = await lockCampaign(client, scope), state = await initialize(client, scope, campaign);
        const fingerprint = await readFingerprint();
        const boundary = { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision };
        const projected = await snapshotProjection(client, scope, campaign, state, boundary);
        const reviewItems = await readCastReviewItems(client, scope, projected.snapshot);
        const tracking = await readCastDiscoveryStatus(client, scope, options.discoveryEnabled === true, projected.snapshot, reviewItems);
        const gap = tracking.firstGap;
        const recoveryJob = gap?.jobId ? (await client.query(`SELECT j.scan_id,s.status AS scan_status FROM campaign_cast_discovery_jobs j
          LEFT JOIN campaign_cast_scans s ON s.id=j.scan_id AND s.campaign_id=j.campaign_id AND s.owner_user_id=j.owner_user_id
          WHERE j.id=$1 AND j.campaign_id=$2 AND j.owner_user_id=$3`, [gap.jobId, scope.campaignId, scope.ownerUserId])).rows[0] : null;
        const recovery = gap ? { kind: gap.diagnosticCode === "source_requires_manual_scan" ? "manual" as const
          : gap.status !== "failed" || !recoveryJob ? "none" as const : recoveryJob.scan_id ? "scan" as const : "forward" as const,
          turnNumber: gap.turnNumber, jobId: gap.jobId, scanId: recoveryJob?.scan_id ?? null, scanStatus: recoveryJob?.scan_status ?? null } : undefined;
        const enrollment = (await client.query("SELECT capability FROM campaign_story_memory_enrollments WHERE campaign_id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId])).rows[0];
        const reviewIds = new Set<string>(), conflictIds = new Set<string>();
        const attentionCounts: Record<string, { review: number; conflict: number }> = {};
        const addAttention = (id: string, review: number, conflict = 0) => {
          const count = attentionCounts[id] ??= { review: 0, conflict: 0 };
          count.review += review; count.conflict += conflict;
        };
        for (const item of reviewItems) {
          if (!item.characterId) continue;
          reviewIds.add(item.characterId);
          addAttention(item.characterId, item.kind === "identity" ? 1 : item.pendingIndexes.length);
        }
        const fleshOutItems = await readFleshOutReviewItems(client, scope, projected.snapshot);
        for (const item of fleshOutItems) { reviewIds.add(item.characterId); addAttention(item.characterId, 1); }
        let conflicts = 0;
        const decisionCounts = (await client.query(`SELECT
          LEAST(10000,count(*) FILTER (WHERE p.resolution_receipt IS NOT NULL))::integer AS identities,
          LEAST(10000,COALESCE(sum((SELECT count(*) FROM jsonb_array_elements(p.detail_decisions) d WHERE d->'result'->>'disposition' IN ('confirm','accept'))),0))::integer AS confirmed,
          LEAST(10000,COALESCE(sum((SELECT count(*) FROM jsonb_array_elements(p.detail_decisions) d WHERE d->'result'->>'disposition'='dismiss')),0)
            + COALESCE(sum((SELECT count(*) FROM campaign_cast_review_decisions d WHERE d.candidate_id=p.id AND d.campaign_id=p.campaign_id AND d.owner_user_id=p.owner_user_id AND d.action='dismiss' AND d.target_kind='detail')),0))::integer AS dismissed
          FROM campaign_cast_discovery_candidates p JOIN effective_turn_narrations n
            ON n.turn_id=(p.source->>'turnId')::uuid AND n.campaign_id=p.campaign_id AND n.owner_user_id=p.owner_user_id
          WHERE p.campaign_id=$1 AND p.owner_user_id=$2 AND p.status<>'cancelled'
            AND (p.source->>'timelineRevision')::integer=$3 AND n.turn_number=(p.source->>'turnNumber')::integer AND n.turn_number<=$4
            AND n.correction_revision=(p.source->>'narrationRevision')::integer
            AND encode(digest(n.effective_narration,'sha256'),'hex')=p.source->>'sourceHash'`,
        [scope.campaignId, scope.ownerUserId, boundary.timelineRevision, boundary.turnNumber])).rows[0];
        for (const detail of projected.details) {
          const person = projected.snapshot.characters.find(item => item.id === detail.characterId);
          if (person?.removed || person?.mergedIntoCharacterId) continue;
          const fields = new Set(detail.observations.map(item => item.field));
          for (const field of fields) if (observationFieldConflicts(person!, detail.observations, detail.overrides, projected.retractedObservationIds, field)) {
            conflicts++; reviewIds.add(detail.characterId); conflictIds.add(detail.characterId); addAttention(detail.characterId, 1, 1);
          }
        }
        const levels = ["r1", "r2", "r3"];
        const narratorState: import("@infinite-quest/contracts").CastNarratorState = !options.castContextEnabled || !options.storyMemoryCapability ? "installation_disabled"
          : !enrollment ? "enrollment_missing" : levels.indexOf(options.storyMemoryCapability) < levels.indexOf(enrollment.capability) ? "capability_insufficient"
          : options.discoveryEnabled ? "ready" : "discovery_off";
        const context = narratorState === "ready" || narratorState === "discovery_off";
        const resolvedTracking = resolveCharacterTracking({ castEditingEnabled: options.editingEnabled === true, castDiscoveryEnabled: options.discoveryEnabled === true,
          castAutoMatchEnabled: options.castAutoMatchEnabled === true, castContextEnabled: options.castContextEnabled === true }, trackingSetting);
        // Every level needs editing, so the status names that limit even for a legacy (null) or Off campaign.
        const characterTracking = { setting: trackingSetting, effective: effectiveCharacterTrackingLevel(resolvedTracking),
          limitedBy: options.editingEnabled === true ? resolvedTracking.limitedBy : "editing_disabled" as const };
        const value = { snapshot: await withCastPhotos(client, scope, projected.snapshot), reviewIds: [...reviewIds], conflictIds: [...conflictIds], attentionCounts, status: {
          revision: state.revision, boundary, capabilities: { editing: options.editingEnabled === true,
            discovery: options.discoveryEnabled === true, autoMatch: options.castAutoMatchEnabled === true && options.discoveryEnabled === true && options.editingEnabled === true, backfill: options.backfillEnabled === true,
            context }, narratorState, contextDisabledReason: context ? null : "Story Memory or character context is unavailable.",
          counts: { ...countCastReviewItems(reviewItems), conflicts, fleshOut: fleshOutItems.length }, newCharacters, automaticCalls, reviewDecisions: decisionCounts, changeToken: sha256(fingerprint), tracking, characterTracking,
          characterMatching: resolveCharacterMatching(options.castAutoMatchEnabled === true, matchingSetting), recovery } };
        statusCache.delete(cacheKey);
        statusCache.set(cacheKey, { fingerprint, value });
        if (statusCache.size > 32) statusCache.delete(statusCache.keys().next().value!);
        return value;
      });
    },
    async current(rawScope) {
      const scope = castScopeSchema.parse(rawScope);
      return withTransaction(pool, async (client) => {
        const campaign = await lockCampaign(client, scope), state = await initialize(client, scope, campaign);
        return withCastPhotos(client, scope, await snapshot(client, scope, campaign, state, { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision }));
      });
    },
    async detail(rawScope, rawId) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId);
      return withTransaction(pool, async (client) => {
        const campaign = await lockCampaign(client, scope), state = await initialize(client, scope, campaign);
        const boundary = { turnNumber: campaign.active_turn_number, timelineRevision: state.timeline_revision };
        const value = await withCastPhotos(client, scope, await snapshot(client, scope, campaign, state, boundary));
        const character = value.characters.find((person) => person.id === id);
        if (!character) throw new CampaignCastError("cast_not_found");
        const projected = await snapshotProjection(client, scope, campaign, state, boundary);
        const observations = projected.details.find((item) => item.characterId === id)?.observations ?? [];
        const draftFromStoryEligible = character.origin.kind !== "protagonist" && (await collectDraftEvidence(client, scope, boundary, character, observations, projected.retractedObservationIds)).length > 0;
        /* Retained events provide identity and attachment provenance. */
        const activeOverrides = projected.details.find(item => item.characterId === id)?.overrides ?? [];
        const identityEvents: CastDetail["identityEvents"] = [];
        const authoredHistory: NonNullable<CastDetail["authoredHistory"]> = [];
        const events = (await client.query("SELECT id,effective_turn_number,payload,receipt,attachment FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND effective_turn_number <= $3 ORDER BY sequence", [scope.campaignId, scope.ownerUserId, boundary.turnNumber])).rows.map((row) => eventSchema.parse(row));
        const attachmentProjection = projectCastAttachments(events, boundary.turnNumber);
        const autoMatches: CastDetail["autoMatches"] = [];
        const ownAttachments = attachmentProjection.active.filter((item) => (value.characters.find(person => person.id === item.characterId)?.mergedIntoCharacterId ?? item.characterId) === id);
        const cite = await readCastMatchSources(client, scope, boundary.timelineRevision, ownAttachments);
        for (const attachment of ownAttachments) {
          const cited = cite(attachment);
          if (!cited) continue;
          const confirmed = castMatchConfirmation(events.find(event => event.id === attachment.eventId)!.payload) !== undefined;
          autoMatches.push({ ...attachment, ...cited, ...(confirmed ? { confirmed: true as const } : {}) });
        }
        for (const event of events) for (const { command, characterId } of event.payload) {
          if (command.kind === "mention" && command.kindOfMention !== "lexical" && command.characterId === id && !attachmentProjection.detachedEventIds.has(event.id)) {
            identityEvents.push({ eventId: event.id, effectiveTurnNumber: event.effective_turn_number,
              name: character.name, aliases: character.aliases, evidence: command.evidence });
          }
          if (command.kind === "create" && characterId === id || command.kind === "identity" && command.characterId === id) {
            identityEvents.push({ eventId: event.id, effectiveTurnNumber: event.effective_turn_number,
              name: command.name, aliases: command.aliases,
              evidence: command.kind === "create" && command.evidence ? command.evidence
                : { kind: "user", editId: event.id, effectiveTurnNumber: event.effective_turn_number } });
          }
          if (command.kind === "edit_authored_profile" && command.characterId === id) {
            authoredHistory.push({ eventId: event.id, seedEventId: command.seedEventId, effectiveTurnNumber: event.effective_turn_number,
              set: command.set, reset: command.reset });
          }
        }
        const activeRetractions = activeRetractionEvents(events);
        const retained = (await client.query(`SELECT id,character_id AS "characterId",field,value,mode,
          speaker_character_id AS "speakerCharacterId",evidence,supersedes_observation_id AS "supersedesObservationId"
          FROM campaign_cast_observations WHERE campaign_id=$1 AND owner_user_id=$2 AND id=ANY($3::uuid[]) ORDER BY sequence`,
          [scope.campaignId, scope.ownerUserId, [...activeRetractions.keys()]])).rows.map(row => castObservationSchema.parse(row));
        const retractedObservationHistory = retained.filter(item => {
          const owner = value.characters.find(person => person.id === item.characterId);
          return (character.mergedIntoCharacterId ? item.characterId : owner?.mergedIntoCharacterId ?? item.characterId) === id;
        });
        const currentIds = new Set(observations.map(item => item.id));
        const history = [...observations, ...retractedObservationHistory.filter(item => !currentIds.has(item.id))];
        const observationDecisionStatus: NonNullable<CastDetail["observationDecisionStatus"]> = history.map(item => {
          const retractionEventId = activeRetractions.get(item.id) ?? null;
          const reason = !currentIds.has(item.id) ? "source_invalid" : character.removed ? "removed" : character.mergedIntoCharacterId ? "merged"
            // The Starting Character's situation facts take the same status as other origins' facts; observationDecision accepts retract and restore on them.
            : character.origin.kind === "protagonist" && !(CAST_POV_SITUATION_FIELDS as readonly string[]).includes(item.field) ? "protagonist" : isSeededFixedCandidateHidden(character.campaignProfile && characterProfileSchema.parse(character.campaignProfile), item.field) || character.originProfile && !["story.goals", "state.location", "state.condition", "state.clothing", "appearance.description"].includes(item.field) ? "fixed_field" : item.mode !== "fact" || item.evidence.kind !== "turn" ? "not_turn_fact" : null;
          return { observationId: item.id, state: reason ? "read_only" : retractionEventId ? "retracted" : "eligible", retractionEventId, reason };
        });
        // A stored profile that cannot be shown leaves the block out, so the rest of the character stays readable.
        const startingProfile = character.origin.kind === "protagonist"
          ? startingProfileViewSchema.safeParse(startingProfileView(campaign.character_profile ?? null, campaign.character_profile_revision, campaign.character_snapshot)).data : undefined;
        const unresolvedCandidateIds = (await readCastReviewItems(client, scope, value)).filter(item => item.characterId === id).map(item => item.id);
        return { character, revision: value.revision, boundary, draftFromStoryEligible, observations, observationDecisionStatus, retractedObservationHistory, overrides: activeOverrides, autoMatches, identityEvents, authoredHistory, unresolvedCandidateIds,
          ...(startingProfile ? { startingProfile } : {}) };
      });
    },
    async initialize(rawScope) {
      return withTransaction(pool, (client) => initializeCastWithClient(client, rawScope));
    },
    async loadSnapshot(rawScope, rawBoundary) {
      const scope = castScopeSchema.parse(rawScope), boundary = castBoundarySchema.parse(rawBoundary);
      return withTransaction(pool, async (client) => snapshot(client, scope, await lockCampaign(client, scope), await readState(client, scope), boundary));
    },
    async rebuild(rawScope) {
      const scope = castScopeSchema.parse(rawScope);
      return withTransaction(pool, async (client) => {
        const campaign = await lockCampaign(client, scope);
        const state = await readState(client, scope);
        const value = await snapshot(client, scope, campaign, state, { turnNumber: campaign.active_turn_number, timelineRevision: state?.timeline_revision ?? 0 });
        await cacheSnapshot(client, scope, value);
        await refreshCastChronicleMetadata(client, scope, value);
        return value;
      });
    },
    async applyBatch(rawScope, rawBatch) {
      return withTransaction(pool, (client) => applyCastBatchWithClient(client, rawScope, rawBatch));
    }
  };
}
