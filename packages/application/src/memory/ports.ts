import type {
  AcceptedTurnFictionScope,
  CampaignMemoryScope,
  CampaignStateCorrectionProjectionScope,
  CorrectionMemoryChanges,
  CampaignWorldVersionMemoryScope,
  ChronicleClaimCompletion,
  ChronicleClaimFailure,
  ChronicleClaimRetry,
  ChronicleContextPreview,
  ChronicleChunkBatchCommit,
  ChronicleChunkJobProgress,
  ChronicleChunkLeaseScope,
  ChronicleChunkParentPage,
  ChronicleJobScope,
  ChronicleJobView,
  ChronicleLeaseScope,
  ChronicleMetricsView,
  ChronicleWorkerRetrievalRequest,
  ChronicleWorkerRunRequest,
  ChronicleWorkerRetrieval,
  ClaimedChronicleJob,
  DerivedStoryMemory,
  DerivedTurnMemoryScope,
  EmbeddingConfigView,
  MemoryContextPreviewRequest,
  MemoryEmbeddingConfigInput,
  MemoryGenerationContextPreviewScope,
  MemoryGenerationAuthorityContext,
  MemoryGenerationAuthorityScope,
  GenerationHistoryReservation,
  MemoryPublicResult,
  MemoryTransactionContext,
  MemoryWorkerClaimRequest,
  QueuedChronicleJob
} from "./types.js";

export interface MemoryConfigurationRepository {
  /** Includes retrieval selection controls; the generation-facing retrieval seam remains buildContextPreview. */
  getEmbeddingConfig(scope: CampaignMemoryScope): Promise<EmbeddingConfigView>;
  setEmbeddingConfig(scope: CampaignMemoryScope, input: MemoryEmbeddingConfigInput): Promise<EmbeddingConfigView>;
}

export interface MemoryQueryRepository {
  getMetrics(scope: CampaignWorldVersionMemoryScope): Promise<MemoryPublicResult<ChronicleMetricsView>>;
  previewContext(
    scope: CampaignWorldVersionMemoryScope,
    request: MemoryContextPreviewRequest,
  ): Promise<MemoryPublicResult<ChronicleContextPreview>>;
}

export interface ChronicleJobRepository {
  enqueueChronicleReindex(scope: CampaignWorldVersionMemoryScope): Promise<QueuedChronicleJob>;
  enqueueEmbeddingReindex(scope: CampaignWorldVersionMemoryScope): Promise<QueuedChronicleJob | null>;
  getJob(scope: ChronicleJobScope): Promise<ChronicleJobView>;
}

/**
 * The accepted-turn repository owns the outer transaction. All five temporary
 * Task 10d callbacks and the direct fiction row write must use this exact
 * context. This port intentionally has no pool, begin, or transaction factory.
 */
export interface MemoryGenerationTransactionPort {
  applyCampaignStateCorrection(database: MemoryTransactionContext, scope: CampaignStateCorrectionProjectionScope): Promise<CorrectionMemoryChanges>;
  autoEnableCampaignEmbedding(
    database: MemoryTransactionContext,
    scope: CampaignWorldVersionMemoryScope & { readonly newWorldCampaign?: boolean },
  ): Promise<EmbeddingConfigView>;
  buildContextPreview(
    database: MemoryTransactionContext,
    scope: MemoryGenerationContextPreviewScope,
  ): Promise<ChronicleContextPreview>;
  loadGenerationContext(
    database: MemoryTransactionContext,
    scope: MemoryGenerationAuthorityScope,
  ): Promise<MemoryGenerationAuthorityContext>;
  captureGenerationAuthority(
    database: MemoryTransactionContext,
    scope: MemoryGenerationAuthorityScope,
  ): Promise<MemoryGenerationAuthorityContext>;
  loadGenerationCandidates(
    database: MemoryTransactionContext,
    scope: MemoryGenerationAuthorityScope,
    authority: MemoryGenerationAuthorityContext,
    reservation?: GenerationHistoryReservation,
  ): Promise<MemoryGenerationAuthorityContext>;
  enqueueEmbeddingReindex(
    database: MemoryTransactionContext,
    scope: CampaignWorldVersionMemoryScope,
  ): Promise<string | null>;
  enqueueChunkIndex(
    database: MemoryTransactionContext,
    scope: CampaignWorldVersionMemoryScope,
  ): Promise<string | null>;
  /** The caller may own a single best-effort enqueue after all writes in this transaction. */
  rebuildCampaignMemories(
    database: MemoryTransactionContext,
    scope: CampaignWorldVersionMemoryScope & Readonly<{ chunkIndex?: "caller" }>,
  ): Promise<number>;
  storeDerivedTurnMemories(
    database: MemoryTransactionContext,
    scope: DerivedTurnMemoryScope & Readonly<{ derived: DerivedStoryMemory }>,
  ): Promise<void>;
  writeAcceptedTurnFiction(
    database: MemoryTransactionContext,
    scope: AcceptedTurnFictionScope & Readonly<{ chunkIndex?: "caller" }>,
  ): Promise<void>;
}

