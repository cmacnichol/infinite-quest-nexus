import { CampaignCastError } from "../../application/src/campaign-cast/ports.js";
import type { CastAttachment, CastMatchPage, CastMatchQuery, CastScope, CastSnapshot } from "../../contracts/src/campaign-cast.js";
import { characterMatchingSettingSchema, nonCharacterRulesSchema, type CharacterMatchingSetting } from "../../contracts/src/campaign-character-settings.js";
import { castMatchConfirmation, castMatchedName, heldLearnedAlias, isMatchHeldByMerge, projectCastAttachments, type CastAttachmentEvent } from "../../domain/src/campaign-cast-attachments.js";
import { buildCastDiscoverySource } from "../../domain/src/campaign-cast-discovery.js";
import { sha256 } from "../../domain/src/text.js";
import type { DatabaseClient, DatabasePool } from "./pool.js";

/** The stored values. A null `characterMatching` lets the installation decide; the caller resolves it. */
export async function readCampaignMatchingSettings(client: DatabaseClient | DatabasePool, scope: CastScope): Promise<{
  characterMatching: CharacterMatchingSetting | null; nonCharacterRules: string[];
}> {
  const row = (await client.query("SELECT character_matching,non_character_rules FROM campaigns WHERE id=$1 AND owner_user_id=$2",
    [scope.campaignId, scope.ownerUserId])).rows[0];
  if (!row) throw new CampaignCastError("cast_not_found");
  return { characterMatching: characterMatchingSettingSchema.nullable().parse(row.character_matching),
    nonCharacterRules: nonCharacterRulesSchema.parse(row.non_character_rules) };
}

/**
 * Loads the turns these matches cite in one query. The result gives a match's first passage and its turn, or null when any
 * cited turn is gone or was corrected since.
 */
export async function readCastMatchSources(client: DatabaseClient, scope: CastScope, timelineRevision: number, attachments: readonly CastAttachment[]):
  Promise<(attachment: CastAttachment) => { turnNumber: number; quote: string } | null> {
  const turnIds = [...new Set(attachments.flatMap(attachment => attachment.sourceRanges.map(range => range.turnId)))];
  const rows: { turn_id: string; turn_number: number; correction_revision: number; effective_narration: string }[] = turnIds.length
    ? (await client.query(`SELECT turn_id,turn_number,correction_revision,effective_narration FROM effective_turn_narrations
      WHERE campaign_id=$1 AND owner_user_id=$2 AND turn_id=ANY($3::uuid[])`, [scope.campaignId, scope.ownerUserId, turnIds])).rows : [];
  const turns = new Map(rows.map(row => [row.turn_id, { row, hash: sha256(row.effective_narration) }]));
  return ({ sourceRanges }) => {
    if (sourceRanges.some(range => { const turn = turns.get(range.turnId); return turn?.row.correction_revision !== range.narrationRevision || turn.hash !== range.sourceHash; })) return null;
    const range = sourceRanges[0]!, { row } = turns.get(range.turnId)!;
    const source = buildCastDiscoverySource({ scope, timelineRevision, turnId: row.turn_id, turnNumber: row.turn_number, narrationRevision: row.correction_revision, narration: row.effective_narration });
    const quote = source.paragraphs.find(item => item.id === range.paragraphId)?.text.slice(range.start, range.end);
    return quote ? { turnNumber: source.turnNumber, quote } : null;
  };
}

const MATCH_SOURCE_SLICE = 50;

/**
 * One page of the matches an undo accepts, newest event first. A confirmed match is listed only while the alias it taught is
 * held; a match of a removed character is not listed. `events` is the journal in order, and the cursor is a place in it.
 */
export async function readCastMatchPage(client: DatabaseClient, scope: CastScope, snapshot: CastSnapshot, events: readonly CastAttachmentEvent[],
  query: CastMatchQuery): Promise<CastMatchPage> {
  const end = query.cursor ? events.findIndex(event => event.id === query.cursor) : events.length;
  if (end < 0) throw new CampaignCastError("cast_invalid_request");
  const active = new Map(projectCastAttachments(events, snapshot.boundary.turnNumber).active.map(attachment => [attachment.eventId, attachment]));
  const people = new Map(snapshot.characters.map(person => [person.id, person]));
  const eligible = events.slice(0, end).reverse().flatMap(event => {
    const attachment = active.get(event.id), matched = attachment && people.get(attachment.characterId);
    const person = matched?.mergedIntoCharacterId ? people.get(matched.mergedIntoCharacterId) : matched;
    if (!attachment || !matched || !person || person.removed || isMatchHeldByMerge(event.payload, person)) return [];
    const confirmation = castMatchConfirmation(event.payload), learnedAlias = heldLearnedAlias(confirmation, matched) ?? null;
    return confirmation && learnedAlias === null ? [] : [{ event, attachment, matched, person, learnedAlias, kind: confirmation ? "confirmed" as const : "automatic" as const }];
  });
  const matches: CastMatchPage["matches"] = [];
  // Read the cited turns a slice at a time, so a page does not load the turns of every match in the journal.
  for (let from = 0; from < eligible.length; from += MATCH_SOURCE_SLICE) {
    const slice = eligible.slice(from, from + MATCH_SOURCE_SLICE);
    const cite = await readCastMatchSources(client, scope, snapshot.boundary.timelineRevision, slice.map(item => item.attachment));
    for (const { event, attachment, matched, person, learnedAlias, kind } of slice) {
      const cited = cite(attachment);
      if (!cited) continue;
      if (matches.length === query.limit) return { revision: snapshot.revision, boundary: snapshot.boundary, nextCursor: matches.at(-1)!.eventId, matches };
      matches.push({ eventId: event.id, characterId: person.id, characterName: person.name, characterRevision: person.revision, kind, ...cited,
        matchedName: castMatchedName(cited.quote, event.payload, person === matched ? [person] : [person, matched]), learnedAlias });
    }
  }
  return { revision: snapshot.revision, boundary: snapshot.boundary, nextCursor: null, matches };
}
