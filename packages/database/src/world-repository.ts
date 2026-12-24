import { randomUUID } from "node:crypto";
import { TRACKING_PROVIDER_TYPES } from "../../contracts/src/campaign-character-settings.js";
import { withoutSensitiveKeys } from "../../contracts/src/sensitive-keys.js";
import { ensureStartingCharacterCastRow, seedCampaignCastWithClient, startNewCharacterPortrait } from "./campaign-cast-repository.js";
import { castDiscoveryWorldIdentities } from "../../domain/src/campaign-cast-world-identities.js";
import type {
  CampaignCreateView,
  CampaignListSource,
  CampaignMigrationSource,
  CampaignRepositoryPort,
  CampaignUpdateSource,
  PlayableCharacterSummaryItemView,
  PlayableCharacterSummaryView,
  WorldCampaignErrorDetails,
  WorldCampaignRepositoryResult,
  WorldCampaignTransitionFailureReason,
  WorldCreateRequest,
  WorldCreateSource,
  WorldDraftUpdateSource,
  WorldForkView,
  WorldPublicationSource,
  WorldStatusSource,
  WorldAggregateSource,
  WorldListSource,
  WorldImportPreviewView,
  WorldImportResultView,
  WorldRepositoryPort
} from "../../application/src/world-campaign/index.js";
import { WorldCampaignApplicationError } from "../../application/src/world-campaign/index.js";
import type { OwnerScope } from "../../application/src/generation/types.js";
import type { MemoryGenerationTransactionPort } from "../../application/src/memory/ports.js";
import {
  canonicalizeWorldContent,
  WORLD_CONTENT_SCHEMA_VERSION,
  worldImportRequestSchema,
  worldContentSchema,
  validateWorldCharacterLinks,
  type WorldContent
} from "../../contracts/src/world-library.js";
import {
  changesPlayMode,
  playModeLocked,
  type CampaignTurnControlStyle
} from "../../contracts/src/campaign-generation-policy.js";
import { normalizeCampaignTrackers } from "../../domain/src/campaign-trackers.js";
import { validateCampaignEventTriggers } from "../../contracts/src/campaign-event-triggers.js";
import { validateWorldSourceMaterialForContent } from "../../domain/src/source-authoring.js";
import { sha256, stableStringify } from "../../domain/src/text.js";
import {
  assessWorldCampaignReadiness,
  campaignCharacterSeed,
  campaignProfileFromCharacter,
  characterSnapshot,
  resolvePlayableCharacters, resolveWorldCharacters
} from "../../domain/src/world-characters.js";
import { withWorldCharacterPhotos, worldCharacterPhoto } from "../../domain/src/world-character-photos.js";
import { linkWorldCharacterPhoto } from "./campaign-cast-photo-repository.js";
import { keepReplacedWorldPhotos, readableWorldPhotos } from "./world-character-photo-repository.js";
import type { DatabasePool } from "./pool.js";
import { writeStartingCharacterProfile } from "./starting-profile-repository.js";
import {
  createPostgresWorldCampaignTransactionPort,
  worldCampaignDatabaseClient
} from "./world-campaign-transaction.js";

type PostgresWorldRepository = Pick<
  WorldRepositoryPort,
  | "listWorlds"
  | "getWorld"
  | "createWorld"
  | "updateWorldDraft"
  | "publishWorld"
  | "updateWorldStatus"
  | "forkWorld"
  | "exportWorld"
  | "previewWorldImport"
  | "importWorld"
  | "promoteCampaignDiscoveries"
  | "deleteWorld"
  | "deleteWorldVersion"
>;

type PostgresCampaignRepository = Pick<
  CampaignRepositoryPort,
  | "listCampaigns"
  | "createCampaign"
  | "updateCampaign"
  | "deleteCampaign"
  | "listWorldVersionPlayableCharacters"
  | "getWorldVersionPlayableCharacterSummary"
  | "migrateCampaignWorldVersion"
>;

export type CampaignCreationMemoryCollaborator = Pick<
  MemoryGenerationTransactionPort,
  "autoEnableCampaignEmbedding"
>;

export type WorldRepositoryCollaborators = Readonly<{
  memory: CampaignCreationMemoryCollaborator;
  castPresetsEnabled?: boolean;
}>;

function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function normalizeWorldContent(title: string, content?: WorldContent): WorldContent {
  return canonicalizeWorldContent(content ?? {
    schemaVersion: WORLD_CONTENT_SCHEMA_VERSION,
    world: {
      title,
      genre: "",
      tone: "",
      premise: "",
      backgroundStory: "",
      firstAction: "",
      rules: ""
    }
  });
}

function contentWithTitle(content: WorldContent, title: string): WorldContent {
  return canonicalizeWorldContent({
    ...content,
    world: { ...content.world, title }
  });
}

/** A new or imported world has no pictures of its own yet, so it starts without photos. */
export function withoutPlayableCharacterPhotos(content: WorldContent): WorldContent {
  if (!content.playableCharacters.some((character) => "photoAssetId" in character)) return content;
  return {
    ...content,
    playableCharacters: content.playableCharacters.map(({ photoAssetId: _photoAssetId, ...character }) => character)
  };
}

/** Public writes must reject stale or tampered source support before persistence. */
function validatedWorldContentWithTitle(content: WorldContent, title: string): WorldContent {
  return withoutPlayableCharacterPhotos(validateWorldCharacterLinks(validateWorldSourceMaterialForContent(contentWithTitle(content, title))));
}

/** A draft save that names a photo the owner cannot use in this world. */
class PhotoUnavailableError extends Error {
  constructor(readonly characterIndex: number) { super("photo_unavailable"); }
}

/**
 * Applies a draft edit without losing what the editor does not send. Photos are matched by stable roster id: an entry
 * that omits `photoAssetId` keeps its photo, and `null` removes it. The server keeps the list of assets in step, so an
 * editor never has to send it. A new photo needs `readable`, which answers for the pictures the owner may use here.
 * Without it, as at publication, a photo that the content does not list as its own is dropped.
 * `pointOfViewEligible` is stored when the request carries the key (the world editors write it only when the author
 * changes it); an entry that omits it keeps the value stored for its roster id, if any.
 */
async function preservePlayableCharacterStoredFields(content: WorldContent, stored: WorldContent, title: string,
  readable?: (assetIds: readonly string[]) => Promise<ReadonlySet<string>>): Promise<WorldContent> {
  const entries = new Map(stored.playableCharacters.map((character) => [character.id, character]));
  const photos = new Map(content.playableCharacters.map((character) => {
    const kept = worldCharacterPhoto(stored, entries.get(character.id));
    return [character.id, character.photoAssetId === undefined ? kept : readable || character.photoAssetId === kept ? character.photoAssetId : null] as const;
  }));
  const added = [...photos].flatMap(([id, photo]) => photo && photo !== worldCharacterPhoto(stored, entries.get(id)) ? [photo] : []);
  const usable = added.length ? await readable!(added) : new Set<string>();
  const refused = content.playableCharacters.findIndex(({ id }) => added.includes(photos.get(id)!) && !usable.has(photos.get(id)!));
  if (refused >= 0) throw new PhotoUnavailableError(refused);
  const playableCharacters = content.playableCharacters.map((character) => {
    const eligible = entries.get(character.id)?.pointOfViewEligible;
    return typeof eligible !== "boolean" || "pointOfViewEligible" in character ? character : { ...character, pointOfViewEligible: eligible };
  });
  const withPhotos = withWorldCharacterPhotos({ ...content, playableCharacters }, photos, stored);
  return validateWorldCharacterLinks(validateWorldSourceMaterialForContent(contentWithTitle(withPhotos, title)));
}

function portableWorldContent(content: WorldContent, title: string): WorldContent {
  return worldContentSchema.parse(withoutSensitiveKeys(contentWithTitle(content, title)));
}

function validPortableWorldContent(content: WorldContent): boolean {
  const legacyCharacter = typeof content.world.character === "string"
    ? content.world.character.trim()
    : "";
  return legacyCharacter.length === 0 || content.playableCharacters.length > 0;
}

function success<T>(value: T): WorldCampaignRepositoryResult<T> {
  return { ok: true, value };
}

function failure(
  reason: WorldCampaignTransitionFailureReason,
  details?: WorldCampaignErrorDetails,
): WorldCampaignRepositoryResult<never> {
  return details === undefined
    ? { ok: false, failure: { reason } }
    : { ok: false, failure: { reason, details } };
}

function notFound(
  reason: "world_not_found" | "world_version_not_found" | "campaign_not_found",
  details: { worldId?: string; worldVersionId?: string; campaignId?: string },
): never {
  throw new WorldCampaignApplicationError("not_found", reason, details);
}

function blockerNames(counts: Record<string, number>): string[] {
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([name, count]) => `${name}:${count}`);
}

const PRIVATE_EXACT_WORLD_TARGET_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const PRIVATE_EXACT_WORLD_SOURCE_HASH_PREFIXES = Object.freeze([
  "portable-campaign-world:",
  "portable-legacy-story-world:"
] as const);

/**
 * Records a new World import. An owner has one record per file. The record stays after its
 * world, version or campaign is deleted, because import operations and asset publications
 * reference it, so a later import of the same file takes it over and it names the new world.
 * The caller has established, under the per-file lock, that the recorded world cannot be reused.
 */
async function recordWorldImport(
  client: ReturnType<typeof worldCampaignDatabaseClient>,
  input: Readonly<{ ownerUserId: string; sourceName: string; sourceHash: string; worldId: string; worldVersionId: string }>,
): Promise<string | undefined> {
  const recorded = await client.query<{ id: string }>(
    `INSERT INTO imports (
       owner_user_id,source_type,source_name,source_hash,status,
       world_id,world_version_id,stats,completed_at
     ) VALUES ($1,'world_json',$2,$3,'completed',$4,$5,$6,now())
     ON CONFLICT (owner_user_id,source_hash) DO UPDATE
       SET source_name=EXCLUDED.source_name,world_id=EXCLUDED.world_id,
           world_version_id=EXCLUDED.world_version_id,stats=EXCLUDED.stats,
           created_at=now(),completed_at=EXCLUDED.completed_at
       WHERE imports.status='completed'
     RETURNING id`,
    [
      input.ownerUserId,
      input.sourceName,
      input.sourceHash,
      input.worldId,
      input.worldVersionId,
      json({ versionNumber: 1 })
    ],
  );
  return recorded.rows[0]?.id;
}

