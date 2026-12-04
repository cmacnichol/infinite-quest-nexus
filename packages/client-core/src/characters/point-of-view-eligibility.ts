import { worldPointOfViewEligible, type PlayableCharacter } from "@infinite-quest/contracts";

type Use = PlayableCharacter["campaignUse"];

/** The author's explicit Available as point of view choice, or null when the box shows the default. */
export type PointOfViewChoice = boolean | null;

/**
 * What the world editors' box shows: the author's choice, else the stored value, else the default for the list.
 * A move between lists never changes a choice; only a click on the box does (pointOfViewChoiceFromBox).
 */
export function shownPointOfView(stored: boolean | undefined, campaignUse: Use, choice: PointOfViewChoice = null): boolean {
  return choice ?? stored ?? worldPointOfViewEligible({ campaignUse });
}

/** The choice after a click: a box that matches the value shown without a choice clears it; any other value is the choice. */
export function pointOfViewChoiceFromBox(stored: boolean | undefined, checked: boolean, campaignUse: Use): PointOfViewChoice {
  return checked === shownPointOfView(stored, campaignUse) ? null : checked;
}

/**
 * The value to write, or "omit" to send no key: the choice, else the stored value, else nothing. Both world editors use this,
 * so an untouched character round-trips byte-identical.
 */
export function pointOfViewToWrite(stored: boolean | undefined, choice: PointOfViewChoice): boolean | "omit" {
  return choice ?? stored ?? "omit";
}

/** The choice carried by a written value (as kept in an editor's draft), so a re-rendered editor shows it. */
export function pointOfViewChoiceOf(stored: boolean | undefined, written: boolean | undefined): PointOfViewChoice {
  return written === undefined || written === stored ? null : written;
}
