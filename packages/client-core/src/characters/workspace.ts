import type { CastCharacter, CharacterFilter } from "@infinite-quest/contracts";
import { campaignOrigin } from "./subject.js";

/** Accepted-turn window behind the Recent filter when a server does not report one. */
export const DEFAULT_RECENT_WINDOW_TURNS = 10;

export function recentFilterLabel(windowTurns: number | undefined): string {
  return `Recent · last ${windowTurns ?? DEFAULT_RECENT_WINDOW_TURNS} turns`;
}

/** Established observation or textual mention inside the window ending at the captured boundary. */
export function isRecentCharacter(person: Pick<CastCharacter, "lastObservedTurn" | "lastMentionedTurn">, boundaryTurn: number,
  windowTurns = DEFAULT_RECENT_WINDOW_TURNS): boolean {
  const latest = Math.max(person.lastObservedTurn, person.lastMentionedTurn ?? 0);
  return latest > 0 && latest >= Math.max(1, boundaryTurn - (windowTurns - 1));
}

/**
 * Filters derivable from roster rows alone, for servers that predate scoped filtering.
 * Review and conflict filters need server-side evidence, so they match nothing locally.
 * Ignored characters appear only under Ignored.
 */
export function matchesLocalCharacterFilter(person: CastCharacter, filter: CharacterFilter, boundaryTurn: number,
  windowTurns = DEFAULT_RECENT_WINDOW_TURNS): boolean {
  if (filter === "ignored") return person.ignored;
  if (person.ignored) return false;
  switch (filter) {
    case "main": return campaignOrigin(person) === "starting";
    case "pinned": return person.pinned;
    case "recent": return isRecentCharacter(person, boundaryTurn, windowTurns);
    case "needs_review": case "conflicts": return false;
    default: return true;
  }
}

/** Short provenance label shared by both roster renderers. */
export function characterProvenanceLabel(person: Pick<CastCharacter, "origin"> & Partial<Pick<CastCharacter, "originProfile">>): string {
  const origin = campaignOrigin({ origin: person.origin, originProfile: person.originProfile });
  // World provenance reads "From world" with or without an authored profile; only the Starting Character is relabelled.
  if (origin === "starting") return "Starting character";
  return origin === "startingCast" || person.origin.kind === "world" ? "From world" : origin === "added" ? "Added by you" : "Discovered";
}
