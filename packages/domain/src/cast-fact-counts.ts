import type { CastTrackedField } from "../../contracts/src/campaign-cast.js";
import { castFactCountsSchema, type CastDiscoveryStatus, type CastFactCounts } from "../../contracts/src/campaign-cast-discovery.js";

type Fact = { field: CastTrackedField };
type Judged = { localKey: string; facts: readonly Fact[]; reason: string };

/** A proposed fact that no rule refused and no Observation holds: dismissed before, taken back by a user, or already recorded. */
export const FACT_NOT_RECORDED = "not_recorded";

/**
 * Adds up what became of every proposed fact. A person can be judged twice, against the captured cast and against today's, so each
 * proposed fact counts for the first outcome that names it. `recorded` are the fields of the Observations that were stored.
 */
export function countCastFacts(input: { proposed: readonly { localKey: string; observations: readonly Fact[] }[]; dropped: readonly Judged[];
  held: readonly Judged[]; rejected: readonly { localKey: string; code: string }[]; recorded: readonly CastTrackedField[] }): CastFactCounts {
  const counts: CastFactCounts = {}, open = new Map<string, CastTrackedField[]>();
  const of = (field: CastTrackedField) => counts[field] ??= { proposed: 0, recorded: 0, held: {}, dropped: {} };
  for (const person of input.proposed) {
    open.set(person.localKey, person.observations.map((fact) => fact.field));
    for (const fact of person.observations) of(fact.field).proposed++;
  }
  const settle = (outcome: "held" | "dropped", localKey: string, field: CastTrackedField, reason: string) => {
    const fields = open.get(localKey), at = fields?.indexOf(field) ?? -1;
    if (at < 0) return;
    fields!.splice(at, 1);
    const reasons = of(field)[outcome];
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  };
  for (const item of input.dropped) for (const fact of item.facts) settle("dropped", item.localKey, fact.field, item.reason);
  for (const item of input.held) for (const fact of item.facts) settle("held", item.localKey, fact.field, item.reason);
  for (const item of input.rejected) for (const field of [...open.get(item.localKey) ?? []]) settle("dropped", item.localKey, field, item.code);
  for (const field of input.recorded) of(field).recorded++;
  for (const count of Object.values(counts)) {
    const rest = count.proposed - count.recorded - sum(count.held) - sum(count.dropped);
    if (rest > 0) count.dropped[FACT_NOT_RECORDED] = rest;
  }
  return counts;
}

const sum = (reasons: Record<string, number>) => Object.values(reasons).reduce((total, count) => total + count, 0);

/** One line for a player: everything, and clothing by itself, because pictures depend on it. */
export function recentCastFacts(receipts: readonly { turnNumber: number; facts: unknown }[]): CastDiscoveryStatus["recentFacts"] {
  const none = () => ({ proposed: 0, recorded: 0, held: 0, dropped: 0 });
  const all = none(), clothing = none(), turns: number[] = [];
  for (const receipt of receipts) {
    // A newer build may have counted a field that this one does not know.
    const facts = castFactCountsSchema.safeParse(receipt.facts);
    if (!facts.success) continue;
    turns.push(receipt.turnNumber);
    for (const [field, count] of Object.entries(facts.data)) for (const total of field === "state.clothing" ? [all, clothing] : [all]) {
      total.proposed += count.proposed; total.recorded += count.recorded; total.held += sum(count.held); total.dropped += sum(count.dropped);
    }
  }
  return all.proposed ? { fromTurn: Math.min(...turns), throughTurn: Math.max(...turns), all, clothing } : undefined;
}
