import { characterCompleteness, characterGuidanceText, type PlayableCharacter } from "@infinite-quest/contracts";
import { WORLD_PROFILE_FIELDS } from "./profile-fields.js";

export type WorldRosterList = "canStartAs" | "startsInStory" | "availableToStory";
export type RosterPlacement = { canStartAs: boolean; story: "starts" | "available" | "none" };
type PlacementFields = Pick<PlayableCharacter, "campaignUse" | "startingCastDefault">;
export type WorldRosterItem = { entry: PlayableCharacter; index: number; both: boolean };

const STORY_PATHS = WORLD_PROFILE_FIELDS.map((field) => field.path).filter((path) => path.startsWith("story."));

function profileValue(profile: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], profile);
}

/** Whether a profile has any story guidance. Drives the "Needs story details" label. */
export function profileHasGuidance(profile: unknown): boolean {
  return STORY_PATHS.some((path) => {
    const value = profileValue(profile, path);
    return Array.isArray(value) ? value.length > 0 : Boolean(String(value || "").trim());
  });
}

export function rosterPlacement(entry: PlayableCharacter): RosterPlacement {
  const use = entry.campaignUse ?? "playable";
  const starts = entry.startingCastDefault ?? true;
  if (use === "playable") return { canStartAs: true, story: "none" };
  return { canStartAs: use === "both", story: starts ? "starts" : "available" };
}

export function applyRosterPlacement(entry: PlayableCharacter, placement: RosterPlacement): PlacementFields {
  if (!placement.canStartAs && placement.story === "none") throw new RangeError("A character must stay in at least one list");
  if (placement.story === "none") return { campaignUse: "playable", startingCastDefault: entry.startingCastDefault ?? true };
  return { campaignUse: placement.canStartAs ? "both" : "supporting", startingCastDefault: placement.story === "starts" };
}

export function groupWorldRoster(characters: PlayableCharacter[]): Record<WorldRosterList, WorldRosterItem[]> {
  const groups: Record<WorldRosterList, WorldRosterItem[]> = { canStartAs: [], startsInStory: [], availableToStory: [] };
  characters.forEach((entry, index) => {
    const placement = rosterPlacement(entry);
    const lists: WorldRosterList[] = [];
    if (placement.canStartAs) lists.push("canStartAs");
    if (placement.story === "starts") lists.push("startsInStory");
    if (placement.story === "available") lists.push("availableToStory");
    for (const list of lists) groups[list].push({ entry, index, both: lists.length > 1 });
  });
  return groups;
}

export function addPreset(list: WorldRosterList): PlacementFields {
  if (list === "canStartAs") return { campaignUse: "playable", startingCastDefault: true };
  return { campaignUse: "supporting", startingCastDefault: list === "startsInStory" };
}

export function placementNotes(before: RosterPlacement, after: RosterPlacement): string[] {
  const notes: string[] = [];
  if (before.canStartAs !== after.canStartAs) {
    notes.push(after.canStartAs
      ? "Can be chosen as the Starting Character when a campaign is created. Mechanics apply."
      : "No longer offered as a Starting Character. Its mechanics are kept but hidden.");
  }
  if (before.story !== after.story) {
    if (after.story === "starts") notes.push("Ticked by default in a new campaign's starting cast.");
    else if (after.story === "available") notes.push("Offered, unticked, in a new campaign's starting cast.");
    else notes.push("No longer offered in the starting cast.");
  }
  return notes;
}

export function isThinWorldCharacter(entry: PlayableCharacter): boolean {
  return Boolean(String(entry.name || "").trim()) && !characterGuidanceText(entry) && !profileHasGuidance(entry.profile || {}) && !entry.profile?.unclassifiedNotes?.trim();
}

/** The quiet roster note on a character that has some details but not all. Empty for a complete or name-only one. */
export function characterExpansionNote(entry: PlayableCharacter): string {
  const { level, missing } = characterCompleteness(entry);
  return level === "needs_expansion" ? `Needs expansion: ${missing.join(", ")}` : "";
}

export function duplicateNameOf(characters: PlayableCharacter[], name: string, exceptId?: string): PlayableCharacter | null {
  const key = name.trim().toLowerCase();
  if (!key) return null;
  return characters.find((entry) => entry.id !== exceptId && String(entry.name || "").trim().toLowerCase() === key) ?? null;
}

/** The duplicate-name refusal copy, shared by every roster write path in both apps. */
export function duplicateNameMessage(other: Pick<PlayableCharacter, "name">): string {
  return `Another character is already called ${other.name.trim()}`;
}

export function worldPublishIssues(characters: PlayableCharacter[]): {
  blocking: { code: "no-starting-character"; message: string }[];
  warnings: { code: "thin-profile"; characterId: string; message: string }[];
} {
  const starters = characters.filter((entry) => rosterPlacement(entry).canStartAs);
  return {
    blocking: starters.length ? [] : [{ code: "no-starting-character", message: "Add a character to Can start as before publishing" }],
    warnings: starters.filter(isThinWorldCharacter).map((entry) => ({ code: "thin-profile" as const, characterId: entry.id, message: "Only a name so far" }))
  };
}
