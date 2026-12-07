import { createHash } from "node:crypto";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type * as PublicAssetContracts from "../../packages/application/src/assets/index.js";
import * as assetPublication from "../../packages/application/src/assets/private-asset-publication.js";
import type { PrivateAssetPublicationCommand } from "../../packages/application/src/assets/private-asset-publication.js";
import {
  bindPrivateFilesystemCandidateAttachment,
  type PrivateFilesystemCandidatePersistencePort
} from "../../packages/application/src/assets/private-filesystem-repository.js";
import type {
  FinalizedAssetDeliveryResolverPort,
  PrivateFinalizedAssetDeliveryGrant,
  PrivateFinalizedAssetDeliveryResolution,
  PrivateLegacyAnchoredReadCapability,
  PrivateLegacyReadDescriptor
} from "../../packages/application/src/assets/private-finalized-delivery.js";
import type {
  AssetPublicationCandidate,
  AttachedFilesystemOperation,
  DurableFilesystemOperationId,
  DurableFilesystemRecoveryClaim,
  DurableFilesystemRecoveryRecord,
  PrivateStorageDescriptor,
  ReservedFilesystemOperation
} from "../../packages/application/src/assets/private-storage-lifecycle.js";
import { toAssetMutationIdempotencyKey } from "../../packages/application/src/assets/types.js";
import type { PrivateIllustrationCompletionCommand } from "../../packages/application/src/illustration/private-illustration-asset-publication.js";
import type * as PublicImportContracts from "../../packages/application/src/imports/index.js";
import {
  bindPrivateAtomicExportIssuance,
  bindPrivateAtomicStagedIssuance,
  type PortableExportScope,
  type PrivateAtomicPortableIssuancePort
} from "../../packages/application/src/imports/private-portable-authority.js";
import {
  bindPrivatePortableExportCleanupPreparation,
  bindPrivatePortableExportRehydration,
  bindPrivatePortableStagedCleanupPreparation,
  bindPrivatePortableStagedRehydration,
  type PrivatePortableExportCleanupIdentity,
  type PrivatePortableRepositoryPort,
  type PrivatePortableStagedCleanupIdentity
} from "../../packages/application/src/imports/private-portable-repository.js";
import type { PortableArchiveExportRetrieval, PortableStagedInput } from "../../packages/application/src/imports/types.js";

describe("asset and illustration publication contracts", () => {
  it("takes the owner of an illustration from its job, never from the caller", () => {
    expectTypeOf<keyof PrivateIllustrationCompletionCommand>().toEqualTypeOf<"imageJobId" | "workerId" | "result">();
  });

  it("snapshots verified artifact bytes before asynchronous publication work", () => {
    const original = new Uint8Array([1, 2, 3]);
    const snapshot = (
      assetPublication as typeof assetPublication & Readonly<{
        snapshotPrivateAssetPublicationCommand?: (input: unknown) => Readonly<{
          original: Readonly<{ bytes: Uint8Array }>;
        }>;
      }>
    ).snapshotPrivateAssetPublicationCommand;
    expect(typeof snapshot).toBe("function");
    const command = snapshot!({
      owner: { ownerUserId: "owner-1" },
      idempotencyKey: toAssetMutationIdempotencyKey("snapshot"),
      leaseOwner: "unit-test",
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      original: {
        mimeType: "image/png",
        bytes: original,
        byteLength: 3,
        contentHash: createHash("sha256").update(original).digest("hex")
      },
      derivatives: [],
      provenance: { origin: "imported" }
    });
    assetPublication.verifyPrivateAssetPublicationContentHashes(
      command as unknown as PrivateAssetPublicationCommand,
      (bytes) => createHash("sha256").update(bytes).digest("hex"),
    );
    original[0] = 9;
    expect(command.original.bytes).toEqual(new Uint8Array([1, 2, 3]));
    assetPublication.verifyPrivateAssetPublicationContentHashes(
      command as unknown as PrivateAssetPublicationCommand,
      (bytes) => createHash("sha256").update(bytes).digest("hex"),
    );
  });
});

