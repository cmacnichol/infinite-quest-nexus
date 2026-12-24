import type { AuxiliaryModelChoice, CastScope, FleshOutProposal } from "@infinite-quest/contracts";
import type { CastFleshOutContext } from "./ports.js";

export type CastFleshOutDiagnostic = "character_unavailable" | "turned_off" | "nothing_to_fill" | "no_suggestions" | "provider_unavailable" | "provider_failed" | "invalid_output" | "outcome_unknown";
export type CastFleshOutClaim = { id: string; scope: CastScope; characterId: string; leaseToken: string; context: CastFleshOutContext;
  /** The campaign's choice when the run was queued. Null for a run from before the choice existed. */ auxiliaryModelChoice: AuxiliaryModelChoice | null };
export interface CastFleshOutJobPort {
  /** The next run, `cancelled` when the oldest one is no longer wanted, or null when there is nothing to do. */
  claim(workerId: string): Promise<CastFleshOutClaim | { cancelled: true } | null>;
  renew(claim: CastFleshOutClaim): Promise<boolean>;
  /** Records that the one request is about to leave. False when the run was taken away. */
  markDispatched(claim: CastFleshOutClaim, execution: { providerProfileId: string; model: string }): Promise<boolean>;
  complete(claim: CastFleshOutClaim, proposals: readonly FleshOutProposal[]): Promise<boolean>;
  fail(claim: CastFleshOutClaim, diagnostic: CastFleshOutDiagnostic): Promise<boolean>;
}
export interface CastFleshOutWorkerApplication { runNext(workerId: string): Promise<boolean> }
