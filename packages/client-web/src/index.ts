import type { SessionPort } from "@infinite-quest/client-core";

export { createStoryMemoryApi } from "./story-memory-api.js";
export type { StoryMemoryApi } from "./story-memory-api.js";

export {
  createNexusHttpClient
} from "./http-client.js";
export type {
  BaseRequestSpec,
  BlobRequestSpec,
  EmptyRequestSpec,
  JsonRequestSpec,
  NexusHttpClient,
  NexusHttpClientOptions,
  RequestBody,
  RequestSpec
} from "./http-client.js";
export {
  createNexusApiClient
} from "./api-client.js";
export type {
  CampaignApi,
  GenerationApi,
  NexusApiClient,
  ProviderApi,
  SessionApi,
  ShellApi,
  WorldApi
} from "./api-client.js";
export {
  ProviderPresetsUnsupportedError,
  createProviderPresetsApi,
  nativePresetSupport
} from "./provider-presets-api.js";
export type {
  NativePresetSupport,
  ProviderPresetCandidateListOptions,
  ProviderPresetListOptions,
  ProviderPresetsApi
} from "./provider-presets-api.js";
export {
  createIllustrationApi
} from "./illustration-api.js";
export type {
  IllustrationApi
} from "./illustration-api.js";
export {
  createBrowserGenerationSource
} from "./generation/fallback-source.js";
export type {
  BrowserGenerationSourceOptions,
  EventSourceFactory,
  EventSourceLike,
  VisibilitySource
} from "./generation/types.js";
export {
  createPendingSubmissionStore
} from "./storage/pending-submissions.js";
export type {
  PendingSubmissionStorage
} from "./storage/pending-submissions.js";
export {
  createFailedTurnPromptStore
} from "./storage/failed-turn-prompts.js";
export type {
  FailedTurnPromptStore,
  RetainedAppendPrompt
} from "./storage/failed-turn-prompts.js";
export {
  createBrowserClock
} from "./platform/clock.js";
export {
  createBrowserDelayScheduler
} from "./platform/delay.js";
export {
  createBrowserIdFactory,
  uuidFromSecureRandomBytes
} from "./platform/ids.js";
export {
  createDocumentVisibilitySource
} from "./platform/visibility.js";
export {
  ApiContractError,
  NexusApiError
} from "@infinite-quest/client-core";
export type {
  ApiContractErrorKind,
  ApiContractErrorPhase,
  HttpMethod
} from "@infinite-quest/client-core";

const noOpSessionPort: SessionPort = {
  authorization: async () => ({}),
  onUnauthorized: async () => false
};

export function createNoopSessionPort(): SessionPort {
  return noOpSessionPort;
}
export * from "./campaign-cast-api.js";
export { createWorldCharacterPhotos, type CharacterPhotoPort } from "./character-photo-api.js";
export {
  createIndexedDbDraftDatabase,
  createStoryActionDraftStore
} from "./storage/story-action-drafts.js";
export type {
  ClearResult,
  Draft,
  DraftDatabasePort,
  DraftDatabaseTransaction,
  DraftScope,
  StoryActionDraftStore,
  WriteResult
} from "./storage/story-action-drafts.js";
export * from "./reader-history-api.js";
export {
  createIndexedDbReaderPositionDatabase,
  createReaderPositionStore
} from "./storage/reader-positions.js";
export type {
  ReaderPosition,
  ReaderPositionDatabasePort,
  ReaderPositionInput,
  ReaderPositionScope,
  ReaderPositionStore,
  ReaderPositionWriteResult
} from "./storage/reader-positions.js";

export { createActivityApi, type ActivityApi } from "./activity-api.js";

export { createIndexedDbActivityCache, type IndexedDbActivityCacheOptions } from "./activity/indexeddb-cache.js";
export { canonicalActivityApiBase, createActivityVisibilitySource, createActivityConnectivitySource, createActivityTabNotifications } from "./activity/platform.js";
export * from "./characters-workspace-session.js";
export { buildReviewQueue, loadCastReview, reviewPassProgress, type CastReview, type ReviewItem } from "./cast-review-queue.js";
export * from "./cast-review-groups.js";
export * from "./cast-review-answers.js";
export * from "./instance-settings-api.js";

export * from "./device-storage.js";
export * from "./display-preferences.js";
export * from "./edit-dialog-dismissal.js";
export {
  createStoryStreamRenderer,
  type StoryStreamRenderer,
  type StoryStreamRendererOptions
} from "./story-stream-renderer.js";

export { writeCampaignSettings } from "./campaign-settings-writes.js";
export { watchCastScan } from "./watch-cast-scan.js";
