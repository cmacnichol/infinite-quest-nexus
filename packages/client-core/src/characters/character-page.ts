import { CHARACTER_ACTIONS, actionPolicy, isPointOfViewCharacter, type ActionPolicy } from "./action-policy.js";
import { MECHANICS_PATH, subjectFieldPolicies, type CharacterPolicyContext, type FieldPolicy } from "./field-policy.js";
import type { CharacterSectionName } from "./profile-fields.js";
import { buildSubjectSheet, type CharacterField } from "./sheet.js";
import type { CampaignCharacterOrigin, CampaignSubject } from "./subject.js";

export type PageBadge = { kind: "started" | "pointOfView" | "pinned" | "ignored" | "removed"; label: string };
export type PageSummary = { name: string; origin: CampaignCharacterOrigin; badges: PageBadge[]; status: string | null; situationAsOfTurn: number | null };
export type PageField = CharacterField & { policy: FieldPolicy };
export type PageSection = { name: CharacterSectionName; fields: PageField[]; editable: boolean; lockedReason: string | null };
export type CharacterPage = { summary: PageSummary; sections: PageSection[]; actions: ActionPolicy[] };

function badgesFor(subject: CampaignSubject, context: CharacterPolicyContext): PageBadge[] {
  const badges: PageBadge[] = [];
  if (subject.origin === "starting") badges.push({ kind: "started", label: "Started as" });
  if (isPointOfViewCharacter(subject, context)) badges.push({ kind: "pointOfView", label: "Point of view" });
  const character = subject.detail?.character;
  if (character?.pinned) badges.push({ kind: "pinned", label: "Pinned" });
  if (character?.ignored) badges.push({ kind: "ignored", label: "Ignored" });
  if (character?.removed) badges.push({ kind: "removed", label: "Removed" });
  return badges;
}

/** A section is editable when any field is; a save that spans write targets is split by the write router. */
function pageSection(name: CharacterSectionName, fields: PageField[]): PageSection {
  const editable = fields.filter((field) => field.policy.editable);
  return { name, fields, editable: editable.length > 0, lockedReason: editable.length ? null : fields[0]?.policy.lockedReason ?? null };
}

export function buildCharacterPage(subject: CampaignSubject, context: CharacterPolicyContext): CharacterPage {
  const sheet = buildSubjectSheet(subject);
  const policies = new Map(subjectFieldPolicies(subject, context).map((policy) => [policy.path, policy]));
  // Stats are campaign-owned; the apps render them into this placeholder.
  const mechanics: PageSection[] = policies.get(MECHANICS_PATH)?.visible ? [{ name: "Mechanics", fields: [], editable: false, lockedReason: null }] : [];
  const sections = sheet.sections.flatMap(({ name, fields }) => {
    const visible = fields.flatMap((field) => {
      const policy = policies.get(field.path);
      return policy?.visible ? [{ ...field, policy }] : [];
    });
    return visible.length ? [pageSection(name, visible)] : [];
  }).concat(mechanics);
  const situationTurns = sections.filter((item) => item.name === "Current situation").flatMap((item) => item.fields)
    .flatMap((field) => [field.observedTurn, field.editTurn]).filter((turn): turn is number => turn !== null);
  return {
    summary: { name: sheet.name, origin: sheet.origin, badges: badgesFor(subject, context), status: subject.detail?.character.profile["state.status"] ?? null,
      situationAsOfTurn: situationTurns.length ? Math.max(...situationTurns) : null },
    sections,
    actions: CHARACTER_ACTIONS.map((action) => actionPolicy(subject, action, context)).filter((policy) => policy.visible)
  };
}

/** The page header's one line: where and how the character was last seen, or null before a cast record exists. */
export function situationLine(subject: CampaignSubject): string | null {
  const character = subject.detail?.character;
  if (!character) return null;
  const parts = [character.profile["state.location"], character.profile["state.condition"]].map((value) => value?.trim() ?? "").filter(Boolean);
  return parts.length ? `${parts.join(" · ")}, as of turn ${character.lastObservedTurn}` : `Last seen turn ${character.lastObservedTurn}`;
}
