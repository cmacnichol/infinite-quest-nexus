import type { CastCharacter, CastDiscoveryStatus } from "@infinite-quest/contracts";
import { campaignOrigin } from "./subject.js";
import { characterProvenanceLabel } from "./workspace.js";

export type RosterBadgeKind = "started" | "pinned" | "ignored" | "removed" | "review" | "conflict";
export type RosterBadge = { kind: RosterBadgeKind; label: string };
export type CastAttention = { review: boolean; conflict: boolean; reviewCount?: number; conflictCount?: number };
export type CastRosterRow = { id: string; name: string; summary: string; provenance: string; badges: RosterBadge[]; lastSeen: string };
export type TrackingTone = "ok" | "info" | "warning" | "error";
export type TrackingSummary = { tone: TrackingTone; headline: string; details: string[] };

export function castRosterRow(person: CastCharacter, attention?: CastAttention): CastRosterRow {
  const badges: RosterBadge[] = [];
  if (campaignOrigin(person) === "starting") badges.push({ kind: "started", label: "Started as" });
  if (person.pinned) badges.push({ kind: "pinned", label: "Pinned" });
  if (person.ignored) badges.push({ kind: "ignored", label: "Ignored" });
  if (person.removed) badges.push({ kind: "removed", label: "Removed" });
  if (attention?.review) badges.push({ kind: "review", label: `Needs review${attention.reviewCount != null ? ` (${attention.reviewCount})` : ""}` });
  if (attention?.conflict) badges.push({ kind: "conflict", label: `Conflict${attention.conflictCount != null ? ` (${attention.conflictCount})` : ""}` });
  const role = person.profile["story.role"];
  const points = Array.from(typeof role === "string" ? role : "");
  return { id: person.id, name: person.name, summary: points.length > 120 ? `${points.slice(0, 119).join("")}…` : points.join(""),
    provenance: characterProvenanceLabel(person), badges,
    lastSeen: campaignOrigin(person) === "starting" ? "In every turn" : `Last seen turn ${Math.max(person.lastObservedTurn, person.lastMentionedTurn ?? 0)}` };
}

/** Detail-page activity line. The Starting Character is in every turn but is not observed by discovery, so its turn numbers are not meaningful. */
export function castActivityText(person: Pick<CastCharacter, "origin" | "originProfile" | "lastObservedTurn" | "lastMentionedTurn">): string {
  if (campaignOrigin(person) === "starting") return "Starting character, in every turn";
  return `Last observed turn ${person.lastObservedTurn}${person.lastMentionedTurn != null ? ` · Last mentioned turn ${person.lastMentionedTurn}` : ""}`;
}

export function trackingSummary(status: CastDiscoveryStatus | null): TrackingSummary {
  if (!status) return { tone: "warning", headline: "Character tracking status is unavailable. Saved characters are still available.", details: [] };
  // A failed turn is a gap that later turns skip past; "failed" means the earliest gap is one of them.
  const failed = Math.max(status.automaticJobs?.failed ?? 0, status.state === "failed" ? 1 : 0);
  const failedTurns = `${failed} ${failed === 1 ? "turn" : "turns"} couldn’t be tracked.`;
  const states: Record<CastDiscoveryStatus["state"], { tone: TrackingTone; headline: string }> = {
    disabled: { tone: "info", headline: "Automatic character tracking is disabled." },
    not_enrolled: { tone: "info", headline: "Character tracking starts with the next accepted turn." },
    catching_up: { tone: "info", headline: "Character tracking is catching up." },
    failed: { tone: "warning", headline: `${failedTurns} Later turns are still tracked, and your story is saved.` },
    complete: { tone: "ok", headline: "Character tracking is up to date." }
  };
  const details: string[] = [], runaway = status.runawayModel;
  // The turns are asked again, so they may all be tracked. Only the player can change the model.
  if (runaway) details.push(`${runaway.model} kept writing without a usable answer ${runaway.answers} times lately. This makes tracking slow. Choose another model for character tracking.`);
  if (failed && status.state !== "failed") details.push(failedTurns);
  if (status.coverageStartTurn !== null) details.push(status.trackedThroughTurn !== null && status.trackedThroughTurn >= status.coverageStartTurn
    ? `Tracked turns ${status.coverageStartTurn}–${status.trackedThroughTurn}.${status.coverageStartTurn > 1 ? " Earlier turns are not included." : ""}` : `Tracking starts at turn ${status.coverageStartTurn}.`);
  if (status.unresolvedCount) details.push(status.unresolvedCount === 1 ? "1 character match needs review." : `${status.unresolvedCount} character matches need review.`);
  if (status.recentFacts) {
    const { fromTurn, throughTurn, all, clothing } = status.recentFacts;
    details.push(`Facts found in ${fromTurn === throughTurn ? `turn ${fromTurn}` : `turns ${fromTurn}–${throughTurn}`}: ${all.proposed}. Recorded: ${all.recorded}. Held for review: ${all.held}. Not used: ${all.dropped}.`);
    if (clothing.proposed) details.push(`Changes of clothes found: ${clothing.proposed}. Recorded: ${clothing.recorded}.`);
  }
  const { tone, headline } = states[status.state];
  return { tone: runaway ? "warning" : tone, headline, details };
}
