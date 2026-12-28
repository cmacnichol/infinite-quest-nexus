import {
  providerProfileInputSchema,
  sogniIllustrationProviderConfigSchema,
  sogniSdkIllustrationProviderConfigSchema,
  type ProviderType
} from "../../contracts/src/generation.js";
import {
  normalizeTextSelection,
  selectionCompatibilityId,
  type TextModelSelection
} from "../../contracts/src/provider-selection.js";
import {
  assertProviderConfiguration,
  toSafeProviderConfiguration,
  type CreateProviderProfileCommand,
  type DirectProviderResolution,
  type DirectProviderRole,
  type EmbeddingProviderResolution,
  type ProviderHealthPort,
  type ProviderProfilePort,
  type ProviderProfileView,
  type ProviderResolutionPort,
  type ProviderRole,
  type SafeProviderConfiguration
} from "../../application/src/providers/index.js";
import { isTextExecutionRole, isTextProviderRole } from "../../contracts/src/provider-roles.js";
import { withoutModelPrices } from "../../contracts/src/model-prices.js";
import { resolveChatCompletions } from "../../contracts/src/chat-completions.js";
import { matchesProfileRevision, NEW_TEXT_PROFILE_SCHEMA_POLICY } from "../../contracts/src/provider-capability-identity.js";
import type { EncryptedCredential } from "../../story-engine/src/credentials.js";
import type { DatabaseClient, DatabasePool } from "./pool.js";
import { sha256, stableStringify } from "../../domain/src/index.js";

