import type { CastCharacter, CharacterFilter } from "@infinite-quest/contracts";
import type { CharacterPolicyContext } from "./field-policy.js";
import { STATUS_FIELD } from "./profile-fields.js";
import { castRosterRow } from "./roster-presentation.js";
import { campaignOrigin } from "./subject.js";
import { recentFilterLabel } from "./workspace.js";

export type CardBadge = { kind: "started" | "pointOfView" | "status" | "pinned" | "needsReview" | "conflict"; label: string };
export type CharacterCard = { id: string; name: string; initials: string; photoAssetId: string | null; role: string; badges: CardBadge[]; lastSeen: string };
export type CardAttention = { reviewCount?: number; conflictCount?: number; review?: boolean; conflict?: boolean };

/** First letter of the first two words, upper-cased; "?" for an empty name. */
export function initialsOf(name: string): string {
  const letters = name.trim().split(/\s+/u).filter(Boolean).slice(0, 2).map((word) => Array.from(word)[0]!.toUpperCase());
  return letters.length ? letters.join("") : "?";
}

const withCount = (label: string, count: number | undefined) => (count != null ? `${label} (${count})` : label);

export function characterCard(character: CastCharacter, attention: CardAttention | undefined, context: CharacterPolicyContext): CharacterCard {
  const isStarting = campaignOrigin(character) === "starting";
  const badges: CardBadge[] = [];
  if (isStarting) badges.push({ kind: "started", label: "Started as" });
  // pointOfViewCharacterId null means the Starting Character (ADR 0046).
  const holdsPointOfView = isStarting
    ? context.pointOfViewCharacterId === null || context.pointOfViewCharacterId === character.id
    : context.pointOfViewCharacterId === character.id;
  if (holdsPointOfView) badges.push({ kind: "pointOfView", label: "Point of view" });
  const status = character.profile["state.status"];
  if (typeof status === "string" && status && status !== "alive") {
    badges.push({ kind: "status", label: STATUS_FIELD.options.find((option) => option.value === status)?.label ?? status });
  }
  if (character.pinned) badges.push({ kind: "pinned", label: "Pinned" });
  if (attention?.review || attention?.reviewCount) badges.push({ kind: "needsReview", label: withCount("Needs review", attention.reviewCount) });
  if (attention?.conflict || attention?.conflictCount) badges.push({ kind: "conflict", label: withCount("Conflict", attention.conflictCount) });
  const role = character.profile["story.role"];
  return { id: character.id, name: character.name, initials: initialsOf(character.name), photoAssetId: character.photo?.assetId ?? null,
    role: typeof role === "string" && role.trim() ? role : "No role", badges, lastSeen: castRosterRow(character).lastSeen };
}

/** Filter chips replace the Filter select. There is no Main chip; Removed needs the cast lifecycle. */
export function characterFilterChips(recentWindow: number | undefined, lifecycle: boolean): { value: CharacterFilter; label: string }[] {
  const chips: { value: CharacterFilter; label: string }[] = [
    { value: "all", label: "All" }, { value: "recent", label: recentFilterLabel(recentWindow) }, { value: "pinned", label: "Pinned" },
    { value: "needs_review", label: "Needs review" }, { value: "conflicts", label: "Conflicts" }, { value: "ignored", label: "Ignored" }
  ];
  if (lifecycle) chips.push({ value: "removed", label: "Removed" });
  return chips;
}
