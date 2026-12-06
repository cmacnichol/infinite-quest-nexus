import { reviewCastDetailSchema, reviewCastDetailResultSchema, type ReviewCastDetail } from "../../contracts/src/campaign-cast-discovery.js";
import { isSeededFixedCandidateHidden, validateCastFiction } from "../../domain/src/campaign-cast.js";
import { z } from "zod";
import { campaignCharacterProfileSchema, characterProfileSchema, playableCharacterSchema } from "../../contracts/src/world-library.js";
import { effectiveCampaignCharacter } from "../../domain/src/world-characters.js";
import { writeStartingCharacterProfile } from "./campaign-transfer-character-repository.js";
import { randomUUID } from "node:crypto";
import { castDiscoveryWorldIdentities } from "../../domain/src/campaign-cast-world-identities.js";
import { readFirstAppearanceDecision } from "./campaign-cast-first-appearance.js";
import { CAST_POV_SITUATION_FIELDS, castEffectiveAliases, castFieldSchema, castScopeSchema, type CastCharacter, type CastScope, type CastEvidence } from "../../contracts/src/campaign-cast.js";
import { castCandidateQuerySchema, castCandidateListSchema, castCandidateResolutionSchema, castDiscoverySourceSchema, castPersistedCandidateSchema,
  resolveCastCandidateSchema, type CastCandidateQuery, type CastDiscoveryCandidate, type CastPersistedCandidate, type ResolveCastCandidate } from "../../contracts/src/campaign-cast-discovery.js";
import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import { buildCastDiscoverySource, castWorldNames, canAcceptReviewedCastObservation, resolveCastDiscoveryEvidence } from "../../domain/src/campaign-cast-discovery.js";
import { castCitationRanges, castSourceParagraphId } from "../../domain/src/campaign-cast-attachments.js";
import { holdsForm, isTeachableForm } from "../../domain/src/campaign-cast-name-matching.js";
import { captureCastDiscoveryIdentities } from "./campaign-cast-discovery-publication.js";
import { normalizeEntityTerm } from "../../domain/src/entity-references.js";
import { sha256, stableStringify } from "../../domain/src/text.js";
import { applyAuthoredProfileEditWithClient, initializeCastWithClient, applyCastBatchWithClient, seedCampaignCastWithClient, retractedDiscoveryFactFilterWithClient } from "./campaign-cast-repository.js";
import { withTransaction, type DatabaseClient, type DatabasePool } from "./pool.js";
import { readActiveReviewDismissals, isReviewDismissed, readReviewRevision, reviewDecisionWithClient } from "./campaign-cast-review-decision-repository.js";
import { pendingCastDetailSql } from "./campaign-cast-review-sql.js";
import { PROFILE_EDIT_PROPOSAL_REASON, authoredPathForCastField, authoredValueForCastField, isProfileEditProposalDetail, type AuthoredSubject } from "../../domain/src/campaign-cast-profile-proposals.js";
import { assertStartingCharacterObservations, createAuthoredObservationSplitter, insertProfileEditProposalWithClient, readEffectiveStartingProfileAt } from "./campaign-cast-profile-proposal-split.js";

const optionalCurrentValue = (value: string | undefined) => value?.trim() ? { currentValue: value } : {};

/**
 * The `learn_alias` value for a match the user confirms: the matched form when it can be taught, else the character's
 * current name, which only marks the match as confirmed.
 */
async function confirmedMatchAlias(client: DatabaseClient, scope: CastScope, characters: readonly CastCharacter[], target: CastCharacter,
  candidate: Pick<CastDiscoveryCandidate, "name" | "identityEvidence">): Promise<string> {
  if (!candidate.identityEvidence.some(citation => holdsForm(citation.quote, candidate.name))) return target.name;
  const cast = characters.filter(person => !person.mergedIntoCharacterId).map(person => ({ characterId: person.id, names: [person.name, ...castEffectiveAliases(person)] }));
  const { worldCharacters, representedWorldCharacters = [] } = await captureCastDiscoveryIdentities(client, scope);
  return isTeachableForm(candidate.name, target.id, cast, castWorldNames([...worldCharacters, ...representedWorldCharacters], representedWorldCharacters)) ? candidate.name : target.name;
}