type ProviderRow = {
  id: string;
  name: string;
  provider_type: ProviderType;
  provider_role: ProviderRole;
  base_url: string;
  default_model: string;
  text_selection: unknown;
  context_window_tokens: number;
  max_output_tokens: number;
  temperature: number;
  request_timeout_ms: number;
  configuration: unknown;
  encrypted_api_key: string | null;
  credential_nonce: string | null;
  credential_auth_tag: string | null;
  credential_key_version: number | null;
  enabled: boolean;
  is_default: boolean;
  health_status: "unknown" | "healthy" | "degraded" | "unavailable";
  consecutive_failures: number;
  last_health_check_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

const SELECT_COLUMNS = `id, name, provider_type, provider_role, base_url, default_model, text_selection,
  context_window_tokens, max_output_tokens, temperature, request_timeout_ms, configuration,
  encrypted_api_key, credential_nonce, credential_auth_tag, credential_key_version, enabled,
  is_default, health_status, consecutive_failures, last_health_check_at, created_at, updated_at`;

function httpError(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

function rejectUsedName(error: unknown): never {
  const violation = error as { code?: unknown; constraint?: unknown };
  if (violation.code !== "23505" || violation.constraint !== "provider_profiles_owner_user_id_name_key") throw error;
  throw Object.assign(httpError("Another provider profile already uses this name. Choose a different name.", 409),
    { details: { code: "provider_name_taken" } });
}

export async function findEnabledEmbeddingProfile(
  database: DatabaseClient | DatabasePool,
  ownerUserId: string,
  providerProfileId: string | null | undefined
) {
  if (!providerProfileId) return undefined;
  const result = await database.query<Pick<ProviderRow, "id" | "provider_type">>(
    `SELECT id, provider_type FROM provider_profiles
      WHERE id = $1 AND owner_user_id = $2 AND provider_role = 'embedding' AND enabled = true`,
    [providerProfileId, ownerUserId]
  );
  return result.rows[0];
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function capability(role: ProviderRole): ProviderProfileView["capability"] {
  if (role === "text") return "text_generation";
  if (role === "image") return "image_generation";
  if (role === "embedding") return "embedding_generation";
  if (role === "auxiliary") return "auxiliary_text_generation";
  return "intent_classification";
}

function profileView(row: ProviderRow): ProviderProfileView {
  let textSelection: TextModelSelection | undefined;
  if (isTextProviderRole(row.provider_role)) {
    try {
      textSelection = normalizeTextSelection({
        providerType: row.provider_type,
        providerRole: row.provider_role,
        defaultModel: row.default_model,
        ...(row.text_selection === null || row.text_selection === undefined ? {} : { textSelection: row.text_selection as TextModelSelection })
      });
    } catch {
      // Historical malformed aliases remain visible through defaultModel without rewriting persisted data.
    }
  }
  return {
    id: row.id,
    name: row.name,
    providerType: row.provider_type,
    providerRole: row.provider_role,
    capability: capability(row.provider_role),
    baseUrl: row.base_url,
    defaultModel: row.default_model,
    ...(textSelection === undefined ? {} : { textSelection }),
    contextWindowTokens: row.context_window_tokens,
    maxOutputTokens: row.max_output_tokens,
    temperature: row.temperature,
    requestTimeoutMs: row.request_timeout_ms,
    configuration: toSafeProviderConfiguration(row.configuration),
    enabled: row.enabled,
    isDefault: row.is_default,
    hasCredential: Boolean(row.encrypted_api_key),
    health: {
      status: row.health_status,
      consecutiveFailures: row.consecutive_failures,
      lastCheckedAt: row.last_health_check_at ? iso(row.last_health_check_at) : null
    },
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at)
  } as ProviderProfileView;
}

export function validateProviderConfiguration(
  providerType: ProviderType,
  configuration: unknown,
  providerRole?: ProviderRole,
): SafeProviderConfiguration {
  assertProviderConfiguration(configuration, providerRole, providerType);
  const validated = providerType === "sogni"
    ? sogniIllustrationProviderConfigSchema.parse(configuration)
    : providerType === "sogni_sdk"
      ? sogniSdkIllustrationProviderConfigSchema.parse(configuration)
      : configuration;
  return toSafeProviderConfiguration(validated);
}

function validateCreate(command: CreateProviderProfileCommand): CreateProviderProfileCommand {
  const configuration = validateProviderConfiguration(command.providerType, command.configuration, command.providerRole);
  const parsed = providerProfileInputSchema.parse({ ...command, configuration });
  if (parsed.isDefault && !parsed.enabled) throw httpError("A disabled provider cannot be the default.", 400);
  if (parsed.textSelection !== undefined && !isTextProviderRole(parsed.providerRole)) {
    throw httpError("Text selections are available only for provider profiles that write text.", 400);
  }
  const textSelection = normalizeTextSelection({
    providerType: parsed.providerType,
    providerRole: parsed.providerRole,
    defaultModel: parsed.defaultModel,
    ...(parsed.textSelection === undefined ? {} : { textSelection: parsed.textSelection })
  });
  return {
    ...command,
    ...parsed,
    baseUrl: parsed.baseUrl.replace(/\/+$/, ""),
    defaultModel: selectionCompatibilityId(textSelection),
    ...(isTextProviderRole(parsed.providerRole) ? { textSelection } : {}),
    configuration
  } as CreateProviderProfileCommand;
}

/** A preset always brings its own schema. A model starts with the choice that needs no verification records. */
function withDefaultTextResponseFormat(
  role: ProviderRole,
  configuration: SafeProviderConfiguration,
  selection: TextModelSelection | null | undefined,
): SafeProviderConfiguration {
  return isTextProviderRole(role)
    ? toSafeProviderConfiguration({ ...configuration,
        textResponseFormatPolicy: selection?.kind === "openrouter_preset" ? "required" : NEW_TEXT_PROFILE_SCHEMA_POLICY })
    : configuration;
}

function selectionOrNull(selection: () => TextModelSelection): TextModelSelection | null {
  try {
    return selection();
  } catch {
    return null;
  }
}

function withTextExecutionOverrides(
  configuration: SafeProviderConfiguration,
  value: SafeProviderConfiguration["textExecutionOverrides"] | null | undefined,
): SafeProviderConfiguration {
  const { textExecutionOverrides: _current, ...rest } = configuration;
  return value === null || value === undefined
    ? toSafeProviderConfiguration(rest)
    : toSafeProviderConfiguration({ ...rest, textExecutionOverrides: value });
}

async function lockRole(client: DatabaseClient, ownerUserId: string, role: ProviderRole): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`provider-default:${ownerUserId}:${role}`]);
}

type EmbeddingProfileChange = Readonly<{
  ownerUserId: string;
  providerProfileId: string;
  previousModel: string;
  nextModel: string;
  /** The endpoint, capacity or configuration changed, so no vector from this profile can be reused. */
  vectorsChanged: boolean;
}>;

/**
 * Applies a saved embedding profile to its campaigns. Campaigns that use the profile's previous model
 * move to its new one; a different model chosen for a campaign stays. Indexing is queued after every
 * save so that a corrected credential or a re-enabled profile resumes failed work. Both job kinds skip
 * vectors that are still current, so only the vectors cleared here are embedded again.
 *
 * Lock order: legacy jobs, campaign configurations, memories, chunks, then chunk jobs. It matches the
 * legacy embedding worker and the campaign configuration save.
 */