/** Private portable-import execution seam; target IDs are server-planned, never caller input. */
export async function importPrivatePortableWorldAtExactTarget(
  transaction: Parameters<WorldRepositoryPort["importWorld"]>[0],
  scope: Parameters<WorldRepositoryPort["importWorld"]>[1],
  input: Parameters<WorldRepositoryPort["importWorld"]>[2],
  target: Readonly<{
    worldId: string;
    worldVersionId: string;
    sourceHash: string;
  }>,
): Promise<WorldCampaignRepositoryResult<WorldImportResultView>> {
  const client = worldCampaignDatabaseClient(transaction);
  const request = worldImportRequestSchema.parse(input);
  if (!validPortableWorldContent(request.worldExport.content)
    || !PRIVATE_EXACT_WORLD_TARGET_PATTERN.test(target.worldId)
    || !PRIVATE_EXACT_WORLD_TARGET_PATTERN.test(target.worldVersionId)
    || !PRIVATE_EXACT_WORLD_SOURCE_HASH_PREFIXES.some((prefix) => target.sourceHash.startsWith(prefix))
    || target.sourceHash.length > 200) {
    return failure("invalid_transition");
  }
  let content: WorldContent;
  try { content = withoutPlayableCharacterPhotos(validateWorldSourceMaterialForContent(portableWorldContent(request.worldExport.content, request.worldExport.title))); }
  catch { return failure("invalid_transition"); }
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `${scope.ownerUserId}:${target.sourceHash}`
  ]);
  const prior = await client.query<{
    id: string;
    world_id: string | null;
    world_version_id: string | null;
  }>(
    `SELECT id,world_id,world_version_id
       FROM imports
      WHERE owner_user_id=$1 AND source_hash=$2 AND status='completed'`,
    [scope.ownerUserId, target.sourceHash],
  );
  const existing = prior.rows[0];
  if (existing?.world_id === target.worldId && existing.world_version_id === target.worldVersionId) {
    return success({
      importId: existing.id,
      worldId: target.worldId,
      worldVersionId: target.worldVersionId,
      duplicate: true
    });
  }
  await client.query(
    "INSERT INTO worlds (id,owner_user_id,title,status) VALUES ($1,$2,$3,'active')",
    [target.worldId, scope.ownerUserId, request.worldExport.title],
  );
  await client.query(
    `INSERT INTO world_versions (
       id,world_id,owner_user_id,version_number,content,source_hash,
       release_notes,created_from_revision
     ) VALUES ($1,$2,$3,1,$4,$5,'Imported portable world.',1)`,
    [
      target.worldVersionId,
      target.worldId,
      scope.ownerUserId,
      json(content),
      sha256(stableStringify(content))
    ],
  );
  await client.query(
    `INSERT INTO world_drafts (
       world_id,owner_user_id,based_on_world_version_id,revision,content
     ) VALUES ($1,$2,$3,1,$4)`,
    [target.worldId, scope.ownerUserId, target.worldVersionId, json(content)],
  );
  // After a campaign was deleted its earlier world stays as the owner left it.
  const importId = await recordWorldImport(client, {
    ownerUserId: scope.ownerUserId,
    sourceName: request.sourceName,
    sourceHash: target.sourceHash,
    worldId: target.worldId,
    worldVersionId: target.worldVersionId
  });
  return importId
    ? success({
      importId,
      worldId: target.worldId,
      worldVersionId: target.worldVersionId,
      duplicate: false
    })
    : failure("invalid_transition");
}