describe("private authority contracts", () => {
  const ownerUserId = "11111111-1111-4111-8111-111111111111";
  const assetId = "22222222-2222-4222-8222-222222222222";
  const campaignId = "33333333-3333-4333-8333-333333333333";
  const worldId = "44444444-4444-4444-8444-444444444444";
  const worldVersionId = "55555555-5555-4555-8555-555555555555";

  // @ts-expect-error Adapter-private legacy anchored reads must not cross the public asset barrel.
  type LeakedLegacyAnchoredRead = PublicAssetContracts.PrivateLegacyAnchoredReadCapability;
  // @ts-expect-error Adapter-private portable issuance must not cross the public import barrel.
  type LeakedPortableIssuance = PublicImportContracts.PrivatePortableExportIssuance;

  const descriptor: PrivateStorageDescriptor = {
    relativePath: "private/archive.zip",
    identity: { deviceId: "device-1", fileId: "file-1", changeToken: "change-1" },
    contentHash: "a".repeat(64),
    byteLength: 7
  };

  function portableReservation(
    purpose: "portable_staging" | "portable_export",
    overrides: Partial<ReservedFilesystemOperation> = {},
  ): ReservedFilesystemOperation {
    return {
      resourceKind: "portable",
      ownerUserId,
      operationScopeId: `scope-${purpose}`,
      operationId: `operation-${purpose}`,
      purpose,
      expiresAt: "2099-01-01T00:00:00.000Z",
      ...overrides
    } as ReservedFilesystemOperation;
  }

  const candidate = "candidate-secret" as AssetPublicationCandidate;

  function portableAttachment(purpose: "portable_staging" | "portable_export") {
    const reservation = portableReservation(purpose);
    return bindPrivateFilesystemCandidateAttachment(
      reservation,
      candidate,
      descriptor,
      {
        operationId: reservation.operationId,
        leaseId: `lease-${purpose}`,
        leaseOwner: "b4-contract",
        workVersion: 1,
        leaseExpiresAt: "2099-01-01T00:00:00.000Z"
      } as never,
    );
  }

  it("binds staged issuance to one exact reservation, owner, purpose, candidate, and immutable descriptor snapshot", () => {
    const attachment = portableAttachment("portable_staging");
    const issuance = bindPrivateAtomicStagedIssuance({ ownerUserId }, attachment);

    expect(issuance).toMatchObject({
      owner: { ownerUserId },
      attachment: {
        operation: {
          operationId: "operation-portable_staging",
          operationScopeId: "scope-portable_staging",
          resourceKind: "portable",
          purpose: "portable_staging"
        },
        candidate,
        descriptor
      }
    });
    expect(issuance).not.toBe(attachment);
    expect(Object.isFrozen(issuance)).toBe(true);
    expect(Object.isFrozen(issuance.attachment.descriptor)).toBe(true);
    expect(Object.isFrozen(issuance.attachment.descriptor.identity)).toBe(true);
  });

  it("rejects foreign owner, wrong resource or purpose, malformed descriptor, and stale reservation authority", () => {
    const staging = portableAttachment("portable_staging");
    expect(() => bindPrivateAtomicStagedIssuance({ ownerUserId: "foreign-owner" }, staging))
      .toThrow("filesystem_scope_invalid");

    const wrongPurpose = portableAttachment("portable_export");
    expect(() => bindPrivateAtomicStagedIssuance({ ownerUserId }, wrongPurpose))
      .toThrow("filesystem_purpose_invalid");

    const assetScoped = {
      ...staging,
      operation: { ...staging.operation, resourceKind: "asset", assetId }
    } as typeof staging;
    expect(() => bindPrivateAtomicStagedIssuance({ ownerUserId }, assetScoped))
      .toThrow("filesystem_scope_invalid");

    expect(() => bindPrivateFilesystemCandidateAttachment(
      portableReservation("portable_staging"),
      candidate,
      { ...descriptor, contentHash: "raw-content" },
      staging.claim,
    )).toThrow("filesystem_descriptor_invalid");
    expect(() => bindPrivateFilesystemCandidateAttachment(
      portableReservation("portable_staging", { expiresAt: "2000-01-01T00:00:00.000Z" }),
      candidate,
      descriptor,
      staging.claim,
    )).toThrow("filesystem_operation_expired");
  });

  it("binds export issuance to the complete campaign or world export scope", () => {
    const scope: PortableExportScope = {
      ownerUserId,
      exportKind: "campaign_zip",
      campaignId,
      worldId,
      worldVersionId
    };
    const attachment = portableAttachment("portable_export");
    const issuance = bindPrivateAtomicExportIssuance(scope, "application/zip", attachment);

    expect(issuance.exportScope).toEqual(scope);
    expect(issuance.attachment.operation.purpose).toBe("portable_export");
    expect(Object.isFrozen(issuance.exportScope)).toBe(true);

    expect(() => bindPrivateAtomicExportIssuance({ ...scope, ownerUserId: "foreign-owner" }, "application/zip", attachment))
      .toThrow("filesystem_scope_invalid");
    expect(() => bindPrivateAtomicExportIssuance({ ...scope, campaignId: null }, "application/zip", attachment))
      .toThrow("portable_export_scope_invalid");
    expect(() => bindPrivateAtomicExportIssuance({ ...scope, exportKind: "world_json" }, "application/json", attachment))
      .toThrow("portable_export_scope_invalid");
    expect(() => bindPrivateAtomicExportIssuance(
      { ...scope, exportKind: "unsupported_export" } as never,
      "application/zip",
      attachment,
    )).toThrow("portable_export_scope_invalid");
    expect(() => bindPrivateAtomicExportIssuance(scope, "application/json", attachment))
      .toThrow("portable_export_content_type_invalid");
  });

  it("does not permit owner-only staged or export issuance signatures", () => {
    const port = null as unknown as PrivateAtomicPortableIssuancePort;
    const legacyRead = "private-legacy-read" as PrivateLegacyAnchoredReadCapability;
    expect(legacyRead).toBe("private-legacy-read");

    if (false) {
      // @ts-expect-error Staged issuance requires a transaction and one atomic issuance object.
      void port.issueStagedInput({ ownerUserId }, descriptor);
      // @ts-expect-error Export issuance requires a transaction and one atomic export issuance object.
      void port.issueExportRetrieval({ ownerUserId }, descriptor);
    }
  });
});

