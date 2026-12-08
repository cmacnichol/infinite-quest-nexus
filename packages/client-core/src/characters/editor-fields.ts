import { PROFILE_FIELDS, SUPPORTING_FIELDS, type ProfileFieldDescriptor } from "./profile-fields.js";
import type { CampaignCharacterOrigin } from "./subject.js";

/** The single field list for an editor host and character origin; every editor derives its fields from here. */
export function editorFieldsFor(host: "world" | "campaign" | "review", origin: CampaignCharacterOrigin | null): readonly ProfileFieldDescriptor[] {
  if (host === "review" || origin === "discovered" || origin === "added") return [PROFILE_FIELDS[0]!, PROFILE_FIELDS[1]!, ...SUPPORTING_FIELDS];
  if (origin === "startingCast") return [...PROFILE_FIELDS, ...SUPPORTING_FIELDS.filter((field) => field.path.startsWith("state.") || field.path === "appearance.description")];
  return PROFILE_FIELDS;
}