export function createCastCandidateRepository(pool: DatabasePool, editingEnabled: boolean, castPresetsEnabled = false) {
  return {
    async candidates(rawScope: CastScope, input: Partial<CastCandidateQuery> = {}) {
      const scope = castScopeSchema.parse(rawScope), query = castCandidateQuerySchema.parse(input);
      return withTransaction(pool, async (client) => {
        const cast = await initializeCastWithClient(client, scope);
        const effective = (id: string | null | undefined) => { const person = cast.characters.find(item => item.id === id); return person?.mergedIntoCharacterId ?? id; };
        const hiddenFields: Record<string, string[]> = {};
        for (const person of cast.characters) {
          if (!person.campaignProfile) continue;
          const profile = characterProfileSchema.parse(person.campaignProfile);
          hiddenFields[person.id] = castFieldSchema.options.filter(field => isSeededFixedCandidateHidden(profile, field));
          for (const historical of cast.characters.filter(item => item.mergedIntoCharacterId === person.id)) hiddenFields[historical.id] = hiddenFields[person.id]!;
        }
        const visiblePending = `${pendingCastDetailSql} AND (item.value->>'reason'='${PROFILE_EDIT_PROPOSAL_REASON}' OR NOT COALESCE(
          ($10::jsonb -> (p.resolution_receipt #>> '{result,character,id}'))
          ? (p.proposal->'observations'->((item.value->>'index')::integer)->>'field'), false))`;
        const active = await readActiveReviewDismissals(client, scope, cast.characters), reviewRevision = await readReviewRevision(client, scope);
        const rows: any[] = [];
        let scanCursor = query.cursor ?? null;
        while (rows.length <= query.limit) {
          const batch = (await client.query(`SELECT p.id,p.reason,p.proposal,p.source,p.resolution_receipt,p.detail_decisions,n.effective_narration,
          ARRAY(SELECT (pending.item->>'index')::integer FROM (${visiblePending}) pending) AS pending_indexes FROM campaign_cast_discovery_candidates p
          JOIN effective_turn_narrations n ON n.turn_id=(p.source->>'turnId')::uuid AND n.campaign_id=p.campaign_id AND n.owner_user_id=p.owner_user_id
          WHERE p.campaign_id=$1 AND p.owner_user_id=$2 AND p.status='pending' AND ($3::uuid IS NULL OR p.id>$3)
            AND (p.resolution_receipt IS NULL OR EXISTS (${visiblePending}))
            AND ($6::boolean=false OR (p.resolution_receipt IS NULL
              AND NOT (COALESCE(p.proposal->>'existingCharacterId','')=ANY($7::text[]))))
            AND ($8::boolean=false OR (p.resolution_receipt IS NOT NULL AND EXISTS (${visiblePending})))
            AND ($9::boolean=false OR p.resolution_receipt IS NOT NULL OR NOT (COALESCE(p.proposal->>'existingCharacterId','')=ANY($7::text[])))
            AND (p.source->>'timelineRevision')::integer=$4 AND n.turn_number=(p.source->>'turnNumber')::integer AND n.turn_number<=$5
            AND n.correction_revision=(p.source->>'narrationRevision')::integer
            AND encode(digest(n.effective_narration,'sha256'),'hex')=p.source->>'sourceHash'
            AND NOT (COALESCE(p.resolution_receipt #>> '{result,character,id}', p.proposal->>'existingCharacterId', '')=ANY($11::text[]))
          ORDER BY p.id LIMIT 50`, [scope.campaignId, scope.ownerUserId, scanCursor, cast.boundary.timelineRevision,
          cast.boundary.turnNumber, query.view === "matches", cast.characters.filter(person => person.ignored).map(person => person.id), query.view === "details", query.view === "review", JSON.stringify(hiddenFields), cast.characters.filter(person => cast.characters.find(target => target.id === effective(person.id))?.removed).map(person => person.id)])).rows;
          for (const row of batch) {
            if (!row.resolution_receipt && isReviewDismissed(active, row.source, { kind: "identity", proposal: row.proposal })) continue;
            row.pending_indexes = row.pending_indexes.filter((index: number) => !isReviewDismissed(active, row.source, { kind: "detail", proposal: row.proposal, observation: row.proposal.observations[index] }));
            if (!row.resolution_receipt || row.pending_indexes.length > 0) rows.push(row);
            if (rows.length > query.limit) break;
          }
          if (batch.length < 50 || rows.length > query.limit) break;
          scanCursor = batch.at(-1)!.id;
        }
        const notRetracted = await retractedDiscoveryFactFilterWithClient(client, scope, cast.boundary);
        // "Current" for a proposal is the authored value its Apply replaces, read where the confirm path reads it.
        const starting = rows.some(row => row.resolution_receipt) ? await readEffectiveStartingProfileAt(client, scope) : undefined;
        const startingProfile = starting?.profile;
        const candidates = rows.slice(0, query.limit).map((row) => {
          const saved = row.resolution_receipt ? castCandidateResolutionSchema.parse(row.resolution_receipt.result) : null;
          const pending = saved?.pendingObservations?.filter(item => row.pending_indexes.includes(item.index));
          const currentCharacter = saved ? cast.characters.find(person => person.id === effective(saved.character.id)) : undefined;
          const exactMatches = query.view === "review" && !saved ? cast.characters.filter(person => !person.mergedIntoCharacterId &&
            [person.name, ...person.aliases].some(name => normalizeEntityTerm(name) === normalizeEntityTerm(row.proposal.name))) : [];
          const suggested = exactMatches.length === 1 && !exactMatches[0]!.ignored && !exactMatches[0]!.removed
            && (!row.proposal.existingCharacterId || row.proposal.existingCharacterId === exactMatches[0]!.id) ? exactMatches[0]!.id : undefined;
          const details = pending?.map(item => {
            const observation = row.proposal.observations[item.index];
            const source = castDiscoverySourceSchema.parse(row.source);
            const proposal = item.reason === PROFILE_EDIT_PROPOSAL_REASON;
            const fixedHidden = Boolean(currentCharacter?.campaignProfile) && isSeededFixedCandidateHidden(characterProfileSchema.parse(currentCharacter!.campaignProfile), observation.field);
            const writable = castFieldSchema.safeParse(observation.field).success
              && Boolean(currentCharacter) && !fixedHidden
              && !(currentCharacter?.originProfile && !["story.goals", "state.location", "state.condition", "state.clothing", "appearance.description"].includes(observation.field));
            const eligible = !proposal && writable && canAcceptReviewedCastObservation(source, row.effective_narration, observation, item.reason);
            const canAccept = eligible && notRetracted({ kind: "observe", characterId: currentCharacter!.id, field: observation.field, value: observation.value,
              mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn", turnId: source.turnId,
                turnNumber: source.turnNumber, narrationRevision: source.narrationRevision, sourceHash: source.sourceHash,
                paragraphId: observation.paragraphId, quote: observation.quote } });
            // A Profile Edit Proposal can only be applied or dismissed; every other detail keeps its own rules.
            const allowedActions = proposal ? ["dismiss", "confirm"] : ["dismiss", ...(writable && (currentCharacter?.origin.kind !== "protagonist" || (CAST_POV_SITUATION_FIELDS as readonly string[]).includes(observation.field)) ? ["confirm"] : []), ...(canAccept ? ["accept"] : [])];
            return { observationIndex: item.index, field: observation.field, value: observation.value, quote: observation.quote,
              reason: item.reason, allowedActions, ...(query.view === "review" ? { canAcceptObservation: canAccept,
                ...(!canAccept ? { acceptDisabledReason: eligible ? "retracted_source" : "source_not_eligible" } : {}) } : {}),
              sourceHash: row.source.sourceHash,
              ...(proposal && currentCharacter ? optionalCurrentValue(authoredValueForCastField(currentCharacter.origin.kind === "protagonist" ? startingProfile
                : currentCharacter.campaignProfile ? characterProfileSchema.parse(currentCharacter.campaignProfile) : undefined, observation.field)) : {}),
              ...(proposal && currentCharacter?.origin.kind === "protagonist" && starting ? { profileRevision: starting.revision } : {}) };
          });
          return { id: row.id, reason: row.reason, reviewRevision,
            ...(!saved ? { reviewDetails: row.proposal.observations.flatMap((observation: any, observationIndex: number) => isReviewDismissed(active, row.source, { kind: "detail", proposal: row.proposal, observation }) ? [] : [{ observationIndex, observation }]) } : {}), ...(suggested ? { suggestedCharacterId: suggested } : {}),
            proposal: { ...row.proposal, existingCharacterId: effective(row.proposal.existingCharacterId) ?? null, ...(pending ? { observations: pending.map(item => row.proposal.observations[item.index]) } : {}) },
            ...(saved ? { resolvedCharacterId: effective(saved.character.id), details: details ?? [] } : {}),
            source: { turnId: row.source.turnId, turnNumber: row.source.turnNumber, narrationRevision: row.source.narrationRevision, ...(query.view === "review" ? { sourceHash: row.source.sourceHash } : {}) } };
        });
        return castCandidateListSchema.parse({ revision: cast.revision, boundary: cast.boundary, candidates,
          nextCursor: rows.length > query.limit ? candidates.at(-1)!.id : null });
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
        if (character.origin.kind === "protagonist" && request.action === "confirm" && !proposalDetail && !startingConfirmAllowed) throw new CampaignCastError("cast_protagonist_read_only");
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
        // Fields R0 itself writes keep their old refusal, dismissal included. A newer tracked field can only be
        // dismissed here: R0 cannot confirm it, and refusing dismissal too would leave a rollback inbox stuck.
        const r0Field = castFieldSchema.safeParse(observation.field).success;
        if (request.action !== "dismiss" && !r0Field) throw new CampaignCastError("cast_invalid_request");
        const applyingProposal = proposalDetail && request.action === "confirm";
        if (applyingProposal) {
          const value = request.confirmedValue ?? observation.value;
          // Applying a blank value would erase the authored field rather than change it.
          if (!value.trim()) throw new CampaignCastError("cast_invalid_request");
          try { validateCastFiction(value); } catch { throw new CampaignCastError("cast_invalid_request"); }
          const path = authoredPathForCastField(observation.field), [section, key] = path.split(".") as [string, string];
          if (character.origin.kind === "protagonist") {
            const stored = (await client.query(`SELECT character_profile AS "characterProfile",character_snapshot AS "characterSnapshot",
              character_profile_revision AS "profileRevision" FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE`,
              [scope.campaignId, scope.ownerUserId])).rows[0];
            // The cast fence does not move when the profile is edited elsewhere, so Apply also fences on the profile
            // revision the proposal was shown at; a newer profile edit is never silently overwritten.
            if (request.action !== "confirm" || request.expectedProfileRevision === undefined
              || Number(stored?.profileRevision) !== request.expectedProfileRevision) throw new CampaignCastError("cast_revision_conflict");
            const effective = effectiveCampaignCharacter(stored?.characterProfile, stored?.characterSnapshot);
            const next = structuredClone(effective.profile ?? characterProfileSchema.parse({})) as Record<string, any>;
            next[section]![key] = value;
            let parsed: { name: string; profile: z.infer<typeof characterProfileSchema> };
            try { parsed = campaignCharacterProfileSchema.parse({ name: effective.name || character.name, profile: next }); } catch { throw new CampaignCastError("cast_invalid_request"); }
            await writeStartingCharacterProfile(client, scope, parsed, "manual");
          } else {
            await applyAuthoredProfileEditWithClient(client, scope, character.id, { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary,
              expectedCharacterRevision: character.revision, idempotencyKey: `detail:${id}:${sha256(request.idempotencyKey)}`, set: { [path]: value } }, editingEnabled);
          }
          cast = await initializeCastWithClient(client, scope);
        }
        if (r0Field && !proposalDetail &&isSeededFixedCandidateHidden(character.campaignProfile && characterProfileSchema.parse(character.campaignProfile), observation.field)) throw new CampaignCastError("cast_fixed_field_override", [{ path: observation.field, code: "fixed_field" }]);
        if (character.originProfile && !proposalDetail && request.action !== "dismiss" && !["story.goals", "state.location", "state.condition", "state.clothing", "appearance.description"].includes(observation.field)) throw new CampaignCastError("cast_fixed_field_override", [{ path: observation.field, code: "fixed_field" }]);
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
          if (!canAcceptReviewedCastObservation(source, turn.effective_narration, observation, reason)) throw new CampaignCastError("cast_invalid_request");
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
        const turn = (await client.query("SELECT turn_number,correction_revision,effective_narration FROM effective_turn_narrations WHERE turn_id=$1 AND campaign_id=$2 AND owner_user_id=$3",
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
        const validated = resolveCastDiscoveryEvidence({ source, candidate: { ...row.proposal, existingCharacterId: proposedTarget?.id ?? row.proposal.existingCharacterId }, knownCharacters: cast.characters.filter(person => !person.mergedIntoCharacterId),
          characterId: resolved?.id ?? null });
        if (!validated.candidate) throw new CampaignCastError("cast_invalid_request");
        const dismissedIndexes = row.proposal.observations.flatMap((observation: any, index: number) =>
          isReviewDismissed(activeDismissals, source, { kind: "detail", proposal: row.proposal, observation }) ? [index] : []);
        // Validated observations keep proposal order without the held ones; recover each one's proposal index.
        const heldIndexes = new Set(validated.pendingObservations.map(item => item.index));
        const validatedIndexes = row.proposal.observations.map((_: unknown, index: number) => index).filter((index: number) => !heldIndexes.has(index));
        const candidate = { ...validated.candidate, observations: validated.candidate.observations.map((observation, position) => ({ ...observation, index: validatedIndexes[position] as number }))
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
          await insertProfileEditProposalWithClient(client, { scope, jobId: row.job_id, chunkOrdinal: row.chunk_ordinal, localKey: `review:${id}`,
            source, proposal, character, revision: cast.revision, boundary: cast.boundary, observations: lasting });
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
              const citation = candidate.identityEvidence[0]!;
              const narrated = buildCastDiscoverySource({ scope, timelineRevision: source.timelineRevision, turnId: source.turnId, turnNumber: source.turnNumber,
                narrationRevision: source.narrationRevision, narration: turn.effective_narration }).paragraphs.find(item => item.id === citation.paragraphId);
              const start = narrated?.text.indexOf(citation.quote) ?? -1;
              if (start < 0) throw new CampaignCastError("cast_invalid_request");
              const observed = await observeFor({ origin: { kind: "world", worldVersionId: pinned.world_version_id, entityId: entry.id },
                campaignProfile: entry.profile ?? characterProfileSchema.parse({ unclassifiedNotes: entry.characterText }) });
              const receipt = await seedCampaignCastWithClient(client, scope, { characterId, worldVersionId: pinned.world_version_id, entry, index,
                boundary: cast.boundary, idempotencyKey: `${key}:seed`, narrationAlias: candidate.name,
                attachment: { basis: "unique_world_name", sourceRanges: [{ turnId: source.turnId, narrationRevision: source.narrationRevision, sourceHash: source.sourceHash, paragraphId: citation.paragraphId, start, end: start + citation.quote.length }] }, evidenceCommands: [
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
        if (!characterId) {
          const receipt = await applyCastBatchWithClient(client, scope, { boundary: cast.boundary, idempotencyKey: `${key}:create`,
            commands: [{ kind: "create", name: candidate.name, aliases: candidate.aliases, origin: { kind: "discovered" }, evidence: evidence(candidate.identityEvidence[0]!) }] });
          characterId = receipt.characterIds[0]!;
        }
        const subject = cast.characters.find(person => person.id === characterId);
        const observed = await observeFor(subject ? { origin: subject.origin, campaignProfile: subject.campaignProfile ? characterProfileSchema.parse(subject.campaignProfile) : undefined } : null);
        // A confirmed match is undoable like an automatic one, and its learn_alias tells the two apart.
        // A passage that cannot be located exactly cannot be undone, so it records no match and teaches nothing.
        const sourceRanges = request.action === "attach" && resolved ? castCitationRanges(buildCastDiscoverySource({ ...source, narration: turn.effective_narration }), candidate.identityEvidence) : null;
        const match = sourceRanges ? { alias: await confirmedMatchAlias(client, scope, cast.characters, resolved!, candidate), attachment: { characterId, basis: "unique_name" as const, sourceRanges } } : null;
        const receipt = await applyCastBatchWithClient(client, scope, { boundary: cast.boundary, idempotencyKey: `${key}:evidence`, commands: [
          ...(match ? [{ kind: "learn_alias" as const, characterId, alias: match.alias, turnNumber: source.turnNumber }] : []),
          ...(match ? candidate.identityEvidence : candidate.identityEvidence.slice(0, 1)).map(citation => ({ kind: "mention" as const, characterId: characterId!, evidence: evidence(citation) })),
          ...observed.map((observation) => ({ kind: "observe" as const, characterId: characterId!, field: observation.field,
            value: observation.value, mode: observation.mode, speakerCharacterId: observation.speakerCharacterId,
            evidence: evidence({ paragraphId: observation.paragraphId, quote: observation.quote }), supersedesObservationId: null }))
        ] }, { suppressRetractedFacts: true, ...(match ? { attachment: match.attachment } : {}) });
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