/** Worker-only state for index_memory_chunks_v2; legacy workers never see this table. */
export interface ChronicleChunkJobStatePort {
  claimNext(request: MemoryWorkerClaimRequest): Promise<ChronicleChunkLeaseScope | null>;
  loadClaimedJob(scope: ChronicleChunkLeaseScope): Promise<ChronicleChunkLeaseScope | null>;
  heartbeatClaim(scope: ChronicleChunkLeaseScope): Promise<boolean>;
  completeClaim(scope: ChronicleChunkLeaseScope, completion: Readonly<{ progress: ChronicleChunkJobProgress }>): Promise<boolean>;
  failClaim(scope: ChronicleChunkLeaseScope, failure: ChronicleClaimFailure): Promise<boolean>;
}

/** Parent reads stay bounded and ordered by (ordinal,id) inside the claimed scope. */
export interface ChronicleChunkParentPort {
  /** Fence each outgoing batch and retry against the live claim and campaign selection. */
  canEmbed(scope: ChronicleChunkLeaseScope, providerProfileId: string, model: string): Promise<boolean>;
  loadForClaim(
    scope: ChronicleChunkLeaseScope,
    request: ChronicleWorkerRetrievalRequest,
  ): Promise<ChronicleChunkParentPage>;
}

/** Chunk text, vectors, cost, progress, and lease are committed as one fenced unit. */
export interface ChronicleChunkBatchPort {
  prepareClaim(
    scope: ChronicleChunkLeaseScope,
    input: Readonly<{ capabilityFingerprint: string }>,
  ): Promise<"ready" | "requeued">;
  commitParentBatch(scope: ChronicleChunkLeaseScope, input: ChronicleChunkBatchCommit): Promise<boolean>;
}

export interface ChronicleWorkerStatePort {
  /** Oldest-first SKIP LOCKED claim; the returned scope supplies all authority. */
  claimNext(request: MemoryWorkerClaimRequest): Promise<ClaimedChronicleJob | null>;
  loadClaimedJob(scope: ChronicleLeaseScope): Promise<ClaimedChronicleJob | null>;
  heartbeatClaim(scope: ChronicleLeaseScope): Promise<boolean>;
  completeClaim(scope: ChronicleLeaseScope, completion: ChronicleClaimCompletion): Promise<boolean>;
  failClaim(scope: ChronicleLeaseScope, failure: ChronicleClaimFailure): Promise<boolean>;
  requeueClaim(scope: ChronicleLeaseScope, retry: ChronicleClaimRetry): Promise<boolean>;
}

export interface ChronicleWorkerRetrievalPort {
  loadForClaim(
    scope: ChronicleLeaseScope,
    request: ChronicleWorkerRetrievalRequest,
  ): Promise<ChronicleWorkerRetrieval>;
}

export interface ChronicleClaimExecutionLifecycle {
  readonly leaseLost: boolean;
  throwIfLeaseLost(): void;
  waitForLeaseLoss(): Promise<Error>;
}

/** Runtime-composed work body. Lifecycle ownership remains in the application executor. */
export interface ChronicleClaimExecutionPort {
  execute(
    scope: ChronicleLeaseScope,
    firstPage: ChronicleWorkerRetrieval,
    lifecycle?: ChronicleClaimExecutionLifecycle,
  ): Promise<Readonly<Record<string, unknown>>>;
}

export interface ChronicleWorkerExecutor {
  /**
   * Platform-free lane seam. The concrete 14b2 executor owns claim, heartbeat,
   * retrieval, terminal transition, and safe diagnostics behind these ports.
   */
  runNextChronicle(request: ChronicleWorkerRunRequest): Promise<boolean>;
  runClaimed(claim: ClaimedChronicleJob): Promise<boolean>;
}

export type MemoryApplicationDependencies = Readonly<{
  configuration: MemoryConfigurationRepository;
  queries: MemoryQueryRepository;
  jobs: ChronicleJobRepository;
  transaction: MemoryGenerationTransactionPort;
}>;

export interface MemoryApplication
  extends MemoryConfigurationRepository,
    MemoryQueryRepository,
    ChronicleJobRepository {
  readonly generation: MemoryGenerationTransactionPort;
}

export type MemoryWorkerApplicationDependencies = Readonly<{
  state: ChronicleWorkerStatePort;
  retrieval: ChronicleWorkerRetrievalPort;
  executor: ChronicleWorkerExecutor;
}>;

export interface MemoryWorkerApplication
  extends ChronicleWorkerStatePort,
    ChronicleWorkerRetrievalPort,
    ChronicleWorkerExecutor {}
