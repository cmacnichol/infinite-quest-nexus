import { characterProfileSchema, type CharacterProfile } from "../../packages/contracts/src/world-library.js";

/** Fields that a complete generated character may leave empty. */
const MAY_STAY_EMPTY = new Set(["aliases", "otherGuidance", "otherVisualDetails"]);

/** A simulated answer needs a value in every field, or the application asks the provider once more. Fills what `profile` leaves empty. */
export function completeProfile(profile: unknown = {}): CharacterProfile {
  const complete = characterProfileSchema.parse(profile);
  for (const section of [complete.identity, complete.story, complete.appearance] as Record<string, unknown>[]) {
    for (const [name, value] of Object.entries(section)) {
      if (MAY_STAY_EMPTY.has(name)) continue;
      if (Array.isArray(value) ? !value.length : !value) section[name] = Array.isArray(value) ? [`Generated ${name}`] : `Generated ${name}`;
    }
  }
  return complete;
}
