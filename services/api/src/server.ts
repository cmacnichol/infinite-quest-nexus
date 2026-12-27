import { installLocalHttpDrain } from "./local-http-drain.js";
import { installRequestAdmission, type RequestAdmissionPort } from "./request-admission.js";
import { registerInstanceSettingsRoutes } from "./instance-settings-routes.js";
import { loadDeploymentSettingsPolicy, projectRuntimeSettings, settingsDigest } from "../../runtime/src/instance-settings.js";
import { createInstanceSettingsHttpComposition } from "./instance-settings-composition.js";
import { createCastContextPreview, createStoryContextPreview } from "../../runtime/src/campaign-cast-context-preview.js";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyMultipart from "@fastify/multipart";
import { z } from "zod";
import type { RuntimeConfig } from "../../../packages/database/src/config.js";
import type { DatabasePool } from "../../../packages/database/src/pool.js";
import type {
  GenerationApplication,
  GenerationChanged,
  GenerationEventSource,
  GenerationEventSubscription,
  IllustrationApplication,
  MemoryApplication,
  AuthoringApplication
} from "../../../packages/application/src/index.js";
import { initialOwnerId } from "../../../packages/database/src/pool.js";
import { clearStoryMemoryEnrollment, readStoryMemorySettings, saveStoryMemoryEnrollment, saveStoryMemorySettings } from "../../../packages/database/src/story-memory-policy-repository.js";
import { createLoggerOptions, logger } from "../../../packages/logger/src/index.js";
import { LEGACY_STORY_IMPORT_PATH, LEGACY_STORY_PREVIEW_PATH, infiniteWorldsImportRequestSchema, storyImportPreviewRequestSchema } from "../../../packages/contracts/src/imports.js";
import { campaignEmbeddingConfigSchema, castContextPreviewRequestSchema, memoryContextQuerySchema, storyContextPreviewRequestSchema } from "../../../packages/contracts/src/memory.js";
import {
  campaignBranchSchema,
  campaignRuntimeStateUpdateSchema,
  campaignRewindSchema,
  generationRequestSchema,
  generationRetryLatestRequestSchema,
  generationJobSnapshotSchema,
  generationStreamSnapshotSchema,
  PUBLIC_GENERATION_FAILURE_CODE,
  PUBLIC_GENERATION_FAILURE_MESSAGE,
  illustrationConfigSchema,
  illustrationRequestSchema,
  illustrationSegmentImageRequestSchema,
  illustrationSegmentRequestSchema,
  illustrationBackfillPreviewSchema,
  illustrationBackfillRequestSchema,
  assetSelectionSchema,
  worldCoverRequestSchema,
  playerCampaignConfigSchema,
  providerProfileInputSchema,
  providerProfileUpdateSchema,
  providerTextRequestSchema
} from "../../../packages/contracts/src/generation.js";
import { generationFailureDiagnosticProjectionSchema, generationReviewDecisionRequestSchema } from "../../../packages/contracts/src/generation-review.js";
import { projectGenerationReviewDetailResponse, projectGenerationReviewSnapshot } from "./generation-review-projection.js";
import { projectSafeGenerationDiagnostic } from "../../../packages/contracts/src/story-prompt.js";
import { storyMemorySettingsUpdateSchema } from "../../../packages/contracts/src/story-memory-policy.js";
import {
  campaignCreateSchema,
  campaignUpdateSchema,
  campaignWorldMigrationSchema,
  MAX_WORLD_CHARACTER_ID_LENGTH,
  playableCharacterGenerationRequestSchema,
  characterProfileOrganizationRequestSchema,
  castSuggestionPreviewRequestSchema,
  castSuggestionPreviewResponseSchema,
  playableCharacterGenerationPreviewRequestSchema,
  playableCharacterGenerationPreviewResponseSchema,
  resourceDeleteSchema,
  worldCreateSchema,
  worldGenerationPreviewRequestSchema,
  worldDraftUpdateSchema,
  worldForkSchema,
  worldImportRequestSchema,
  worldPublishSchema,
  worldListResponseSchema,
  worldVersionDeleteSchema,
  worldStatusUpdateSchema
} from "../../../packages/contracts/src/world-library.js";
import { compatibleServerChoiceSchema } from "../../../packages/contracts/src/compatible-server.js";
import { apiErrorEnvelopeSchema } from "../../../packages/contracts/src/http.js";
import { physicalTextAccountingSchema } from "../../../packages/contracts/src/physical-text-accounting.js";
import { authoringFailureSchema } from "../../../packages/contracts/src/authoring.js";
import { projectAuthoringFailure } from "../../../packages/contracts/src/authoring-error-projection.js";
import {
  campaignBranchResponseSchema,
  campaignCreateResponseSchema,
  campaignListResponseSchema,
  campaignRewindResponseSchema,
  campaignRuntimeStateResponseSchema,
  campaignSyncStatusSchema,
  generationActionResponseSchema,
  generationEnqueueResponseSchema,
  generationResultSchema,
  metaResponseSchema,
  playableCharacterListResponseSchema,
  providerListResponseSchema,
  sessionResponseSchema,
  syncStatusRequestSchema,
  turnListResponseSchema,
  turnPageRequestSchema,
  userProfileResponseSchema,
  worldCreateResponseSchema
} from "../../../packages/contracts/src/client-api.js";
import { projectProviderFailureEvidence, providerRejectionMessage } from "../../../packages/contracts/src/provider-failure.js";
import { ProviderHttpError, providerTransportErrorDetails } from "../../../packages/story-engine/src/providers.js";
import { OpenRouterPresetError } from "../../../packages/story-engine/src/openrouter-presets.js";
import { ProviderModelInventoryError } from "../../../packages/story-engine/src/providers/text/openai-responses-models.js";
import { formatNarrationParagraphs } from "../../../packages/story-engine/src/narration-formatting.js";
import { readTurnPage } from "../../../packages/database/src/play-loop-read-repository.js";
import { createWorldShareLinkService } from "../../../packages/database/src/world-share-repository.js";
import { readReadableCampaignExport } from "../../../packages/database/src/readable-campaign-export-repository.js";
import { createPostgresTurnCorrectionRepository } from "../../../packages/database/src/turn-correction-repository.js";
import { createPostgresReaderHistoryRepository } from "../../../packages/database/src/reader-history-repository.js";
import { renderReadableCampaignExport } from "../../../packages/story-engine/src/readable-campaign-export.js";
import { createTurnCorrectionApplication, TurnCorrectionApplicationError } from "../../../packages/application/src/turn-corrections/index.js";
import { createReaderHistoryApplication } from "../../../packages/application/src/reader-history/index.js";
import { acceptedTurnCorrectionRequestSchema } from "../../../packages/contracts/src/turn-corrections.js";
import { userProfileUpdateSchema } from "../../../packages/contracts/src/users.js";
import { assetListQuerySchema, assetMetadataUpdateSchema } from "../../../packages/contracts/src/assets.js";
import {
  promptTemplateKeySchema,
  promptTemplateOverrideSchema,
  continuityPromptTemplateKeySchema
} from "../../../packages/contracts/src/prompt-library.js";
import {
  campaignTransferCommitRequestSchema,
  campaignTransferPreviewRequestSchema
} from "../../../packages/contracts/src/campaign-transfer.js";
import { previewPortableLegacyStory } from "./portable-legacy-story-import-route.js";
import type { InfiniteWorldsImportProviderCollaborators } from "../../runtime/src/infinite-worlds-provider-collaborators.js";
import { createMemoryApplicationAdapter } from "./memory-application-adapter.js";
import {
  bindAssetMetadataHttpIngress,
  bindTurnAssetSelectionHttpIngress,
  bindWorldAssetSelectionHttpIngress,
  mapLegacyTurnAssetSelectionHttpResult,
  mapLegacyWorldAssetSelectionHttpResult
} from "../../../packages/application/src/assets/index.js";
import { toAssetServerStableReplayKey } from "../../../packages/application/src/assets/http-compatibility.js";
import { bindPrivateBoundedStreamLimits } from "../../../packages/application/src/assets/private-secure-storage.js";
import {
  createOwnerBoundPortableWorldApplicationPort,
  createWorldCampaignApplicationAdapter
} from "./world-campaign-application-adapter.js";
import type { FilesystemAssetStore } from "../../runtime/src/filesystem-asset-store.js";
import type { ProviderApiTransportAdapter } from "./provider-application-adapter.js";
import { createGenerationApplicationAdapter } from "./generation-application-adapter.js";
import { createGenerationRouteLifecycle, type GenerationLifecycleLogContext } from "./generation-route-lifecycle.js";
import { safeTurnInput } from "./turn-input-safety.js";
import { applicationMetadata } from "./app-metadata.js";
import { installRequestSecurity } from "./request-security.js";
import { registerSystemImportGate } from "./system-import-gate.js";
import {
  isSanitizedSystemArchiveServerError,
  registerSystemArchiveRoutes,
} from "./system-archive-routes.js";
import { createActivityComposition } from "../../runtime/src/activity-composition.js";
import { registerActivityRoutes } from "./activity-routes.js";
import { registerArchiveRoutes } from "./archive-routes.js";
import { registerCampaignCastRoutes } from "./campaign-cast-routes.js";
import { registerCharacterPhotoRoutes } from "./character-photo-routes.js";
import { createCharacterPhotoApplication, createWorldCharacterPhotoApplication } from "../../runtime/src/character-photo-composition.js";
import type { CharacterPhotoPublication } from "../../runtime/src/character-photo-publication.js";
import { createPrivateCharacterPhotoPublicationComposition } from "../../runtime/src/character-photo-publication-composition.js";
import type { CampaignCastApplication } from "../../../packages/application/src/campaign-cast/index.js";
import { registerAuthoringRoutes } from "./authoring-routes.js";
import { registerOldAddresses } from "./old-addresses.js";
import { registerReaderHistoryRoutes } from "./reader-history-routes.js";
import { acquireAdmission, releaseAdmission } from "./admission-service.js";
import { createApiAssetComposition } from "../../runtime/src/api-asset-composition.js";
import type { ApiAssetComposition } from "../../runtime/src/api-asset-composition.js";
import {
  createApiSystemArchiveComposition,
  type ApiSystemArchiveComposition,
} from "../../runtime/src/system-archive-composition.js";
import {
  createApiCampaignArchiveAssetReader,
  createApiPortableImportExportComposition,
  type ApiPortableImportExportComposition,
  type ApiPortableImportExportCompositionOptions,
} from "../../runtime/src/api-portable-import-export-composition.js";
import { createAssetDeliveryStream } from "./asset-route-stream.js";
import { importPortableWorldJson, previewPortableWorldJson } from "./portable-world-import-route.js";
import {
  importPortableInfiniteWorlds,
  previewPortableInfiniteWorlds,
} from "./portable-infinite-worlds-import-route.js";
import {
  bindImportProgressLookup,
  mapImportProgressHttpResult,
} from "../../../packages/application/src/imports/index.js";

export type BuildServerOptions = {
  requestAdmission?: RequestAdmissionPort;
  settingsBootstrap?: RuntimeConfig;
  localSettingsRestart?: import("./instance-settings-routes.js").LocalSettingsRestartPort;
  settingsLocalPolicy?: import("../../../packages/contracts/src/instance-settings.js").DeploymentSettingsPolicy;
  settingsReadiness?: () => Promise<boolean>;
  config: RuntimeConfig;
  pool: DatabasePool;
  generation: GenerationApplication;
  illustration: IllustrationApplication;
  memory: MemoryApplication;
  generationEvents: GenerationEventSource;
  worldCampaign: import("../../../packages/application/src/world-campaign/index.js").WorldCampaignApplication;
  providers: ProviderApiTransportAdapter;
  infiniteWorldsProviders: InfiniteWorldsImportProviderCollaborators;
  /** Provider-free durable proposal commands, composed by the runtime role. */
  authoring?: AuthoringApplication;
  cast?: CampaignCastApplication;
  /** Finds the image provider for portraits. Without it, Generate is unavailable. */
  portraitImageProvider?: import("../../runtime/src/character-portrait-jobs.js").ImageProviderResolver;
  createApiAssets?: (pool: DatabasePool, roots: Readonly<{ archiveRoot: string; assetRoot: string }>) => Promise<ApiAssetComposition>;
  createApiPortable?: (options: ApiPortableImportExportCompositionOptions) => Promise<ApiPortableImportExportComposition>;
  createApiSystemArchive?: (options: Readonly<{
    pool: DatabasePool;
    config: RuntimeConfig;
    storage: Pick<ApiAssetComposition, "storage">["storage"];
  }>) => ApiSystemArchiveComposition;
};

const uuidSchema = z.uuid();
const storyMemoryEnrollmentSchema = z.object({ capability: z.enum(["r1", "r2", "r3"]), reviewMode: z.enum(["off", "observe", "enforce"]) }).strict();
const worldShareCreateSchema = z.object({
  worldVersionId: z.uuid(),
  expiresInSeconds: z.coerce.number().int().min(300).max(2_592_000).default(604_800)
}).strict();
const worldShareTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const VITE_HASHED_STATIC_ASSET_PATTERN = /(?:^|[\\/])assets[\\/][^\\/]+-[A-Za-z0-9_-]{8,}\.[^\\/]+$/u;
let lastWorldGenerationProgressCleanupAt = 0;