async function applyEmbeddingProfileChange(client: DatabaseClient, change: EmbeddingProfileChange): Promise<void> {
  const { ownerUserId, providerProfileId, previousModel, nextModel, vectorsChanged } = change;
  await client.query(
    `INSERT INTO chronicle_jobs (owner_user_id, campaign_id, job_type)
     SELECT owner_user_id, campaign_id, 'embed_campaign' FROM campaign_memory_configs
      WHERE owner_user_id = $1 AND embedding_provider_profile_id = $2 AND embedding_enabled = true
     ON CONFLICT (campaign_id, job_type) WHERE status IN ('queued', 'running')
     DO UPDATE SET work_version = chronicle_jobs.work_version + 1, updated_at = now()`,
    [ownerUserId, providerProfileId]
  );
  const movesModel = previousModel !== "" && nextModel !== "" && !nextModel.startsWith("@preset/") && previousModel !== nextModel;
  const moved = movesModel
    ? (await client.query<{ campaign_id: string }>(
        `UPDATE campaign_memory_configs SET embedding_model = $4, updated_at = now()
          WHERE owner_user_id = $1 AND embedding_provider_profile_id = $2 AND btrim(embedding_model) = $3
        RETURNING campaign_id`,
        [ownerUserId, providerProfileId, previousModel, nextModel]
      )).rows.map((row) => row.campaign_id)
    : [];
  if (vectorsChanged || moved.length) {
    await client.query(
      `UPDATE chronicle_memories SET embedding = NULL, embedding_provider_profile_id = NULL,
              embedding_model = NULL, embedding_dimensions = NULL, embedding_content_hash = NULL,
              embedding_updated_at = NULL, embedding_provider_fingerprint = NULL
        WHERE owner_user_id = $1 AND embedding_provider_profile_id = $2
          AND ($3::boolean OR campaign_id = ANY($4::uuid[]))`,
      [ownerUserId, providerProfileId, vectorsChanged, moved]
    );
    // Skipped chunks name no profile, so a moved campaign clears all of its chunks.
    await client.query(
      `UPDATE chronicle_memory_chunks SET embedding = NULL, embedding_status = 'pending',
              embedding_skip_reason = NULL, embedding_provider_profile_id = NULL,
              embedding_model = NULL, embedding_dimensions = NULL,
              embedding_protocol_version = NULL, embedding_provider_fingerprint = NULL,
              embedding_content_hash = NULL, embedding_updated_at = NULL, updated_at = now()
        WHERE owner_user_id = $1
          AND (($3::boolean AND embedding_provider_profile_id = $2) OR campaign_id = ANY($4::uuid[]))`,
      [ownerUserId, providerProfileId, vectorsChanged, moved]
    );
  }
  await client.query(
    `INSERT INTO chronicle_chunk_jobs
       (owner_user_id,campaign_id,job_type,progress,work_signature)
     SELECT config.owner_user_id,config.campaign_id,'index_memory_chunks_v2','{}'::jsonb,
            encode(digest(
              campaigns.world_version_id::text || E'\\x1f' || COALESCE((
                SELECT string_agg(
                  memories.ordinal::text || ':' || memories.id::text || ':' || memories.content_hash,
                  E'\\x1e' ORDER BY memories.ordinal,memories.id
                )
                  FROM chronicle_memories memories
                 WHERE memories.owner_user_id=config.owner_user_id
                   AND memories.campaign_id=config.campaign_id
                   AND memories.world_version_id=campaigns.world_version_id
              ), ''),
              'sha256'
            ), 'hex')
       FROM campaign_memory_configs config
       JOIN campaigns
         ON campaigns.id=config.campaign_id AND campaigns.owner_user_id=config.owner_user_id
      WHERE config.owner_user_id = $1 AND config.embedding_provider_profile_id = $2
        AND (config.embedding_enabled = true OR config.retrieval_shadow_enabled = true)
     ON CONFLICT (campaign_id) WHERE status IN ('queued', 'running')
     DO UPDATE SET work_version = chronicle_chunk_jobs.work_version + 1,
                   work_signature = EXCLUDED.work_signature,
                   progress = '{}'::jsonb, updated_at = now(), error_message = NULL`,
    [ownerUserId, providerProfileId]
  );
  await client.query(
    "DELETE FROM chronicle_query_embedding_cache WHERE owner_user_id=$1 AND provider_profile_id=$2",
    [ownerUserId, providerProfileId]
  );
}

