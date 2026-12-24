import {
  campaignCharacterProfileSchema,
  characterProfileSchema,
  type CampaignCharacterProfile,
  type CharacterProfile,
  type PlayableCharacter,
  type WorldContent
} from "../../contracts/src/world-library.js";
import { stripMechanicsLeakage, truncateAtBoundary } from "./text.js";
import { validateCampaignEventTriggers } from "../../contracts/src/campaign-event-triggers.js";
import { castDiscoveryWorldIdentities } from "./campaign-cast-world-identities.js";
export { characterFictionAuthority, completeCharacterFictionProfile, type CharacterFictionAuthority } from "./character-fiction-authority.js";

export type CampaignCharacterSeed = {
  character: PlayableCharacter;
  rpgStats: unknown[];
  defaultTriggers: unknown[];
};

export type WorldCampaignReadinessIssueCode =
  | "no-playable-characters"
  | "no-selectable-characters"
  | "missing-character-id"
  | "duplicate-character-id"
  | "missing-character-name"
  | "missing-character-text"
  | "supporting-character-missing-guidance"
  | "supporting-character-invalid-fiction-name"
  | "supporting-character-invalid-fiction-alias"
  | "invalid-event-rule";

export type WorldCampaignReadinessIssue = {
  code: WorldCampaignReadinessIssueCode;
  message: string;
  characterIndex?: number;
  characterId?: string;
  eventIndex?: number;
  field?: string;
  length?: number;
  maximum?: number;
};

export type WorldCampaignReadinessAssessment = {
  ready: boolean;
  issues: WorldCampaignReadinessIssue[];
  warnings?: WorldCampaignReadinessIssue[];
};