describe("private repository contracts", () => {
  const ownerUserId = "11111111-1111-4111-8111-111111111111";
  const candidate = "candidate-secret" as AssetPublicationCandidate;
  const stagedInput = "staged-secret" as PortableStagedInput;
  const exportRetrieval = "export-secret" as PortableArchiveExportRetrieval;

  // @ts-expect-error Candidate persistence must remain adapter-private.
  type LeakedCandidatePort = PublicAssetContracts.PrivateFilesystemCandidatePersistencePort;
  // @ts-expect-error Portable cleanup persistence must remain adapter-private.
  type LeakedPortablePort = PublicImportContracts.PrivatePortableRepositoryPort;

  const descriptor: PrivateStorageDescriptor = {
    relativePath: "private/archive.zip",
    identity: { deviceId: "device-1", fileId: "file-1", changeToken: "change-1" },
    contentHash: "a".repeat(64),
    byteLength: 7
  };

  function reservation(
    purpose: "portable_staging" | "portable_export",
  ): ReservedFilesystemOperation {
    return {
      resourceKind: "portable",
      ownerUserId,
      operationScopeId: `scope-${purpose}`,
      operationId: `operation-${purpose}`,
      purpose,
      expiresAt: "2099-01-01T00:00:00.000Z"
    } as ReservedFilesystemOperation;
  }

  function attached(
    purpose: "portable_staging" | "portable_export",
  ): AttachedFilesystemOperation {
    const { expiresAt: _expiresAt, ...operation } = reservation(purpose);
    return operation as unknown as AttachedFilesystemOperation;
  }

  function claim(operationId: string, overrides: Partial<DurableFilesystemRecoveryClaim> = {}) {
    return {
      operationId,
      workVersion: 4,
      leaseId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      leaseOwner: "private-repository-worker",
      leaseExpiresAt: "2026-08-08T12:01:00.000Z",
      ...overrides
    } as DurableFilesystemRecoveryClaim;
  }

  const exportScope: PortableExportScope = {
    ownerUserId,
    exportKind: "campaign_zip",
    campaignId: "33333333-3333-4333-8333-333333333333",
    worldId: "44444444-4444-4444-8444-444444444444",
    worldVersionId: "55555555-5555-4555-8555-555555555555"
  };

  it("binds candidate attachment to the exact unexpired operation lease claim and descriptor", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime("2026-08-08T12:00:00.000Z");
      const operation = reservation("portable_staging");
      const attachment = bindPrivateFilesystemCandidateAttachment(
        operation,
        candidate,
        descriptor,
        claim(operation.operationId),
      );

      expect(attachment).toMatchObject({ operation, candidate, descriptor });
      expect(attachment.claim).toMatchObject({
        operationId: operation.operationId,
        workVersion: 4,
        leaseId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        leaseOwner: "private-repository-worker"
      });
      expect(Object.isFrozen(attachment)).toBe(true);
      expect(Object.isFrozen(attachment.operation)).toBe(true);
      expect(Object.isFrozen(attachment.descriptor.identity)).toBe(true);

      expect(() => bindPrivateFilesystemCandidateAttachment(
        operation,
        candidate,
        descriptor,
        claim("substituted-operation"),
      )).toThrow("filesystem_recovery_claim_mismatch");
      expect(() => bindPrivateFilesystemCandidateAttachment(
        operation,
        candidate,
        descriptor,
        claim(operation.operationId, { leaseExpiresAt: "2026-08-08T12:00:00.000Z" }),
      )).toThrow("filesystem_recovery_claim_expired");
      expect(() => bindPrivateFilesystemCandidateAttachment(
        operation,
        candidate,
        descriptor,
        claim(operation.operationId, { leaseOwner: "" }),
      )).toThrow("filesystem_recovery_claim_invalid");
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires candidate persistence to consume bound authority", () => {
    const candidates = null as unknown as PrivateFilesystemCandidatePersistencePort;

    if (false) {
      // @ts-expect-error Candidate persistence requires the exact attachment, including a fresh claim.
      void candidates.persistCandidate(reservation("portable_staging"), candidate, descriptor);
      // @ts-expect-error Candidate attachment cannot use a bare reservation and candidate.
      void candidates.attachCandidate({}, reservation("portable_staging"), candidate);
    }
  });

  it("carries the same fresh claim, exact staged identity, and descriptors through cleanup acknowledgement", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime("2026-08-08T12:00:00.000Z");
      const operation = attached("portable_staging");
      const freshClaim = claim(operation.operationId);
      const rehydrated = bindPrivatePortableStagedRehydration(
        { ownerUserId, stagedInput },
        operation,
        freshClaim,
        descriptor,
      );
      const preparation = bindPrivatePortableStagedCleanupPreparation(
        {
          portableKind: "staged_input",
          stagedInputId: "66666666-6666-4666-8666-666666666666",
          ownerUserId,
          filesystemOperationId: operation.operationId
        },
        rehydrated.operation,
        rehydrated.claim,
        [descriptor],
      );

      expect(rehydrated).toMatchObject({
        identity: { ownerUserId, stagedInput },
        operation,
        claim: freshClaim,
        descriptor
      });
      expect(preparation.claim).toEqual(rehydrated.claim);
      expect(preparation.identity).toMatchObject({
        ownerUserId,
        filesystemOperationId: operation.operationId
      });
      expect(preparation.identity).not.toHaveProperty("stagedInput");
      expect(preparation.descriptors).toEqual([descriptor]);
      expect(Object.isFrozen(preparation.descriptors)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires the full export scope for rehydration, recovery, cleanup, and acknowledgement", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime("2026-08-08T12:00:00.000Z");
      const operation = attached("portable_export");
      const rehydrated = bindPrivatePortableExportRehydration(
        { exportScope, retrieval: exportRetrieval, contentType: "application/zip" },
        operation,
        claim(operation.operationId),
        descriptor,
      );
      const preparation = bindPrivatePortableExportCleanupPreparation(
        {
          portableKind: "export_artifact",
          artifactId: "77777777-7777-4777-8777-777777777777",
          ownerUserId,
          filesystemOperationId: operation.operationId,
          exportScope
        },
        rehydrated.operation,
        rehydrated.claim,
        [descriptor],
      );
      const port = null as unknown as PrivatePortableRepositoryPort;

      expect(rehydrated.identity.exportScope).toEqual(exportScope);
      expect(rehydrated.identity.contentType).toBe("application/zip");
      expect(preparation.identity).toMatchObject({
        ownerUserId,
        filesystemOperationId: operation.operationId,
        exportScope
      });
      expect(preparation.identity).not.toHaveProperty("retrieval");
      expect(preparation.claim).toEqual(rehydrated.claim);
      expect(Object.isFrozen(rehydrated.identity.exportScope)).toBe(true);

      expect(() => bindPrivatePortableExportRehydration(
        {
          exportScope: { ...exportScope, worldVersionId: "" },
          retrieval: exportRetrieval,
          contentType: "application/zip"
        },
        operation,
        claim(operation.operationId),
        descriptor,
      )).toThrow("portable_export_scope_invalid");
      expect(() => bindPrivatePortableExportRehydration(
        {
          exportScope: { ...exportScope, ownerUserId: "foreign-owner" },
          retrieval: exportRetrieval,
          contentType: "application/zip"
        },
        operation,
        claim(operation.operationId),
        descriptor,
      )).toThrow("filesystem_scope_invalid");
      expect(() => bindPrivatePortableExportRehydration(
        { exportScope, retrieval: exportRetrieval, contentType: "application/json" },
        operation,
        claim(operation.operationId),
        descriptor,
      )).toThrow("portable_export_identity_invalid");

      if (false) {
        // @ts-expect-error Export retrieval cannot use owner scope in place of PortableExportScope.
        void port.rehydrateExportArtifact({ ownerUserId }, exportRetrieval, {
          leaseOwner: "worker", leaseSeconds: 30
        });
        // @ts-expect-error Cleanup preparation consumes exact rehydrated export identity, not owner plus bearer.
        void port.prepareExportCleanup({ ownerUserId }, exportRetrieval);
        // @ts-expect-error Cleanup acknowledgement consumes the branded preparation result.
        void port.acknowledgeExportCleanup({}, exportScope, exportRetrieval);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("private portable cleanup contracts", () => {
  const ownerUserId = "11111111-1111-4111-8111-111111111111";
  const stagedInput = "staged-secret" as PortableStagedInput;
  const exportRetrieval = "export-secret" as PortableArchiveExportRetrieval;
  const operationId = "22222222-2222-4222-8222-222222222222" as DurableFilesystemOperationId;

  // @ts-expect-error Portable cleanup persistence remains adapter-private.
  type LeakedPortablePort = PublicImportContracts.PrivatePortableRepositoryPort;

  const descriptor: PrivateStorageDescriptor = {
    relativePath: "private/archive.zip",
    identity: { deviceId: "device-1", fileId: "file-1", changeToken: "change-1" },
    contentHash: "a".repeat(64),
    byteLength: 7
  };

  function attached(
    purpose: "portable_staging" | "portable_export",
  ): AttachedFilesystemOperation {
    return {
      resourceKind: "portable",
      ownerUserId,
      operationScopeId: `scope-${purpose}`,
      operationId,
      purpose
    } as AttachedFilesystemOperation;
  }

  function claim(overrides: Partial<DurableFilesystemRecoveryClaim> = {}): DurableFilesystemRecoveryClaim {
    return {
      operationId,
      workVersion: 5,
      leaseId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      leaseOwner: "portable-cleanup-worker",
      leaseExpiresAt: "2026-08-08T12:01:00.000Z",
      ...overrides
    } as DurableFilesystemRecoveryClaim;
  }

  const exportScope: PortableExportScope = {
    ownerUserId,
    exportKind: "campaign_zip",
    campaignId: "33333333-3333-4333-8333-333333333333",
    worldId: "44444444-4444-4444-8444-444444444444",
    worldVersionId: "55555555-5555-4555-8555-555555555555"
  };

  it("binds cleanup authority to durable row identity without inheriting a raw bearer", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime("2026-08-08T12:00:00.000Z");
      const stagedIdentity: PrivatePortableStagedCleanupIdentity = {
        portableKind: "staged_input",
        stagedInputId: "66666666-6666-4666-8666-666666666666",
        ownerUserId,
        filesystemOperationId: operationId
      };
      const staged = bindPrivatePortableStagedCleanupPreparation(
        stagedIdentity,
        attached("portable_staging"),
        claim(),
        [descriptor],
      );

      expect(staged).toMatchObject({
        outcome: "cleanup_required",
        identity: stagedIdentity,
        claim: { operationId, workVersion: 5 },
        descriptors: [descriptor]
      });
      expect(staged.identity).not.toHaveProperty("stagedInput");
      expect(staged).not.toHaveProperty("stagedInput");
      expect(Object.isFrozen(staged.identity)).toBe(true);
      expect(Object.isFrozen(staged.descriptors)).toBe(true);

      expect(() => bindPrivatePortableStagedCleanupPreparation(
        { ...stagedIdentity, filesystemOperationId: "foreign-operation" as DurableFilesystemOperationId },
        attached("portable_staging"),
        claim(),
        [descriptor],
      )).toThrow("portable_cleanup_identity_mismatch");
    } finally {
      vi.useRealTimers();
    }
  });

  it("binds export cleanup authority to the complete immutable export scope", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime("2026-08-08T12:00:00.000Z");
      const exportIdentity: PrivatePortableExportCleanupIdentity = {
        portableKind: "export_artifact",
        artifactId: "77777777-7777-4777-8777-777777777777",
        ownerUserId,
        filesystemOperationId: operationId,
        exportScope
      };
      const preparation = bindPrivatePortableExportCleanupPreparation(
        exportIdentity,
        attached("portable_export"),
        claim(),
        [descriptor],
      );

      expect(preparation).toMatchObject({
        outcome: "cleanup_required",
        identity: exportIdentity,
        operation: { purpose: "portable_export" },
        descriptors: [descriptor]
      });
      expect(preparation.identity).not.toHaveProperty("retrieval");
      expect(Object.isFrozen(preparation.identity.exportScope)).toBe(true);

      expect(() => bindPrivatePortableExportCleanupPreparation(
        { ...exportIdentity, exportScope: { ...exportScope, worldVersionId: "" } },
        attached("portable_export"),
        claim(),
        [descriptor],
      )).toThrow("portable_export_scope_invalid");
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires caller transactions for preparation and exact recovery records for bearer-free recovery", () => {
    const port = null as unknown as PrivatePortableRepositoryPort;
    const database = {};
    const stagedRehydration = null as never;
    const exportRehydration = null as never;
    const recovery = {
      action: "cleanup",
      operation: attached("portable_staging"),
      claim: claim()
    } as DurableFilesystemRecoveryRecord;

    if (false) {
      void port.prepareStagedCleanup(database, stagedRehydration);
      void port.prepareExportCleanup(database, exportRehydration);
      void port.prepareRecoveryCleanup(database, recovery);

      // @ts-expect-error Cleanup preparation cannot run without a caller-owned transaction.
      void port.prepareStagedCleanup(stagedRehydration);
      // @ts-expect-error Cleanup preparation cannot run without a caller-owned transaction.
      void port.prepareExportCleanup(exportRehydration);
      // @ts-expect-error Recovery consumes a journal recovery record, never owner plus raw bearer.
      void port.prepareRecoveryCleanup(database, { ownerUserId }, stagedInput);
      // @ts-expect-error Recovery consumes a journal recovery record, never scope plus raw bearer.
      void port.prepareRecoveryCleanup(database, exportScope, exportRetrieval);
    }

    expect(recovery.action).toBe("cleanup");
  });
});

describe("finalized delivery contracts", () => {
  const ownerUserId = "11111111-1111-4111-8111-111111111111";
  const assetId = "22222222-2222-4222-8222-222222222222";

  // @ts-expect-error Finalized delivery grants remain adapter-private.
  type LeakedFinalizedGrant = PublicAssetContracts.PrivateFinalizedAssetDeliveryGrant;
  // @ts-expect-error Legacy anchored reads remain adapter-private.
  type LeakedLegacyRead = PublicAssetContracts.PrivateLegacyAnchoredReadCapability;
  // @ts-expect-error The finalized delivery repository port remains adapter-private.
  type LeakedFinalizedResolver = PublicAssetContracts.FinalizedAssetDeliveryResolverPort;

  it("models durable delivery as an opaque one-time grant without locator or cleanup authority", () => {
    const grant = "opaque-finalized-grant" as PrivateFinalizedAssetDeliveryGrant;
    const resolution = {
      kind: "durable_finalized",
      scope: { ownerUserId, assetId },
      request: { kind: "original" },
      descriptor: {
        assetId,
        kind: "original",
        derivativeKind: null,
        mimeType: "image/png",
        byteLength: 7,
        etag: "a".repeat(64)
      },
      grant,
      cleanupAuthority: "none"
    } satisfies PrivateFinalizedAssetDeliveryResolution;

    expect(resolution.grant).toBe(grant);
    expect(resolution).not.toHaveProperty("locator");
    expect(resolution).not.toHaveProperty("candidate");
    expect(resolution).not.toHaveProperty("path");
    expect(resolution).not.toHaveProperty("cleanupClaim");
    expect(resolution.cleanupAuthority).toBe("none");
  });

  it("models legacy delivery as an opaque one-time anchored read with no cleanup authority", () => {
    const anchoredRead = "opaque-legacy-read" as PrivateLegacyAnchoredReadCapability;
    const resolution = {
      kind: "legacy_retained",
      scope: { ownerUserId, assetId },
      request: { kind: "derivative", derivativeKind: "thumbnail" },
      descriptor: {
        assetId,
        kind: "derivative",
        derivativeKind: "thumbnail",
        mimeType: "image/webp",
        byteLength: 5,
        etag: "b".repeat(64)
      },
      anchoredRead,
      cleanupAuthority: "none"
    } satisfies PrivateFinalizedAssetDeliveryResolution;

    expect(resolution.anchoredRead).toBe(anchoredRead);
    expect(resolution).not.toHaveProperty("locator");
    expect(resolution).not.toHaveProperty("path");
    expect(resolution.cleanupAuthority).toBe("none");
  });

  it("requires exact scope and delivery intent again when either capability is redeemed", async () => {
    const grant = "opaque-finalized-grant" as PrivateFinalizedAssetDeliveryGrant;
    const anchoredRead = "opaque-legacy-read" as PrivateLegacyAnchoredReadCapability;
    const legacyDescriptor: PrivateLegacyReadDescriptor = {
      relativePath: "legacy/original.png",
      contentHash: "c".repeat(64),
      byteLength: 11
    };
    const port: FinalizedAssetDeliveryResolverPort = {
      resolveFinalizedAssetDelivery: async () => null,
      redeemFinalizedDeliveryGrant: async (scope, request, presentedGrant) =>
        scope.ownerUserId === ownerUserId
          && scope.assetId === assetId
          && request.kind === "original"
          && presentedGrant === grant
          ? {
              relativePath: "finalized/original.png",
              identity: { deviceId: "device", fileId: "file", changeToken: "change" },
              contentHash: "d".repeat(64),
              byteLength: 13
            }
          : null,
      redeemLegacyAnchoredRead: async (scope, request, presentedCapability) =>
        scope.ownerUserId === ownerUserId
          && scope.assetId === assetId
          && request.kind === "original"
          && presentedCapability === anchoredRead
          ? legacyDescriptor
          : null
    };

    await expect(port.redeemFinalizedDeliveryGrant(
      { ownerUserId, assetId },
      { kind: "original" },
      grant,
    )).resolves.toMatchObject({ relativePath: "finalized/original.png" });
    await expect(port.redeemLegacyAnchoredRead(
      { ownerUserId, assetId },
      { kind: "original" },
      anchoredRead,
    )).resolves.toEqual(legacyDescriptor);

    if (false) {
      // @ts-expect-error A raw candidate is not a finalized-delivery grant.
      void port.redeemFinalizedDeliveryGrant({ ownerUserId, assetId }, { kind: "original" }, "candidate");
      // @ts-expect-error A finalized grant is not a legacy anchored-read capability.
      void port.redeemLegacyAnchoredRead({ ownerUserId, assetId }, { kind: "original" }, grant);
    }
  });
});