export type PostgresProviderRepositories = Readonly<{
  profiles: ProviderProfilePort;
  health: ProviderHealthPort;
  resolution: ProviderResolutionPort;
}>;

export function createPostgresProviderRepositories(client: DatabaseClient): PostgresProviderRepositories {
  const profiles: ProviderProfilePort = {
    async listProfiles(scope) {
      const result = await client.query<ProviderRow>(
        `SELECT ${SELECT_COLUMNS} FROM provider_profiles
          WHERE owner_user_id = $1 ORDER BY provider_role, name, id`,
        [scope.ownerUserId]
      );
      return result.rows.map(profileView);
    },

    async createProfile(rawCommand) {
      const parsed = validateCreate(rawCommand);
      const command = {
        ...parsed,
        configuration: parsed.configuration.textResponseFormatPolicy === undefined
          ? withDefaultTextResponseFormat(parsed.providerRole, parsed.configuration, parsed.textSelection)
          : parsed.configuration
      } as CreateProviderProfileCommand;
      if (command.isDefault) {
        await lockRole(client, command.ownerUserId, command.providerRole);
        await client.query(
          "UPDATE provider_profiles SET is_default = false, updated_at = now() WHERE owner_user_id = $1 AND provider_role = $2 AND is_default",
          [command.ownerUserId, command.providerRole]
        );
      }
      const result = await client.query<ProviderRow>(
        `INSERT INTO provider_profiles (
           owner_user_id, name, provider_type, provider_role, base_url, default_model, text_selection,
           context_window_tokens, max_output_tokens, temperature, request_timeout_ms,
           configuration, enabled, is_default
         ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12::jsonb,$13,$14)
         RETURNING ${SELECT_COLUMNS}`,
        [command.ownerUserId, command.name, command.providerType, command.providerRole,
          command.baseUrl, command.defaultModel.trim(), command.textSelection ? JSON.stringify(command.textSelection) : null, command.contextWindowTokens,
          command.maxOutputTokens, command.temperature, command.requestTimeoutMs,
          JSON.stringify(command.configuration), command.enabled, command.isDefault]
      ).catch(rejectUsedName);
      return profileView(result.rows[0]!);
    },

    async updateProfile(command) {
      if (command.changes.isDefault === true) {
        const role = await client.query<Pick<ProviderRow, "provider_role">>(
          "SELECT provider_role FROM provider_profiles WHERE id=$1 AND owner_user_id=$2",
          [command.providerProfileId, command.ownerUserId]
        );
        if (!role.rows[0]) throw httpError("Provider profile not found.", 404);
        await lockRole(client, command.ownerUserId, role.rows[0].provider_role);
      }
      const current = await client.query<ProviderRow>(
        `SELECT ${SELECT_COLUMNS} FROM provider_profiles
          WHERE id = $1 AND owner_user_id = $2 FOR UPDATE`,
        [command.providerProfileId, command.ownerUserId]
      );
      const row = current.rows[0];
      if (!row) throw httpError("Provider profile not found.", 404);
      const changes = command.changes;
      const savedSelection = selectionOrNull(() => normalizeTextSelection({
        providerType: row.provider_type, providerRole: row.provider_role, defaultModel: row.default_model,
        ...(row.text_selection === null ? {} : { textSelection: row.text_selection as TextModelSelection })
      }));
      const nextSelection = selectionOrNull(() => normalizeTextSelection({
        providerType: row.provider_type, providerRole: row.provider_role,
        defaultModel: changes.defaultModel ?? (changes.textSelection === undefined ? row.default_model : ""),
        ...(changes.textSelection === undefined && (row.text_selection === null || changes.defaultModel !== undefined) ? {} : {
          textSelection: changes.textSelection ?? row.text_selection as TextModelSelection
        })
      }));
      const existingSelection = savedSelection && selectionCompatibilityId(savedSelection);
      const requestedSelection = nextSelection && selectionCompatibilityId(nextSelection);
      const selectionChanged = existingSelection === null || requestedSelection === null
        ? changes.defaultModel !== undefined || changes.textSelection !== undefined
        : existingSelection !== requestedSelection;
      const merged = validateCreate({
        ownerUserId: command.ownerUserId,
        name: changes.name ?? row.name,
        providerType: row.provider_type,
        providerRole: row.provider_role,
        baseUrl: changes.baseUrl ?? row.base_url,
        defaultModel: changes.defaultModel ?? (changes.textSelection === undefined ? row.default_model : requestedSelection ?? row.default_model),
        ...(changes.textSelection === undefined && (row.text_selection === null || changes.defaultModel !== undefined) ? {} : {
          textSelection: changes.textSelection ?? row.text_selection as TextModelSelection
        }),
        contextWindowTokens: changes.contextWindowTokens ?? row.context_window_tokens,
        maxOutputTokens: changes.maxOutputTokens ?? row.max_output_tokens,
        temperature: changes.temperature ?? row.temperature,
        requestTimeoutMs: changes.requestTimeoutMs ?? row.request_timeout_ms,
        configuration: (() => {
          const currentConfiguration = toSafeProviderConfiguration(row.configuration);
          const suppliedConfigurationBase = changes.configuration === undefined
            ? currentConfiguration
            : validateProviderConfiguration(row.provider_type, changes.configuration, row.provider_role);
          const suppliedConfiguration = changes.configuration !== undefined
            && suppliedConfigurationBase.textResponseFormatPolicy === undefined
            && currentConfiguration.textResponseFormatPolicy !== undefined
            ? toSafeProviderConfiguration({
                ...suppliedConfigurationBase,
                textResponseFormatPolicy: currentConfiguration.textResponseFormatPolicy
              })
            : suppliedConfigurationBase;
          const effectiveOverridePatch = changes.textExecutionOverrides === undefined
            ? (selectionChanged ? null : currentConfiguration.textExecutionOverrides)
            : changes.textExecutionOverrides;
          const overrideAware = withTextExecutionOverrides(suppliedConfiguration, effectiveOverridePatch);
          const explicitResponsePolicy = changes.configuration?.textResponseFormatPolicy !== undefined;
          // Another model keeps the choice made for the last one. Only a change between a model and a preset starts anew.
          const kindChanged = nextSelection?.kind === "openrouter_preset"
            ? selectionChanged : savedSelection?.kind === "openrouter_preset" && nextSelection !== null;
          return !kindChanged || explicitResponsePolicy
            ? overrideAware
            : withDefaultTextResponseFormat(row.provider_role, overrideAware, nextSelection);
        })(),
        enabled: changes.enabled ?? row.enabled,
        isDefault: changes.isDefault ?? row.is_default
      });
      if (changes.isDefault === true) {
        await client.query(
          "UPDATE provider_profiles SET is_default = false, updated_at = now() WHERE owner_user_id = $1 AND provider_role = $2 AND id <> $3 AND is_default",
          [command.ownerUserId, row.provider_role, row.id]
        );
      }
      const result = await client.query<ProviderRow>(
        `UPDATE provider_profiles SET name=$3, base_url=$4, default_model=$5, text_selection=$6::jsonb,
           context_window_tokens=$7, max_output_tokens=$8, temperature=$9, request_timeout_ms=$10,
           configuration=$11::jsonb, enabled=$12, is_default=$13, updated_at=now()
         WHERE id=$1 AND owner_user_id=$2 RETURNING ${SELECT_COLUMNS}`,
        [row.id, command.ownerUserId, merged.name, merged.baseUrl, merged.defaultModel.trim(), merged.textSelection ? JSON.stringify(merged.textSelection) : null,
          merged.contextWindowTokens, merged.maxOutputTokens, merged.temperature,
          merged.requestTimeoutMs, JSON.stringify(merged.configuration), merged.enabled, merged.isDefault]
      ).catch(rejectUsedName);
      if (row.provider_role === "embedding") {
        await applyEmbeddingProfileChange(client, {
          ownerUserId: command.ownerUserId,
          providerProfileId: row.id,
          previousModel: row.default_model.trim(),
          nextModel: merged.defaultModel.trim(),
          vectorsChanged: row.base_url !== merged.baseUrl
            || row.context_window_tokens !== merged.contextWindowTokens
            || stableStringify(toSafeProviderConfiguration(row.configuration)) !== stableStringify(merged.configuration)
        });
      }
      return profileView(result.rows[0]!);
    },

    async setDefaultProfile(command) {
      await lockRole(client, command.ownerUserId, command.providerRole);
      const selected = await client.query<ProviderRow>(
        `SELECT ${SELECT_COLUMNS} FROM provider_profiles
          WHERE id=$1 AND owner_user_id=$2 AND provider_role=$3 AND enabled=true FOR UPDATE`,
        [command.providerProfileId, command.ownerUserId, command.providerRole]
      );
      if (!selected.rows[0]) throw httpError(`Enabled ${command.providerRole} provider profile not found.`, 404);
      await client.query(
        "UPDATE provider_profiles SET is_default=false, updated_at=now() WHERE owner_user_id=$1 AND provider_role=$2 AND id<>$3 AND is_default",
        [command.ownerUserId, command.providerRole, command.providerProfileId]
      );
      const result = await client.query<ProviderRow>(
        `UPDATE provider_profiles SET is_default=true, updated_at=now()
          WHERE id=$1 AND owner_user_id=$2 RETURNING ${SELECT_COLUMNS}`,
        [command.providerProfileId, command.ownerUserId]
      );
      return profileView(result.rows[0]!);
    },

    async deleteProfile(command) {
      const selected = await client.query<Pick<ProviderRow, "id" | "name" | "provider_role">>(
        "SELECT id,name,provider_role FROM provider_profiles WHERE id=$1 AND owner_user_id=$2 FOR UPDATE",
        [command.providerProfileId, command.ownerUserId]
      );
      const row = selected.rows[0];
      if (!row) throw httpError("Provider profile not found.", 404);
      if (row.provider_role === "text") {
        await client.query("UPDATE campaigns SET text_provider_profile_id=NULL WHERE owner_user_id=$1 AND text_provider_profile_id=$2", [command.ownerUserId, row.id]);
        // Character tracking returns to the story text provider, and not to the default: the text must not start going to an Auxiliary model unnoticed.
        await client.query("UPDATE campaigns SET character_tracking_provider_choice='story',character_tracking_provider_profile_id=NULL WHERE owner_user_id=$1 AND character_tracking_provider_profile_id=$2", [command.ownerUserId, row.id]);
        await client.query("DELETE FROM model_chains WHERE owner_user_id=$1 AND provider_profile_id=$2", [command.ownerUserId, row.id]);
        await client.query("DELETE FROM generation_jobs WHERE owner_user_id=$1 AND provider_profile_id=$2", [command.ownerUserId, row.id]);
      }
      if (row.provider_role === "auxiliary") {
        // The story model, not the default: the text of these campaigns must not start going to another provider unnoticed.
        await client.query("UPDATE campaigns SET auxiliary_model_choice='story',auxiliary_provider_profile_id=NULL WHERE owner_user_id=$1 AND auxiliary_provider_profile_id=$2", [command.ownerUserId, row.id]);
      }
      if (row.provider_role === "image") {
        await client.query("UPDATE campaigns SET image_provider_profile_id=NULL WHERE owner_user_id=$1 AND image_provider_profile_id=$2", [command.ownerUserId, row.id]);
        await client.query("UPDATE campaign_illustration_configs SET provider_profile_id=NULL,updated_at=now() WHERE owner_user_id=$1 AND provider_profile_id=$2", [command.ownerUserId, row.id]);
        await client.query("DELETE FROM image_jobs WHERE owner_user_id=$1 AND provider_profile_id=$2", [command.ownerUserId, row.id]);
      }
      if (row.provider_role === "text" || row.provider_role === "embedding") {
        await client.query("UPDATE campaign_memory_configs SET embedding_enabled=false,embedding_provider_profile_id=NULL WHERE owner_user_id=$1 AND embedding_provider_profile_id=$2", [command.ownerUserId, row.id]);
        await client.query(`UPDATE chronicle_memories SET embedding=NULL,embedding_provider_profile_id=NULL,embedding_model=NULL,embedding_dimensions=NULL,embedding_content_hash=NULL,embedding_updated_at=NULL,embedding_provider_fingerprint=NULL WHERE owner_user_id=$1 AND embedding_provider_profile_id=$2`, [command.ownerUserId, row.id]);
        await client.query(
          `UPDATE chronicle_memory_chunks SET embedding=NULL,embedding_status='pending',embedding_skip_reason=NULL,
             embedding_provider_profile_id=NULL,embedding_model=NULL,embedding_dimensions=NULL,
             embedding_protocol_version=NULL,embedding_provider_fingerprint=NULL,
             embedding_content_hash=NULL,embedding_updated_at=NULL,updated_at=now()
           WHERE owner_user_id=$1 AND embedding_provider_profile_id=$2`,
          [command.ownerUserId, row.id]
        );
      }
      await client.query("DELETE FROM provider_profiles WHERE id=$1 AND owner_user_id=$2", [row.id, command.ownerUserId]);
      return { id: row.id, name: row.name, providerRole: row.provider_role, deleted: true };
    }
  };

  async function resolve<R extends DirectProviderRole>(
    ownerUserId: string,
    role: R,
    selectedProviderProfileId: string | null | undefined,
    requestedModel: string | undefined,
  ): Promise<DirectProviderResolution<R>> {
    const result = selectedProviderProfileId
      ? await client.query<Pick<ProviderRow, "id" | "provider_type" | "provider_role" | "default_model" | "is_default">>(
          "SELECT id,provider_type,provider_role,default_model,is_default FROM provider_profiles WHERE id=$1 AND owner_user_id=$2 AND provider_role=$3 AND enabled=true",
          [selectedProviderProfileId, ownerUserId, role]
        )
      : await client.query<Pick<ProviderRow, "id" | "provider_type" | "provider_role" | "default_model" | "is_default">>(
          `SELECT id,provider_type,provider_role,default_model,is_default FROM provider_profiles
            WHERE owner_user_id=$1 AND provider_role=$2 AND enabled=true
            ORDER BY is_default DESC,name,id LIMIT 2`,
          [ownerUserId, role]
        );
    if (selectedProviderProfileId && !result.rows[0]) throw httpError(`Enabled ${role} provider profile not found.`, 400);
    const row = selectedProviderProfileId
      ? result.rows[0]
      : result.rows.length === 1 || result.rows[0]?.is_default
        ? result.rows[0]
        : undefined;
    if (!row) return { status: "unconfigured", requestedRole: role, resolvedRole: null };
    const model = requestedModel?.trim() || row.default_model.trim();
    if (!model) throw httpError(`Select a model for this ${role} provider profile.`, 400);
    return { status: "resolved", requestedRole: role, resolvedRole: role, providerProfileId: row.id, providerType: row.provider_type, model };
  }

  const resolution: ProviderResolutionPort = {
    resolveDirect: (request) => resolve(request.ownerUserId, request.providerRole, request.selectedProviderProfileId, request.model),
    async resolveEmbedding(request): Promise<EmbeddingProviderResolution> {
      const model = request.model?.trim();
      const row = model && !model.startsWith("@preset/")
        ? await findEnabledEmbeddingProfile(client, request.ownerUserId, request.selectedProviderProfileId)
        : undefined;
      if (!row || !model) return { status: "unconfigured", requestedRole: "embedding", resolvedRole: null, source: "none" };
      return {
        status: "resolved", requestedRole: "embedding", resolvedRole: "embedding",
        source: "dedicated_embedding", providerProfileId: row.id, providerType: row.provider_type, model
      };
    }
  };

  const health: ProviderHealthPort = {
    async recordHealth(record) {
      const result = record.outcome === "healthy"
        ? await client.query(
            `UPDATE provider_profiles SET health_status='healthy',consecutive_failures=0,
               last_health_check_at=now(),last_health_error=NULL,updated_at=now()
             WHERE id=$1 AND owner_user_id=$2`,
            [record.providerProfileId, record.ownerUserId]
          )
        : await client.query(
            `UPDATE provider_profiles SET consecutive_failures=consecutive_failures+1,
               health_status=CASE WHEN consecutive_failures+1>=3 THEN 'unavailable' ELSE 'degraded' END,
               last_health_check_at=now(),last_health_error=$3,updated_at=now()
             WHERE id=$1 AND owner_user_id=$2`,
            [record.providerProfileId, record.ownerUserId, record.diagnosticCode ?? "unknown_failure"]
          );
      if (!result.rowCount) throw httpError("Provider profile not found.", 404);
    }
  };

  return { profiles, health, resolution };
}

