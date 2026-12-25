import type { CastAutomation } from "../../domain/src/campaign-cast.js";
import { automationCommands, newCharacterAutomation, queueAutomaticFleshOut, readFleshOutReviewItems } from "./campaign-cast-flesh-out-repository.js";
import { reviewCastDetailSchema, reviewCastDetailResultSchema, usesSentenceFacts, type ReviewCastDetail } from "../../contracts/src/campaign-cast-discovery.js";
import { isSeededFixedCandidateHidden, validateCastFiction } from "../../domain/src/campaign-cast.js";
import { z } from "zod";
import { campaignCharacterProfileSchema, characterProfileSchema, playableCharacterSchema } from "../../contracts/src/world-library.js";
import { randomUUID } from "node:crypto";
import { castDiscoveryWorldIdentities } from "../../domain/src/campaign-cast-world-identities.js";
import { readFirstAppearanceDecision } from "./campaign-cast-first-appearance.js";
import { CAST_POV_SITUATION_FIELDS, castFieldSchema, castScopeSchema, castTrackedFieldSchema, isCastStatusValue, type CastCharacter, type CastScope, type CastSnapshot, type CastEvidence } from "../../contracts/src/campaign-cast.js";
import { castCandidateQuerySchema, castCandidateListSchema, castCandidateResolutionSchema, castDiscoverySourceSchema, castPersistedCandidateSchema,
  resolveCastCandidateSchema, type CastCandidateQuery, castFactPolicySchema, type CastDiscoveryCandidate, type CastFactPolicy, type CastPersistedCandidate, type ResolveCastCandidate } from "../../contracts/src/campaign-cast-discovery.js";
import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import { buildCastDiscoverySource, canAcceptReviewedCastObservation, resolveCastDiscoveryEvidence } from "../../domain/src/campaign-cast-discovery.js";
import { castCitationRanges, castSourceParagraphId } from "../../domain/src/campaign-cast-attachments.js";
import { holdsForm, isTeachableForm, suggestCastIdentity } from "../../domain/src/campaign-cast-name-matching.js";
import { normalizeEntityTerm } from "../../domain/src/entity-references.js";
import { sha256, stableStringify } from "../../domain/src/text.js";
import { applyAuthoredProfileEditWithClient, initializeCastWithClient, applyCastBatchWithClient, readCastStatusesAtWithClient, seedCampaignCastWithClient, retractedDiscoveryFactFilterWithClient } from "./campaign-cast-repository.js";
import { withTransaction, type DatabaseClient, type DatabasePool } from "./pool.js";
import { readStartingProfile, writeStartingCharacterProfile } from "./starting-profile-repository.js";
import { readActiveReviewDismissals, isReviewDismissed, readReviewRevision, reviewDecisionWithClient } from "./campaign-cast-review-decision-repository.js";
import { countCastReviewItems, readCastReview, readCastReviewNames } from "./campaign-cast-review-read.js";
import { castFactPolicySql } from "./campaign-cast-job-repository.js";
import { pendingCastDetailSql } from "./campaign-cast-review-sql.js";
import { PROFILE_EDIT_PROPOSAL_REASON, authoredPathForCastField, authoredShapeForCastField, authoredValueForCastField, proposedValueForCastField, isProfileEditProposalDetail, type AuthoredSubject } from "../../domain/src/campaign-cast-profile-proposals.js";
import { assertStartingCharacterObservations, createAuthoredObservationSplitter, heldProposals, insertHeldDetailsWithClient, readEffectiveStartingProfileAt } from "./campaign-cast-profile-proposal-split.js";

const optionalCurrentValue = (value: string | undefined) => value?.trim() ? { currentValue: value } : {};

/**
 * The `learn_alias` value for a match the user confirms: the matched form when it can be taught, else the character's
 * current name, which only marks the match as confirmed.
 */
async function confirmedMatchAlias(client: DatabaseClient, scope: CastScope, snapshot: CastSnapshot, target: CastCharacter,
  candidate: Pick<CastDiscoveryCandidate, "name" | "identityEvidence">): Promise<string> {
  if (!candidate.identityEvidence.some(citation => holdsForm(citation.quote, candidate.name))) return target.name;
  const { cast, world } = await readCastReviewNames(client, scope, snapshot);
  const everyName = cast.map(({ characterId, names, learnedAliases = [] }) => ({ characterId, names: [...names, ...learnedAliases] }));
  return isTeachableForm(candidate.name, target.id, everyName, world) ? candidate.name : target.name;
}

/** The fact rules each discovery job froze. An undone match has no job, and its proposal holds no observations to judge. */
async function readCandidateFactPolicies(client: DatabaseClient, scope: CastScope, jobIds: readonly (string | null)[]): Promise<(jobId: string | null) => CastFactPolicy> {
  const ids = [...new Set(jobIds.filter((id): id is string => id !== null))];
  const policies = new Map(ids.length ? (await client.query<{ id: string; policy: string }>(`SELECT j.id,${castFactPolicySql("j")} AS policy FROM campaign_cast_discovery_jobs j
    WHERE j.campaign_id=$1 AND j.owner_user_id=$2 AND j.id=ANY($3::uuid[])`, [scope.campaignId, scope.ownerUserId, ids])).rows.map(row => [row.id, castFactPolicySchema.parse(row.policy)]) : []);
  return jobId => jobId ? policies.get(jobId) ?? "strict" : "strict";
}