export function createPostgresWorldRepository(): PostgresWorldRepository {
  return {
    async listWorlds(transaction, scope): Promise<WorldListSource> {
      const client = worldCampaignDatabaseClient(transaction);
      const result = await client.query<WorldListSource["worlds"][number]>(
        `SELECT w.id, w.title, w.status,
                CASE WHEN w.cover_asset_id IS NOT NULL THEN '/api/v1/assets/' || w.cover_asset_id::text ELSE '' END AS "imageUrl",
                w.forked_from_world_id AS "forkedFromWorldId",
                w.forked_from_world_version_id AS "forkedFromWorldVersionId",
                w.created_at AS "createdAt", w.updated_at AS "updatedAt",
                wd.revision AS "draftRevision", wd.updated_at AS "draftUpdatedAt",
                CASE WHEN wd.content IS NULL THEN NULL ELSE jsonb_build_object(
                  'title', COALESCE(wd.content -> 'world' ->> 'title', ''),
                  'genre', COALESCE(wd.content -> 'world' ->> 'genre', ''),
                  'tone', COALESCE(wd.content -> 'world' ->> 'tone', ''),
                  'premise', COALESCE(wd.content -> 'world' ->> 'premise', ''),
                  'backgroundStory', COALESCE(wd.content -> 'world' ->> 'backgroundStory', ''),
                  'firstAction', COALESCE(wd.content -> 'world' ->> 'firstAction', '')
                ) END AS "draftPreview",
                latest.id AS "latestVersionId", latest.version_number AS "latestVersionNumber",
                latest.published_at AS "latestPublishedAt", latest.content -> 'world' AS "latestPreview",
                COALESCE(counts.campaign_count, 0) AS "campaignCount"
           FROM worlds w
           LEFT JOIN world_drafts wd ON wd.world_id = w.id AND wd.owner_user_id = w.owner_user_id
           LEFT JOIN LATERAL (
             SELECT id, version_number, published_at, content
               FROM world_versions
              WHERE world_id = w.id AND owner_user_id = w.owner_user_id
              ORDER BY version_number DESC LIMIT 1
           ) latest ON true
           LEFT JOIN LATERAL (
             SELECT count(*)::int AS campaign_count
               FROM campaigns c
               JOIN world_versions cv ON cv.id = c.world_version_id AND cv.owner_user_id = c.owner_user_id
              WHERE cv.world_id = w.id AND c.owner_user_id = w.owner_user_id
           ) counts ON true
          WHERE w.owner_user_id = $1
          ORDER BY (w.status = 'archived'), w.updated_at DESC`,
        [scope.ownerUserId]
      );
      return { worlds: result.rows };
    },
    async getWorld(transaction, scope): Promise<WorldAggregateSource> {
      const client = worldCampaignDatabaseClient(transaction);
      const worldResult = await client.query<Omit<WorldAggregateSource, "versions" | "campaigns">>(
        `SELECT w.id, w.title, w.status,
                CASE WHEN w.cover_asset_id IS NOT NULL THEN '/api/v1/assets/' || w.cover_asset_id::text ELSE '' END AS "imageUrl",
                w.forked_from_world_id AS "forkedFromWorldId",
                w.forked_from_world_version_id AS "forkedFromWorldVersionId",
                w.created_at AS "createdAt", w.updated_at AS "updatedAt",
                wd.revision AS "draftRevision", wd.content AS "draftContent",
                wd.based_on_world_version_id AS "draftBasedOnWorldVersionId",
                wd.updated_at AS "draftUpdatedAt"
           FROM worlds w
           LEFT JOIN world_drafts wd ON wd.world_id = w.id AND wd.owner_user_id = w.owner_user_id
          WHERE w.id = $1 AND w.owner_user_id = $2`,
        [scope.worldId, scope.ownerUserId]
      );
      const world = worldResult.rows[0];
      if (!world) notFound("world_not_found", { worldId: scope.worldId });
      const versions = await client.query<WorldAggregateSource["versions"][number] & {
        currentCampaigns: number;
        campaignMigrations: number;
        campaignTransfers: number;
        chronicleMemories: number;
        modelChains: number;
        drafts: number;
        forks: number;
        imports: number;
      }>(
        `SELECT wv.id, wv.version_number AS "versionNumber", wv.source_hash AS "sourceHash",
                wv.release_notes AS "releaseNotes", wv.created_from_revision AS "createdFromRevision",
                wv.published_at AS "publishedAt", wv.created_at AS "createdAt",
                dependencies.current_campaigns AS "currentCampaigns",
                dependencies.campaign_migrations AS "campaignMigrations",
                dependencies.campaign_transfers AS "campaignTransfers",
                dependencies.chronicle_memories AS "chronicleMemories",
                dependencies.model_chains AS "modelChains",
                detachments.drafts, detachments.forks, detachments.imports
           FROM world_versions wv
           CROSS JOIN LATERAL (
             SELECT
               (SELECT count(*)::int FROM campaigns c
                 WHERE c.owner_user_id = wv.owner_user_id AND c.world_version_id = wv.id) AS current_campaigns,
               (SELECT count(*)::int FROM campaign_world_migrations cwm
                 WHERE cwm.owner_user_id = wv.owner_user_id
                   AND (cwm.from_world_version_id = wv.id OR cwm.to_world_version_id = wv.id)) AS campaign_migrations,
               (SELECT count(*)::int FROM campaign_world_transfers cwt
                 WHERE cwt.owner_user_id = wv.owner_user_id
                   AND (cwt.from_world_version_id = wv.id OR cwt.to_world_version_id = wv.id)) AS campaign_transfers,
               (SELECT count(*)::int FROM chronicle_memories cm
                 WHERE cm.owner_user_id = wv.owner_user_id AND cm.world_version_id = wv.id) AS chronicle_memories,
               (SELECT count(*)::int FROM model_chains mc
                 WHERE mc.owner_user_id = wv.owner_user_id AND mc.world_version_id = wv.id) AS model_chains
           ) dependencies
           CROSS JOIN LATERAL (
             SELECT
               (SELECT count(*)::int FROM world_drafts wd
                 WHERE wd.owner_user_id = wv.owner_user_id AND wd.based_on_world_version_id = wv.id) AS drafts,
               (SELECT count(*)::int FROM worlds fw
                 WHERE fw.owner_user_id = wv.owner_user_id AND fw.forked_from_world_version_id = wv.id) AS forks,
               (SELECT count(*)::int FROM imports i
                 WHERE i.owner_user_id = wv.owner_user_id AND i.world_version_id = wv.id) AS imports
           ) detachments
          WHERE wv.world_id = $1 AND wv.owner_user_id = $2
          ORDER BY wv.version_number DESC`,
        [scope.worldId, scope.ownerUserId]
      );
      const campaigns = await client.query<WorldAggregateSource["campaigns"][number]>(
        `SELECT c.id, c.title, c.status, c.active_turn_number AS "activeTurnNumber",
                c.world_version_id AS "worldVersionId", wv.version_number AS "worldVersionNumber",
                c.selected_character_id AS "selectedCharacterId",
                COALESCE(starting.character_profile->>'name', c.character_snapshot->>'name') AS "selectedCharacterName",
                c.turn_control_style AS "turnControlStyle", c.updated_at AS "updatedAt"
           FROM campaigns c
           JOIN world_versions wv ON wv.id = c.world_version_id AND wv.owner_user_id = c.owner_user_id
           JOIN campaign_starting_profiles starting ON starting.campaign_id = c.id AND starting.owner_user_id = c.owner_user_id
          WHERE wv.world_id = $1 AND c.owner_user_id = $2
          ORDER BY c.updated_at DESC`,
        [scope.worldId, scope.ownerUserId]
      );
      return {
        ...world,
        draftContent: world.draftContent === null ? null : canonicalizeWorldContent(world.draftContent),
        versions: versions.rows.map((version) => {
          const {
            currentCampaigns,
            campaignMigrations,
            campaignTransfers,
            chronicleMemories,
            modelChains,
            drafts,
            forks,
            imports,
            ...publishedVersion
          } = version;
          const deletionBlockers = {
            currentCampaigns: Number(currentCampaigns),
            campaignMigrations: Number(campaignMigrations),
            campaignTransfers: Number(campaignTransfers),
            chronicleMemories: Number(chronicleMemories),
            modelChains: Number(modelChains)
          };
          return {
            ...publishedVersion,
            deletable: Object.values(deletionBlockers).every((count) => count === 0),
            deletionBlockers,
            detachments: { drafts: Number(drafts), forks: Number(forks), imports: Number(imports) }
          };
        }),
        campaigns: campaigns.rows
      };
    },
    async exportWorld(transaction, scope) {
      const client = worldCampaignDatabaseClient(transaction);
      const result = await client.query<{
        title: string;
        content: WorldContent;
      }>(
        `SELECT w.title, wv.content
           FROM worlds w
           JOIN world_versions wv
             ON wv.world_id = w.id AND wv.owner_user_id = w.owner_user_id
          WHERE w.id = $1 AND w.owner_user_id = $2
            AND ($3::uuid IS NULL OR wv.id = $3)
          ORDER BY wv.version_number DESC
          LIMIT 1`,
        [scope.worldId, scope.ownerUserId, "worldVersionId" in scope ? scope.worldVersionId : null]
      );
      const row = result.rows[0];
      if (!row) {
        notFound("world_version_not_found", {
          worldId: scope.worldId,
          ...( "worldVersionId" in scope ? { worldVersionId: scope.worldVersionId } : {})
        });
      }
      return {
        format: "infinite-quest-world",
        formatVersion: 1,
        title: row.title,
        content: portableWorldContent(worldContentSchema.parse(row.content), row.title)
      };
    },
    async previewWorldImport(transaction, scope, input): Promise<WorldImportPreviewView> {
      const client = worldCampaignDatabaseClient(transaction);
      const request = worldImportRequestSchema.parse(input);
      if (!validPortableWorldContent(request.worldExport.content)) {
        throw new WorldCampaignApplicationError("invalid_request", "invalid_transition");
      }
      let content: WorldContent;
      try { content = withoutPlayableCharacterPhotos(validateWorldSourceMaterialForContent(portableWorldContent(request.worldExport.content, request.worldExport.title))); }
      catch { throw new WorldCampaignApplicationError("invalid_request", "invalid_transition"); }
      const sourceHash = `world:${sha256(stableStringify(content))}`;
      // As in importWorld: a record that lost its world or version is not a duplicate.
      const prior = await client.query<{ world_id: string }>(
        `SELECT world_id FROM imports
          WHERE owner_user_id = $1 AND source_hash = $2 AND status = 'completed'
            AND world_id IS NOT NULL AND world_version_id IS NOT NULL`,
        [scope.ownerUserId, sourceHash]
      );
      return {
        kind: "world",
        title: request.worldExport.title,
        duplicate: prior.rows.length > 0,
        existingWorldId: prior.rows[0]?.world_id ?? null,
        counts: {
          entities: request.worldExport.content.entities.length,
          relationships: request.worldExport.content.relationships.length,
          triggers: request.worldExport.content.defaultTriggers.length + request.worldExport.content.eventTriggers.length
        },
        warnings: stableStringify(content) === stableStringify(request.worldExport.content)
          ? []
          : ["Credential-shaped fields will be removed before import."]
      };
    },
    async importWorld(transaction, scope, input): Promise<WorldCampaignRepositoryResult<WorldImportResultView>> {
      const client = worldCampaignDatabaseClient(transaction);
      const request = worldImportRequestSchema.parse(input);
      if (!validPortableWorldContent(request.worldExport.content)) {
        return failure("invalid_transition");
      }
      let content: WorldContent;
      try { content = withoutPlayableCharacterPhotos(validateWorldSourceMaterialForContent(portableWorldContent(request.worldExport.content, request.worldExport.title))); }
      catch { return failure("invalid_transition"); }
      const sourceHash = `world:${sha256(stableStringify(content))}`;
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `${scope.ownerUserId}:${sourceHash}`
      ]);
      const prior = await client.query<{
        id: string;
        world_id: string | null;
        world_version_id: string | null;
      }>(
        `SELECT id, world_id, world_version_id FROM imports
          WHERE owner_user_id = $1 AND source_hash = $2 AND status = 'completed'`,
        [scope.ownerUserId, sourceHash]
      );
      const existing = prior.rows[0];
      if (existing?.world_id && existing.world_version_id) {
        return success({
          importId: existing.id,
          worldId: existing.world_id,
          worldVersionId: existing.world_version_id,
          duplicate: true
        });
      }
      const world = await client.query<{ id: string }>(
        "INSERT INTO worlds (owner_user_id, title, status) VALUES ($1,$2,'active') RETURNING id",
        [scope.ownerUserId, request.worldExport.title]
      );
      const worldId = world.rows[0]?.id;
      if (!worldId) return failure("invalid_transition");
      const version = await client.query<{ id: string }>(
        `INSERT INTO world_versions (
           world_id, owner_user_id, version_number, content, source_hash,
           release_notes, created_from_revision
         ) VALUES ($1,$2,1,$3,$4,'Imported portable world.',1)
         RETURNING id`,
        [worldId, scope.ownerUserId, json(content), sha256(stableStringify(content))]
      );
      const worldVersionId = version.rows[0]?.id;
      if (!worldVersionId) return failure("invalid_transition");
      await client.query(
        `INSERT INTO world_drafts (
           world_id, owner_user_id, based_on_world_version_id, revision, content
         ) VALUES ($1,$2,$3,1,$4)`,
        [worldId, scope.ownerUserId, worldVersionId, json(content)]
      );
      const importId = await recordWorldImport(client, {
        ownerUserId: scope.ownerUserId,
        sourceName: request.sourceName,
        sourceHash,
        worldId,
        worldVersionId
      });
      return importId
        ? success({ importId, worldId, worldVersionId, duplicate: false })
        : failure("invalid_transition");
    },
    async promoteCampaignDiscoveries(transaction, scope, request) {
      const client = worldCampaignDatabaseClient(transaction);
      const campaign = await client.query<{
        world_version_id: string;
      }>(
        `SELECT world_version_id FROM campaigns
          WHERE id = $1 AND owner_user_id = $2
          FOR UPDATE`,
        [scope.campaignId, scope.ownerUserId]
      );
      const currentWorldVersionId = campaign.rows[0]?.world_version_id;
      if (!currentWorldVersionId) {
        return failure("campaign_not_found", { campaignId: scope.campaignId });
      }
      if (currentWorldVersionId !== request.expectedWorldVersionId) {
        return failure("promotion_requires_current_version", {
          campaignId: scope.campaignId,
          expectedWorldVersionId: request.expectedWorldVersionId,
          actualWorldVersionId: currentWorldVersionId
        });
      }
      const target = await client.query<{
        status: "draft" | "active" | "archived";
        revision: number;
        content: WorldContent;
      }>(
        `SELECT w.status, wd.revision, wd.content
           FROM worlds w
           JOIN world_drafts wd
             ON wd.world_id = w.id AND wd.owner_user_id = w.owner_user_id
          WHERE w.id = $1 AND w.owner_user_id = $2
          FOR UPDATE OF w, wd`,
        [request.draftWorldId, scope.ownerUserId]
      );
      const draft = target.rows[0];
      if (!draft) return failure("world_not_found", { worldId: request.draftWorldId });
      if (draft.status === "archived") {
        return failure("invalid_transition", { worldId: request.draftWorldId });
      }
      const factIds = [...new Set(request.discoveryFactIds)];
      if (factIds.length === 0) return failure("invalid_transition", { campaignId: scope.campaignId });
      const facts = await client.query<{
        id: string;
        source_turn_id: string;
        source_turn_number: number;
        content: string;
      }>(
        `SELECT id, source_turn_id, source_turn_number, content
           FROM campaign_canonical_facts
          WHERE owner_user_id = $1 AND campaign_id = $2
            AND world_version_id = $3
            AND id = ANY($4::uuid[])
            AND valid_until_turn IS NULL
            AND superseded_by_fact_id IS NULL
          FOR KEY SHARE`,
        [scope.ownerUserId, scope.campaignId, currentWorldVersionId, factIds]
      );
      const factsById = new Map(facts.rows.map((fact) => [fact.id, fact]));
      const missingFactId = factIds.find((factId) => !factsById.has(factId));
      if (missingFactId) return failure("fact_not_found", { campaignId: scope.campaignId, factId: missingFactId });
      const content = worldContentSchema.parse(draft.content);
      const defaults = { ...content.defaults };
      const existing = Array.isArray(defaults.promotedCampaignDiscoveries)
        ? defaults.promotedCampaignDiscoveries.filter((value): value is Record<string, unknown> => (
          value !== null && typeof value === "object" && !Array.isArray(value)
        ))
        : [];
      const existingFactIds = new Set(existing.map((value) => String(value.factId ?? "")));
      const duplicateFactId = factIds.find((factId) => existingFactIds.has(factId));
      if (duplicateFactId !== undefined) {
        return failure("fact_already_replaced", {
          campaignId: scope.campaignId,
          factId: duplicateFactId
        });
      }
      const promoted = factIds.map((factId) => {
        const fact = factsById.get(factId)!;
        return {
          campaignId: scope.campaignId,
          factId: fact.id,
          sourceTurnId: fact.source_turn_id,
          sourceTurnNumber: fact.source_turn_number,
          sourceWorldVersionId: currentWorldVersionId,
          content: fact.content
        };
      });
      const nextRevision = draft.revision + 1;
      const nextContent = canonicalizeWorldContent({
        ...content,
        defaults: {
          ...defaults,
          promotedCampaignDiscoveries: [...existing, ...promoted]
        }
      });
      await client.query(
        `UPDATE world_drafts
            SET revision = $3, content = $4, updated_at = now()
          WHERE world_id = $1 AND owner_user_id = $2`,
        [request.draftWorldId, scope.ownerUserId, nextRevision, json(nextContent)]
      );
      await client.query(
        `UPDATE worlds SET title = $3, updated_at = now()
          WHERE id = $1 AND owner_user_id = $2`,
        [request.draftWorldId, scope.ownerUserId, nextContent.world.title]
      );
      await client.query(
        `INSERT INTO activity_events (
           owner_user_id, campaign_id, event_type, correlation_id, details
         ) VALUES ($1,$2,'campaign_discoveries_promoted',$3,$4)`,
        [
          scope.ownerUserId,
          scope.campaignId,
          request.draftWorldId,
          json({
            draftWorldId: request.draftWorldId,
            sourceWorldVersionId: currentWorldVersionId,
            discoveryFactIds: factIds,
            draftRevision: nextRevision
          })
        ]
      );
      return success({
        worldId: request.draftWorldId,
        draftRevision: nextRevision,
        promotedFactCount: promoted.length
      });
    },
    async createWorld(transaction, scope: OwnerScope, request: WorldCreateRequest) {
      const client = worldCampaignDatabaseClient(transaction);
      let content: WorldContent;
      try { content = validatedWorldContentWithTitle(normalizeWorldContent(request.title, request.content), request.title); }
      catch { return failure("invalid_transition"); }
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO worlds (owner_user_id, title, status)
         VALUES ($1, $2, 'draft') RETURNING id`,
        [scope.ownerUserId, request.title]
      );
      const worldId = inserted.rows[0]?.id;
      if (!worldId) throw new Error("Could not create world.");
      await client.query(
        `INSERT INTO world_drafts (world_id, owner_user_id, revision, content)
         VALUES ($1, $2, 1, $3)`,
        [worldId, scope.ownerUserId, json(content)]
      );
      const created = await client.query<WorldCreateSource>(
        `SELECT w.id, w.title, w.status,
                CASE WHEN w.cover_asset_id IS NOT NULL THEN '/api/v1/assets/' || w.cover_asset_id::text ELSE '' END AS "imageUrl",
                wd.revision AS "draftRevision", wd.content AS "draftContent",
                wd.based_on_world_version_id AS "draftBasedOnWorldVersionId",
                w.created_at AS "createdAt", w.updated_at AS "updatedAt"
           FROM worlds w
           JOIN world_drafts wd ON wd.world_id = w.id AND wd.owner_user_id = w.owner_user_id
          WHERE w.id = $1 AND w.owner_user_id = $2`,
        [worldId, scope.ownerUserId]
      );
      const row = created.rows[0];
      if (!row) throw new Error("Could not load the created world.");
      return success({ ...row, draftContent: canonicalizeWorldContent(row.draftContent) });
    },
    async updateWorldDraft(transaction, scope, request) {
      const client = worldCampaignDatabaseClient(transaction);
      const locked = await client.query<{ title: string; status: string; revision: number; content: WorldContent }>(
        `SELECT w.title, w.status, wd.revision, wd.content
           FROM worlds w
           JOIN world_drafts wd ON wd.world_id = w.id AND wd.owner_user_id = w.owner_user_id
          WHERE w.id = $1 AND w.owner_user_id = $2
          FOR UPDATE OF w, wd`,
        [scope.worldId, scope.ownerUserId]
      );
      const current = locked.rows[0];
      if (!current) return failure("world_not_found", { worldId: scope.worldId });
      if (current.status === "archived") return failure("invalid_transition", { worldId: scope.worldId });
      if (current.revision !== request.expectedRevision) {
        return failure("draft_revision_changed", {
          worldId: scope.worldId,
          expectedDraftRevision: request.expectedRevision,
          actualDraftRevision: current.revision
        });
      }
      const nextTitle = request.title ?? current.title;
      let content: WorldContent;
      try {
        content = await preservePlayableCharacterStoredFields(request.content, canonicalizeWorldContent(current.content), nextTitle,
          (assetIds) => readableWorldPhotos(client, scope, assetIds));
      }
      catch (error) {
        return failure("invalid_transition", { worldId: scope.worldId, ...(error instanceof PhotoUnavailableError ? { issues: [{
          code: "photo_unavailable", message: "This picture is not available. Choose or upload another one.",
          characterIndex: error.characterIndex, field: "photoAssetId" }] } : {}) });
      }
      await keepReplacedWorldPhotos(client, scope, canonicalizeWorldContent(current.content), content);
      const updated = await client.query<{ revision: number; updatedAt: Date }>(
        `UPDATE world_drafts
            SET content = $3, revision = revision + 1, updated_at = now()
          WHERE world_id = $1 AND owner_user_id = $2
          RETURNING revision, updated_at AS "updatedAt"`,
        [scope.worldId, scope.ownerUserId, json(content)]
      );
      await client.query(
        "UPDATE worlds SET title = $3, updated_at = now() WHERE id = $1 AND owner_user_id = $2",
        [scope.worldId, scope.ownerUserId, nextTitle]
      );
      const row = updated.rows[0];
      if (!row) throw new Error("Could not update world draft.");
      return success<WorldDraftUpdateSource>({
        worldId: scope.worldId,
        title: nextTitle,
        revision: row.revision,
        content,
        updatedAt: row.updatedAt
      });
    },
    async publishWorld(transaction, scope, request) {
      const client = worldCampaignDatabaseClient(transaction);
      const locked = await client.query<{ title: string; status: string; revision: number; content: WorldContent }>(
        `SELECT w.title, w.status, wd.revision, wd.content
           FROM worlds w
           JOIN world_drafts wd ON wd.world_id = w.id AND wd.owner_user_id = w.owner_user_id
          WHERE w.id = $1 AND w.owner_user_id = $2
          FOR UPDATE OF w, wd`,
        [scope.worldId, scope.ownerUserId]
      );
      const draft = locked.rows[0];
      if (!draft) return failure("world_not_found", { worldId: scope.worldId });
      if (draft.status === "archived") return failure("invalid_transition", { worldId: scope.worldId });
      if (draft.revision !== request.expectedRevision) {
        return failure("draft_revision_changed", {
          worldId: scope.worldId,
          expectedDraftRevision: request.expectedRevision,
          actualDraftRevision: draft.revision
        });
      }
      let content: WorldContent;
      try { content = await preservePlayableCharacterStoredFields(draft.content, canonicalizeWorldContent(draft.content), draft.title); }
      catch { return failure("invalid_transition", { worldId: scope.worldId }); }
      const sourceHash = sha256(stableStringify(content));
      const latest = await client.query<{ source_hash: string | null }>(
        `SELECT source_hash FROM world_versions
          WHERE world_id = $1 AND owner_user_id = $2
          ORDER BY version_number DESC LIMIT 1`,
        [scope.worldId, scope.ownerUserId]
      );
      if (latest.rows[0]?.source_hash === sourceHash) {
        return failure("invalid_transition", { worldId: scope.worldId });
      }
      const allocation = await client.query<{ version_number: number }>(
        `UPDATE worlds SET next_version_number = next_version_number + 1
          WHERE id = $1 AND owner_user_id = $2
          RETURNING next_version_number - 1 AS version_number`,
        [scope.worldId, scope.ownerUserId]
      );
      const versionNumber = allocation.rows[0]?.version_number;
      if (!versionNumber) throw new Error("Could not allocate a world version number.");
      const version = await client.query<{ id: string; published_at: Date }>(
        `INSERT INTO world_versions (
           world_id, owner_user_id, version_number, content, source_hash, release_notes, created_from_revision
         ) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, published_at`,
        [scope.worldId, scope.ownerUserId, versionNumber, json(content), sourceHash, request.releaseNotes, draft.revision]
      );
      const worldVersionId = version.rows[0]?.id;
      const publishedAt = version.rows[0]?.published_at;
      if (!worldVersionId || !publishedAt) throw new Error("Could not publish world version.");
      await client.query(
        `UPDATE world_drafts SET based_on_world_version_id = $3, updated_at = now()
          WHERE world_id = $1 AND owner_user_id = $2`,
        [scope.worldId, scope.ownerUserId, worldVersionId]
      );
      await client.query(
        "UPDATE worlds SET status = 'active', updated_at = now() WHERE id = $1 AND owner_user_id = $2",
        [scope.worldId, scope.ownerUserId]
      );
      await client.query(
        `INSERT INTO activity_events (owner_user_id, event_type, correlation_id, details)
         VALUES ($1, 'world_version_published', $2, $3)`,
        [scope.ownerUserId, worldVersionId, json({
          worldId: scope.worldId,
          worldVersionId,
          versionNumber,
          draftRevision: draft.revision
        })]
      );
      return success<WorldPublicationSource>({
        worldId: scope.worldId,
        worldVersionId,
        versionNumber,
        draftRevision: draft.revision,
        publishedAt
      });
    },
    async updateWorldStatus(transaction, scope, request) {
      const client = worldCampaignDatabaseClient(transaction);
      const locked = await client.query<{ title: string; content: WorldContent }>(
        `SELECT w.title, wd.content
           FROM worlds w
           JOIN world_drafts wd ON wd.world_id = w.id AND wd.owner_user_id = w.owner_user_id
          WHERE w.id = $1 AND w.owner_user_id = $2
          FOR UPDATE OF w, wd`,
        [scope.worldId, scope.ownerUserId]
      );
      const current = locked.rows[0];
      if (!current) return failure("world_not_found", { worldId: scope.worldId });
      const nextTitle = request.title ?? current.title;
      const result = await client.query<WorldStatusSource>(
        `UPDATE worlds
            SET title = $3, status = COALESCE($4, status), updated_at = now()
          WHERE id = $1 AND owner_user_id = $2
          RETURNING id, title, status, updated_at AS "updatedAt"`,
        [scope.worldId, scope.ownerUserId, nextTitle, request.status ?? null]
      );
      if (request.title !== undefined) {
        await client.query(
          `UPDATE world_drafts SET content = $3, revision = revision + 1, updated_at = now()
            WHERE world_id = $1 AND owner_user_id = $2`,
          [scope.worldId, scope.ownerUserId, json(contentWithTitle(current.content, nextTitle))]
        );
      }
      const row = result.rows[0];
      if (!row) throw new Error("Could not update world status.");
      return success(row);
    },
    async forkWorld(transaction, scope, request) {
      const client = worldCampaignDatabaseClient(transaction);
      const source = await client.query<{ id: string; content: WorldContent }>(
        `SELECT id, content FROM world_versions
          WHERE world_id = $1 AND owner_user_id = $2
            AND ($3::uuid IS NULL OR id = $3)
          ORDER BY version_number DESC LIMIT 1`,
        [scope.worldId, scope.ownerUserId, request.sourceWorldVersionId ?? null]
      );
      const version = source.rows[0];
      if (!version) return failure("world_version_not_found", { worldId: scope.worldId });
      const content = contentWithTitle(version.content, request.title);
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO worlds (
           owner_user_id, title, status, forked_from_world_id, forked_from_world_version_id
         ) VALUES ($1,$2,'draft',$3,$4) RETURNING id`,
        [scope.ownerUserId, request.title, scope.worldId, version.id]
      );
      const forkId = inserted.rows[0]?.id;
      if (!forkId) throw new Error("Could not fork world.");
      await client.query(
        `INSERT INTO world_drafts (world_id, owner_user_id, based_on_world_version_id, revision, content)
         VALUES ($1,$2,$3,1,$4)`,
        [forkId, scope.ownerUserId, version.id, json(content)]
      );
      return success<WorldForkView>({
        worldId: forkId,
        sourceWorldId: scope.worldId,
        sourceWorldVersionId: version.id,
        title: request.title,
        revision: 1
      });
    },
    async deleteWorld(transaction, scope, request) {
      const client = worldCampaignDatabaseClient(transaction);
      const world = await client.query<{ title: string }>(
        "SELECT title FROM worlds WHERE id = $1 AND owner_user_id = $2 FOR UPDATE",
        [scope.worldId, scope.ownerUserId]
      );
      const row = world.rows[0];
      if (!row) return failure("world_not_found", { worldId: scope.worldId });
      if (row.title !== request.expectedTitle) return failure("invalid_transition", { worldId: scope.worldId });
      await client.query(
        `SELECT id FROM world_versions
          WHERE world_id = $1 AND owner_user_id = $2
          ORDER BY id FOR UPDATE`,
        [scope.worldId, scope.ownerUserId]
      );
      const dependencies = await client.query<{
        campaigns: number;
        campaign_migrations: number;
        campaign_transfers: number;
        chronicle_memories: number;
        model_chains: number;
        active_cover_jobs: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM campaigns c
             JOIN world_versions wv ON wv.id = c.world_version_id AND wv.owner_user_id = c.owner_user_id
            WHERE wv.world_id = $1 AND c.owner_user_id = $2) AS campaigns,
           (SELECT count(*)::int FROM campaign_world_migrations cwm
            WHERE cwm.owner_user_id = $2 AND (
              cwm.from_world_version_id IN (SELECT id FROM world_versions WHERE world_id = $1 AND owner_user_id = $2)
              OR cwm.to_world_version_id IN (SELECT id FROM world_versions WHERE world_id = $1 AND owner_user_id = $2)
            )) AS campaign_migrations,
           (SELECT count(*)::int FROM campaign_world_transfers cwt
            WHERE cwt.owner_user_id = $2 AND (
              cwt.from_world_version_id IN (SELECT id FROM world_versions WHERE world_id = $1 AND owner_user_id = $2)
              OR cwt.to_world_version_id IN (SELECT id FROM world_versions WHERE world_id = $1 AND owner_user_id = $2)
            )) AS campaign_transfers,
           (SELECT count(*)::int FROM chronicle_memories cm
            WHERE cm.owner_user_id = $2
              AND cm.world_version_id IN (SELECT id FROM world_versions WHERE world_id = $1 AND owner_user_id = $2)) AS chronicle_memories,
           (SELECT count(*)::int FROM model_chains mc
            WHERE mc.owner_user_id = $2
              AND mc.world_version_id IN (SELECT id FROM world_versions WHERE world_id = $1 AND owner_user_id = $2)) AS model_chains,
           (SELECT count(*)::int FROM image_jobs ij
            WHERE ij.world_id = $1 AND ij.owner_user_id = $2 AND ij.target_type <> 'world_character_portrait'
              AND ij.status IN ('queued','generating','provider_pending','downloading')) AS active_cover_jobs`,
        [scope.worldId, scope.ownerUserId]
      );
      const counts = dependencies.rows[0];
      const blockers = blockerNames({
        campaigns: Number(counts?.campaigns ?? 0),
        campaign_migrations: Number(counts?.campaign_migrations ?? 0),
        campaign_transfers: Number(counts?.campaign_transfers ?? 0),
        chronicle_memories: Number(counts?.chronicle_memories ?? 0),
        model_chains: Number(counts?.model_chains ?? 0),
        active_cover_jobs: Number(counts?.active_cover_jobs ?? 0)
      });
      if (blockers.length > 0) return failure("deletion_blocked", { worldId: scope.worldId, blockers });
      // Preserve import audit records referenced by durable portable operations.
      // The owner-scoped foreign keys clear their world/version provenance on deletion.
      await client.query(
        `UPDATE worlds SET forked_from_world_id = NULL, forked_from_world_version_id = NULL, updated_at = now()
          WHERE owner_user_id = $2 AND (
            forked_from_world_id = $1 OR forked_from_world_version_id IN (
              SELECT id FROM world_versions WHERE world_id = $1 AND owner_user_id = $2
            )
          )`,
        [scope.worldId, scope.ownerUserId]
      );
      await client.query(
        `UPDATE world_drafts SET based_on_world_version_id = NULL, updated_at = now()
          WHERE owner_user_id = $2 AND based_on_world_version_id IN (
            SELECT id FROM world_versions WHERE world_id = $1 AND owner_user_id = $2
          )`,
        [scope.worldId, scope.ownerUserId]
      );
      await client.query("DELETE FROM world_drafts WHERE world_id = $1 AND owner_user_id = $2", [scope.worldId, scope.ownerUserId]);
      await client.query("DELETE FROM world_versions WHERE world_id = $1 AND owner_user_id = $2", [scope.worldId, scope.ownerUserId]);
      await client.query("DELETE FROM worlds WHERE id = $1 AND owner_user_id = $2", [scope.worldId, scope.ownerUserId]);
      return success(undefined);
    },
    async deleteWorldVersion(transaction, scope, request) {
      const client = worldCampaignDatabaseClient(transaction);
      const world = await client.query<{ status: "draft" | "active" | "archived" }>(
        "SELECT status FROM worlds WHERE id = $1 AND owner_user_id = $2 FOR UPDATE",
        [scope.worldId, scope.ownerUserId]
      );
      if (!world.rows[0]) return failure("world_not_found", { worldId: scope.worldId });
      const version = await client.query<{ world_id: string; version_number: number }>(
        `SELECT world_id, version_number FROM world_versions
          WHERE id = $1 AND owner_user_id = $2 FOR UPDATE`,
        [scope.worldVersionId, scope.ownerUserId]
      );
      const selected = version.rows[0];
      if (!selected) return failure("world_version_not_found", { worldVersionId: scope.worldVersionId });
      if (selected.world_id !== scope.worldId) return failure("invalid_transition", { worldId: scope.worldId, worldVersionId: scope.worldVersionId });
      if (selected.version_number !== request.expectedVersionNumber) {
        return failure("version_number_conflict", {
          worldVersionId: scope.worldVersionId,
          versionNumber: selected.version_number
        });
      }
      const dependencies = await client.query<{
        current_campaigns: number;
        campaign_migrations: number;
        campaign_transfers: number;
        chronicle_memories: number;
        model_chains: number;
        cast_seed_evidence: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM campaigns
             WHERE owner_user_id = $2 AND world_version_id = $1) AS current_campaigns,
           (SELECT count(*)::int FROM campaign_world_migrations
             WHERE owner_user_id = $2
               AND (from_world_version_id = $1 OR to_world_version_id = $1)) AS campaign_migrations,
           (SELECT count(*)::int FROM campaign_world_transfers
             WHERE owner_user_id = $2
               AND (from_world_version_id = $1 OR to_world_version_id = $1)) AS campaign_transfers,
           (SELECT count(*)::int FROM chronicle_memories
             WHERE owner_user_id = $2 AND world_version_id = $1) AS chronicle_memories,
           (SELECT count(*)::int FROM model_chains
             WHERE owner_user_id = $2 AND world_version_id = $1) AS model_chains,
           (SELECT count(*)::int FROM campaign_cast_events
             WHERE owner_user_id = $2 AND payload @> jsonb_build_array(jsonb_build_object('command', jsonb_build_object('kind', 'seed_profile', 'worldVersionId', ($1::uuid)::text)))) AS cast_seed_evidence`,
        [scope.worldVersionId, scope.ownerUserId]
      );
      const counts = dependencies.rows[0];
      const blockers = blockerNames({
        current_campaigns: Number(counts?.current_campaigns ?? 0),
        campaign_migrations: Number(counts?.campaign_migrations ?? 0),
        campaign_transfers: Number(counts?.campaign_transfers ?? 0),
        chronicle_memories: Number(counts?.chronicle_memories ?? 0),
        model_chains: Number(counts?.model_chains ?? 0),
        cast_seed_evidence: Number(counts?.cast_seed_evidence ?? 0)
      });
      if (blockers.length > 0) {
        return failure("deletion_blocked", { worldId: scope.worldId, worldVersionId: scope.worldVersionId, blockers });
      }
      const detachedDrafts = await client.query(
        `UPDATE world_drafts SET based_on_world_version_id = NULL, updated_at = now()
          WHERE owner_user_id = $2 AND based_on_world_version_id = $1`,
        [scope.worldVersionId, scope.ownerUserId]
      );
      const detachedForks = await client.query(
        `UPDATE worlds SET forked_from_world_version_id = NULL, updated_at = now()
          WHERE owner_user_id = $2 AND forked_from_world_version_id = $1`,
        [scope.worldVersionId, scope.ownerUserId]
      );
      const detachedImports = await client.query(
        "UPDATE imports SET world_version_id = NULL WHERE owner_user_id = $2 AND world_version_id = $1",
        [scope.worldVersionId, scope.ownerUserId]
      );
      await client.query(
        "DELETE FROM world_versions WHERE id = $1 AND world_id = $2 AND owner_user_id = $3",
        [scope.worldVersionId, scope.worldId, scope.ownerUserId]
      );
      const remaining = await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM world_versions WHERE world_id = $1 AND owner_user_id = $2",
        [scope.worldId, scope.ownerUserId]
      );
      const remainingVersionCount = Number(remaining.rows[0]?.count ?? 0);
      const nextStatus = remainingVersionCount === 0 ? "draft" : world.rows[0]!.status;
      await client.query(
        "UPDATE worlds SET status = $3, updated_at = now() WHERE id = $1 AND owner_user_id = $2",
        [scope.worldId, scope.ownerUserId, nextStatus]
      );
      await client.query(
        `INSERT INTO activity_events (owner_user_id, event_type, correlation_id, details)
         VALUES ($1, 'world_version_deleted', $2, $3)`,
        [scope.ownerUserId, scope.worldVersionId, json({
          worldId: scope.worldId,
          worldVersionId: scope.worldVersionId,
          versionNumber: selected.version_number,
          remainingVersionCount,
          worldStatus: nextStatus,
          detachments: {
            drafts: detachedDrafts.rowCount ?? 0,
            forks: detachedForks.rowCount ?? 0,
            imports: detachedImports.rowCount ?? 0
          }
        })]
      );
      return success(undefined);
    }
  };
}

