import { editingLockReason, generationLockReason, type CharacterPolicyContext } from "./field-policy.js";
import type { CharacterSubject } from "./subject.js";

/** The order pages list actions in. */
export const CHARACTER_ACTIONS = ["pin", "ignore", "remove", "restore", "merge", "undoMerge", "promote", "addToWorldDraft"] as const;
export type CharacterAction = (typeof CHARACTER_ACTIONS)[number];
export type ActionPolicy = { action: CharacterAction; visible: boolean; enabled: boolean; reason: string | null };

/** The Starting Character is the Point-of-View Character when no other character holds that role (ADR 0046). */
export function isPointOfViewCharacter(subject: CharacterSubject, context: CharacterPolicyContext): boolean {
  if (subject.host !== "campaign") return false;
  const { pointOfViewCharacterId } = context;
  if (subject.origin === "starting") return pointOfViewCharacterId === null || pointOfViewCharacterId === subject.detail?.character.id;
  return pointOfViewCharacterId === subject.detail.character.id;
}

function isVisible(subject: CharacterSubject, action: CharacterAction, context: CharacterPolicyContext): boolean {
  if (subject.host !== "campaign") return false;
  // The server refuses Pin on the Starting Character whatever the Point-of-View Character is, so no context makes it visible.
  if (subject.origin === "starting") return false;
  const { removed, mergedIntoCharacterId } = subject.detail.character;
  if (action === "restore") return Boolean(removed);
  if (action === "undoMerge") return Boolean(mergedIntoCharacterId);
  if (removed || mergedIntoCharacterId) return false;
  return action !== "pin" || !isPointOfViewCharacter(subject, context);
}

/** Origin and state decide what is visible; only the editing and generation locks disable it (Restore and Undo merge stay enabled). */
export function actionPolicy(subject: CharacterSubject, action: CharacterAction, context: CharacterPolicyContext): ActionPolicy {
  const visible = isVisible(subject, action, context);
  const reason = visible ? (editingLockReason(context) ?? generationLockReason(context)) : null;
  return { action, visible, enabled: visible && reason === null, reason };
}