/** Fields a State Edit, not the authored profile, holds on a character seeded from a world. */
const SEEDED_EDIT_FIELDS: readonly string[] = ["story.goals", "state.location", "state.condition", "state.clothing", "state.status", "appearance.description"];

/** The match event an undone match's review item came from; undo stores it in the item's key. */
const undoneEventId = (row: { reason: string; proposal: { localKey: string } }) => row.reason === "detached_attachment" ? row.proposal.localKey.replace(/^detach:/u, "") : null;

export function createCastCandidateRepository(pool: DatabasePool, editingEnabled: boolean, castPresetsEnabled = false) {
  return {
    async candidates(rawScope: CastScope, input: Partial<CastCandidateQuery> = {}) {
      const scope = castScopeSchema.parse(rawScope), query = castCandidateQuerySchema.parse(input);
      return withTransaction(pool, async (client) => {
        const cast = await initializeCastWithClient(client, scope);
        const effective = (id: string | null | undefined) => { const person = cast.characters.find(item => item.id === id); return person?.mergedIntoCharacterId ?? id; };
        const { items, active } = await readCastReview(client, scope, cast), reviewRevision = await readReviewRevision(client, scope);
        const listed = items.filter(item => (query.view !== "matches" || item.kind === "identity") && (query.view !== "details" || item.kind === "details")
          && (!query.cursor || item.id > query.cursor.toLowerCase()));
        const page = listed.slice(0, query.limit);
        const names = query.view === "review" && page.some(item => item.kind === "identity") ? await readCastReviewNames(client, scope, cast) : null;
        const undoneEventIds = names ? page.flatMap(item => undoneEventId(item.row) ?? []) : [];
        const undoneFrom = new Map(undoneEventIds.length ? (await client.query<{ id: string; character_id: string | null }>(`SELECT id,attachment->>'characterId' AS character_id
          FROM campaign_cast_events WHERE campaign_id=$1 AND owner_user_id=$2 AND id=ANY($3::uuid[])`, [scope.campaignId, scope.ownerUserId, undoneEventIds])).rows.map(event => [event.id, event.character_id]) : []);
        const narrations = new Map((await client.query(`SELECT turn_id,effective_narration FROM effective_turn_narrations
          WHERE campaign_id=$1 AND owner_user_id=$2 AND turn_id=ANY($3::uuid[])`, [scope.campaignId, scope.ownerUserId,
          [...new Set(page.filter(item => item.kind === "details").map(item => item.row.source.turnId))]])).rows.map(row => [row.turn_id as string, row.effective_narration as string]));
        const notRetracted = await retractedDiscoveryFactFilterWithClient(client, scope, cast.boundary);
        // "Current" for a proposal is the authored value its Apply replaces, read where the confirm path reads it.
        const starting = page.some(item => item.kind === "details") ? await readEffectiveStartingProfileAt(client, scope) : undefined;
        const startingProfile = starting?.profile;
        const factPolicyOf = await readCandidateFactPolicies(client, scope, page.filter(item => item.kind === "details").map(item => item.row.job_id));
        const candidates = page.map(({ row, pendingIndexes }) => {
          const saved = row.resolution_receipt ? castCandidateResolutionSchema.parse(row.resolution_receipt.result) : null;
          const pending = saved?.pendingObservations?.filter(item => pendingIndexes.includes(item.index));
          const currentCharacter = saved ? cast.characters.find(person => person.id === effective(saved.character.id)) : undefined;
          const exactMatches = query.view === "review" && !saved ? cast.characters.filter(person => !person.mergedIntoCharacterId &&
            [person.name, ...person.aliases].some(name => normalizeEntityTerm(name) === normalizeEntityTerm(row.proposal.name))) : [];
          const undoneEvent = undoneEventId(row), undone = undoneEvent ? { characterId: effective(undoneFrom.get(undoneEvent)) ?? undefined } : undefined;
          const suggested = exactMatches.length === 1 && !exactMatches[0]!.ignored && !exactMatches[0]!.removed && exactMatches[0]!.id !== undone?.characterId
            && (!row.proposal.existingCharacterId || row.proposal.existingCharacterId === exactMatches[0]!.id) ? exactMatches[0]!.id : undefined;
          const details = pending?.map(item => {
            const observation = row.proposal.observations[item.index]!;
            const source = castDiscoverySourceSchema.parse(row.source);
            const proposal = item.reason === PROFILE_EDIT_PROPOSAL_REASON;
            const fixedHidden = Boolean(currentCharacter?.campaignProfile) && isSeededFixedCandidateHidden(characterProfileSchema.parse(currentCharacter!.campaignProfile), observation.field);
            const writable = (observation.field !== "state.status" || isCastStatusValue(observation.value)) && Boolean(currentCharacter) && !fixedHidden
              && !(currentCharacter?.originProfile && !SEEDED_EDIT_FIELDS.includes(observation.field));
            const eligible = !proposal && writable && canAcceptReviewedCastObservation(source, narrations.get(source.turnId)!, observation, item.reason, factPolicyOf(row.job_id));
            const canAccept = eligible && notRetracted({ kind: "observe", characterId: currentCharacter!.id, field: observation.field, value: observation.value,
              mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn", turnId: source.turnId,
                turnNumber: source.turnNumber, narrationRevision: source.narrationRevision, sourceHash: source.sourceHash,
                paragraphId: observation.paragraphId, quote: observation.quote } });
            // A Profile Edit Proposal can only be applied or dismissed; every other detail keeps its own rules.
            const allowedActions = proposal ? ["dismiss", "confirm"] : ["dismiss", ...(writable && (currentCharacter?.origin.kind !== "protagonist" || (CAST_POV_SITUATION_FIELDS as readonly string[]).includes(observation.field)) ? ["confirm"] : []), ...(canAccept ? ["accept"] : [])];
            const authored = proposal && currentCharacter ? authoredValueForCastField(currentCharacter.origin.kind === "protagonist" ? startingProfile
              : currentCharacter.campaignProfile ? characterProfileSchema.parse(currentCharacter.campaignProfile) : undefined, observation.field) : undefined;
            return { observationIndex: item.index, field: observation.field, value: proposal ? proposedValueForCastField(authored, observation.field, observation.value) : observation.value, quote: observation.quote,
              reason: item.reason, allowedActions, ...(query.view === "review" ? { canAcceptObservation: canAccept,
                ...(!canAccept ? { acceptDisabledReason: eligible ? "retracted_source" : "source_not_eligible" } : {}) } : {}),
              sourceHash: row.source.sourceHash,
              ...optionalCurrentValue(authored),
              ...(proposal && currentCharacter?.origin.kind === "protagonist" && starting ? { profileRevision: starting.revision } : {}) };
          });
          return { id: row.id, reason: row.reason, reviewRevision,
            ...(!saved ? { reviewDetails: row.proposal.observations.flatMap((observation, observationIndex) => isReviewDismissed(active, row.source, { kind: "detail", proposal: row.proposal, observation }) ? [] : [{ observationIndex, observation }]) } : {}), ...(suggested ? { suggestedCharacterId: suggested } : {}),
            ...(!saved && names ? { suggestion: suggestCastIdentity({ ...names, form: row.proposal.name, proposedCharacterId: effective(row.proposal.existingCharacterId) ?? null, undone }) } : {}),
            proposal: { ...row.proposal, existingCharacterId: effective(row.proposal.existingCharacterId) ?? null, ...(pending ? { observations: pending.map(item => row.proposal.observations[item.index]) } : {}) },
            ...(saved ? { resolvedCharacterId: effective(saved.character.id), details: details ?? [] } : {}),
            source: { turnId: row.source.turnId, turnNumber: row.source.turnNumber, narrationRevision: row.source.narrationRevision, ...(query.view === "review" ? { sourceHash: row.source.sourceHash } : {}) } };
        });
        const fleshOut = query.view === "review" && !query.cursor ? await readFleshOutReviewItems(client, scope, cast) : [];
        return castCandidateListSchema.parse({ revision: cast.revision, boundary: cast.boundary, candidates,
          nextCursor: listed.length > query.limit ? page.at(-1)!.id : null, counts: countCastReviewItems(items), ...(fleshOut.length ? { fleshOut } : {}) });
      });
    },
    async resolveDetail(rawScope: CastScope, rawId: string, rawRequest: ReviewCastDetail) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId), request = reviewCastDetailSchema.parse(rawRequest);
      return withTransaction(pool, async client => {
        let cast = await initializeCastWithClient(client, scope);
        if (!editingEnabled) throw new CampaignCastError("cast_editing_disabled");
        const row = (await client.query("SELECT * FROM campaign_cast_discovery_candidates WHERE id=$1 AND campaign_id=$2 AND owner_user_id=$3 FOR UPDATE", [id, scope.campaignId, scope.ownerUserId])).rows[0];
        if (!row) throw new CampaignCastError("cast_not_found");
        const source = castDiscoverySourceSchema.parse(row.source);
        const turn = (await client.query("SELECT turn_number,correction_revision,effective_narration FROM effective_turn_narrations WHERE turn_id=$1 AND campaign_id=$2 AND owner_user_id=$3", [source.turnId, scope.campaignId, scope.ownerUserId])).rows[0];
        if (row.status === "cancelled" || !turn || source.scope.campaignId !== scope.campaignId || source.scope.ownerUserId !== scope.ownerUserId
          || source.timelineRevision !== cast.boundary.timelineRevision || source.turnNumber > cast.boundary.turnNumber
          || turn.turn_number !== source.turnNumber || turn.correction_revision !== source.narrationRevision || sha256(turn.effective_narration) !== source.sourceHash || request.sourceHash !== source.sourceHash) throw new CampaignCastError("cast_revision_conflict");
        const requestHash = sha256(stableStringify({ id, request }));
        const decisions = row.detail_decisions as { observationIndex: number; idempotencyKey: string; requestHash: string; result: unknown }[];
        const prior = decisions.find(item => item.idempotencyKey === request.idempotencyKey);
        if (prior) {
          if (prior.requestHash !== requestHash) throw new CampaignCastError("cast_idempotency_conflict");
          return reviewCastDetailResultSchema.parse(prior.result);
        }
        const priorJournal = (await client.query("SELECT result_receipt FROM campaign_cast_review_decisions WHERE campaign_id=$1 AND owner_user_id=$2 AND idempotency_key=$3", [scope.campaignId, scope.ownerUserId, request.idempotencyKey])).rows[0];
        if (priorJournal) {
          if (priorJournal.result_receipt.legacyRequestHash !== requestHash) throw new CampaignCastError("cast_idempotency_conflict");
          return reviewCastDetailResultSchema.parse(priorJournal.result_receipt.legacyDetail);
        }
        const resolution = row.resolution_receipt ? castCandidateResolutionSchema.parse(row.resolution_receipt.result) : null;
        const original = cast.characters.find(item => item.id === resolution?.character.id);
        const character = cast.characters.find(item => item.id === (original?.mergedIntoCharacterId ?? original?.id));
        if (character?.removed) throw new CampaignCastError("cast_character_removed");
        if (!character || !resolution?.pendingObservations?.some(item => item.index === request.observationIndex)
          || decisions.some(item => item.observationIndex === request.observationIndex)) throw new CampaignCastError("cast_invalid_request");
        // A Profile Edit Proposal is applied through the character's profile authority, so it is exempt from the
        // fixed-field and Starting Character refusals below. It can only be confirmed or dismissed, never accepted.
        const proposalDetail = isProfileEditProposalDetail(row.resolution_receipt, request.observationIndex);
        if (proposalDetail && request.action === "accept") throw new CampaignCastError("cast_invalid_request");
        // The Starting Character accepts a review item as evidence for any field and confirms one only on a situation field
        // (a State Edit); confirming a stable field belongs to the profile authority, so it keeps the editor refusal.
        const reviewedField = row.proposal.observations[request.observationIndex]?.field as string | undefined;
        const startingConfirmAllowed = request.action === "confirm" && reviewedField !== undefined && (CAST_POV_SITUATION_FIELDS as readonly string[]).includes(reviewedField);
        if (character.origin.kind === "protagonist" && request.action === "confirm" && !proposalDetail && !startingConfirmAllowed) throw new CampaignCastError("cast_starting_character_fixed");
        if (request.expectedReviewRevision !== undefined && request.expectedReviewRevision !== await readReviewRevision(client, scope)) throw new CampaignCastError("cast_revision_conflict");
        if (row.status !== "pending" || character.revision !== request.expectedCharacterRevision || cast.revision !== request.expectedCastRevision
          || stableStringify(cast.boundary) !== stableStringify(request.expectedBoundary)) throw new CampaignCastError("cast_revision_conflict");
        const stillPending = await client.query(`SELECT 1 FROM campaign_cast_discovery_candidates p
          WHERE p.id=$1 AND EXISTS (SELECT 1 FROM (${pendingCastDetailSql}) pending WHERE (pending.item->>'index')::integer=$2)`, [id, request.observationIndex]);
        if (!stillPending.rowCount) throw new CampaignCastError("cast_invalid_request");
        const activeDismissals = await readActiveReviewDismissals(client, scope, cast.characters);
        if (isReviewDismissed(activeDismissals, source, { kind: "detail", proposal: row.proposal,
          observation: row.proposal.observations[request.observationIndex] })) throw new CampaignCastError("cast_invalid_request");
        if ((await client.query("SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2 AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1", [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
        const observation = row.proposal.observations[request.observationIndex];
        if (request.action !== "dismiss" && !castTrackedFieldSchema.safeParse(observation.field).success) throw new CampaignCastError("cast_invalid_request");
        if (request.action === "confirm" && observation.field === "state.status" && !isCastStatusValue(request.confirmedValue ?? observation.value)) throw new CampaignCastError("cast_invalid_request");
        // The original fields keep their old refusal, dismissal included. Refusing to dismiss a newer one would leave the inbox stuck.
        const r0Field = castFieldSchema.safeParse(observation.field).success;
        const applyingProposal = proposalDetail && request.action === "confirm";
        if (applyingProposal) {
          const profile = character.origin.kind === "protagonist" ? (await readEffectiveStartingProfileAt(client, scope)).profile
            : character.campaignProfile ? characterProfileSchema.parse(character.campaignProfile) : undefined;
          const value = request.confirmedValue ?? proposedValueForCastField(authoredValueForCastField(profile, observation.field), observation.field, observation.value);
          const shaped = authoredShapeForCastField(observation.field, value);
          // Applying a blank value would erase the authored field rather than change it.
          if (!value.trim()) throw new CampaignCastError("cast_invalid_request");
          try { validateCastFiction(value); } catch { throw new CampaignCastError("cast_invalid_request"); }
          const path = authoredPathForCastField(observation.field), [section, key] = path.split(".") as [string, string];
          if (character.origin.kind === "protagonist") {
            await client.query("SELECT 1 FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE", [scope.campaignId, scope.ownerUserId]);
            const stored = await readStartingProfile(client, scope);
            // An older release edits the profile without moving the cast fence, so Apply also fences on the profile
            // revision the proposal was shown at; a newer profile edit is never silently overwritten.
            if (request.action !== "confirm" || request.expectedProfileRevision === undefined
              || stored.revision !== request.expectedProfileRevision) throw new CampaignCastError("cast_revision_conflict");
            const effective = stored.effective;
            const next = structuredClone(effective.profile ?? characterProfileSchema.parse({})) as Record<string, any>;
            next[section]![key] = shaped;
            let parsed: { name: string; profile: z.infer<typeof characterProfileSchema> };
            try { parsed = campaignCharacterProfileSchema.parse({ name: effective.name || character.name, profile: next }); } catch { throw new CampaignCastError("cast_invalid_request"); }
            await writeStartingCharacterProfile(client, scope, parsed, "manual");
          } else {
            await applyAuthoredProfileEditWithClient(client, scope, character.id, { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary,
              expectedCharacterRevision: character.revision, idempotencyKey: `detail:${id}:${sha256(request.idempotencyKey)}`, set: { [path]: shaped } }, editingEnabled);
          }
          cast = await initializeCastWithClient(client, scope);
        }
        if ((r0Field || request.action !== "dismiss") && !proposalDetail && isSeededFixedCandidateHidden(character.campaignProfile && characterProfileSchema.parse(character.campaignProfile), observation.field)) throw new CampaignCastError("cast_fixed_field_override", [{ path: observation.field, code: "fixed_field" }]);
        if (character.originProfile && !proposalDetail && request.action !== "dismiss" && !SEEDED_EDIT_FIELDS.includes(observation.field)) throw new CampaignCastError("cast_fixed_field_override", [{ path: observation.field, code: "fixed_field" }]);
        if (request.action === "dismiss") {
          const result = reviewCastDetailResultSchema.parse({ character, revision: cast.revision, boundary: cast.boundary, candidateId: id,
            observationIndex: request.observationIndex, disposition: "dismiss" });
          await reviewDecisionWithClient(client, scope, id, { action: "dismiss_detail", observationIndex: request.observationIndex,
            expectedCastRevision: request.expectedCastRevision, expectedBoundary: request.expectedBoundary, sourceHash: request.sourceHash,
            expectedReviewRevision: await readReviewRevision(client, scope), idempotencyKey: request.idempotencyKey }, editingEnabled,
            { legacyDetail: result, legacyRequestHash: requestHash });
          return result;
        }
        let observationId: string | undefined;
        if (request.action === "accept") {
          const reason = resolution.pendingObservations.find(item => item.index === request.observationIndex)!.reason;
          if (!canAcceptReviewedCastObservation(source, turn.effective_narration, observation, reason, (await readCandidateFactPolicies(client, scope, [row.job_id]))(row.job_id))) throw new CampaignCastError("cast_invalid_request");
          const receipt = await applyCastBatchWithClient(client, scope, { boundary: cast.boundary, idempotencyKey: `detail:${id}:${sha256(request.idempotencyKey)}`,
            commands: [{ kind: "observe", characterId: character.id, field: observation.field, value: observation.value,
              mode: "fact", speakerCharacterId: null, supersedesObservationId: null,
              evidence: { kind: "turn", turnId: source.turnId, turnNumber: source.turnNumber, narrationRevision: source.narrationRevision,
                sourceHash: source.sourceHash, paragraphId: observation.paragraphId, quote: observation.quote } }] }, { suppressRetractedFacts: true });
          observationId = receipt.observationIds[0];
          cast = await initializeCastWithClient(client, scope);
        }
        if (request.action === "confirm" && !applyingProposal) {
          const value = request.confirmedValue ?? observation.value;
          try { validateCastFiction(value); } catch { throw new CampaignCastError("cast_invalid_request"); }
          await applyCastBatchWithClient(client, scope, { boundary: cast.boundary, idempotencyKey: `detail:${id}:${sha256(request.idempotencyKey)}`,
            commands: [{ kind: "override", characterId: character.id, field: observation.field, value }] });
          cast = await initializeCastWithClient(client, scope);
        }
        const result = reviewCastDetailResultSchema.parse({ character: cast.characters.find(item => item.id === character.id), revision: cast.revision,
          boundary: cast.boundary, candidateId: id, observationIndex: request.observationIndex, disposition: request.action, ...(observationId ? { observationId } : {}) });
        decisions.push({ observationIndex: request.observationIndex, idempotencyKey: request.idempotencyKey, requestHash, result });
        await client.query("UPDATE campaign_cast_discovery_candidates SET detail_decisions=$2,status=$3 WHERE id=$1 AND campaign_id=$4 AND owner_user_id=$5", [id, JSON.stringify(decisions),
          decisions.length >= resolution.pendingObservations.length ? "resolved" : "pending", scope.campaignId, scope.ownerUserId]);
        return result;
      });
    },
    async resolveCandidate(rawScope: CastScope, rawId: string, rawRequest: ResolveCastCandidate) {
      const scope = castScopeSchema.parse(rawScope), id = z.uuid().parse(rawId), request = resolveCastCandidateSchema.parse(rawRequest);
      return withTransaction(pool, async (client) => {
        let cast = await initializeCastWithClient(client, scope);
        if (!editingEnabled) throw new CampaignCastError("cast_editing_disabled");
        const row = (await client.query("SELECT * FROM campaign_cast_discovery_candidates WHERE id=$1 AND campaign_id=$2 AND owner_user_id=$3 FOR UPDATE",
          [id, scope.campaignId, scope.ownerUserId])).rows[0];
        if (!row) throw new CampaignCastError("cast_not_found");
        const source = castDiscoverySourceSchema.parse(row.source);
        const turn = (await client.query("SELECT n.turn_number,n.correction_revision,n.effective_narration,t.pov_character_id FROM effective_turn_narrations n JOIN turns t ON t.id=n.turn_id WHERE n.turn_id=$1 AND n.campaign_id=$2 AND n.owner_user_id=$3",
          [source.turnId, scope.campaignId, scope.ownerUserId])).rows[0];
        if (row.status === "cancelled" || source.scope.campaignId !== scope.campaignId || source.scope.ownerUserId !== scope.ownerUserId
          || source.timelineRevision !== cast.boundary.timelineRevision || !turn || turn.turn_number !== source.turnNumber
          || source.turnNumber > cast.boundary.turnNumber || turn.correction_revision !== source.narrationRevision
          || sha256(turn.effective_narration) !== source.sourceHash) throw new CampaignCastError("cast_revision_conflict");
        const requestHash = sha256(stableStringify({ id, request }));
        if (row.resolution_receipt) {
          if (row.resolution_receipt.idempotencyKey !== request.idempotencyKey || row.resolution_receipt.requestHash !== requestHash) {
            throw new CampaignCastError("cast_idempotency_conflict");
          }
          return castCandidateResolutionSchema.parse(row.resolution_receipt.result);
        }
        const proposedBeforeFence = cast.characters.find(person => person.id === row.proposal.existingCharacterId);
        const selectedBeforeFence = request.action === "attach" ? cast.characters.find(person => person.id === request.characterId) : undefined;
        if ([proposedBeforeFence, selectedBeforeFence].some(person => person && cast.characters.find(target => target.id === (person.mergedIntoCharacterId ?? person.id))?.removed)) throw new CampaignCastError("cast_character_removed");
        if (request.expectedReviewRevision !== undefined && request.expectedReviewRevision !== await readReviewRevision(client, scope)) throw new CampaignCastError("cast_revision_conflict");
        if (row.status !== "pending" || cast.revision !== request.expectedCastRevision
          || stableStringify(cast.boundary) !== stableStringify(request.expectedBoundary)) throw new CampaignCastError("cast_revision_conflict");
        if ((await client.query(`SELECT id FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2
          AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`,
        [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_generation_active");
        const requested = request.action === "attach" ? cast.characters.find(person => person.id === request.characterId) : undefined;
        const resolved = cast.characters.find(person => person.id === (requested?.mergedIntoCharacterId ?? requested?.id));
        if (request.action === "attach" && !resolved) throw new CampaignCastError("cast_invalid_request");
        const proposed = cast.characters.find(person => person.id === row.proposal.existingCharacterId);
        const proposedTarget = cast.characters.find(person => person.id === (proposed?.mergedIntoCharacterId ?? proposed?.id));
        if (resolved?.removed || proposedTarget?.removed) throw new CampaignCastError("cast_character_removed");
        const activeDismissals = await readActiveReviewDismissals(client, scope, cast.characters);
        if (isReviewDismissed(activeDismissals, source, { kind: "identity", proposal: row.proposal })) throw new CampaignCastError("cast_invalid_request");
        const factPolicy = (await readCandidateFactPolicies(client, scope, [row.job_id]))(row.job_id);
        // "You" is the source turn's Point-of-View Character, as publication reads it.
        const pointOfView = cast.characters.find(person => turn.pov_character_id ? person.id === turn.pov_character_id : person.origin.kind === "protagonist");
        const validated = resolveCastDiscoveryEvidence({ source, factPolicy, pointOfViewCharacterId: pointOfView?.mergedIntoCharacterId ?? pointOfView?.id,
          ...(usesSentenceFacts(factPolicy) ? { currentStatuses: await readCastStatusesAtWithClient(client, scope, source.turnNumber) } : {}), candidate: { ...row.proposal, existingCharacterId: proposedTarget?.id ?? row.proposal.existingCharacterId }, knownCharacters: cast.characters.filter(person => !person.mergedIntoCharacterId),
          characterId: resolved?.id ?? null });
        if (!validated.candidate) throw new CampaignCastError("cast_invalid_request");
        const dismissedIndexes = row.proposal.observations.flatMap((observation: any, index: number) =>
          isReviewDismissed(activeDismissals, source, { kind: "detail", proposal: row.proposal, observation }) ? [index] : []);
        const candidate = { ...validated.candidate, observations: validated.candidate.observations.map((observation, position) => ({ ...observation, index: validated.observationIndexes[position]! }))
          .filter(observation => !dismissedIndexes.includes(observation.index)) };
        for (const index of dismissedIndexes) if (!validated.pendingObservations.some(item => item.index === index)) validated.pendingObservations.push({ index, reason: "dismissed" });
        // A lasting change to an authored character is held as a Profile Edit Proposal, exactly as publication holds it;
        // only the other observations are recorded on this identity.
        const splitAuthored = createAuthoredObservationSplitter(client, scope);
        let lasting: CastPersistedCandidate["observations"] = [];
        const observeFor = async (subject: AuthoredSubject | null) => {
          const split = subject ? await splitAuthored(subject, candidate.observations) : { observe: candidate.observations, propose: [] };
          assertStartingCharacterObservations(subject, split.observe);
          lasting = split.propose.map(observation => row.proposal.observations[observation.index]);
          return split.observe;
        };
        const proposeFor = async (character: CastCharacter | undefined) => {
          if (!character || !lasting.length) return;
          const { observations: _observations, ...proposal } = castPersistedCandidateSchema.parse(row.proposal);
          // The identity row keeps its own key; this one is unique per identity candidate and resolves once.
          await insertHeldDetailsWithClient(client, { scope, jobId: row.job_id, chunkOrdinal: row.chunk_ordinal, localKey: `review:${id}`,
            source, proposal, character, revision: cast.revision, boundary: cast.boundary, held: heldProposals(lasting) });
        };
        const evidence = (quote: { paragraphId: string; quote: string }): Extract<CastEvidence, { kind: "turn" }> => ({ kind: "turn",
          turnId: source.turnId, turnNumber: source.turnNumber, narrationRevision: source.narrationRevision, sourceHash: source.sourceHash,
          paragraphId: castSourceParagraphId(quote.paragraphId), quote: quote.quote });
        const key = `candidate:${id}:${sha256(request.idempotencyKey)}`;
        let characterId = request.action === "attach" ? resolved?.id ?? null : null;
        if (!characterId) {
          const pinned = (await client.query(`SELECT c.world_version_id,w.world_id,w.content FROM campaigns c JOIN world_versions w ON w.id=c.world_version_id AND w.owner_user_id=c.owner_user_id WHERE c.id=$1 AND c.owner_user_id=$2`, [scope.campaignId, scope.ownerUserId])).rows[0];
          const terms = [candidate.name, ...candidate.aliases].map(normalizeEntityTerm);
          const matches = castDiscoveryWorldIdentities(pinned.content).filter(person => [person.name, ...person.aliases].some(name => terms.includes(normalizeEntityTerm(name))));
          const roster = (Array.isArray(pinned.content?.playableCharacters) ? pinned.content.playableCharacters : []).map((entry: unknown) => playableCharacterSchema.safeParse(entry)).map((entry: ReturnType<typeof playableCharacterSchema.safeParse>) => entry.success ? entry.data : null);
          if (matches.length > 1 && castPresetsEnabled) throw new CampaignCastError("cast_invalid_request");
          const match = matches[0], index = match ? roster.findIndex((entry: ReturnType<typeof playableCharacterSchema.parse> | null) => entry?.id === match.entityId) : -1, entry = roster[index];
          if (entry) {
            const captured = row.job_id ? (await client.query("SELECT validation_summary->'worldIdentitySnapshot' AS snapshot FROM campaign_cast_discovery_receipts WHERE job_id=$1 AND chunk_ordinal=$2 AND campaign_id=$3 AND owner_user_id=$4", [row.job_id, row.chunk_ordinal, scope.campaignId, scope.ownerUserId])).rows[0]?.snapshot : null;
            const oldIdentities = Array.isArray(captured?.identities) ? captured.identities.filter((person: { entityId?: unknown }) => person.entityId === entry.id) : [];
            const sourceWorld = captured?.worldVersionId ? (await client.query("SELECT world_id FROM world_versions WHERE id=$1 AND owner_user_id=$2", [captured.worldVersionId, scope.ownerUserId])).rows[0]?.world_id : undefined;
            const decision = await readFirstAppearanceDecision(client, scope, { frozenPermission: true, livePermission: castPresetsEnabled,
              sourceWorldId: sourceWorld ?? "", rosterCharacterId: entry.id,
              identityStillSupported: oldIdentities.length === 1 && stableStringify(oldIdentities[0]) === stableStringify(match),
              unique: matches.length === 1, detached: row.reason === "detached_attachment" });
            if (decision === "review") throw new CampaignCastError("cast_invalid_request");
            if (decision === "protagonist") characterId = cast.characters.find(person => person.origin.kind === "protagonist")?.id ?? null;
            if (decision === "seed") {
              const represented = cast.characters.filter(person => person.origin.kind === "world" && person.origin.entityId === entry.id || person.originProfile?.evidence.kind === "world" && person.originProfile.entityId === entry.id);
              if (represented.length) throw new CampaignCastError("cast_invalid_request");
              characterId = randomUUID();
              const citation = candidate.identityEvidence[0]!, paragraphId = castSourceParagraphId(citation.paragraphId);
              const narrated = buildCastDiscoverySource({ scope, timelineRevision: source.timelineRevision, turnId: source.turnId, turnNumber: source.turnNumber,
                narrationRevision: source.narrationRevision, narration: turn.effective_narration }).paragraphs.find(item => item.id === paragraphId);
              const start = narrated?.text.indexOf(citation.quote) ?? -1;
              if (start < 0) throw new CampaignCastError("cast_invalid_request");
              const observed = await observeFor({ origin: { kind: "world", worldVersionId: pinned.world_version_id, entityId: entry.id },
                campaignProfile: entry.profile ?? characterProfileSchema.parse({ unclassifiedNotes: entry.characterText }) });
              const receipt = await seedCampaignCastWithClient(client, scope, { characterId, worldVersionId: pinned.world_version_id, entry, index,
                boundary: cast.boundary, idempotencyKey: `${key}:seed`, narrationAlias: candidate.name,
                attachment: { basis: "unique_world_name", sourceRanges: [{ turnId: source.turnId, narrationRevision: source.narrationRevision, sourceHash: source.sourceHash, paragraphId, start, end: start + citation.quote.length }] }, evidenceCommands: [
                  { kind: "mention", characterId, evidence: evidence(candidate.identityEvidence[0]!) },
                  ...observed.map(observation => ({ kind: "observe" as const, characterId: characterId!, field: observation.field,
                    value: observation.value, mode: observation.mode, speakerCharacterId: observation.speakerCharacterId,
                    evidence: evidence({ paragraphId: observation.paragraphId, quote: observation.quote }), supersedesObservationId: null }))
                ] });
              cast = await initializeCastWithClient(client, scope);
              await proposeFor(cast.characters.find(person => person.id === characterId));
              const result = castCandidateResolutionSchema.parse({ candidateId: id, character: cast.characters.find(person => person.id === characterId),
                revision: cast.revision, boundary: cast.boundary, observationIds: receipt.observationIds, pendingObservations: validated.pendingObservations });
              await client.query("UPDATE campaign_cast_discovery_candidates SET status=$3,resolution_receipt=$2 WHERE id=$1 AND campaign_id=$4 AND owner_user_id=$5",
                [id, JSON.stringify({ idempotencyKey: request.idempotencyKey, requestHash, result }), validated.pendingObservations.length ? "pending" : "resolved", scope.campaignId, scope.ownerUserId]);
              return result;
            }
          }
        }
        let automation: CastAutomation | null = null;
        if (!characterId) {
          automation = await newCharacterAutomation(client, scope, { discoveryJobId: row.job_id });
          const receipt = await applyCastBatchWithClient(client, scope, { boundary: cast.boundary, idempotencyKey: `${key}:create`,
            commands: [{ kind: "create", name: candidate.name, aliases: candidate.aliases, origin: { kind: "discovered" }, evidence: evidence(candidate.identityEvidence[0]!) }] });
          characterId = receipt.characterIds[0]!;
        }
        const subject = cast.characters.find(person => person.id === characterId);
        const observed = await observeFor(subject ? { origin: subject.origin, campaignProfile: subject.campaignProfile ? characterProfileSchema.parse(subject.campaignProfile) : undefined } : null);
        // A confirmed match is undoable like an automatic one, and its learn_alias tells the two apart.
        // A passage that cannot be located exactly cannot be undone, so it records no match and teaches nothing.
        const sourceRanges = request.action === "attach" && resolved ? castCitationRanges(buildCastDiscoverySource({ ...source, narration: turn.effective_narration }), candidate.identityEvidence) : null;
        const match = sourceRanges ? { alias: await confirmedMatchAlias(client, scope, cast, resolved!, candidate), attachment: { characterId, basis: "unique_name" as const, sourceRanges } } : null;
        const receipt = await applyCastBatchWithClient(client, scope, { boundary: cast.boundary, idempotencyKey: `${key}:evidence`, commands: [
          ...(match ? [{ kind: "learn_alias" as const, characterId, alias: match.alias, turnNumber: source.turnNumber }] : []),
          ...(match ? candidate.identityEvidence : candidate.identityEvidence.slice(0, 1)).map(citation => ({ kind: "mention" as const, characterId: characterId!, evidence: evidence(citation) })),
          ...observed.map((observation) => ({ kind: "observe" as const, characterId: characterId!, field: observation.field,
            value: observation.value, mode: observation.mode, speakerCharacterId: observation.speakerCharacterId,
            evidence: evidence({ paragraphId: observation.paragraphId, quote: observation.quote }), supersedesObservationId: null })),
          ...automationCommands(characterId, automation)
        ] }, { suppressRetractedFacts: true, ...(match ? { attachment: match.attachment } : {}) });
        if (automation?.autoFleshOut) await queueAutomaticFleshOut(client, scope, characterId);
        cast = await initializeCastWithClient(client, scope);
        await proposeFor(cast.characters.find(person => person.id === characterId));
        const result = castCandidateResolutionSchema.parse({ candidateId: id, character: cast.characters.find((person) => person.id === characterId),
          revision: cast.revision, boundary: cast.boundary, observationIds: receipt.observationIds, pendingObservations: validated.pendingObservations });
        await client.query("UPDATE campaign_cast_discovery_candidates SET status=$3,resolution_receipt=$2 WHERE id=$1 AND campaign_id=$4 AND owner_user_id=$5",
          [id, JSON.stringify({ idempotencyKey: request.idempotencyKey, requestHash, result }), validated.pendingObservations.length ? "pending" : "resolved", scope.campaignId, scope.ownerUserId]);
        return result;
      });
    }
  };
}