function createPostgresCampaignRepository(
  collaborators: WorldRepositoryCollaborators,
): PostgresCampaignRepository {
  return {
    async listCampaigns(transaction, scope): Promise<CampaignListSource> {
      const client = worldCampaignDatabaseClient(transaction);
      const result = await client.query<CampaignListSource["campaigns"][number]>(
        `SELECT c.id, c.title, c.status, c.active_turn_number AS "activeTurnNumber",
                c.created_at AS "createdAt", c.updated_at AS "updatedAt",
                c.story_length_profile AS "storyLengthProfile",
                c.story_context_budget_tokens AS "storyContextBudgetTokens",
                c.turn_control_style AS "turnControlStyle",
                c.character_tracking AS "characterTracking",
                c.auto_flesh_out_new_characters AS "autoFleshOutNewCharacters",
                c.auto_photo_new_characters AS "autoPhotoNewCharacters",
                c.character_matching AS "characterMatching", c.non_character_rules AS "nonCharacterRules",
                c.selected_character_id AS "selectedCharacterId",
                COALESCE(starting.character_profile->>'name', c.character_snapshot->>'name') AS "selectedCharacterName",
                w.id AS "worldId", w.title AS "worldTitle", c.world_version_id AS "worldVersionId",
                c.text_provider_profile_id AS "textProviderProfileId",
                c.image_provider_profile_id AS "imageProviderProfileId",
                c.character_tracking_provider_profile_id AS "characterTrackingProviderProfileId",
                COALESCE(c.character_tracking_provider_profile_id::text, c.character_tracking_provider_choice) AS "characterTrackingProviderChoice",
                COALESCE(c.auxiliary_provider_profile_id::text, c.auxiliary_model_choice) AS "auxiliaryModelChoice",
                wv.version_number AS "worldVersionNumber", latest.version_number AS "latestWorldVersionNumber",
                (latest.version_number > wv.version_number) AS "worldUpdateAvailable",
                COALESCE(costs.information, '[]'::jsonb) AS "costInformation"
           FROM campaigns c
           JOIN world_versions wv ON wv.id = c.world_version_id AND wv.owner_user_id = c.owner_user_id
           JOIN worlds w ON w.id = wv.world_id AND w.owner_user_id = c.owner_user_id
           JOIN campaign_starting_profiles starting ON starting.campaign_id = c.id AND starting.owner_user_id = c.owner_user_id
           JOIN LATERAL (
             SELECT version_number FROM world_versions
              WHERE world_id = w.id AND owner_user_id = c.owner_user_id
              ORDER BY version_number DESC LIMIT 1
           ) latest ON true
           LEFT JOIN LATERAL (
             SELECT jsonb_agg(jsonb_build_object(
               'currency', totals.currency,
               'amount', totals.amount,
               'textGenerationAmount', totals.text_generation_amount,
               'imageGenerationAmount', totals.image_generation_amount,
               'memoryAmount', totals.memory_amount
             ) ORDER BY totals.currency) AS information
               FROM (
                 SELECT currency, sum(amount)::text AS amount,
                        coalesce(sum(amount) FILTER (WHERE category = 'story'), 0)::text AS text_generation_amount,
                        coalesce(sum(amount) FILTER (WHERE category = 'image'), 0)::text AS image_generation_amount,
                        coalesce(sum(amount) FILTER (WHERE category = 'memory'), 0)::text AS memory_amount
                   FROM provider_cost_events
                  WHERE owner_user_id = c.owner_user_id AND campaign_id = c.id
                  GROUP BY currency
               ) totals
           ) costs ON true
          WHERE c.owner_user_id = $1
          ORDER BY (c.status = 'archived'), c.updated_at DESC`,
        [scope.ownerUserId]
      );
      return { campaigns: result.rows };
    },
    async createCampaign(transaction, scope, request) {
      const client = worldCampaignDatabaseClient(transaction);
      const version = await client.query<{ content: WorldContent; world_id: string; version_number: number }>(
        `SELECT wv.content, wv.world_id, wv.version_number
           FROM world_versions wv
           JOIN worlds w ON w.id = wv.world_id AND w.owner_user_id = wv.owner_user_id
          WHERE wv.id = $1 AND wv.owner_user_id = $2
          FOR KEY SHARE OF wv`,
        [request.worldVersionId, scope.ownerUserId]
      );
      const source = version.rows[0];
      if (!source) return failure("world_version_not_found", { worldVersionId: request.worldVersionId });
      const content = worldContentSchema.parse(source.content);
      const readiness = assessWorldCampaignReadiness(content);
      if (!readiness.ready) {
        return failure("invalid_transition", { worldVersionId: request.worldVersionId, issues: readiness.issues });
      }
      let seed: ReturnType<typeof campaignCharacterSeed>;
      try {
        seed = campaignCharacterSeed(content, request.selectedCharacterId);
      } catch {
        return failure("invalid_transition", {
          worldVersionId: request.worldVersionId,
          selectionIssue: resolvePlayableCharacters(content).length > 1 && !request.selectedCharacterId ? "required" : "unknown"
        });
      }
      const selections = request.startingCast ?? [];
      if (selections.length && collaborators.castPresetsEnabled !== true) {
        throw new WorldCampaignApplicationError("unavailable", "cast_presets_disabled");
      }
      const selectedIds = new Set<string>();
      const startingEntries = selections.map((selection) => {
        const index = content.playableCharacters.findIndex((entry) => entry.id === selection.characterId);
        const entry = content.playableCharacters[index];
        if (!entry || !["supporting", "both"].includes(entry.campaignUse) || entry.id === seed.character.id || selectedIds.has(entry.id)) {
          throw new WorldCampaignApplicationError("invalid_request", "invalid_transition");
        }
        selectedIds.add(entry.id);
        return { entry, index, alwaysInContext: selection.alwaysInContext };
      });
      const skippedStartingCast: Array<{ characterId: string; name: string; aliases: string[]; reason: "invalid_name" | "invalid_alias" }> = [];
      const snapshot = characterSnapshot(seed.character);
      const campaignProfile = campaignProfileFromCharacter(seed.character);
      const eventRules = validateCampaignEventTriggers(content.eventTriggers);
      if (!eventRules.rules) {
        return failure("invalid_transition", { worldVersionId: request.worldVersionId, issues: eventRules.issues });
      }
      const initialEventTriggers = eventRules.rules;
      const campaign = await client.query<{ id: string }>(
        `INSERT INTO campaigns (
           owner_user_id, world_version_id, title, story_length_profile, story_context_budget_tokens, turn_control_style,
           selected_character_id, character_snapshot, legacy_settings, first_appearance_eligible, selected_character_world_id,
           character_tracking, character_matching
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
        [scope.ownerUserId, request.worldVersionId, request.title, request.storyLengthProfile,
          request.storyContextBudgetTokens, request.turnControlStyle, seed.character.id, json(snapshot),
          json({ useRpgStats: seed.rpgStats.length > 0 }), collaborators.castPresetsEnabled === true, source.world_id,
          // New campaigns track and use characters unless the request names another level; imports and branches keep theirs.
          request.characterTracking ?? "track_and_use", request.characterMatching ?? "confident_v3"]
      );
      const campaignId = campaign.rows[0]?.id;
      if (!campaignId) throw new Error("Could not create campaign.");
      const startingCharacterId = await ensureStartingCharacterCastRow(client, { ownerUserId: scope.ownerUserId, campaignId });
      // The world's picture comes first, so that no new one is made for a character that has one.
      await linkWorldCharacterPhoto(client, { ownerUserId: scope.ownerUserId, campaignId }, { characterId: startingCharacterId, worldVersionId: request.worldVersionId, entityId: seed.character.id });
      if (campaignProfile) {
        await writeStartingCharacterProfile(client, { ownerUserId: scope.ownerUserId, campaignId }, campaignProfile, "world_version_seed");
      } else {
        await startNewCharacterPortrait(client, { ownerUserId: scope.ownerUserId, campaignId }, startingCharacterId);
      }
      const defaultTrackers = normalizeCampaignTrackers(seed.defaultTriggers);
      const initialTrackers = normalizeCampaignTrackers(
        Array.isArray(content.defaults?.trackers) && content.defaults.trackers.length > 0
          ? content.defaults.trackers
          : defaultTrackers
      );
      await client.query(
        `INSERT INTO campaign_state (
           campaign_id, owner_user_id, trackers, default_triggers, event_triggers, rpg_stats,
           import_provenance, initial_state_snapshot
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          campaignId,
          scope.ownerUserId,
          json(initialTrackers),
          json(defaultTrackers),
          json(initialEventTriggers),
          json(seed.rpgStats),
          json({
            sourceType: "world_library",
            worldId: source.world_id,
            worldVersionId: request.worldVersionId,
            selectedCharacterId: seed.character.id
          }),
          json({
            scratchpad: "",
            trackers: initialTrackers,
            eventTriggers: initialEventTriggers,
            pendingEventTriggers: [],
            rpgStats: seed.rpgStats
          })
        ]
      );
      // Only new world campaigns opt in; existing campaigns and imports retain their settings.
      await client.query(
        `INSERT INTO campaign_memory_configs (
           campaign_id, owner_user_id, embedding_model, retrieval_implementation, retrieval_shadow_enabled
         ) VALUES ($1,$2,'','chunked_hybrid',true)`,
        [campaignId, scope.ownerUserId]
      );
      await collaborators.memory.autoEnableCampaignEmbedding(client, {
        ownerUserId: scope.ownerUserId,
        campaignId,
        newWorldCampaign: true,
        worldVersionId: request.worldVersionId
      });
      for (const { entry, index, alwaysInContext } of startingEntries) {
        const identity = castDiscoveryWorldIdentities({ playableCharacters: [entry] })[0];
        if (!identity) {
          skippedStartingCast.push({ characterId: entry.id, name: entry.name, aliases: [], reason: "invalid_name" });
          continue;
        }
        const aliases = entry.profile?.identity.aliases ?? [];
        const rejectedAliases = aliases.filter((alias) => !identity.aliases.includes(alias));
        if (rejectedAliases.length) skippedStartingCast.push({ characterId: entry.id, name: entry.name, aliases: rejectedAliases, reason: "invalid_alias" });
        await seedCampaignCastWithClient(client, { ownerUserId: scope.ownerUserId, campaignId }, {
          characterId: randomUUID(), worldVersionId: request.worldVersionId, entry, index,
          boundary: { turnNumber: 0, timelineRevision: 0 },
          idempotencyKey: `campaign-seed:${campaignId}:${entry.id}`, alwaysInContext, copyPointOfViewEligible: true
        });
      }
      return success<CampaignCreateView>({
        id: campaignId,
        title: request.title,
        status: "active",
        activeTurnNumber: 0,
        storyLengthProfile: request.storyLengthProfile,
        storyContextBudgetTokens: request.storyContextBudgetTokens,
        turnControlStyle: request.turnControlStyle,
        worldId: source.world_id,
        worldVersionId: request.worldVersionId,
        worldVersionNumber: source.version_number,
        selectedCharacterId: seed.character.id,
        selectedCharacterName: seed.character.name,
        skippedStartingCast,
        textProviderProfileId: null,
        imageProviderProfileId: null
      });
    },
    async updateCampaign(transaction, scope, request) {
      const client = worldCampaignDatabaseClient(transaction);
      const currentResult = await client.query<{
        turn_control_style: string;
        active_turn_number: number;
        revision: number;
      }>(
        `SELECT campaign.turn_control_style, campaign.active_turn_number, state.revision
           FROM campaigns campaign
           JOIN campaign_state state ON state.campaign_id = campaign.id
            AND state.owner_user_id = campaign.owner_user_id
          WHERE campaign.id = $1 AND campaign.owner_user_id = $2
          FOR UPDATE OF campaign, state`,
        [scope.campaignId, scope.ownerUserId]
      );
      const current = currentResult.rows[0];
      if (!current) return failure("campaign_not_found", { campaignId: scope.campaignId });
      const changingTurnControlStyle = request.turnControlStyle !== undefined
        && request.turnControlStyle !== current.turn_control_style;
      if (
        changingTurnControlStyle
        && changesPlayMode(current.turn_control_style as CampaignTurnControlStyle, request.turnControlStyle!)
        && playModeLocked(current.active_turn_number)
      ) {
        return failure("play_mode_locked", {
          campaignId: scope.campaignId,
          turnControlStyle: current.turn_control_style,
          activeTurnNumber: current.active_turn_number
        });
      }
      if (changingTurnControlStyle) {
        const missingFences = [
          request.expectedTurnControlStyle === undefined ? "turn_control_style" : null,
          request.expectedActiveTurnNumber === undefined ? "active_turn_number" : null,
          request.expectedStateRevision === undefined ? "state_revision" : null
        ].filter((fence): fence is string => fence !== null);
        if (missingFences.length) {
          return failure("turn_control_style_fence_required", {
            campaignId: scope.campaignId,
            actualTurnControlStyle: current.turn_control_style,
            blockers: missingFences
          });
        }
        if (request.expectedTurnControlStyle !== current.turn_control_style) {
          return failure("turn_control_style_changed", {
            campaignId: scope.campaignId,
            expectedTurnControlStyle: request.expectedTurnControlStyle!,
            actualTurnControlStyle: current.turn_control_style
          });
        }
        if (request.expectedActiveTurnNumber !== current.active_turn_number) {
          return failure("active_turn_changed", {
            campaignId: scope.campaignId,
            expectedTurnNumber: request.expectedActiveTurnNumber!,
            actualTurnNumber: current.active_turn_number
          });
        }
        if (request.expectedStateRevision !== current.revision) {
          return failure("state_revision_changed", {
            campaignId: scope.campaignId,
            expectedStateRevision: request.expectedStateRevision!,
            actualStateRevision: current.revision
          });
        }
        const unresolved = await client.query<{ status: string }>(
          `SELECT DISTINCT status FROM generation_jobs
            WHERE campaign_id = $1 AND owner_user_id = $2
              AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable')
            ORDER BY status`,
          [scope.campaignId, scope.ownerUserId]
        );
        if (unresolved.rowCount) return failure("generation_in_progress", {
          campaignId: scope.campaignId,
          unresolvedGenerationStatuses: unresolved.rows.map((row) => row.status)
        });
      }
      const auxiliaryProviderProfileId = request.auxiliaryModelChoice === "default" || request.auxiliaryModelChoice === "story" ? null : request.auxiliaryModelChoice ?? null;
      // An older client says null for the story text provider. It does not know the default, so it can only mean `story`.
      const trackingChoice = request.characterTrackingProviderProfileId === undefined ? request.characterTrackingProviderChoice : request.characterTrackingProviderProfileId ?? "story";
      const trackingProviderProfileId = trackingChoice === "default" || trackingChoice === "story" ? null : trackingChoice ?? null;
      for (const [profileId, role, types] of [
        [request.textProviderProfileId, "text", null],
        [request.imageProviderProfileId, "image", null],
        [trackingProviderProfileId, "text", TRACKING_PROVIDER_TYPES],
        [auxiliaryProviderProfileId, "auxiliary", null]
      ] as const) {
        if (!profileId) continue;
        const provider = await client.query(
          `SELECT 1 FROM provider_profiles
            WHERE id = $1 AND owner_user_id = $2 AND provider_role = $3 AND enabled = true
              AND ($4::text[] IS NULL OR provider_type = ANY($4::text[]))`,
          [profileId, scope.ownerUserId, role, types]
        );
        if (!provider.rowCount) return failure("invalid_transition", { campaignId: scope.campaignId });
      }
      const updated = await client.query<CampaignUpdateSource>(
        `UPDATE campaigns SET title = COALESCE($3, title), status = COALESCE($4, status),
             text_provider_profile_id = CASE WHEN $5 THEN $6 ELSE text_provider_profile_id END,
             image_provider_profile_id = CASE WHEN $7 THEN $8 ELSE image_provider_profile_id END,
             story_length_profile = COALESCE($9, story_length_profile),
             story_context_budget_tokens = COALESCE($10, story_context_budget_tokens),
             turn_control_style = COALESCE($11, turn_control_style),
             character_tracking = COALESCE($12, character_tracking),
             character_matching = COALESCE($13, character_matching),
             auto_flesh_out_new_characters = COALESCE($14, auto_flesh_out_new_characters),
             auto_photo_new_characters = COALESCE($15, auto_photo_new_characters),
             character_tracking_provider_profile_id = CASE WHEN $16::text IS NULL THEN character_tracking_provider_profile_id ELSE $17 END,
             character_tracking_provider_choice = COALESCE($16, character_tracking_provider_choice),
             auxiliary_model_choice = COALESCE($18, auxiliary_model_choice),
             auxiliary_provider_profile_id = CASE WHEN $18::text IS NULL THEN auxiliary_provider_profile_id ELSE $19 END, updated_at = now()
          WHERE id = $1 AND owner_user_id = $2
          RETURNING id, title, status, active_turn_number AS "activeTurnNumber",
            text_provider_profile_id AS "textProviderProfileId",
            image_provider_profile_id AS "imageProviderProfileId",
            story_length_profile AS "storyLengthProfile",
            story_context_budget_tokens AS "storyContextBudgetTokens",
            turn_control_style AS "turnControlStyle",
            updated_at AS "updatedAt"`,
        [scope.campaignId, scope.ownerUserId, request.title ?? null, request.status ?? null,
          request.textProviderProfileId !== undefined, request.textProviderProfileId ?? null,
          request.imageProviderProfileId !== undefined, request.imageProviderProfileId ?? null,
          request.storyLengthProfile ?? null, request.storyContextBudgetTokens ?? null,
          request.turnControlStyle ?? null, request.characterTracking ?? null, request.characterMatching ?? null,
          request.autoFleshOutNewCharacters ?? null, request.autoPhotoNewCharacters ?? null,
          // `story` stands beneath a named profile, for the day that the profile goes.
          trackingProviderProfileId ? "story" : trackingChoice ?? null, trackingProviderProfileId,
          auxiliaryProviderProfileId ? "profile" : request.auxiliaryModelChoice ?? null, auxiliaryProviderProfileId]
      );
      const row = updated.rows[0];
      if (!row) return failure("campaign_not_found", { campaignId: scope.campaignId });
      if (changingTurnControlStyle) {
        await client.query(
          "DELETE FROM model_chains WHERE campaign_id = $1 AND owner_user_id = $2",
          [scope.campaignId, scope.ownerUserId]
        );
        await client.query(
          `INSERT INTO activity_events (owner_user_id, campaign_id, event_type, details)
           VALUES ($1,$2,'campaign_turn_control_style_changed',$3)`,
          [scope.ownerUserId, scope.campaignId, json({
            fromTurnControlStyle: current.turn_control_style,
            toTurnControlStyle: request.turnControlStyle,
            activeTurnNumber: current.active_turn_number,
            stateRevision: current.revision
          })]
        );
      }
      return success(row);
    },
    async deleteCampaign(transaction, scope, request) {
      const client = worldCampaignDatabaseClient(transaction);
      const campaign = await client.query<{ title: string }>(
        "SELECT title FROM campaigns WHERE id = $1 AND owner_user_id = $2 FOR UPDATE",
        [scope.campaignId, scope.ownerUserId]
      );
      const row = campaign.rows[0];
      if (!row) return failure("campaign_not_found", { campaignId: scope.campaignId });
      if (row.title !== request.expectedTitle) return failure("invalid_transition", { campaignId: scope.campaignId });
      const active = await client.query<{ kind: string; count: number }>(
        `SELECT kind, count(*)::int AS count FROM (
           SELECT 'generation' AS kind FROM generation_jobs
            WHERE campaign_id = $1 AND owner_user_id = $2
              AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable')
           UNION ALL
           SELECT 'illustration' AS kind FROM image_jobs
            WHERE campaign_id = $1 AND owner_user_id = $2 AND target_type <> 'character_portrait'
              AND status IN ('queued','generating','provider_pending','downloading')
           UNION ALL
           SELECT 'illustration_resolution' AS kind FROM illustration_resolution_jobs
            WHERE campaign_id = $1 AND owner_user_id = $2
              AND status IN ('queued','matching','recoverable','generation_queued')
           UNION ALL
           SELECT 'memory' AS kind FROM chronicle_jobs
            WHERE campaign_id = $1 AND owner_user_id = $2 AND status IN ('queued','running')
           UNION ALL
           SELECT 'export' AS kind FROM portable_export_artifacts
            WHERE campaign_id = $1 AND owner_user_id = $2 AND status <> 'cleaned'
         ) work GROUP BY kind ORDER BY kind`,
        [scope.campaignId, scope.ownerUserId]
      );
      const blockers = active.rows.map(({ kind, count }) => `${kind}:${Number(count)}`);
      if (blockers.length > 0) return failure("deletion_blocked", { campaignId: scope.campaignId, blockers });
      // Completed export delivery metadata must not retain the campaign forever.
      // The database guard also requires its filesystem journal to be cleaned.
      await client.query(
        `DELETE FROM portable_export_artifacts
          WHERE campaign_id = $1 AND owner_user_id = $2 AND status = 'cleaned'`,
        [scope.campaignId, scope.ownerUserId]
      );
      // Import records stay, as in deleteWorld: durable portable operations and asset
      // publications reference them. The owner-scoped foreign key clears their campaign,
      // and the next import of the same file takes the record over.
      await client.query(
        "DELETE FROM campaigns WHERE id = $1 AND owner_user_id = $2",
        [scope.campaignId, scope.ownerUserId]
      );
      return success(undefined);
    },
    async getWorldVersionPlayableCharacterSummary(transaction, scope): Promise<PlayableCharacterSummaryView> {
      const client = worldCampaignDatabaseClient(transaction);
      const result = await client.query<{ content: WorldContent }>(
        `SELECT content FROM world_versions
          WHERE id = $1 AND owner_user_id = $2`,
        [scope.worldVersionId, scope.ownerUserId]
      );
      const row = result.rows[0];
      if (!row) notFound("world_version_not_found", { worldVersionId: scope.worldVersionId });
      const content = worldContentSchema.parse(row.content);
      return {
        characters: resolvePlayableCharacters(content).map((character) => ({
          id: character.id,
          name: character.name,
          rpgStatCount: character.rpgStats.length,
          defaultTriggerCount: character.defaultTriggers.length
        })),
        startingCastCandidates: resolveWorldCharacters(content).map((character) => ({
          id: character.id, name: character.name, campaignUse: character.campaignUse,
          startingCastDefault: character.startingCastDefault, alwaysInContext: character.alwaysInContext,
          role: character.profile?.story.role ?? "", summary: (character.characterText || character.profile?.story.background || "").slice(0, 260)
        })),
        readiness: assessWorldCampaignReadiness(content)
      };
    },
    async listWorldVersionPlayableCharacters(transaction, scope): Promise<readonly PlayableCharacterSummaryItemView[]> {
      return (await this.getWorldVersionPlayableCharacterSummary(transaction, scope)).characters;
    },
    async migrateCampaignWorldVersion(transaction, scope, request) {
      const client = worldCampaignDatabaseClient(transaction);
      const campaign = await client.query<{ world_version_id: string; world_id: string; version_number: number }>(
        `SELECT c.world_version_id, wv.world_id, wv.version_number
           FROM campaigns c
           JOIN world_versions wv ON wv.id = c.world_version_id AND wv.owner_user_id = c.owner_user_id
          WHERE c.id = $1 AND c.owner_user_id = $2 FOR UPDATE OF c`,
        [scope.campaignId, scope.ownerUserId]
      );
      const current = campaign.rows[0];
      if (!current) return failure("campaign_not_found", { campaignId: scope.campaignId });
      const target = await client.query<{ id: string; world_id: string; version_number: number }>(
        `SELECT id, world_id, version_number FROM world_versions
          WHERE id = $1 AND owner_user_id = $2
          FOR KEY SHARE`,
        [request.worldVersionId, scope.ownerUserId]
      );
      const next = target.rows[0];
      if (!next) return failure("world_version_not_found", { worldVersionId: request.worldVersionId });
      if (next.world_id !== current.world_id) {
        return failure("world_transfer_required", { targetWorldId: next.world_id });
      }
      if (next.version_number <= current.version_number) {
        return failure("invalid_transition", { worldVersionId: next.id, versionNumber: next.version_number });
      }
      const active = await client.query(
        `SELECT 1 FROM generation_jobs
          WHERE campaign_id = $1 AND owner_user_id = $2
            AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable')
          LIMIT 1`,
        [scope.campaignId, scope.ownerUserId]
      );
      if (active.rowCount) return failure("invalid_transition", { campaignId: scope.campaignId });
      const migration = await client.query<{ id: string; created_at: Date }>(
        `INSERT INTO campaign_world_migrations (
           owner_user_id, campaign_id, from_world_version_id, to_world_version_id, note
         ) VALUES ($1,$2,$3,$4,$5) RETURNING id, created_at`,
        [scope.ownerUserId, scope.campaignId, current.world_version_id, next.id, request.note]
      );
      const migrationId = migration.rows[0]?.id;
      const migratedAt = migration.rows[0]?.created_at;
      if (!migrationId || !migratedAt) throw new Error("Could not record campaign world migration.");
      await client.query(
        "UPDATE campaigns SET world_version_id = $3, updated_at = now() WHERE id = $1 AND owner_user_id = $2",
        [scope.campaignId, scope.ownerUserId, next.id]
      );
      await client.query(
        "UPDATE model_chains SET active = false, updated_at = now() WHERE campaign_id = $1 AND owner_user_id = $2",
        [scope.campaignId, scope.ownerUserId]
      );
      await client.query(
        `INSERT INTO activity_events (owner_user_id, campaign_id, event_type, correlation_id, details)
         VALUES ($1,$2,'campaign_world_migrated',$3,$4)`,
        [scope.ownerUserId, scope.campaignId, migrationId, json({
          fromWorldVersionId: current.world_version_id,
          toWorldVersionId: next.id,
          fromVersionNumber: current.version_number,
          toVersionNumber: next.version_number,
          characterSelectionRetained: true
        })]
      );
      return success<CampaignMigrationSource>({
        migrationId,
        campaignId: scope.campaignId,
        fromWorldVersionId: current.world_version_id,
        toWorldVersionId: next.id,
        worldVersionNumber: next.version_number,
        migratedAt
      });
    }
  };
}

export function createPostgresWorldRepositoryAdapters(
  pool: DatabasePool,
  collaborators: WorldRepositoryCollaborators,
) {
  return Object.freeze({
    transaction: createPostgresWorldCampaignTransactionPort(pool),
    worlds: createPostgresWorldRepository(),
    campaigns: createPostgresCampaignRepository(collaborators)
  });
}