export type PrivateProviderCredentialRow = Readonly<{
  ownerUserId: string;
  providerProfileId: string;
  name: string;
  providerRole: ProviderRole;
  providerType: ProviderType;
  baseUrl: string;
  defaultModel: string;
  contextWindowTokens: number;
  maxOutputTokens: number;
  temperature: number;
  requestTimeoutMs: number;
  configuration: SafeProviderConfiguration;
  textSelection?: TextModelSelection;
  /** Opaque revision of every execution-relevant profile field, including encrypted credential material. */
  executionRevision: string;
  /** Pre-normalization hash of this same row, for jobs queued with the original Chat representation. */
  historicalExecutionRevision?: string;
  /** Opaque endpoint and credential identity. It excludes mutable sampling and pricing settings. */
  authorityRevision: string;
  encryptedCredential: EncryptedCredential | null;
}>;

export async function providerAuthorityRevision(
  database: DatabaseClient, ownerUserId: string, providerProfileId: string
): Promise<string | undefined> {
  return (await loadPrivateProviderCredentialRow(database, ownerUserId, providerProfileId))?.authorityRevision;
}

/** Compare execution inputs without exposing private credential data to preview callers. */
export async function providerExecutionRevision(
  database: DatabaseClient, ownerUserId: string, providerProfileId: string
): Promise<string | undefined> {
  return (await loadPrivateProviderCredentialRow(database, ownerUserId, providerProfileId))?.executionRevision;
}