type StaticConditionalName = "if-match" | "if-unmodified-since" | "if-none-match" | "if-modified-since";
type StaticRequestHeaders = Partial<Record<StaticConditionalName, string>>;
type StaticFileValidator = Readonly<{ etag: string; modifiedAtMs: number; byteLength: number }>;
type StaticRequestState = {
  readonly validators: Map<string, StaticFileValidator>;
  readonly conditionalHeaders: StaticRequestHeaders;
  readonly identityRepresentation?: Readonly<{ path: string; validator: StaticFileValidator }>;
  rangeRequested: boolean;
  selectedValidator?: StaticFileValidator;
};

const staticRequestStateByRequest = new WeakMap<FastifyRequest, StaticRequestState>();
const staticValidatorCache = new Map<string, Readonly<{ signature: string; validator: StaticFileValidator }>>();
const staticConditionalNames: readonly StaticConditionalName[] = [
  "if-match",
  "if-unmodified-since",
  "if-none-match",
  "if-modified-since"
];

function staticPathKey(filePath: string): string {
  const normalizedPath = resolve(filePath);
  return process.platform === "win32" ? normalizedPath.toLowerCase() : normalizedPath;
}

function isPathWithin(rootPath: string, filePath: string): boolean {
  const relativePath = relative(rootPath, filePath);
  return relativePath === "" || (relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));
}