function values(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function mergeNamed(shared: unknown[], characterSpecific: unknown[]): unknown[] {
  const merged = new Map<string, unknown>();
  for (const [index, value] of [...shared, ...characterSpecific].entries()) {
    const row = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
    const key = String(row.name || row.label || row.id || index).trim().toLocaleLowerCase();
    merged.set(key, value);
  }
  return [...merged.values()];
}

export function assessWorldCampaignReadiness(content: WorldContent): WorldCampaignReadinessAssessment {
  const issues: WorldCampaignReadinessIssue[] = [];
  const warnings: WorldCampaignReadinessIssue[] = [];
  const characters = content.playableCharacters;
  if (characters.length === 0) {
    issues.push({
      code: "no-playable-characters",
      message: "This world version has no playable characters."
    });
  }
  if (characters.length > 0 && resolvePlayableCharacters(content).length === 0) {
    issues.push({ code: "no-selectable-characters", message: "This world version has no selectable characters." });
  }

  const seenIds = new Set<string>();
  for (const [characterIndex, character] of characters.entries()) {
    const id = typeof character.id === "string" ? character.id.trim() : "";
    const name = typeof character.name === "string" ? character.name.trim() : "";
    const characterText = typeof character.characterText === "string" ? character.characterText.trim() : "";
    const hasProfile = character.profile ? hasCharacterProfileGuidance(character.profile) : false;

    if (!id) {
      issues.push({
        code: "missing-character-id",
        message: `Character ${characterIndex + 1} is missing an ID.`,
        characterIndex
      });
    } else if (seenIds.has(id)) {
      issues.push({
        code: "duplicate-character-id",
        message: `Character ${characterIndex + 1} has a duplicate ID.`,
        characterIndex,
        characterId: id
      });
    } else {
      seenIds.add(id);
    }

    if (!name) {
      issues.push({
        code: "missing-character-name",
        message: `Character ${characterIndex + 1} is missing a name.`,
        characterIndex,
        ...(id ? { characterId: id } : {})
      });
    }
    if (character.campaignUse !== "supporting" && !characterText && !hasProfile) {
      // A name-only Can start as character is allowed: the story writer fills in the rest (Ruling 3).
      warnings.push({
        code: "missing-character-text",
        message: `Character ${characterIndex + 1} is missing character guidance.`,
        characterIndex,
        ...(id ? { characterId: id } : {})
      });
    }
    if (character.campaignUse === "supporting") {
      if (!characterText && !hasProfile) warnings.push({ code: "supporting-character-missing-guidance", message: `Character ${characterIndex + 1} is missing character guidance.`, characterIndex, ...(id ? { characterId: id } : {}) });
    }
    if (character.campaignUse !== "playable") {
      const identity = castDiscoveryWorldIdentities({ playableCharacters: [character] })[0];
      if (!identity || identity.name !== name) warnings.push({ code: "supporting-character-invalid-fiction-name", message: `Character ${characterIndex + 1} has a name that cannot be used for character tracking.`, characterIndex, ...(id ? { characterId: id } : {}) });
      if (identity && (character.profile?.identity.aliases ?? []).some(alias => !identity.aliases.includes(alias))) warnings.push({ code: "supporting-character-invalid-fiction-alias", message: `Character ${characterIndex + 1} has an alias that cannot be used for character tracking.`, characterIndex, ...(id ? { characterId: id } : {}) });
    }
  }

  issues.push(...validateCampaignEventTriggers(content.eventTriggers).issues);
  return { ready: issues.length === 0, issues, ...(warnings.length ? { warnings } : {}) };
}

export function resolveWorldCharacters(content: WorldContent): PlayableCharacter[] {
  return content.playableCharacters;
}

export function resolvePlayableCharacters(content: WorldContent): PlayableCharacter[] {
  return resolveWorldCharacters(content).filter((character) => character.campaignUse !== "supporting");
}

export function selectPlayableCharacter(content: WorldContent, selectedCharacterId?: string): PlayableCharacter {
  const characters = resolvePlayableCharacters(content);
  if (characters.length === 0) {
    throw Object.assign(new Error("This world version has no playable characters."), { statusCode: 400 });
  }
  if (!selectedCharacterId && characters.length > 1) {
    throw Object.assign(new Error("Select a playable character for this campaign."), { statusCode: 400 });
  }
  const selected = selectedCharacterId
    ? characters.find((character) => character.id === selectedCharacterId)
    : characters[0];
  if (!selected) {
    throw Object.assign(new Error("The selected playable character does not belong to this world version."), { statusCode: 400 });
  }
  return selected;
}

export function campaignCharacterSeed(content: WorldContent, selectedCharacterId?: string): CampaignCharacterSeed {
  const character = selectPlayableCharacter(content, selectedCharacterId);
  return {
    character,
    rpgStats: mergeNamed(values(content.rpgStats), values(character.rpgStats)),
    defaultTriggers: mergeNamed(values(content.defaultTriggers), values(character.defaultTriggers))
  };
}

export function characterSnapshot(character: PlayableCharacter): Record<string, unknown> {
  const snapshot: Record<string, unknown> = { ...character };
  delete snapshot.legacy;
  return snapshot;
}

export function characterTextFromSnapshot(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  return typeof (snapshot as Record<string, unknown>).characterText === "string"
    ? String((snapshot as Record<string, unknown>).characterText).trim()
    : null;
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function nonemptyEntries(value: Record<string, unknown>): Record<string, unknown> {
  const entries: Array<[string, unknown]> = [];
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") {
      if (item.trim()) entries.push([key, item.trim()]);
      continue;
    }
    if (Array.isArray(item)) {
      const values = item.map((entry) => String(entry).trim()).filter(Boolean);
      if (values.length) entries.push([key, values]);
      continue;
    }
    const nested = objectValue(item);
    if (!nested) continue;
    const cleaned = nonemptyEntries(nested);
    if (Object.keys(cleaned).length) entries.push([key, cleaned]);
  }
  return Object.fromEntries(entries);
}

export function hasCharacterProfileGuidance(profile: CharacterProfile): boolean {
  const cleaned = nonemptyEntries(profile.story as unknown as Record<string, unknown>);
  return Object.keys(cleaned).length > 0;
}

export function campaignProfileFromCharacter(character: PlayableCharacter): CampaignCharacterProfile | null {
  if (!character.profile) return null;
  return campaignCharacterProfileSchema.parse({ name: character.name, profile: character.profile });
}

export function effectiveCampaignCharacter(
  campaignProfile: unknown,
  snapshot: unknown
): { name: string; profile: CharacterProfile | null; legacyGuidance: string } {
  const stored = campaignCharacterProfileSchema.safeParse(campaignProfile);
  const source = objectValue(snapshot);
  const snapshotProfile = characterProfileSchema.safeParse(source?.profile);
  const name = stored.success
    ? stored.data.name
    : typeof source?.name === "string" ? source.name.trim() : "";
  return {
    name,
    profile: stored.success ? stored.data.profile : snapshotProfile.success ? snapshotProfile.data : null,
    legacyGuidance: typeof source?.characterText === "string" ? source.characterText.trim() : ""
  };
}