/** Preview may reuse a pre-normalization route without reading credential material. */
export async function matchesSavedProviderRevision(
  database: DatabaseClient, ownerUserId: string, providerProfileId: string, revision: string
): Promise<boolean> {
  const row = await loadPrivateProviderCredentialRow(database, ownerUserId, providerProfileId);
  return row !== null && matchesProfileRevision(row, revision);
}

export async function loadPrivateProviderCredentialRow(
  database: DatabaseClient,
  ownerUserId: string,
  providerProfileId: string,
): Promise<PrivateProviderCredentialRow | null> {
  const result = await database.query<ProviderRow>(
    `SELECT ${SELECT_COLUMNS} FROM provider_profiles WHERE id=$1 AND owner_user_id=$2 AND enabled=true`,
    [providerProfileId, ownerUserId]
  );
  const row = result.rows[0];
  if (!row) return null;
  const complete = row.encrypted_api_key && row.credential_nonce && row.credential_auth_tag && row.credential_key_version;
  const encryptedCredential = complete ? {
    ciphertext: row.encrypted_api_key!, nonce: row.credential_nonce!, authTag: row.credential_auth_tag!, keyVersion: row.credential_key_version!
  } : null;
  const textSelection = isTextProviderRole(row.provider_role)
    ? normalizeTextSelection({ providerType: row.provider_type, providerRole: row.provider_role, defaultModel: row.default_model,
      ...(row.text_selection === null || row.text_selection === undefined ? {} : { textSelection: row.text_selection as TextModelSelection }) })
    : undefined;
  const configuration = toSafeProviderConfiguration(row.configuration);
  const requestSettings = withoutModelPrices(configuration);
  const revision = (settings: typeof requestSettings) => sha256(stableStringify({
    id: row.id, providerType: row.provider_type, providerRole: row.provider_role, baseUrl: row.base_url,
    defaultModel: row.default_model, textSelection, contextWindowTokens: row.context_window_tokens,
    maxOutputTokens: row.max_output_tokens, temperature: row.temperature, requestTimeoutMs: row.request_timeout_ms,
    configuration: settings, enabled: row.enabled, encryptedCredential
  }));
  const historicalExecutionRevision = revision(requestSettings);
  const executionRevision = row.provider_type === "openai_compatible" && isTextExecutionRole(row.provider_role)
    ? revision({ ...requestSettings, chatCompletions: resolveChatCompletions(requestSettings) })
    : historicalExecutionRevision;
  return {
    ownerUserId,
    providerProfileId: row.id,
    name: row.name,
    providerRole: row.provider_role,
    providerType: row.provider_type,
    baseUrl: row.base_url,
    defaultModel: row.default_model,
    contextWindowTokens: row.context_window_tokens,
    maxOutputTokens: row.max_output_tokens,
    temperature: row.temperature,
    requestTimeoutMs: row.request_timeout_ms,
    configuration,
    ...(textSelection === undefined ? {} : { textSelection }),
    executionRevision,
    ...(executionRevision === historicalExecutionRevision ? {} : { historicalExecutionRevision }),
    // Preserve the original transport descriptor's hash exactly for existing frozen routes.
    authorityRevision: sha256(JSON.stringify({
      providerProfileId: row.id, providerRole: row.provider_role, baseUrl: row.base_url, credential: encryptedCredential
    })),
    encryptedCredential
  };
}

export async function writeEncryptedProviderCredential(
  database: DatabaseClient,
  ownerUserId: string,
  providerProfileId: string,
  encrypted: EncryptedCredential | null,
): Promise<void> {
  const result = await database.query(
    `UPDATE provider_profiles SET encrypted_api_key=$3,credential_nonce=$4,
       credential_auth_tag=$5,credential_key_version=$6,updated_at=now()
     WHERE id=$1 AND owner_user_id=$2`,
    [providerProfileId, ownerUserId, encrypted?.ciphertext ?? null, encrypted?.nonce ?? null,
      encrypted?.authTag ?? null, encrypted?.keyVersion ?? null]
  );
  if (!result.rowCount) throw httpError("Provider profile not found.", 404);
}
