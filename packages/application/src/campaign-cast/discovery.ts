import { answerIssues, castDiscoveryOutputSchemaFor, type CastDiscoveryIdentitySnapshot, type CastDiscoveryOutput, type CastDiscoverySource,
  type CastScope, type TextExecutionPlan, type TextExecutionRouteBasis, type FrozenResponseContractsV2, type CastFactPolicy, type CastIdentityPolicy, type CastDiscoveryPromptIdentifier } from "@infinite-quest/contracts";
import type { ResponseContractProviderType } from "@infinite-quest/contracts";

export type CastDiscoveryExecution = { providerProfileId: string; plan: TextExecutionPlan;
  /** Older development jobs may lack admission; runtime fails closed. */
  admission?: { routeBasis: TextExecutionRouteBasis; frozenResponseContracts: FrozenResponseContractsV2;
    providerType: ResponseContractProviderType; configuration: Readonly<Record<string, unknown>>;
    identityPolicy?: CastIdentityPolicy; factPolicy?: CastFactPolicy | undefined; promptIdentifier?: CastDiscoveryPromptIdentifier; castPresetsEnabled?: boolean | undefined };
};
/** The story model, prepared beside a default Auxiliary model (ADR 0060). It reads a turn once when the Auxiliary model could not. */
export type CastStoryFallback = { source: "campaign_auxiliary" | "default_auxiliary"; execution: CastDiscoveryExecution };
/** What a job or a scan is queued with. A model that the player named has no fallback. */
export type CastTrackingExecution = CastDiscoveryExecution & { storyFallback?: CastStoryFallback };
export type CastDiscoveryClaim = {
  id: string; scope: CastScope; source: CastDiscoverySource; chunkOrdinal: number; chunkCount: number;
  execution: CastDiscoveryExecution; attempt: number; retryGeneration?: number; leaseToken: string; output: CastDiscoveryOutput | null;
  identities: CastDiscoveryIdentitySnapshot;
};
export type CastDiscoveryDiagnostic = "provider_timeout" | "provider_failed" | "invalid_output" | "output_limit" | "runaway_output" | "source_requires_manual_scan" | "publication_failed" | "dispatch_deferred";
export type CastDiscoveryPublication = "disabled" | "lost_lease" | "stale_source" | "generation_active" | "complete" | "next_chunk";
export interface CastDiscoveryJobPort {
  claim(workerId: string): Promise<CastDiscoveryClaim | null>;
  checkpoint(claim: CastDiscoveryClaim, output: CastDiscoveryOutput): Promise<boolean>;
  fail(claim: CastDiscoveryClaim, diagnostic: CastDiscoveryDiagnostic): Promise<boolean>;
  publish(claim: CastDiscoveryClaim): Promise<CastDiscoveryPublication>;
}
export interface CastDiscoveryExtractorPort {
  /** Uses the frozen execution snapshot, bounded request, and lease-bound physical accounting. */
  extract(claim: CastDiscoveryClaim): Promise<unknown>;
}
export interface CastDiscoveryWorkerApplication {
  runNext(workerId: string): Promise<boolean>;
}
export class CastDiscoveryExtractionError extends Error {
  constructor(readonly diagnostic: "provider_timeout" | "provider_failed" | "output_limit" | "runaway_output" | "source_requires_manual_scan" | "dispatch_deferred") {
    super(diagnostic);
    this.name = "CastDiscoveryExtractionError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Removes each ID that is not one of the campaign's characters, so that the person is matched by name instead. A model
 * can give the `entityId` of a person of the world who is no character yet, or an ID it made up.
 * What an unknown speaker says stays a claim: without the speaker it must not become a fact.
 */
function withCampaignIdentities(answer: unknown, characters: readonly { id: string }[]): unknown {
  if (!isRecord(answer) || !Array.isArray(answer.characters)) return answer;
  const ids = new Set(characters.map((person) => person.id));
  const unknownId = (id: unknown) => typeof id === "string" && !ids.has(id);
  const observed = (observation: unknown) => isRecord(observation) && unknownId(observation.speakerCharacterId)
    ? { ...observation, speakerCharacterId: null, mode: observation.mode === "fact" ? "claim" : observation.mode } : observation;
  return { ...answer, characters: answer.characters.map((person: unknown) => isRecord(person) ? { ...person,
    ...(unknownId(person.existingCharacterId) ? { existingCharacterId: null } : {}),
    ...(Array.isArray(person.observations) ? { observations: person.observations.map(observed) } : {}) } : person) };
}

/** One durable chunk per tick. Story acceptance and its provider calls are never retried here. */
export async function runCastDiscoveryOnce(input: {
  workerId: string; repository: CastDiscoveryJobPort; extractor: CastDiscoveryExtractorPort;
  /** Told which rules and fields an unusable answer broke. It gets no story text. */
  refused?(claim: CastDiscoveryClaim, issues: readonly string[]): void;
}): Promise<CastDiscoveryPublication | "idle" | "failed" | "deferred" | "checkpoint_failed" | "publication_failed"> {
  const claim = await input.repository.claim(input.workerId);
  if (!claim) return "idle";
  if (claim.output === null) {
    let value: unknown;
    try {
      value = await input.extractor.extract(claim);
    } catch (error) {
      const diagnostic = error instanceof CastDiscoveryExtractionError ? error.diagnostic : "provider_failed";
      return await input.repository.fail(claim, diagnostic) ? diagnostic === "dispatch_deferred" ? "deferred" : "failed" : "lost_lease";
    }
    const parsed = castDiscoveryOutputSchemaFor(claim.execution.admission?.factPolicy).safeParse(withCampaignIdentities(value, claim.identities.characters));
    if (!parsed.success) {
      input.refused?.(claim, value === null ? ["not_json"] : answerIssues(parsed.error));
      return await input.repository.fail(claim, "invalid_output") ? "failed" : "lost_lease";
    }
    try {
      if (!await input.repository.checkpoint(claim, parsed.data)) return "lost_lease";
    } catch {
      // Commit outcome may be unknown. Leave the lease/checkpoint for durable recovery.
      return "checkpoint_failed";
    }
  }
  try {
    return await input.repository.publish(claim);
  } catch {
    // A publication retry uses the persisted checkpoint and must not spend another extraction attempt.
    return "publication_failed";
  }
}
