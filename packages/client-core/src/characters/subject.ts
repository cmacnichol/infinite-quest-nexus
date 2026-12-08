import type { CampaignCharacterProfile, CastCharacter, CastDetail, PlayableCharacter } from "@infinite-quest/contracts";
import type { CharacterEditorContext } from "./editor-model.js";

export type CampaignCharacterOrigin = "starting" | "startingCast" | "discovered" | "added";
export type StartingProfile = CampaignCharacterProfile & { revision: number };
/** One shape for every character an editor can open, so policies key off host and origin instead of ad-hoc contexts. */
export type CharacterSubject =
  | { host: "world"; entry: PlayableCharacter }
  | { host: "campaign"; origin: "starting"; profile: StartingProfile; detail: CastDetail | null }
  | { host: "campaign"; origin: Exclude<CampaignCharacterOrigin, "starting">; detail: CastDetail }
  | { host: "review"; origin: "added" };
export type CampaignSubject = Extract<CharacterSubject, { host: "campaign" }>;

/** World provenance alone does not make a Starting Cast Character; only an authored origin profile does. */
export function campaignOrigin(character: Pick<CastCharacter, "origin" | "originProfile">): CampaignCharacterOrigin {
  if (character.origin.kind === "protagonist") return "starting";
  if (character.originProfile) return "startingCast";
  return character.origin.kind === "manual" ? "added" : "discovered";
}

export function campaignSubject(detail: CastDetail, startingProfile?: StartingProfile | null): CampaignSubject {
  const origin = campaignOrigin(detail.character);
  if (origin !== "starting") return { host: "campaign", origin, detail };
  if (!startingProfile) throw new Error("The Starting Character needs its campaign profile.");
  return { host: "campaign", origin, profile: startingProfile, detail };
}

/** The apps hold the profile before the cast detail loads. */
export function startingSubject(profile: StartingProfile, detail: CastDetail | null = null): CampaignSubject {
  return { host: "campaign", origin: "starting", profile, detail };
}

const LEGACY_ORIGINS = { "campaign-main": "starting", "campaign-preset": "startingCast", "campaign-supporting": "discovered" } as const;

export function subjectFromLegacyContext(context: CharacterEditorContext): { host: "world" | "campaign"; origin: CampaignCharacterOrigin | null } {
  return context === "world-draft" ? { host: "world", origin: null } : { host: "campaign", origin: LEGACY_ORIGINS[context] };
}
