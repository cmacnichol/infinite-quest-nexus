import { worldPointOfViewEligible, type PlayableCharacter } from "@infinite-quest/contracts";

type Use = PlayableCharacter["campaignUse"];

/** What the world editors' Available as point of view box shows without a choice: the stored value, else the default for the list. */
export function shownPointOfView(stored: boolean | undefined, campaignUse: Use): boolean {
  return stored ?? worldPointOfViewEligible({ campaignUse });
}

/**
 * The value to write for the box, or "omit" to send no key. A box that matches the shown value is not a choice: it writes
 * the stored value, or nothing when the entry has none. A box that differs from it is the author's choice and is written.
 * Both world editors use this, so an untouched character round-trips byte-identical.
 */
export function pointOfViewToWrite(stored: boolean | undefined, checked: boolean, campaignUse: Use): boolean | "omit" {
  if (checked !== shownPointOfView(stored, campaignUse)) return checked;
  return stored ?? "omit";
}

/** The box after a move between lists: it follows the new default unless the author had made a choice, which is kept. */
export function pointOfViewAfterMove(stored: boolean | undefined, checked: boolean, from: Use, to: Use): boolean {
  return checked === shownPointOfView(stored, from) ? shownPointOfView(stored, to) : checked;
}