function staticFileTarget(
  requestUrl: string,
  config: RuntimeConfig
): Readonly<{ rootPath: string; relativePath: string }> | undefined {
  const rawPath = requestUrl.split(/[?#]/u, 1)[0] ?? "";
  let pathname: string;
  try {
    pathname = decodeURIComponent(rawPath);
  } catch {
    return undefined;
  }

  if (pathname.startsWith("/nexus/")) {
    const relativePath = pathname.slice("/nexus/".length);
    return { rootPath: config.legacyWebRoot, relativePath: relativePath === "" || relativePath.endsWith("/") ? `${relativePath}index.html` : relativePath };
  }
  if (pathname === "/old/") return { rootPath: config.legacyWebRoot, relativePath: "index.html" };
  if (/^\/old\/story(?:\/[^/]+)?$/u.test(pathname)) {
    return { rootPath: config.legacyWebRoot, relativePath: "story.html" };
  }
  if (pathname.startsWith("/app/")) {
    if (isSafeAppNavigation(requestUrl)) return { rootPath: config.nextWebRoot, relativePath: "index.html" };
    const relativePath = pathname.slice("/app/".length);
    if (relativePath.split("/").some((segment) => segment === ".." || segment === ".")) return undefined;
    return { rootPath: config.nextWebRoot, relativePath: relativePath === "" || relativePath.endsWith("/") ? `${relativePath}index.html` : relativePath };
  }
  return undefined;
}

function requestHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join(", ") : value;
}

function setRequestHeader(
  request: FastifyRequest,
  name: StaticConditionalName | "accept-encoding" | "range" | "if-range",
  value: string | undefined
): void {
  if (value === undefined) {
    delete request.headers[name];
    delete request.raw.headers[name];
    return;
  }
  request.headers[name] = value;
  request.raw.headers[name] = value;
}

async function readStaticValidator(rootPath: string, filePath: string): Promise<StaticFileValidator | undefined> {
  try {
    const [realRoot, realFilePath] = await Promise.all([realpath(rootPath), realpath(filePath)]);
    if (!isPathWithin(realRoot, realFilePath)) return undefined;
    const fileStat = await stat(realFilePath);
    if (!fileStat.isFile()) return undefined;
    const signature = `${fileStat.size}:${fileStat.mtimeMs}:${fileStat.ctimeMs}:${fileStat.ino}`;
    const key = staticPathKey(realFilePath);
    const cached = staticValidatorCache.get(key);
    if (cached?.signature === signature) return cached.validator;
    const digest = createHash("sha256").update(await readFile(realFilePath)).digest("hex");
    const validator = {
      etag: `"sha256-${digest}"`,
      modifiedAtMs: Math.floor(fileStat.mtimeMs / 1_000) * 1_000,
      byteLength: fileStat.size
    };
    staticValidatorCache.set(key, { signature, validator });
    return validator;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function entityTagList(value: string): string[] {
  const tags: string[] = [];
  let token = "";
  let quoted = false;
  for (const character of value) {
    if (character === '"') quoted = !quoted;
    if (character === "," && !quoted) {
      if (token.trim()) tags.push(token.trim());
      token = "";
    } else {
      token += character;
    }
  }
  if (token.trim()) tags.push(token.trim());
  return tags;
}

function weakEntityTag(value: string): string {
  return value.startsWith("W/") ? value.slice(2) : value;
}

function staticConditionalStatus(request: FastifyRequest, state: StaticRequestState): 304 | 412 | undefined {
  const validator = state.selectedValidator;
  if (!validator) return undefined;
  const lastModified = validator.modifiedAtMs;
  const ifMatch = state.conditionalHeaders["if-match"];
  const ifUnmodifiedSince = state.conditionalHeaders["if-unmodified-since"];
  const ifNoneMatch = state.conditionalHeaders["if-none-match"];
  const ifModifiedSince = state.conditionalHeaders["if-modified-since"];

  if (ifMatch !== undefined) {
    const tags = entityTagList(ifMatch);
    if (!tags.includes("*") && !tags.some((tag) => !tag.startsWith("W/") && tag === validator.etag)) return 412;
  } else if (ifUnmodifiedSince !== undefined) {
    const date = Date.parse(ifUnmodifiedSince);
    if (!Number.isNaN(date) && lastModified > date) return 412;
  }

  const requestCacheControl = requestHeaderValue(request.headers["cache-control"]);
  if (ifNoneMatch !== undefined) {
    if (requestCacheControl?.toLowerCase().includes("no-cache")) return undefined;
    const tags = entityTagList(ifNoneMatch);
    if (tags.includes("*") || tags.some((tag) => weakEntityTag(tag) === validator.etag)) return 304;
    return undefined;
  }
  if (ifModifiedSince !== undefined && !requestCacheControl?.toLowerCase().includes("no-cache")) {
    const date = Date.parse(ifModifiedSince);
    if (!Number.isNaN(date) && lastModified <= date) return 304;
  }
  return undefined;
}

function ifRangeMatches(value: string, validator: StaticFileValidator): boolean {
  if (value.includes('"')) return !value.startsWith("W/") && value === validator.etag;
  const date = Date.parse(value);
  return !Number.isNaN(date) && validator.modifiedAtMs <= date;
}

async function prepareStaticRequest(request: FastifyRequest, config: RuntimeConfig): Promise<void> {
  const target = staticFileTarget(request.url, config);
  if (!target || /\.(?:br|gz|deflate)$/iu.test(target.relativePath)) return;
  const rootPath = resolve(target.rootPath);
  const identityPath = resolve(rootPath, target.relativePath);
  if (!isPathWithin(rootPath, identityPath)) return;

  const validators = new Map<string, StaticFileValidator>();
  const identityValidator = await readStaticValidator(rootPath, identityPath);
  if (identityValidator) validators.set(staticPathKey(identityPath), identityValidator);
  for (const suffix of [".br", ".gz", ".deflate"] as const) {
    const variantPath = `${identityPath}${suffix}`;
    const validator = await readStaticValidator(rootPath, variantPath);
    if (validator) validators.set(staticPathKey(variantPath), validator);
  }
  if (validators.size === 0) return;

  const conditionalHeaders = Object.fromEntries(staticConditionalNames.flatMap((name) => {
    const value = requestHeaderValue(request.headers[name]);
    return value === undefined ? [] : [[name, value]];
  })) as StaticRequestHeaders;
  const state: StaticRequestState = {
    validators,
    conditionalHeaders,
    ...(identityValidator === undefined ? {} : { identityRepresentation: { path: identityPath, validator: identityValidator } }),
    rangeRequested: false
  };
  staticRequestStateByRequest.set(request, state);
  for (const name of staticConditionalNames) setRequestHeader(request, name, undefined);

  const range = requestHeaderValue(request.headers.range);
  if (range !== undefined) {
    setRequestHeader(request, "accept-encoding", "identity");
    const ifRange = requestHeaderValue(request.headers["if-range"]);
    setRequestHeader(request, "if-range", undefined);
    const identity = validators.get(staticPathKey(identityPath));
    // Preconditions precede Range, including when the requested bytes do not exist.
    if (identity) {
      state.rangeRequested = true;
      state.selectedValidator = identity;
      if (staticConditionalStatus(request, state) !== undefined) {
        setRequestHeader(request, "range", undefined);
      }
    }
    if (ifRange !== undefined && (!identity || !ifRangeMatches(ifRange, identity))) {
      setRequestHeader(request, "range", undefined);
    }
  } else {
    setRequestHeader(request, "if-range", undefined);
  }
}

function staticCacheControl(filePath: string): string {
  const logicalFilePath = filePath.replace(/\.(?:br|gz|deflate)$/iu, "");
  const isHtml = logicalFilePath.toLowerCase().endsWith(".html");
  return !isHtml && VITE_HASHED_STATIC_ASSET_PATTERN.test(logicalFilePath)
    ? "public, max-age=31536000, immutable"
    : "no-cache";
}

function appendVaryHeader(reply: FastifyReply, name: string): void {
  const current = reply.getHeader("Vary");
  const values = (Array.isArray(current) ? current : current === undefined ? [] : [String(current)])
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  if (!values.some((value) => value.toLowerCase() === name.toLowerCase())) values.push(name);
  reply.header("Vary", values.join(", "));
}

function setStaticCacheHeader(reply: FastifyReply, filePath: string): void {
  reply.header("Cache-Control", staticCacheControl(filePath));
  const state = staticRequestStateByRequest.get(reply.request);
  const validator = state?.validators.get(staticPathKey(filePath));
  if (state && validator) {
    state.selectedValidator = validator;
    reply.header("ETag", validator.etag);
  }
}

function assetStableReplayKey(route: string, value: unknown): ReturnType<typeof toAssetServerStableReplayKey> {
  const digest = createHash("sha256").update(JSON.stringify({ route, value })).digest("hex");
  return toAssetServerStableReplayKey(`asset-http:${route}:${digest}`);
}

function assetIdempotencyHeader(headers: Record<string, string | string[] | undefined>): string | undefined {
  const header = headers["idempotency-key"];
  if (Array.isArray(header)) throw Object.assign(new Error("idempotency_header_invalid"), { statusCode: 400 });
  return header;
}

function assetHttpIdempotency(
  headers: Record<string, string | string[] | undefined>,
  route: string,
  value: unknown,
) {
  const idempotencyHeader = assetIdempotencyHeader(headers);
  return {
    serverStableReplayKey: assetStableReplayKey(route, value),
    ...(idempotencyHeader === undefined ? {} : { idempotencyHeader })
  };
}

function assetDeliveryLimits(maximumBytes: number) {
  return bindPrivateBoundedStreamLimits({
    maximumBytes,
    deadlineAt: new Date(Date.now() + 60_000).toISOString()
  });
}

function isSafeAppNavigation(url: string): boolean {
  const rawPath = url.split(/[?#]/u, 1)[0] ?? "";
  if (!rawPath.startsWith("/app/")) return false;
  let pathname: string;
  try {
    pathname = decodeURIComponent(rawPath);
  } catch {
    return false;
  }
  if (pathname.includes("\\") || pathname.includes("\0")) return false;
  if (pathname === "/app/assets" || pathname.startsWith("/app/assets/")) return false;
  const segments = pathname.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) return false;
  const finalSegment = segments.at(-1) ?? "";
  return finalSegment === "" || !finalSegment.includes(".");
}

function statusCode(error: unknown): number {
  if (error instanceof OpenRouterPresetError) {
    switch (error.diagnosticCode) {
      case "authentication": return 401;
      case "preset_missing": return 404;
      case "preset_inactive": return 409;
      case "preset_config_unsupported": return 422;
      case "invalid_response": return 502;
      case "discovery_unavailable": return 503;
    }
  }
  if (typeof error === "object" && error !== null && "statusCode" in error) {
    const value = Number((error as { statusCode: unknown }).statusCode);
    if (Number.isInteger(value) && value >= 400 && value <= 599) return value;
  }
  if (typeof error === "object" && error !== null && "issues" in error) return 400;
  if (typeof error === "object" && error !== null && "code" in error && (error as { code: unknown }).code === "22P02") return 400;
  return 500;
}

function errorDetails(error: unknown): { name: string; message: string; code?: string; issues?: unknown; details?: unknown } {
  if (error instanceof OpenRouterPresetError) {
    const messages = {
      authentication: "Preset credentials were rejected.",
      discovery_unavailable: "Preset discovery is unavailable.",
      preset_missing: "The selected preset was not found.",
      preset_inactive: "The selected preset is inactive.",
      preset_config_unsupported: "The selected preset has unsupported configuration.",
      invalid_response: "Preset discovery returned an invalid response."
    } as const;
    return { name: "OpenRouterPresetError", message: messages[error.diagnosticCode], code: error.diagnosticCode,
      details: { code: error.diagnosticCode, ...(error.field ? { field: error.field } : {}) } };
  }
  if (typeof error === "object" && error !== null && "code" in error && (error as { code: unknown }).code === "22P02") {
    return { name: "InvalidUuidError", message: "The provided ID is not a valid UUID." };
  }
  if (error instanceof Error) {
    const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
    const issues = "issues" in error ? (error as Error & { issues?: unknown }).issues : undefined;
    const details = "details" in error ? (error as Error & { details?: unknown }).details : undefined;
    return {
      name: error.name || "Error",
      message: error.message,
      ...(code ? { code } : {}),
      ...(issues === undefined ? {} : { issues }),
      ...(details === undefined ? {} : { details })
    };
  }
  return { name: "Error", message: String(error) };
}

function safeErrorDetails(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => {
    const normalized = key.replaceAll(/[^a-z0-9]/gi, "").toLowerCase();
    if ((normalized.includes("path") && normalized !== "path") || normalized.includes("rawpayload")) return [];
    if (Array.isArray(child)) {
      return [[key, child.map((entry) => entry && typeof entry === "object" ? safeErrorDetails(entry) : entry)]];
    }
    if (child && typeof child === "object") return [[key, safeErrorDetails(child)]];
    return [[key, child]];
  }));
}

function exposeError(error: unknown, code: number): boolean {
  return code < 500
    || error instanceof OpenRouterPresetError
    || error instanceof ProviderModelInventoryError
    || isSanitizedSystemArchiveServerError(error)
    || (typeof error === "object" && error !== null && "expose" in error && (error as { expose?: unknown }).expose === true);
}

function isKnownSafeFiveXX(error: unknown, details: ReturnType<typeof errorDetails>, transport: unknown): boolean {
  if (error instanceof OpenRouterPresetError || error instanceof ProviderModelInventoryError) return true;
  if (transport || isSanitizedSystemArchiveServerError(error)) return true;
  if (!details.details || typeof details.details !== "object") return false;
  const code = (details.details as { code?: unknown }).code;
  return code === "incomplete_generated_world" || code === "provider_response_too_large" || (details.name === "WorldCampaignHttpError" && code === "cast_presets_disabled");
}

function safeLogErrorCode(value: unknown, fallback = "unclassified_error"): string {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  return /^[a-z][a-z0-9_]{0,63}$/.test(normalized) ? normalized : fallback;
}

function errorCodeFrom(error: unknown): string | null {
  return typeof error === "object" && error !== null && "code" in error && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : null;
}

function parseResponseProjection<TSchema extends z.ZodType>(schema: TSchema, value: unknown): z.output<TSchema> {
  try {
    return schema.parse(value);
  } catch (error) {
    if (error instanceof z.ZodError) Object.assign(error, { statusCode: 500 });
    throw error;
  }
}

function generationPublicError(value: unknown): { errorCode: null | typeof PUBLIC_GENERATION_FAILURE_CODE; errorMessage: null | typeof PUBLIC_GENERATION_FAILURE_MESSAGE } {
  const status = typeof value === "object" && value !== null && "status" in value
    ? (value as { status?: unknown }).status
    : undefined;
  if (["failed", "recoverable", "cancelled", "discarded"].includes(String(status))) {
    return { errorCode: PUBLIC_GENERATION_FAILURE_CODE, errorMessage: PUBLIC_GENERATION_FAILURE_MESSAGE };
  }
  return { errorCode: null, errorMessage: null };
}

function generationPublicDiagnostic(value: unknown) {
  const metadata = typeof value === "object" && value !== null && "recoveryMetadata" in value
    ? (value as { recoveryMetadata?: unknown }).recoveryMetadata
    : null;
  const candidate = typeof metadata === "object" && metadata !== null && "diagnostic" in metadata
    ? (metadata as { diagnostic?: unknown }).diagnostic
    : null;
  return projectSafeGenerationDiagnostic(candidate);
}

function generationPublicFailureDiagnostic(value: unknown) {
  const candidate = typeof value === "object" && value !== null && "failureDiagnostic" in value
    ? (value as { failureDiagnostic?: unknown }).failureDiagnostic
    : null;
  const parsed = generationFailureDiagnosticProjectionSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function generationSnapshot(value: unknown) {
  const { recoveryMetadata: _recoveryMetadata, ...job } = value as Record<string, unknown>;
  return parseResponseProjection(generationJobSnapshotSchema, {
    ...job,
    ...generationPublicError(value),
    diagnostic: generationPublicDiagnostic(value),
    failureDiagnostic: generationPublicFailureDiagnostic(value),
    ...projectGenerationReviewSnapshot(value)
  });
}

function generationStreamSnapshot(value: unknown) {
  return parseResponseProjection(generationStreamSnapshotSchema, {
    ...value as object,
    ...generationPublicError(value),
    diagnostic: generationPublicDiagnostic(value),
    failureDiagnostic: generationPublicFailureDiagnostic(value),
    ...projectGenerationReviewSnapshot(value)
  });
}

const GENERATION_STREAM_RECONCILIATION_MS = 15_000;
const TERMINAL_GENERATION_STATUSES = new Set(["completed", "failed", "recoverable", "discarded", "cancelled"]);

async function generationStreamWakeup(
  pendingHint: Promise<IteratorResult<GenerationChanged>>
): Promise<Readonly<{ kind: "hint"; result: IteratorResult<GenerationChanged> }> | Readonly<{ kind: "reconcile" }>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reconciliation = new Promise<Readonly<{ kind: "reconcile" }>>((resolveWakeup) => {
    timer = setTimeout(() => resolveWakeup({ kind: "reconcile" }), GENERATION_STREAM_RECONCILIATION_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      pendingHint.then((result) => ({ kind: "hint" as const, result })),
      reconciliation
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function generationLifecycleLogContext(
  pool: DatabasePool,
  ownerUserId: string,
  generationJobId: string
): Promise<GenerationLifecycleLogContext | null> {
  const result = await pool.query<GenerationLifecycleLogContext>(
    `SELECT id AS "generationJobId", campaign_id AS "campaignId", provider_profile_id AS "providerProfileId",
            expected_turn_number AS "expectedTurnNumber", operation_kind AS "operationKind", attempts AS "jobAttempt"
       FROM generation_jobs WHERE id = $1 AND owner_user_id = $2`,
    [generationJobId, ownerUserId]
  );
  return result.rows[0] || null;
}

export async function buildServer({
  requestAdmission,
  settingsBootstrap,
  settingsLocalPolicy, localSettingsRestart,
  settingsReadiness,
  config,
  pool,
  generation,
  illustration,
  memory,
  generationEvents,
  worldCampaign,
  providers,
  infiniteWorldsProviders,
  authoring,
  cast,
  portraitImageProvider,
  createApiAssets = createApiAssetComposition,
  createApiPortable = createApiPortableImportExportComposition,
  createApiSystemArchive = createApiSystemArchiveComposition,
}: BuildServerOptions): Promise<FastifyInstance> {
  const illustrationTurnScope = async (turnId: string) => {
    const ownerUserId = await initialOwnerId(pool);
    const result = await pool.query<{ campaign_id: string }>(
      "SELECT campaign_id FROM turns WHERE id = $1 AND owner_user_id = $2",
      [turnId, ownerUserId]
    );
    const campaignId = result.rows[0]?.campaign_id;
    if (!campaignId) throw Object.assign(new Error("Turn not found."), { statusCode: 404 });
    return { ownerUserId, campaignId, turnId };
  };
  const illustrationSegmentScope = async (segmentId: string) => {
    const ownerUserId = await initialOwnerId(pool);
    const result = await pool.query<{ campaign_id: string; turn_id: string }>(
      `SELECT campaign_id, turn_id FROM turn_illustration_segments
        WHERE id = $1 AND owner_user_id = $2`,
      [segmentId, ownerUserId]
    );
    const segment = result.rows[0];
    if (!segment?.turn_id) throw Object.assign(new Error("Illustration segment not found."), { statusCode: 404 });
    return { ownerUserId, campaignId: segment.campaign_id, turnId: segment.turn_id, segmentId };
  };
  const app = Fastify({
    logger: createLoggerOptions(config.logLevel),
    // Source-derived roster IDs can exceed Fastify's default before photo routes validate them.
    routerOptions: { maxParamLength: MAX_WORLD_CHARACTER_ID_LENGTH },
    bodyLimit: config.security.apiDefaultBodyLimitBytes,
    trustProxy: config.security.trustProxyHops > 0
      ? (_address, hop) => hop < config.security.trustProxyHops
      : false,
    requestIdHeader: "x-correlation-id",
    genReqId: () => crypto.randomUUID()
  });
  if (config.instanceSettingsAccessMode === "local-single-user" && localSettingsRestart) {
    app.decorate("waitForLocalHttpDrain", installLocalHttpDrain(app, localSettingsRestart.isDraining));
  }
  registerInstanceSettingsRoutes(app, { ...createInstanceSettingsHttpComposition(pool, settingsBootstrap ?? config, config, { loadDeploymentSettingsPolicy, projectRuntimeSettings, settingsDigest, localPolicy: settingsLocalPolicy }), resolveActor: async () => initialOwnerId(pool), accessMode: config.instanceSettingsAccessMode, localSettingsRestart });
  const previewConfig = { ...config, castEditingEnabled: config.castEditingEnabled === true && !!cast };
  const memoryAdapter = createMemoryApplicationAdapter(pool, memory, createCastContextPreview(pool, previewConfig));
  const storyPreview = createStoryContextPreview(pool, previewConfig, memory.generation);
  const turnCorrections = createTurnCorrectionApplication({
    corrections: createPostgresTurnCorrectionRepository(pool, { memory: memory.generation,
      castLexicalMentionsEnabled: config.castEditingEnabled === true, characterTracking: { castEditingEnabled: config.castEditingEnabled === true,
        castDiscoveryEnabled: config.castDiscoveryEnabled === true, castAutoMatchEnabled: config.castAutoMatchEnabled === true, castContextEnabled: config.castContextEnabled === true } })
  });
  const readerHistory = createReaderHistoryApplication({
    turns: createPostgresReaderHistoryRepository(pool, {
      turnReportedCosts: async (_client, ownerUserId, campaignId, turnIds) => new Map(await providers.application.getTurnCosts({
        ownerUserId, campaignId, turnIds
      }))
    })
  });
  const generationAdapter = createGenerationApplicationAdapter(generation);
  const worldCampaignAdapter = createWorldCampaignApplicationAdapter(worldCampaign);
  const resolveWorldCampaignOwnerScope = async () => worldCampaignAdapter.ownerScope(await initialOwnerId(pool));
  const resolveWorldScope = async (worldId: string) => worldCampaignAdapter.worldScope(
    (await resolveWorldCampaignOwnerScope()).ownerUserId,
    worldId
  );
  const resolveCampaignScope = async (campaignId: string) => worldCampaignAdapter.campaignScope(
    (await resolveWorldCampaignOwnerScope()).ownerUserId,
    campaignId
  );
  const portableWorldApplication = createOwnerBoundPortableWorldApplicationPort(
    worldCampaignAdapter,
    resolveWorldCampaignOwnerScope
  );
  const generationLifecycle = createGenerationRouteLifecycle({
    readContext: (ownerUserId, generationJobId) => generationLifecycleLogContext(pool, ownerUserId, generationJobId),
    logger
  });

  app.setErrorHandler((error, request, reply) => {
    const code = statusCode(error);
    const evidence = error instanceof ProviderHttpError ? projectProviderFailureEvidence(error.providerFailure) : null;
    const explanation = providerRejectionMessage(evidence?.rejection);
    const inventoryCheck = request.routeOptions.url === "/api/v1/providers/:providerId/models"
      || request.routeOptions.url === "/api/v1/providers/discover-models";
    // Only the editor's model checks receive the closed vocabulary. Never expose the error object.
    const inventoryFailure = inventoryCheck && explanation && evidence ? {
      name: "ProviderHttpError", code: "provider_request_rejected", message: explanation,
      details: { rejection: evidence.rejection, httpStatus: evidence.httpStatus }
    } : null;
    const details: ReturnType<typeof errorDetails> = inventoryFailure ?? errorDetails(error);
    const staticState = staticRequestStateByRequest.get(request);
    const identityRepresentation = staticState?.identityRepresentation;
    const guardedStaticRangeError = code === 416
      && details.name === "RangeNotSatisfiableError"
      && staticState?.rangeRequested
      && identityRepresentation
      && staticState.selectedValidator?.etag === identityRepresentation.validator.etag;
    if (guardedStaticRangeError && identityRepresentation) {
      reply
        .header("ETag", identityRepresentation.validator.etag)
        .header("Cache-Control", staticCacheControl(identityRepresentation.path))
        .header("Accept-Ranges", "bytes")
        .header("Content-Range", `bytes */${identityRepresentation.validator.byteLength}`)
        .header("Content-Type", "application/json; charset=utf-8");
      appendVaryHeader(reply, "Accept-Encoding");
    }
    const privateAuthoringRoute = request.routeOptions.url === "/api/v1/worlds/playable-characters/suggest-cast-preview" || request.routeOptions.url === "/api/v1/worlds/playable-characters/generate-preview";
    const exposed = inventoryFailure !== null || exposeError(error, code);
    const transport = providerTransportErrorDetails(error);
    const authoringFailure = typeof error === "object" && error !== null && "authoringFailure" in error
      ? authoringFailureSchema.safeParse((error as { authoringFailure?: unknown }).authoringFailure)
      : null;
    const safeAuthoringFailure = authoringFailure?.success ? projectAuthoringFailure(authoringFailure.data) : null;
    let physicalAccounting: ReturnType<typeof physicalTextAccountingSchema.safeParse> | null = null;
    if (request.routeOptions.url === "/api/v1/worlds/generate-preview" && typeof error === "object" && error !== null) {
      try {
        physicalAccounting = physicalTextAccountingSchema.safeParse(
          (error as { requestPhysicalAccounting?: unknown }).requestPhysicalAccounting
        );
      } catch {
        // A malformed error carrier must not replace its original failure.
      }
    }
    const safeFiveXX = inventoryFailure !== null || safeAuthoringFailure !== null || isKnownSafeFiveXX(error, details, transport);
    const exposedError = (details.name === "ArchiveError" || details.name === "OriginNotAllowedError") && details.code
      ? details.code
      : details.name;
    const providerErrorCode = transport?.timedOut ? "provider_request_timeout" : "provider_transport_error";
    if (safeAuthoringFailure) {
      request.log.error({ correlationId: request.id, code, authoringCode: safeAuthoringFailure.code,
        authoringStage: safeAuthoringFailure.stage, authoringIssues: safeAuthoringFailure.issues,
        retryable: safeAuthoringFailure.retryable }, "request_failed");
    } else if (transport) {
      request.log.error({
        correlationId: request.id,
        code,
        errorName: details.name,
        errorCode: providerErrorCode,
        providerCategory: transport.causeCategory,
        durationMs: transport.durationMs
      }, "request_failed");
    } else if (error instanceof ProviderHttpError) {
      request.log.error({ correlationId: request.id, code, providerFailureHttpStatus: evidence?.httpStatus,
        providerFailureExplanation: explanation }, "request_failed");
    } else if (privateAuthoringRoute) {
      request.log.error({ correlationId: request.id, code }, "request_failed");
    } else {
      request.log.error({ err: error, code }, "request_failed");
    }
    const payload = apiErrorEnvelopeSchema.parse({
      error: safeAuthoringFailure ? "Authoring request failed" : exposed && (code < 500 || safeFiveXX) ? (exposedError || "Provider request failed") : "Internal server error",
      message: transport
        ? `${transport.timedOut ? "The provider request timed out." : "The provider connection failed."} Correlation ID: ${request.id}.`
        : safeAuthoringFailure ? `Generated ${safeAuthoringFailure.stage} content could not be accepted. Correlation ID: ${request.id}.`
        : exposed && (code < 500 || safeFiveXX) ? `${details.message} Correlation ID: ${request.id}.` : "The request failed. Use the correlation ID to locate server diagnostics.",
      correlationId: request.id,
      ...(safeAuthoringFailure ? { code: safeAuthoringFailure.code } : !exposed || details.code === undefined ? {} : { code: details.code }),
      ...(physicalAccounting?.success ? { physicalAccounting: physicalAccounting.data } : {}),
      details: transport
        ? { code: providerErrorCode, category: transport.causeCategory, retryable: true }
        : safeAuthoringFailure ? { ...safeAuthoringFailure, correlationId: request.id }
        : exposed && (code < 500 || safeFiveXX) ? safeErrorDetails(details.details) : {},
      ...(!privateAuthoringRoute && !safeAuthoringFailure && code < 500 && details.issues !== undefined ? { issues: details.issues } : {})
    });
    void reply.code(code).send(guardedStaticRangeError && request.method === "HEAD" ? "" : payload);
  });

  installRequestSecurity(app, config);
  const admissionReadiness=installRequestAdmission(app, pool, config, requestAdmission);
  registerSystemImportGate(app, {
    pool,
    enabled: config.systemArchiveEnabled ?? false,
  });

  app.options("*", async (_request, reply) => {
    return reply.code(204).send();
  });

  await mkdir(config.assetStorageRoot, { recursive: true });
  await mkdir(config.archiveStorageRoot, { recursive: true });
  const assetStore: FilesystemAssetStore = { root: config.assetStorageRoot };
  const apiAssets = await createApiAssets(pool, {
    archiveRoot: config.archiveStorageRoot,
    assetRoot: config.assetStorageRoot
  });
  const apiSystemArchive = config.systemArchiveEnabled === true
    ? createApiSystemArchive({ pool, config, storage: apiAssets.storage })
    : undefined;
  const apiPortable = await createApiPortable({
    pool,
    config,
    memory: memory.generation,
    providers: infiniteWorldsProviders,
    leaseOwner: `api-portable-${crypto.randomUUID()}`,
    assetReader: createApiCampaignArchiveAssetReader(apiAssets),
  });
  app.addHook("onClose", async () => {
    await Promise.all([apiAssets.close(), apiPortable.close()]);
  });
  await app.register(fastifyMultipart, {
    limits: {
      fileSize: config.security.apiImportBodyLimitBytes,
      fieldSize: config.security.apiImportBodyLimitBytes
    }
  });
  if (apiSystemArchive) {
    await app.register(registerSystemArchiveRoutes, {
      enabled: true,
      application: apiSystemArchive.application,
      downloads: apiSystemArchive.downloads,
      ...(apiSystemArchive.uploadAdmission ? { uploadAdmission: apiSystemArchive.uploadAdmission } : {}),
      resolveOwner: async () => ({ ownerUserId: await initialOwnerId(pool) }),
      limits: {
        chunkBytes: config.systemArchiveChunkBytes!,
        maximumUploadBytes: config.systemArchiveLimits.maxCompressedBytes,
        maximumDownloadBytes: config.systemArchiveLimits.maxCompressedBytes,
        downloadDeadlineMs: Math.max(60_000, config.workerLeaseSeconds * 4_000),
      },
    });
  }
  await app.register(registerActivityRoutes, {
    activityReader: createActivityComposition(pool).reader,
    resolveOwner: async () => ({ ownerUserId: await initialOwnerId(pool) })
  });
  await app.register(registerArchiveRoutes, {
    pool,
    config,
    assetStore,
    memory: memory.generation,
    portable: apiPortable.portable,
    resolveOwner: async () => ({ ownerUserId: await initialOwnerId(pool) }),
  });
  await app.register(registerReaderHistoryRoutes, {
    application: readerHistory,
    resolveOwner: async () => ({ ownerUserId: await initialOwnerId(pool) })
  });
  if (cast) await app.register(registerCampaignCastRoutes, {
    application: cast, enabled: config.castEditingEnabled === true, lifecycleEnabled: config.castLifecycleEnabled === true, presetsEnabled: config.castPresetsEnabled === true,
    resolveOwner: async () => ({ ownerUserId: await initialOwnerId(pool) })
  });
  // Opened by the first upload, because most servers start without one.
  let photoPublication: Promise<CharacterPhotoPublication> | undefined;
  app.addHook("onClose", async () => { await (await photoPublication?.catch(() => undefined))?.close(); });
  const openPhotoPublication = () => photoPublication ??= createPrivateCharacterPhotoPublicationComposition(pool, { archiveRoot: config.archiveStorageRoot, assetRoot: config.assetStorageRoot })
    .catch((error: unknown) => { photoPublication = undefined; throw error; });
  const photoOptions = { editingEnabled: config.castEditingEnabled === true, publication: openPhotoPublication, ...(portraitImageProvider ? { imageProvider: portraitImageProvider } : {}) };
  if (cast) await app.register(registerCharacterPhotoRoutes, {
    application: createCharacterPhotoApplication(pool, photoOptions), worldApplication: createWorldCharacterPhotoApplication(pool, photoOptions),
    resolveOwner: async () => ({ ownerUserId: await initialOwnerId(pool) })
  });
  if (authoring) {
    await app.register(registerAuthoringRoutes, {
      application: authoring,
      enabled: config.aiAuthoringJobsEnabled === true,
      sourceEnabled: config.aiStorySourceAuthoringEnabled !== false,
      resolveOwner: async () => ({ ownerUserId: await initialOwnerId(pool) }),
      acquireAdmission: (scope) => acquireAdmission(pool, scope.ownerUserId, crypto.randomUUID(), {
        key: "generation",
        windowSeconds: config.security.apiRateLimitWindowSeconds,
        maxRequests: config.security.apiRateLimitGenerationRequests,
        maxConcurrent: null,
        leaseSeconds: config.workerLeaseSeconds
      }),
      releaseAdmission: (leaseId) => releaseAdmission(pool, leaseId)
    });
  }
  await app.register(fastifyStatic, {
    root: resolve(process.cwd(), "node_modules/photoswipe/dist"),
    prefix: "/vendor/photoswipe/",
    decorateReply: false,
    cacheControl: true,
    maxAge: "30d"
  });

  registerOldAddresses(app);
  app.get("/app", async (_request, reply) => reply.redirect("/app/", 308));

  await app.register(async (staticGroup) => {
    staticGroup.addHook("onRequest", async (request) => {
      await prepareStaticRequest(request, config);
    });
    staticGroup.addHook("onSend", async (request, reply, payload) => {
      const state = staticRequestStateByRequest.get(request);
      const conditionalStatus = state ? staticConditionalStatus(request, state) : undefined;
      if (conditionalStatus === undefined) return payload;
      if (payload && typeof payload === "object" && "destroy" in payload && typeof payload.destroy === "function") {
        payload.destroy();
      }
      reply.code(conditionalStatus);
      reply.removeHeader("content-length");
      reply.removeHeader("content-range");
      reply.removeHeader("transfer-encoding");
      return null;
    });

    await staticGroup.register(fastifyStatic, {
      root: config.legacyWebRoot,
      prefix: "/nexus/",
      index: false,
      decorateReply: true,
      preCompressed: true,
      etag: false,
      allowedPath: (pathname) => !/\.(?:br|gz|deflate)$/iu.test(pathname),
      setHeaders: setStaticCacheHeader
    });

    // The old interface, as a way back until it is removed. Its files stay under /nexus/.
    staticGroup.get("/old/", async (_request, reply) => reply.sendFile("index.html", config.legacyWebRoot));
    staticGroup.get("/old/story", async (_request, reply) => reply.sendFile("story.html", config.legacyWebRoot));
    staticGroup.get("/old/story/:campaignId", async (_request, reply) => reply.sendFile("story.html", config.legacyWebRoot));

    await staticGroup.register(async (appScope) => {
      appScope.setNotFoundHandler(async (request, reply) => {
        if ((request.method === "GET" || request.method === "HEAD") && isSafeAppNavigation(request.url)) {
          return reply.sendFile("index.html", config.nextWebRoot);
        }
        const { method, url } = request.raw;
        return reply.code(404).send({
          message: `Route ${method}:${url} not found`,
          error: "Not Found",
          statusCode: 404
        });
      });
      await appScope.register(fastifyStatic, {
        root: config.nextWebRoot,
        prefix: "/",
        index: ["index.html"],
        decorateReply: false,
        preCompressed: true,
        etag: false,
        allowedPath: (pathname) => !/\.(?:br|gz|deflate)$/iu.test(pathname),
        setHeaders: setStaticCacheHeader
      });
    }, { prefix: "/app" });
  });
  app.get("/health/live", async () => ({ status: "ok", role: config.role }));
  app.get("/health/ready", async (_request, reply) => {
    try {
      if (!admissionReadiness.isReady()) return reply.code(503).send({ status: "not_ready", reason: "request admission unavailable" });
      if (settingsReadiness && !await settingsReadiness()) return reply.code(503).send({ status: "not_ready", reason: "settings runtime incompatible" });
      const result = await pool.query<{ database_version: string; vector_version: string | null }>(
        `SELECT current_setting('server_version') AS database_version,
                (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS vector_version`
      );
      const row = result.rows[0];
      if (!row?.vector_version) return reply.code(503).send({ status: "not_ready", reason: "pgvector extension is unavailable" });
      return { status: "ready", databaseVersion: row.database_version, pgvectorVersion: row.vector_version };
    } catch (error) {
      requestLogError(reply, error);
      return reply.code(503).send({ status: "not_ready", reason: "database unavailable" });
    }
  });

  app.get("/api/v1/meta", async () => parseResponseProjection(metaResponseSchema, {
    application: applicationMetadata(),
    capabilities: {
      systemArchive: config.systemArchiveEnabled === true,
      castEditing: config.castEditingEnabled === true && cast !== undefined,
      castContext: config.castEditingEnabled === true && config.castContextEnabled === true && !!config.storyMemoryCapability,
      castPresets: config.castEditingEnabled === true && config.castPresetsEnabled === true && cast !== undefined,
      nativeTextExecutionPlans: config.nativeTextExecutionPlanAdmission === true
    },
  }));

  app.get("/api/v1/dashboard/stats", async () => {
    const ownerScope = await resolveWorldCampaignOwnerScope();
    return worldCampaignAdapter.run(() => worldCampaignAdapter.application.getDashboard(ownerScope));
  });

  app.get("/api/v1/session", async () => {
    const ownerScope = await resolveWorldCampaignOwnerScope();
    const user = await worldCampaignAdapter.run(() => worldCampaignAdapter.application.getSessionProfile(ownerScope));
    return parseResponseProjection(sessionResponseSchema, { user, authentication: "deferred" });
  });

  const sessionProfile = async () => {
    const ownerScope = await resolveWorldCampaignOwnerScope();
    return worldCampaignAdapter.run(() => worldCampaignAdapter.application.getSessionProfile(ownerScope));
  };
  const updateSessionProfile = async (value: unknown) => {
    const ownerScope = await resolveWorldCampaignOwnerScope();
    const request = userProfileUpdateSchema.parse(value);
    return worldCampaignAdapter.run(() => worldCampaignAdapter.application.updateSessionProfile(ownerScope, request));
  };
  app.get("/api/v1/users/me", async () => ({ user: await sessionProfile() }));
  app.get("/api/v1/user/profile", async () => ({ user: await sessionProfile() }));

  app.patch("/api/v1/users/me/profile", async (request) => parseResponseProjection(userProfileResponseSchema, {
    user: await updateSessionProfile(request.body)
  }));
  app.put("/api/v1/users/me/profile", async (request) => ({
    user: await updateSessionProfile(request.body)
  }));
  app.patch("/api/v1/user/profile", async (request) => ({
    user: await updateSessionProfile(request.body)
  }));
  app.put("/api/v1/user/profile", async (request) => ({
    user: await updateSessionProfile(request.body)
  }));

  app.get("/api/v1/prompt-library", async (request) => {
    const query = z.object({ campaignId: z.uuid().optional() }).parse(request.query);
    return providers.listPromptLibrary(await initialOwnerId(pool), query.campaignId);
  });
  app.put("/api/v1/prompt-library/overrides", async (request) => ({
    library: await providers.savePromptOverride(
      await initialOwnerId(pool),
      (() => {
        const body = promptTemplateOverrideSchema.parse(request.body);
        return {
          key: body.key,
          content: body.content,
          scope: body.scope,
          ...(body.compatibilityAcknowledgement === undefined ? {} : { compatibilityAcknowledgement: body.compatibilityAcknowledgement }),
          ...(body.campaignId === undefined ? {} : { campaignId: body.campaignId })
        };
      })()
    )
  }));
  app.delete("/api/v1/prompt-library/overrides", async (request) => {
    const body = z.object({
      key: z.union([promptTemplateKeySchema, continuityPromptTemplateKeySchema]),
      scope: z.enum(["application", "campaign"]),
      campaignId: z.uuid().optional(),
      allCampaigns: z.boolean().optional()
    }).refine(value => !value.allCampaigns || (value.scope === "application" && !value.campaignId), {
      message: "Resetting all campaigns requires application scope without a campaign ID."
    }).parse(request.body);
    return {
      library: await providers.resetPromptOverride(
        await initialOwnerId(pool),
        {
          key: body.key,
          scope: body.scope,
          ...(body.allCampaigns === undefined ? {} : { allCampaigns: body.allCampaigns }),
          ...(body.campaignId === undefined ? {} : { campaignId: body.campaignId })
        }
      )
    };
  });
  app.post("/api/v1/prompt-library/preview", async (request) => {
    const body = z.object({
      key: z.union([promptTemplateKeySchema, continuityPromptTemplateKeySchema]),
      content: z.string().trim().min(1).max(64_000),
      campaignId: z.uuid().optional()
    }).parse(request.body);
    return providers.previewPrompt(await initialOwnerId(pool), {
      key: body.key,
      content: body.content,
      ...(body.campaignId === undefined ? {} : { campaignId: body.campaignId })
    });
  });

  app.get("/api/v1/providers", async () => parseResponseProjection(providerListResponseSchema, {
    providers: await providers.list(await initialOwnerId(pool))
  }));

  app.post("/api/v1/providers", async (request, reply) => {
    const input = providerProfileInputSchema.parse(request.body);
    const provider = await providers.create(await initialOwnerId(pool), input);
    return reply.code(201).send(provider);
  });

  function providerRequestSignal(request: any, reply: any): Readonly<{ signal: AbortSignal; dispose(): void }> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const close = () => { if (!reply.raw.writableEnded) controller.abort(); };
    request.raw.once("aborted", abort);
    reply.raw.once("close", close);
    return { signal: controller.signal, dispose: () => { request.raw.off("aborted", abort); reply.raw.off("close", close); } };
  }

  app.get<{
    Params: { providerId: string };
    Querystring: { providerRole?: string; refresh?: string; compatibleServer?: string };
  }>("/api/v1/providers/:providerId/models", async (request) => {
    const query = z.object({
      providerRole: z.literal("embedding").optional(),
      refresh: z.enum(["true", "false"]).optional(),
      compatibleServer: compatibleServerChoiceSchema.optional()
    }).parse(request.query);
    return { models: await providers.models(
      await initialOwnerId(pool),
      uuidSchema.parse(request.params.providerId),
      query.providerRole,
      query.refresh === "true",
      query.compatibleServer
    )
    };
  });

  app.get<{
    Params: { providerId: string };
    Querystring: { offset?: string; limit?: string; refresh?: string };
  }>("/api/v1/providers/:providerId/presets", async (request, reply) => {
    const query = z.object({
      offset: z.coerce.number().int().min(0).default(0),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      refresh: z.enum(["true", "false"]).optional()
    }).parse(request.query);
    const cancellation = providerRequestSignal(request, reply);
    try { return await providers.presets(await initialOwnerId(pool), uuidSchema.parse(request.params.providerId), query.offset, query.limit, query.refresh === "true", cancellation.signal); } finally { cancellation.dispose(); }
  });

  app.get<{ Params: { providerId: string; slug: string } }>("/api/v1/providers/:providerId/presets/:slug", async (request, reply) => {
    const cancellation = providerRequestSignal(request, reply);
    try { return await providers.preset(await initialOwnerId(pool), uuidSchema.parse(request.params.providerId), z.string().min(1).max(200).parse(request.params.slug), cancellation.signal); } finally { cancellation.dispose(); }
  });

  app.put<{ Params: { providerId: string } }>("/api/v1/providers/:providerId/default", async (request) => (
    providers.setDefault(await initialOwnerId(pool), uuidSchema.parse(request.params.providerId))
  ));

  app.patch<{ Params: { providerId: string } }>("/api/v1/providers/:providerId", async (request) => (
    providers.update(
      await initialOwnerId(pool),
      uuidSchema.parse(request.params.providerId),
      providerProfileUpdateSchema.parse(request.body)
    )
  ));

  app.post("/api/v1/provider-text/generate", async (request) => (
    providers.generateText(await initialOwnerId(pool), providerTextRequestSchema.parse(request.body))
  ));

  app.post("/api/v1/providers/discover-models", async (request) => ({
    models: await providers.discoverModels(await initialOwnerId(pool), providerProfileInputSchema.parse(request.body))
  }));

  app.post<{ Querystring: { offset?: string; limit?: string } }>("/api/v1/providers/discover-presets", async (request, reply) => {
    const query = z.object({ offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(100).default(50) }).parse(request.query);
    const cancellation = providerRequestSignal(request, reply); try { return await providers.discoverPresets(await initialOwnerId(pool), providerProfileInputSchema.parse(request.body), query.offset, query.limit, cancellation.signal); } finally { cancellation.dispose(); }
  });

  app.post<{ Querystring: { slug?: string } }>("/api/v1/providers/resolve-preset", async (request, reply) => {
    const slug = z.string().min(1).max(200).parse(request.query.slug);
    const cancellation = providerRequestSignal(request, reply); try { return await providers.resolvePreset(await initialOwnerId(pool), providerProfileInputSchema.parse(request.body), slug, cancellation.signal); } finally { cancellation.dispose(); }
  });

  app.delete<{ Params: { providerId: string } }>("/api/v1/providers/:providerId", async (request) => (
    providers.delete(await initialOwnerId(pool), uuidSchema.parse(request.params.providerId))
  ));

  app.post(LEGACY_STORY_PREVIEW_PATH, { bodyLimit: config.security.apiImportBodyLimitBytes }, async (request) => {
    const preview = await previewPortableLegacyStory({
      portable: apiPortable.portable,
      pool,
      owner: { ownerUserId: (await resolveWorldCampaignOwnerScope()).ownerUserId },
      request: storyImportPreviewRequestSchema.parse(request.body),
      leaseOwner: `api-legacy-story-preview-${crypto.randomUUID()}`,
    });
    return preview.projection;
  });

  app.post("/api/v1/imports/world/preview", { bodyLimit: config.security.apiImportBodyLimitBytes }, async (request) => (
    previewPortableWorldJson({
      portable: apiPortable.portable,
      owner: { ownerUserId: (await resolveWorldCampaignOwnerScope()).ownerUserId },
      request: worldImportRequestSchema.parse(request.body),
      leaseOwner: `api-world-preview-${crypto.randomUUID()}`,
    }).then((preview) => ({ ...preview.projection, kind: "world" as const }))
  ));

  app.post("/api/v1/imports/world", { bodyLimit: config.security.apiImportBodyLimitBytes }, async (request, reply) => {
    const result = await importPortableWorldJson({
      portable: apiPortable.portable,
      owner: { ownerUserId: (await resolveWorldCampaignOwnerScope()).ownerUserId },
      request: worldImportRequestSchema.parse(request.body),
      leaseOwner: `api-world-import-${crypto.randomUUID()}`,
    });
    return reply.code(result.duplicate ? 200 : 201).send(result.result);
  });

  app.post("/api/v1/imports/infinite-worlds/preview", { bodyLimit: config.security.apiImportBodyLimitBytes }, async (request) => (
    previewPortableInfiniteWorlds({
      portable: apiPortable.portable,
      pool,
      owner: { ownerUserId: (await resolveWorldCampaignOwnerScope()).ownerUserId },
      request: infiniteWorldsImportRequestSchema.parse(request.body),
      leaseOwner: `api-infinite-worlds-preview-${crypto.randomUUID()}`,
    })
  ));

  app.post("/api/v1/imports/infinite-worlds", { bodyLimit: config.security.apiImportBodyLimitBytes }, async (request, reply) => {
    const result = await importPortableInfiniteWorlds({
      portable: apiPortable.portable,
      progress: apiPortable.progress,
      pool,
      owner: { ownerUserId: (await resolveWorldCampaignOwnerScope()).ownerUserId },
      request: infiniteWorldsImportRequestSchema.parse(request.body),
      leaseOwner: `api-infinite-worlds-import-${crypto.randomUUID()}`,
      diagnoseWorldGenerationFailure: infiniteWorldsProviders.diagnoseWorldGenerationFailure,
    });
    return reply.code(result.duplicate ? 200 : 201).send(result);
  });

  app.get<{ Querystring: { key?: string } }>("/api/v1/imports/progress", async (request, reply) => {
    const owner = { ownerUserId: (await resolveWorldCampaignOwnerScope()).ownerUserId };
    const lookup = bindImportProgressLookup(owner, String(request.query.key || ""));
    const result = mapImportProgressHttpResult(await apiPortable.progress.read(lookup));
    return reply.code(result.statusCode).send(result.body);
  });

  app.get("/api/v1/worlds", async () => {
    const ownerScope = await resolveWorldCampaignOwnerScope();
    return parseResponseProjection(
      worldListResponseSchema,
      await worldCampaignAdapter.run(() => worldCampaignAdapter.application.listWorlds(ownerScope))
    );
  });

  app.post("/api/v1/worlds", async (request, reply) => {
    const ownerScope = await resolveWorldCampaignOwnerScope();
    const result = await worldCampaignAdapter.run(() => worldCampaignAdapter.application.createWorld(
      ownerScope,
      worldCreateSchema.parse(request.body)
    ));
    return reply.code(201).send(parseResponseProjection(worldCreateResponseSchema, result));
  });

  app.post("/api/v1/worlds/generate-preview", async (request) => {
    const ownerScope = await resolveWorldCampaignOwnerScope();
    return worldCampaignAdapter.run(() => worldCampaignAdapter.application.generateWorldPreview(
      ownerScope,
      worldGenerationPreviewRequestSchema.parse(request.body)
    ));
  });

  app.get<{ Querystring: { key?: string } }>("/api/v1/worlds/generate-progress", async (request) => {
    const key = String(request.query.key || "").trim();
    if (!key) return { status: "unknown", phase: "unknown", progressPercent: 0, message: "" };
    const ownerScope = await resolveWorldCampaignOwnerScope();
    if (Date.now() - lastWorldGenerationProgressCleanupAt >= 60_000) {
      lastWorldGenerationProgressCleanupAt = Date.now();
      await worldCampaignAdapter.run(() => worldCampaignAdapter.application.deleteExpiredWorldGenerationProgress(
        ownerScope,
        new Date().toISOString()
      ));
    }
    const progress = await worldCampaignAdapter.run(() => worldCampaignAdapter.application.getWorldGenerationProgress({
      ...ownerScope,
      progressKey: key
    }));
    return progress || { status: "unknown", phase: "unknown", progressPercent: 0, message: "" };
  });

  // Only the answer to the request carries a preview, so the model stops when the page no longer waits for it.
  app.post("/api/v1/worlds/playable-characters/suggest-cast-preview", async (request, reply) => {
    const cancellation = providerRequestSignal(request, reply);
    try {
      const ownerScope = await resolveWorldCampaignOwnerScope();
      return parseResponseProjection(castSuggestionPreviewResponseSchema, await worldCampaignAdapter.run(() => worldCampaignAdapter.application.suggestCastPreview(ownerScope, castSuggestionPreviewRequestSchema.parse(request.body), cancellation.signal)));
    } finally { cancellation.dispose(); }
  });

  app.post("/api/v1/worlds/playable-characters/generate-preview", async (request, reply) => {
    const cancellation = providerRequestSignal(request, reply);
    try {
      const ownerScope = await resolveWorldCampaignOwnerScope();
      return parseResponseProjection(
        playableCharacterGenerationPreviewResponseSchema,
        await worldCampaignAdapter.run(() => worldCampaignAdapter.application.generatePlayableCharacterPreview(
          ownerScope,
          playableCharacterGenerationPreviewRequestSchema.parse(request.body),
          cancellation.signal
        ))
      );
    } finally { cancellation.dispose(); }
  });

  app.get<{ Params: { worldId: string } }>("/api/v1/worlds/:worldId", async (request) => (
    worldCampaignAdapter.run(async () => worldCampaignAdapter.application.getWorld(
      await resolveWorldScope(uuidSchema.parse(request.params.worldId))
    ))
  ));

  app.put<{ Params: { worldId: string } }>("/api/v1/worlds/:worldId/draft", async (request) => (
    worldCampaignAdapter.run(async () => worldCampaignAdapter.application.updateWorldDraft(
      await resolveWorldScope(uuidSchema.parse(request.params.worldId)),
      worldDraftUpdateSchema.parse(request.body)
    ))
  ));

  app.post<{ Params: { worldId: string } }>("/api/v1/worlds/:worldId/draft/playable-characters/generate", async (request) => (
    worldCampaignAdapter.run(async () => worldCampaignAdapter.application.generatePlayableCharacter(
      await resolveWorldScope(uuidSchema.parse(request.params.worldId)),
      playableCharacterGenerationRequestSchema.parse(request.body)
    ))
  ));

  app.post<{ Params: { worldId: string } }>("/api/v1/worlds/:worldId/draft/playable-characters/organize", async (request) => (
    worldCampaignAdapter.run(async () => worldCampaignAdapter.application.organizeWorldCharacterProfile(
      await resolveWorldScope(uuidSchema.parse(request.params.worldId)),
      characterProfileOrganizationRequestSchema.parse(request.body)
    ))
  ));

  app.post<{ Params: { worldId: string } }>("/api/v1/worlds/:worldId/publish", async (request, reply) => {
    const result = await worldCampaignAdapter.run(async () => worldCampaignAdapter.application.publishWorld(
      await resolveWorldScope(uuidSchema.parse(request.params.worldId)),
      worldPublishSchema.parse(request.body)
    ));
    return reply.code(201).send(result);
  });

  app.patch<{ Params: { worldId: string } }>("/api/v1/worlds/:worldId", async (request) => (
    worldCampaignAdapter.run(async () => worldCampaignAdapter.application.updateWorldStatus(
      await resolveWorldScope(uuidSchema.parse(request.params.worldId)),
      worldStatusUpdateSchema.parse(request.body)
    ))
  ));

  app.delete<{ Params: { worldId: string } }>("/api/v1/worlds/:worldId", async (request) => (
    worldCampaignAdapter.run(async () => worldCampaignAdapter.application.deleteWorld(
      await resolveWorldScope(uuidSchema.parse(request.params.worldId)),
      resourceDeleteSchema.parse(request.body)
    ))
  ));

  app.delete<{ Params: { worldId: string; worldVersionId: string } }>("/api/v1/worlds/:worldId/versions/:worldVersionId", async (request) => (
    worldCampaignAdapter.run(async () => {
      const ownerScope = await resolveWorldCampaignOwnerScope();
      return worldCampaignAdapter.application.deleteWorldVersion(
        worldCampaignAdapter.worldVersionScope(
          ownerScope.ownerUserId,
          uuidSchema.parse(request.params.worldId),
          uuidSchema.parse(request.params.worldVersionId)
        ),
        worldVersionDeleteSchema.parse(request.body)
      );
    })
  ));

  app.post<{ Params: { worldId: string } }>("/api/v1/worlds/:worldId/fork", async (request, reply) => {
    const result = await worldCampaignAdapter.run(async () => worldCampaignAdapter.application.forkWorld(
      await resolveWorldScope(uuidSchema.parse(request.params.worldId)),
      worldForkSchema.parse(request.body)
    ));
    return reply.code(201).send(result);
  });

  app.get<{ Params: { worldId: string }; Querystring: { worldVersionId?: string } }>("/api/v1/worlds/:worldId/export", async (request, reply) => {
    const versionId = request.query.worldVersionId ? uuidSchema.parse(request.query.worldVersionId) : undefined;
    return reply
      .header("content-disposition", 'attachment; filename="infinite-quest-world.json"')
      .send(await portableWorldApplication.exportWorld({
        worldId: uuidSchema.parse(request.params.worldId),
        ...(versionId === undefined ? {} : { worldVersionId: versionId })
      }));
  });

  // Owners retain access to manage and revoke existing links while sharing is disabled.
  const worldShares = createWorldShareLinkService(pool);
  app.get<{ Params: { worldId: string } }>("/api/v1/worlds/:worldId/share-links", async (request, reply) => {
    return { shares: await worldShares.list(await initialOwnerId(pool), uuidSchema.parse(request.params.worldId)) };
  });
  app.post<{ Params: { worldId: string } }>("/api/v1/worlds/:worldId/share-links", async (request, reply) => {
    if (config.worldSharingEnabled !== true) return reply.code(404).send({ error: "World sharing is disabled." });
    const body = worldShareCreateSchema.parse(request.body);
    const created = await worldShares.create({
      ownerUserId: await initialOwnerId(pool),
      worldId: uuidSchema.parse(request.params.worldId),
      worldVersionId: body.worldVersionId,
      expiresAt: new Date(Date.now() + body.expiresInSeconds * 1000)
    });
    return created
      ? reply.code(201).send(created)
      : reply.code(404).send({ error: "The selected published world version was not found." });
  });
  app.delete<{ Params: { worldId: string; shareId: string } }>("/api/v1/worlds/:worldId/share-links/:shareId", async (request, reply) => {
    const revoked = await worldShares.revoke(
      await initialOwnerId(pool),
      uuidSchema.parse(request.params.worldId),
      uuidSchema.parse(request.params.shareId)
    );
    return revoked ? reply.code(204).send() : reply.code(404).send({ error: "World share link not found." });
  });
  app.get<{ Params: { token: string } }>("/api/v1/world-shares/:token", async (request, reply) => {
    if (config.worldSharingEnabled !== true) return reply.code(404).send({ error: "World share link not found." });
    const redeemed = await worldShares.redeem(worldShareTokenSchema.parse(request.params.token));
    return redeemed ? redeemed : reply.code(404).send({ error: "World share link not found." });
  });

  app.get("/api/v1/campaigns", async () => {
    const ownerScope = await resolveWorldCampaignOwnerScope();
    return parseResponseProjection(
      campaignListResponseSchema,
      await worldCampaignAdapter.run(() => worldCampaignAdapter.application.listCampaigns(ownerScope))
    );
  });

  app.get<{ Params: { campaignId: string }; Querystring: { format?: string } }>("/api/v1/campaigns/:campaignId/readable-export", async (request, reply) => {
    const format = z.enum(["html", "markdown"]).default("html").parse(request.query.format);
    const projection = await readReadableCampaignExport(
      pool,
      await initialOwnerId(pool),
      uuidSchema.parse(request.params.campaignId)
    );
    if (!projection) return reply.code(404).send({ error: "Campaign not found." });
    const rendered = renderReadableCampaignExport(projection, format);
    return reply
      .type(rendered.contentType)
      .header("content-disposition", `attachment; filename="${rendered.filename}"`)
      .send(rendered.body);
  });

  app.get<{ Params: { worldVersionId: string } }>("/api/v1/world-versions/:worldVersionId/playable-characters", async (request) => (
    worldCampaignAdapter.run(async () => {
      const ownerScope = await resolveWorldCampaignOwnerScope();
      return parseResponseProjection(
        playableCharacterListResponseSchema,
        await worldCampaignAdapter.application.getWorldVersionPlayableCharacterSummary({
          ...ownerScope,
          worldVersionId: uuidSchema.parse(request.params.worldVersionId)
        })
      );
    })
  ));

  app.post("/api/v1/campaigns", async (request, reply) => {
    const ownerScope = await resolveWorldCampaignOwnerScope();
    const result = await worldCampaignAdapter.run(() => worldCampaignAdapter.application.createCampaign(
      ownerScope,
      campaignCreateSchema.parse(request.body)
    ));
    return reply.code(201).send(parseResponseProjection(campaignCreateResponseSchema, result));
  });

  app.patch<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId", async (request) => (
    worldCampaignAdapter.run(async () => worldCampaignAdapter.application.updateCampaign(
      await resolveCampaignScope(uuidSchema.parse(request.params.campaignId)),
      campaignUpdateSchema.parse(request.body)
    ))
  ));

  app.post<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/character-profile/organize", async (request) => (
    worldCampaignAdapter.run(async () => worldCampaignAdapter.application.organizeCampaignCharacterProfile(
      await resolveCampaignScope(uuidSchema.parse(request.params.campaignId)),
      characterProfileOrganizationRequestSchema.parse(request.body)
    ))
  ));

  app.delete<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId", async (request) => (
    worldCampaignAdapter.run(async () => worldCampaignAdapter.application.deleteCampaign(
      await resolveCampaignScope(uuidSchema.parse(request.params.campaignId)),
      resourceDeleteSchema.parse(request.body)
    ))
  ));

  app.post<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/migrate-world", async (request) => (
    worldCampaignAdapter.run(async () => worldCampaignAdapter.application.migrateCampaignWorldVersion(
      await resolveCampaignScope(uuidSchema.parse(request.params.campaignId)),
      campaignWorldMigrationSchema.parse(request.body)
    ))
  ));

  app.post<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/transfer-world/preview", async (request) => (
    worldCampaignAdapter.run(async () => worldCampaignAdapter.application.previewCampaignWorldTransfer(
      await resolveCampaignScope(uuidSchema.parse(request.params.campaignId)),
      campaignTransferPreviewRequestSchema.parse(request.body)
    ))
  ));

  app.post<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/transfer-world", async (request, reply) => {
    const result = await worldCampaignAdapter.run(async () => worldCampaignAdapter.application.transferCampaignWorld(
      await resolveCampaignScope(uuidSchema.parse(request.params.campaignId)),
      campaignTransferCommitRequestSchema.parse(request.body)
    ));
    return reply.code(result.reused ? 200 : 201).send(result);
  });

  app.get<{ Params: { campaignId: string }; Querystring: { before?: string; limit?: string } }>("/api/v1/campaigns/:campaignId/turns", async (request) => {
    const ownerUserId = await initialOwnerId(pool);
    const campaignId = uuidSchema.parse(request.params.campaignId);
    const pageRequest = turnPageRequestSchema.parse(request.query);
    const page = await readTurnPage(pool, ownerUserId, campaignId, pageRequest.before, pageRequest.limit ?? 50);
    const costs = await providers.application.getTurnCosts({
      ownerUserId,
      campaignId,
      turnIds: page.turns.map((turn) => turn.id)
    });
    return parseResponseProjection(turnListResponseSchema, {
      campaignId,
      turns: page.turns.map((turn) => ({
        ...turn,
        narration: formatNarrationParagraphs(turn.narration),
        reportedCost: costs.get(turn.id) || null
      })),
      nextCursor: page.nextCursor
    });
  });

  app.get<{ Params: { campaignId: string; turnId: string } }>("/api/v1/campaigns/:campaignId/turns/:turnId/correction", async (request, reply) => {
    const scope = {
      ownerUserId: await initialOwnerId(pool),
      campaignId: uuidSchema.parse(request.params.campaignId)
    };
    const correction = await turnCorrections.getEffectiveNarration(scope, uuidSchema.parse(request.params.turnId));
    return correction ?? reply.code(404).send({ error: "Turn not found." });
  });

  app.patch<{ Params: { campaignId: string; turnId: string } }>("/api/v1/campaigns/:campaignId/turns/:turnId/correction", async (request, reply) => {
    const campaignId = uuidSchema.parse(request.params.campaignId);
    const turnId = uuidSchema.parse(request.params.turnId);
    try {
      return await turnCorrections.correctNarration(
        { ownerUserId: await initialOwnerId(pool), campaignId },
        acceptedTurnCorrectionRequestSchema.parse({ ...(request.body as Record<string, unknown>), turnId })
      );
    } catch (error) {
      if (!(error instanceof TurnCorrectionApplicationError)) throw error;
      const code = error.kind === "not_found" ? 404
        : error.kind === "stale_state" || error.kind === "conflict" ? 409
          : 400;
      return reply.code(code).send({ error: error.reason, details: error.details });
    }
  });

  app.get<{ Params: { campaignId: string }; Querystring: { turnNumber?: string } }>("/api/v1/campaigns/:campaignId/state", async (request) => (
    worldCampaignAdapter.run(async () => parseResponseProjection(
      campaignRuntimeStateResponseSchema,
      await worldCampaignAdapter.application.getCampaignRuntimeState(
        await resolveCampaignScope(uuidSchema.parse(request.params.campaignId)),
        request.query.turnNumber === undefined
          ? undefined
          : z.coerce.number().int().min(0).parse(request.query.turnNumber)
      )
    ))
  ));

  app.get<{ Params: { campaignId: string }; Querystring: { turnNumber: string } }>("/api/v1/campaigns/:campaignId/state/inspection", async (request) => (
    worldCampaignAdapter.run(async () => parseResponseProjection(
      campaignRuntimeStateResponseSchema,
      await worldCampaignAdapter.application.getCampaignRuntimeState(
        await resolveCampaignScope(uuidSchema.parse(request.params.campaignId)),
        z.coerce.number().int().positive().parse(request.query.turnNumber),
        true
      )
    ))
  ));

  app.patch<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/state", async (request) => (
    worldCampaignAdapter.run(async () => parseResponseProjection(
      campaignRuntimeStateResponseSchema,
      await worldCampaignAdapter.application.updateCampaignRuntimeState(
        await resolveCampaignScope(uuidSchema.parse(request.params.campaignId)),
        campaignRuntimeStateUpdateSchema.parse(request.body)
      )
    ))
  ));

  app.get<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/cost-summary", async (request) => (
    providers.application.getCampaignCostSummary({
      ownerUserId: await initialOwnerId(pool),
      campaignId: uuidSchema.parse(request.params.campaignId)
    })
  ));

  app.get<{ Params: { campaignId: string }; Querystring: { since?: string } }>("/api/v1/campaigns/:campaignId/sync-status", async (request) => {
    const scope = await resolveCampaignScope(uuidSchema.parse(request.params.campaignId));
    const result = await worldCampaignAdapter.run(() => worldCampaignAdapter.application.getCampaignSyncStatus(
      scope,
      syncStatusRequestSchema.parse(request.query)
    ));
    return parseResponseProjection(campaignSyncStatusSchema, result);
  });
  app.put<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/player-config", async (request) => (
    worldCampaignAdapter.run(async () => {
      const scope = await resolveCampaignScope(uuidSchema.parse(request.params.campaignId));
      const state = await worldCampaignAdapter.application.getCampaignRuntimeState(scope);
      return worldCampaignAdapter.application.syncPlayerCampaignConfig(scope, {
        ...playerCampaignConfigSchema.parse(request.body),
        expectedStateRevision: state.revision
      });
    })
  ));

  app.post<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/rewind", async (request) => (
    worldCampaignAdapter.run(async () => {
      const body = campaignRewindSchema.parse(request.body);
      const scope = await resolveCampaignScope(uuidSchema.parse(request.params.campaignId));
      const state = await worldCampaignAdapter.application.getCampaignRuntimeState(scope);
      return parseResponseProjection(
        campaignRewindResponseSchema,
        await worldCampaignAdapter.application.rewindCampaign(scope, {
          ...body,
          expectedCurrentTurnNumber: body.expectedCurrentTurnNumber ?? state.activeTurnNumber,
          expectedStateRevision: state.revision
        })
      );
    })
  ));

  app.post<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/branch", async (request, reply) => (
    reply.code(201).send(
      await worldCampaignAdapter.run(async () => parseResponseProjection(
        campaignBranchResponseSchema,
        await worldCampaignAdapter.application.branchCampaign(
          await resolveCampaignScope(uuidSchema.parse(request.params.campaignId)),
          campaignBranchSchema.parse(request.body)
        )
      ))
    )
  ));

  app.post<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/turn-input/classify", async (request, reply) => {
    const campaignId = uuidSchema.parse(request.params.campaignId);
    const ownerUserId = await initialOwnerId(pool);
    const owned = await pool.query<{ id: string }>(
      "SELECT id FROM campaigns WHERE id = $1 AND owner_user_id = $2",
      [campaignId, ownerUserId]
    );
    if (!owned.rows[0]) throw Object.assign(new Error("Campaign not found."), { statusCode: 404 });
    return reply.code(410).send({
      code: "turn_input_classification_removed",
      message: "Turn classification was removed. Refresh and use the campaign turn-control setting."
    });
  });

  app.post<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/generations", async (request, reply) => {
    const campaignId = uuidSchema.parse(request.params.campaignId);
    const body = generationRequestSchema.parse(request.body);
    safeTurnInput(body.action);
    const ownerScope = { ownerUserId: await initialOwnerId(pool) };
    const job = await generationAdapter.enqueueGeneration(ownerScope, campaignId, body);
    return reply.code(job.duplicate ? 200 : 202).send(parseResponseProjection(generationEnqueueResponseSchema, job));
  });

  app.post<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/generations/retry-latest", async (request, reply) => {
    const campaignId = uuidSchema.parse(request.params.campaignId);
    const body = generationRetryLatestRequestSchema.parse(request.body);
    safeTurnInput(body.action);
    const ownerScope = { ownerUserId: await initialOwnerId(pool) };
    const job = await generationAdapter.enqueueLatestReplacement(ownerScope, campaignId, body);
    return reply.code(job.duplicate ? 200 : 202).send(parseResponseProjection(generationEnqueueResponseSchema, job));
  });

  app.get<{ Params: { jobId: string } }>("/api/v1/generation-jobs/:jobId", async (request) => {
    const jobId = uuidSchema.parse(request.params.jobId);
    const ownerScope = { ownerUserId: await initialOwnerId(pool) };
    return generationSnapshot(await generationAdapter.getGenerationJob(ownerScope, jobId));
  });

  app.get<{ Params: { jobId: string } }>("/api/v1/generation-jobs/:jobId/illustration-segments", async (request) => (
    illustration.listGenerationIllustrationSegments({
      ownerUserId: await initialOwnerId(pool),
      generationJobId: uuidSchema.parse(request.params.jobId)
    })
  ));

  app.get<{ Params: { jobId: string } }>("/api/v1/generation-jobs/:jobId/stream", async (request, reply) => {
    const jobId = uuidSchema.parse(request.params.jobId);
    const ownerScope = { ownerUserId: await initialOwnerId(pool) };
    const streamStartedAt = Date.now();
    let snapshotsSent = 0;
    let finalStatus = "client_closed";
    let isClosed = false;
    let subscription: GenerationEventSubscription | undefined;
    let closePromise: Promise<void> | undefined;
    const closeSubscription = (): Promise<void> => {
      if (!subscription) return Promise.resolve();
      closePromise ??= subscription.close();
      return closePromise;
    };
    const markClientClosed = (): void => {
      isClosed = true;
      void closeSubscription();
    };
    request.raw.on("close", markClientClosed);
    reply.raw.on("close", markClientClosed);

    const firstJob = generationStreamSnapshot(await generationAdapter.getGenerationJob(ownerScope, jobId));
    subscription = await generationEvents.subscribe({
      ownerUserId: ownerScope.ownerUserId,
      campaignId: firstJob.campaignId,
      jobId
    });
    if (isClosed) await closeSubscription();
    let job = generationStreamSnapshot(await generationAdapter.getGenerationJob(ownerScope, jobId));
    if (job.campaignId !== firstJob.campaignId) {
      await closeSubscription();
      throw Object.assign(new Error("Generation job changed campaign scope while opening its stream."), { statusCode: 404 });
    }

    logger.info({
      event: "turn_generation_stream_connected",
      correlationId: request.id,
      generationJobId: jobId
    });
    try {
      reply.raw.setHeader("Content-Type", "text/event-stream");
      reply.raw.setHeader("Cache-Control", "no-cache");
      reply.raw.setHeader("Connection", "keep-alive");
      if (typeof reply.raw.flushHeaders === "function") reply.raw.flushHeaders();

      let lastSentJson = "";
      const hints = subscription[Symbol.asyncIterator]();
      let pendingHint = hints.next();
      while (!isClosed && !localSettingsRestart?.isDraining()) {
        const currentJson = JSON.stringify(job);
        if (currentJson !== lastSentJson) {
          lastSentJson = currentJson;
          reply.raw.write(`data: ${currentJson}\n\n`);
          snapshotsSent += 1;
        }
        if (TERMINAL_GENERATION_STATUSES.has(job.status)) {
          finalStatus = job.status;
          break;
        }
        try {
          const wakeup = await generationStreamWakeup(pendingHint);
          if (wakeup.kind === "hint") {
            if (wakeup.result.done) {
              if (!isClosed) finalStatus = "stream_error";
              break;
            }
            pendingHint = hints.next();
          }
          if (isClosed || localSettingsRestart?.isDraining()) break;
          job = generationStreamSnapshot(await generationAdapter.getGenerationJob(ownerScope, jobId));
          if (job.campaignId !== firstJob.campaignId) {
            throw new Error("Generation job left its authorized stream scope.");
          }
        } catch (error) {
          if (isClosed) break;
          finalStatus = "stream_error";
          logger.warn({
            correlationId: request.id,
            generationJobId: jobId,
            errorName: error instanceof Error ? error.name : "Error",
            errorCode: safeLogErrorCode(errorCodeFrom(error))
          });
          break;
        }
      }
    } finally {
      await closeSubscription();
      logger.info({
        event: "turn_generation_stream_closed",
        correlationId: request.id,
        generationJobId: jobId,
        finalStatus,
        snapshotsSent,
        durationMs: Date.now() - streamStartedAt
      });
    }
    if (!isClosed) reply.raw.end();
  });

  app.get<{ Params: { jobId: string } }>("/api/v1/generation-jobs/:jobId/result", async (request) => {
    const jobId = uuidSchema.parse(request.params.jobId);
    const ownerScope = { ownerUserId: await initialOwnerId(pool) };
    return parseResponseProjection(generationResultSchema, await generationAdapter.getGenerationResult(ownerScope, jobId));
  });

  app.get<{ Params: { jobId: string } }>("/api/v1/generation-jobs/:jobId/review", async (request) => {
    const jobId = uuidSchema.parse(request.params.jobId);
    const ownerScope = { ownerUserId: await initialOwnerId(pool) };
    return projectGenerationReviewDetailResponse(await generationAdapter.getGenerationReview(ownerScope, jobId));
  });

  app.post<{ Params: { jobId: string } }>("/api/v1/generation-jobs/:jobId/review-decision", async (request, reply) => {
    const jobId = uuidSchema.parse(request.params.jobId);
    const decision = generationReviewDecisionRequestSchema.parse(request.body);
    const ownerScope = { ownerUserId: await initialOwnerId(pool) };
    const { newlyQueued: _newlyQueued, ...result } = await generationLifecycle.decideReview(ownerScope.ownerUserId, jobId, () =>
      generationAdapter.decideGenerationReview(ownerScope, jobId, decision)
    );
    return reply.code(202).send(parseResponseProjection(generationActionResponseSchema, result));
  });

  app.post<{ Params: { jobId: string } }>("/api/v1/generation-jobs/:jobId/retry", async (request, reply) => {
    const jobId = uuidSchema.parse(request.params.jobId);
    const ownerScope = { ownerUserId: await initialOwnerId(pool) };
    const result = await generationLifecycle.retry(ownerScope.ownerUserId, jobId, () => generationAdapter.retryGeneration(ownerScope, jobId));
    return reply.code(202).send(parseResponseProjection(generationActionResponseSchema, result));
  });

  app.post<{ Params: { jobId: string } }>("/api/v1/generation-jobs/:jobId/cancel", async (request, reply) => {
    const jobId = uuidSchema.parse(request.params.jobId);
    const ownerScope = { ownerUserId: await initialOwnerId(pool) };
    const result = await generationLifecycle.cancel(ownerScope.ownerUserId, jobId, () => generationAdapter.cancelGeneration(ownerScope, jobId));
    return reply.code(202).send(parseResponseProjection(generationActionResponseSchema, result));
  });

  app.post<{ Params: { jobId: string } }>("/api/v1/generation-jobs/:jobId/discard", async (request) => {
    const jobId = uuidSchema.parse(request.params.jobId);
    const ownerScope = { ownerUserId: await initialOwnerId(pool) };
    return parseResponseProjection(generationActionResponseSchema, await generationAdapter.discardGeneration(ownerScope, jobId));
  });

  app.get<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/illustration-config", async (request) => (
    illustration.getIllustrationConfig({
      ownerUserId: await initialOwnerId(pool),
      campaignId: uuidSchema.parse(request.params.campaignId)
    })
  ));

  app.post<{ Params: { worldId: string } }>("/api/v1/worlds/:worldId/cover", async (request, reply) => {
    const job = await illustration.enqueueWorldCover({
      ownerUserId: await initialOwnerId(pool),
      worldId: uuidSchema.parse(request.params.worldId)
    }, worldCoverRequestSchema.parse(request.body));
    return reply.code(job.duplicate ? 200 : 202).send(job);
  });

  app.get<{ Params: { worldId: string } }>("/api/v1/worlds/:worldId/cover-job", async (request) => (
    illustration.getLatestWorldCoverJob({
      ownerUserId: await initialOwnerId(pool),
      worldId: uuidSchema.parse(request.params.worldId)
    })
  ));

  app.put<{ Params: { worldId: string } }>("/api/v1/worlds/:worldId/cover-asset", async (request) => {
    const ownerUserId = await initialOwnerId(pool);
    const worldId = uuidSchema.parse(request.params.worldId);
    const body = assetSelectionSchema.parse(request.body);
    const ingress = bindWorldAssetSelectionHttpIngress(
      { ownerUserId },
      { worldId },
      body,
      assetHttpIdempotency(request.headers, "world-cover", { ownerUserId, worldId, body })
    );
    return mapLegacyWorldAssetSelectionHttpResult(
      await apiAssets.assets.selectWorldCover(ingress.scope, ingress.command)
    );
  });

  app.put<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/illustration-config", async (request) => (
    illustration.setIllustrationConfig({
      ownerUserId: await initialOwnerId(pool),
      campaignId: uuidSchema.parse(request.params.campaignId)
    },
      illustrationConfigSchema.parse(request.body)
    )
  ));

  app.get<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/image-jobs", async (request) => ({
    jobs: await illustration.listCampaignImageJobs({
      ownerUserId: await initialOwnerId(pool),
      campaignId: uuidSchema.parse(request.params.campaignId)
    })
  }));

  app.get<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/illustration-segments", async (request) => (
    illustration.listCampaignIllustrationSegments({
      ownerUserId: await initialOwnerId(pool),
      campaignId: uuidSchema.parse(request.params.campaignId)
    })
  ));

  app.post<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/illustration-backfill/preview", async (request) => {
    const body = illustrationBackfillPreviewSchema.parse(request.body);
    return illustration.previewIllustrationBackfill({
      ownerUserId: await initialOwnerId(pool),
      campaignId: uuidSchema.parse(request.params.campaignId)
    }, body);
  });

  app.post<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/illustration-backfill", async (request, reply) => (
    reply.code(202).send(await illustration.enqueueIllustrationBackfill({
      ownerUserId: await initialOwnerId(pool),
      campaignId: uuidSchema.parse(request.params.campaignId)
    },
      illustrationBackfillRequestSchema.parse(request.body)
    ))
  ));

  app.post<{ Params: { turnId: string } }>("/api/v1/turns/:turnId/illustration-segments", async (request, reply) => {
    const result = await illustration.generateTurnIllustrationSegments(
      await illustrationTurnScope(uuidSchema.parse(request.params.turnId)),
      illustrationSegmentRequestSchema.parse(request.body)
    );
    return reply.code(result.duplicate ? 200 : 202).send(result);
  });

  app.post<{ Params: { segmentId: string } }>("/api/v1/illustration-segments/:segmentId/description", async (request) => (
    illustration.describeSegmentIllustration(await illustrationSegmentScope(uuidSchema.parse(request.params.segmentId)))
  ));

  app.post<{ Params: { segmentId: string } }>("/api/v1/illustration-segments/:segmentId/images", async (request, reply) => {
    const result = await illustration.regenerateSegmentIllustration(
      await illustrationSegmentScope(uuidSchema.parse(request.params.segmentId)),
      illustrationSegmentImageRequestSchema.parse(request.body)
    );
    return reply.code(result.duplicate ? 200 : 202).send(result);
  });

  app.delete<{ Params: { segmentId: string; variantIndex: string } }>(
    "/api/v1/illustration-segments/:segmentId/images/:variantIndex",
    async (request) => illustration.removeSegmentIllustrationVariant(
      await illustrationSegmentScope(uuidSchema.parse(request.params.segmentId)),
      z.coerce.number().int().min(0).max(1).parse(request.params.variantIndex)
    )
  );

  app.post<{ Params: { turnId: string } }>("/api/v1/turns/:turnId/illustrations", async (request, reply) => {
    const job = await illustration.enqueueIllustration(
      await illustrationTurnScope(uuidSchema.parse(request.params.turnId)),
      illustrationRequestSchema.parse(request.body)
    );
    return reply.code(job.duplicate ? 200 : 202).send(job);
  });

  app.put<{ Params: { turnId: string } }>("/api/v1/turns/:turnId/illustration-asset", async (request) => {
    const scope = await illustrationTurnScope(uuidSchema.parse(request.params.turnId));
    const body = assetSelectionSchema.parse(request.body);
    const ingress = bindTurnAssetSelectionHttpIngress(
      scope,
      scope,
      body,
      assetHttpIdempotency(request.headers, "turn-illustration", { ...scope, body })
    );
    return mapLegacyTurnAssetSelectionHttpResult(
      await apiAssets.assets.selectTurnIllustration(ingress.scope, ingress.command)
    );
  });

  app.get<{ Params: { turnId: string } }>("/api/v1/turns/:turnId/illustration-resolution", async (request, reply) => {
    const resolution = await illustration.getTurnIllustrationResolution(
      await illustrationTurnScope(uuidSchema.parse(request.params.turnId))
    );
    if (!resolution) return reply.code(404).send({ error: "Not found" });
    return resolution;
  });

  app.post<{ Params: { turnId: string } }>("/api/v1/turns/:turnId/illustration-match", async (request, reply) => (
    reply.code(202).send(await illustration.rematchTurnIllustration(
      await illustrationTurnScope(uuidSchema.parse(request.params.turnId))
    ))
  ));

  app.get<{ Params: { jobId: string } }>("/api/v1/image-jobs/:jobId", async (request) => (
    illustration.getImageJob({
      ownerUserId: await initialOwnerId(pool),
      jobId: uuidSchema.parse(request.params.jobId)
    })
  ));

  app.post<{ Params: { jobId: string } }>("/api/v1/image-jobs/:jobId/retry", async (request, reply) => (
    reply.code(202).send(await illustration.retryImageJob({
      ownerUserId: await initialOwnerId(pool),
      jobId: uuidSchema.parse(request.params.jobId)
    }))
  ));

  app.get<{ Params: { assetId: string } }>("/api/v1/assets/:assetId", async (request, reply) => {
    const ownerUserId = await initialOwnerId(pool);
    const scope = { ownerUserId, assetId: uuidSchema.parse(request.params.assetId) };
    const delivery = await apiAssets.assets.describeAssetDelivery(scope, { kind: "original" });
    const session = await apiAssets.storage.adapter.openAssetSession({
      scope,
      request: { kind: "original" },
      limits: assetDeliveryLimits(config.security.apiAssetBodyLimitBytes)
    });
    if (!session) return reply.code(404).send({ error: "Not found" });
    return reply
      .type(delivery.mimeType)
      .header("cache-control", "private, max-age=31536000, immutable")
      .header("etag", `\"${delivery.etag}\"`)
      .send(createAssetDeliveryStream(session, reply.raw));
  });

  app.get<{ Params: { assetId: string } }>("/api/v1/assets/:assetId/thumbnail", async (request, reply) => {
    const ownerUserId = await initialOwnerId(pool);
    const scope = { ownerUserId, assetId: uuidSchema.parse(request.params.assetId) };
    const delivery = await apiAssets.assets.describeAssetDelivery(scope, { kind: "derivative", derivativeKind: "thumbnail" });
    const session = await apiAssets.storage.adapter.openAssetSession({
      scope,
      request: { kind: "derivative", derivativeKind: "thumbnail" },
      limits: assetDeliveryLimits(config.security.apiAssetBodyLimitBytes)
    });
    if (!session) return reply.code(404).send({ error: "Not found" });
    return reply
      .type(delivery.mimeType)
      .header("cache-control", "private, max-age=31536000, immutable")
      .header("etag", `\"${delivery.etag}\"`)
      .send(createAssetDeliveryStream(session, reply.raw));
  });

  app.get<{ Querystring: Record<string, unknown> }>("/api/v1/assets", async (request) => {
    const ownerUserId = await initialOwnerId(pool);
    return apiAssets.assets.listAssets({ ownerUserId }, assetListQuerySchema.parse(request.query));
  });

  app.get<{ Querystring: Record<string, unknown> }>("/api/v1/assets/facets", async (request) => {
    const ownerUserId = await initialOwnerId(pool);
    const result = await apiAssets.assets.listAssets(
      { ownerUserId },
      assetListQuerySchema.parse({ ...request.query, cursor: undefined, limit: 1 })
    );
    return { total: result.total, facets: result.facets };
  });

  app.patch<{ Params: { assetId: string } }>("/api/v1/assets/:assetId/library-metadata", async (request) => {
    const ownerUserId = await initialOwnerId(pool);
    const assetId = uuidSchema.parse(request.params.assetId);
    const parsed = assetMetadataUpdateSchema.parse(request.body);
    const body = Object.fromEntries(
      Object.entries(parsed).filter(([, value]) => value !== undefined)
    ) as unknown as Parameters<typeof bindAssetMetadataHttpIngress>[2];
    const ingress = bindAssetMetadataHttpIngress(
      { ownerUserId },
      assetId,
      body,
      assetHttpIdempotency(request.headers, "asset-library-metadata", { ownerUserId, assetId, body })
    );
    return apiAssets.assets.updateAssetMetadata(ingress.scope, ingress.command);
  });

  app.get<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/memory/metrics", async (request) => {
    const ownerUserId = await initialOwnerId(pool);
    return memoryAdapter.metrics(ownerUserId, uuidSchema.parse(request.params.campaignId));
  });

  app.get<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/story-memory", async (request) => {
    const ownerUserId = await initialOwnerId(pool);
    return readStoryMemorySettings(pool, { ownerUserId, campaignId: uuidSchema.parse(request.params.campaignId) }, {
      installedCapability: config.storyMemoryCapability ?? null,
      enforceEnabled: config.storyMemoryEnforceEnabled === true
    });
  });

  app.put<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/story-memory", async (request) => {
    const ownerUserId = await initialOwnerId(pool);
    const update = storyMemorySettingsUpdateSchema.parse(request.body);
    return saveStoryMemorySettings(pool, { ownerUserId, campaignId: uuidSchema.parse(request.params.campaignId) }, update.level, {
      installedCapability: config.storyMemoryCapability ?? null,
      enforceEnabled: config.storyMemoryEnforceEnabled === true
    }, update.continuityReviewEnabled);
  });

  app.put<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/story-memory-enrollment", async (request) => {
    const ownerUserId = await initialOwnerId(pool);
    await saveStoryMemoryEnrollment(pool, { ownerUserId, campaignId: uuidSchema.parse(request.params.campaignId) }, storyMemoryEnrollmentSchema.parse(request.body), {
      installedCapability: config.storyMemoryCapability ?? null,
      enforceEnabled: config.storyMemoryEnforceEnabled === true
    });
    return { enrolled: true };
  });
  app.delete<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/story-memory-enrollment", async (request) => {
    await clearStoryMemoryEnrollment(pool, { ownerUserId: await initialOwnerId(pool), campaignId: uuidSchema.parse(request.params.campaignId) });
    return { enrolled: false };
  });

  app.get<{ Params: { campaignId: string }; Querystring: Record<string, unknown> }>(
    "/api/v1/campaigns/:campaignId/memory/context-preview",
    async (request) => {
      const ownerUserId = await initialOwnerId(pool);
      if (request.query.view === "characters") {
        const { view: _view, ...input } = request.query;
        return memoryAdapter.charactersPreview(ownerUserId, uuidSchema.parse(request.params.campaignId), castContextPreviewRequestSchema.parse(input));
      }
      const query = memoryContextQuerySchema.parse(request.query);
      return memoryAdapter.contextPreview(ownerUserId, uuidSchema.parse(request.params.campaignId), query);
    }
  );

  app.post<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/memory/story-context-preview", async request => {
    const input = storyContextPreviewRequestSchema.parse(request.body);
    if (input.query) safeTurnInput(input.query);
    return storyPreview(await initialOwnerId(pool), uuidSchema.parse(request.params.campaignId), input);
  });

  app.post<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/memory/reindex", async (request, reply) => {
    const ownerUserId = await initialOwnerId(pool);
    return reply.code(202).send(await memoryAdapter.reindex(ownerUserId, uuidSchema.parse(request.params.campaignId)));
  });

  app.get<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/memory/embedding-config", async (request) => (
    memoryAdapter.embeddingConfig(await initialOwnerId(pool), uuidSchema.parse(request.params.campaignId))
  ));

  app.put<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/memory/embedding-config", async (request) => {
    const campaignId = uuidSchema.parse(request.params.campaignId);
    const ownerUserId = await initialOwnerId(pool);
    const saved = await memoryAdapter.setEmbeddingConfig(ownerUserId, campaignId, campaignEmbeddingConfigSchema.parse(request.body));
    const jobId = saved.enabled === true ? await memoryAdapter.reindexEmbeddings(ownerUserId, campaignId) : null;
    return { ...saved, jobId };
  });

  app.post<{ Params: { campaignId: string } }>("/api/v1/campaigns/:campaignId/memory/embeddings/reindex", async (request, reply) => {
    const jobId = await memoryAdapter.reindexEmbeddings(await initialOwnerId(pool), uuidSchema.parse(request.params.campaignId));
    if (!jobId) return reply.code(409).send({ error: "Not configured", message: "Enable semantic memory and select an embedding provider first." });
    return reply.code(202).send({ jobId, status: "queued" });
  });

  app.get<{ Params: { jobId: string } }>("/api/v1/jobs/:jobId", async (request, reply) => {
    try {
      return await memoryAdapter.job(await initialOwnerId(pool), uuidSchema.parse(request.params.jobId));
    } catch (error) {
      if (statusCode(error) === 404) return reply.code(404).send({ error: "Not found", message: "Job not found." });
      throw error;
    }
  });

  return app;
}

function requestLogError(reply: { log: { error: (value: unknown, message?: string) => void } }, error: unknown): void {
  reply.log.error({ err: error }, "readiness_check_failed");
}