export function characterNarrativeContext(
  campaignProfile: unknown,
  snapshot: unknown,
  maximumCharacters = 12_000,
  maximumFieldCharacters = 1_600
): Record<string, unknown> | null {
  const effective = effectiveCampaignCharacter(campaignProfile, snapshot);
  let remaining = Math.max(0, maximumCharacters);
  const boundedText = (value: unknown, fieldMaximum = maximumFieldCharacters): string => {
    if (remaining <= 0) return "";
    const sanitized = stripMechanicsLeakage(String(value || "").trim()).text;
    const bounded = truncateAtBoundary(sanitized, Math.min(fieldMaximum, remaining));
    remaining -= bounded.length;
    return bounded;
  };
  const visit = (value: unknown): unknown => {
    if (typeof value === "string") return boundedText(value);
    if (Array.isArray(value)) {
      return value.map((item) => boundedText(item, Math.min(400, maximumFieldCharacters))).filter(Boolean);
    }
    const source = objectValue(value);
    if (!source) return undefined;
    return nonemptyEntries(Object.fromEntries(Object.entries(source).map(([key, item]) => [key, visit(item)])));
  };
  const name = boundedText(effective.name, 200);
  if (effective.profile) {
    const profile = visit(effective.profile) as Record<string, unknown>;
    return nonemptyEntries({ name, ...profile });
  }
  return effective.name || effective.legacyGuidance
    ? nonemptyEntries({ name, guidance: boundedText(effective.legacyGuidance) })
    : null;
}

export function characterLegacyText(campaignProfile: unknown, snapshot: unknown): string | null {
  const effective = effectiveCampaignCharacter(campaignProfile, snapshot);
  if (!effective.profile) {
    return [effective.name, effective.legacyGuidance].filter(Boolean).join("\n\n") || null;
  }
  const sections: string[] = [effective.name];
  const append = (heading: string, values: unknown[]) => {
    const content = values.flatMap((value) => Array.isArray(value) ? value : [value])
      .map((value) => String(value || "").trim()).filter(Boolean);
    if (content.length) sections.push(`${heading}\n${content.join("\n")}`);
  };
  append("Identity", [effective.profile.identity.aliases.length ? `Aliases: ${effective.profile.identity.aliases.join(", ")}` : "", effective.profile.identity.pronouns]);
  append("Story", Object.values(effective.profile.story));
  append("Appearance", Object.values(effective.profile.appearance));
  append("Other notes", [effective.profile.unclassifiedNotes]);
  return sections.filter(Boolean).join("\n\n") || null;
}

/** Each appearance field with the label a picture reference uses, and the short one a cast list uses. */
const APPEARANCE_LABELS = [
  ["ancestryOrSpecies", "Ancestry or species", "ancestry"],
  ["apparentAge", "Apparent age", "age"],
  ["genderPresentation", "Gender presentation", "gender presentation"],
  ["build", "Build", "build"],
  ["skinOrComplexion", "Skin or complexion", "skin"],
  ["face", "Face", "face"],
  ["eyes", "Eyes", "eyes"],
  ["hair", "Hair", "hair"],
  ["distinguishingFeatures", "Distinguishing features", "marks"],
  ["clothing", "Clothing", "usually wears"],
  ["equipmentAndAccessories", "Equipment and accessories", "carries"],
  ["otherVisualDetails", "Other visual details", "details"]
] as const;
export const APPEARANCE_SHORT_LABELS: readonly string[] = APPEARANCE_LABELS.map(([, , shortLabel]) => shortLabel);
export type AppearanceEntry = Readonly<{ field: (typeof APPEARANCE_LABELS)[number][0]; label: string; shortLabel: string; value: string }>;

export function characterAppearanceEntries(profile: CharacterProfile): AppearanceEntry[] {
  return APPEARANCE_LABELS.flatMap(([field, label, shortLabel]) => {
    const stored = profile.appearance[field];
    const value = Array.isArray(stored) ? stored.join("; ") : stored;
    return value ? [{ field, label, shortLabel, value }] : [];
  });
}

export function characterVisualReference(
  campaignProfile: unknown,
  snapshot: unknown,
  maximumCharacters = 900
): string {
  const effective = effectiveCampaignCharacter(campaignProfile, snapshot);
  const profile = effective.profile;
  const appearanceValues = profile ? characterAppearanceEntries(profile).map(({ label, value }) => `${label}: ${value}`) : [];
  if (profile && appearanceValues.length === 0) return "";
  const values = profile ? [
    effective.name ? `Name: ${effective.name}` : "",
    profile.identity.aliases.length ? `Aliases: ${profile.identity.aliases.join(", ")}` : "",
    ...appearanceValues
  ] : [
    effective.name ? `Name: ${effective.name}` : "",
    effective.legacyGuidance
  ];
  const sanitized = stripMechanicsLeakage(values.filter(Boolean).join("\n")).text;
  return truncateAtBoundary(sanitized, maximumCharacters);
}
