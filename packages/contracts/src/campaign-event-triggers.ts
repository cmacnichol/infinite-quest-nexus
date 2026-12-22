import { playerEventTriggerSchema } from "./generation.js";

export type CampaignEventRuleIssue = Readonly<{
  code: "invalid-event-rule";
  message: string;
  eventIndex?: number;
  field?: string;
}>;

export const MAX_CAMPAIGN_EVENT_RULES = 200;
export const TOO_MANY_EVENT_RULES_MESSAGE = `This world version has too many event rules (maximum ${MAX_CAMPAIGN_EVENT_RULES}).`;

const RULE_FIELDS = new Set(["id", "label", "timing", "condition", "effect", "addTextAfter", "triggeredCount", "lastTriggeredTurn", "lastTriggeredAt"]);

export function validateCampaignEventTriggers(value: readonly unknown[]) {
  const parsed = playerEventTriggerSchema.array().max(MAX_CAMPAIGN_EVENT_RULES).safeParse(normalizeCampaignEventTriggers(value));
  if (parsed.success) return { rules: parsed.data, issues: [] as CampaignEventRuleIssue[] };
  const issues = parsed.error.issues.slice(0, 5).map((issue): CampaignEventRuleIssue => {
    const eventIndex = typeof issue.path[0] === "number" ? issue.path[0] : undefined;
    const field = typeof issue.path[1] === "string" && RULE_FIELDS.has(issue.path[1]) ? issue.path[1] : undefined;
    return {
      code: "invalid-event-rule",
      message: eventIndex === undefined
        ? TOO_MANY_EVENT_RULES_MESSAGE
        : `Event rule ${eventIndex + 1}${field ? ` needs a valid ${field}` : " is invalid"}.`,
      ...(eventIndex === undefined ? {} : { eventIndex }),
      ...(field ? { field } : {})
    };
  });
  return { rules: null, issues };
}

/** Read the older rule shapes: `name`, `trigger_condition` and `action`, and rules without an ID.
 * Retain a text rule as both condition and effect rather than guessing how to split it.
 * Unsupported entries remain visible to the caller's validation boundary.
 */
export function normalizeCampaignEventTriggers(value: readonly unknown[]): unknown[] {
  const usedIds = new Set(value.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || !("id" in entry) || typeof entry.id !== "string") return [];
    return [entry.id.trim()];
  }));
  const unusedId = (index: number): string => {
    const baseId = `world-event-${index + 1}`;
    let id = baseId;
    for (let suffix = 2; usedIds.has(id); suffix += 1) id = `${baseId}-${suffix}`;
    usedIds.add(id);
    return id;
  };
  return value.map((entry, index) => {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const rule = entry as Record<string, unknown>;
      if ("name" in rule || "trigger_condition" in rule || "action" in rule) {
        const { name, trigger_condition: legacyCondition, action: legacyEffect, ...rest } = rule;
        return {
          ...rest,
          id: rule.id ?? unusedId(index),
          label: rule.label ?? name,
          condition: rule.condition ?? legacyCondition,
          effect: rule.effect ?? legacyEffect,
          timing: rule.timing ?? "before"
        };
      }
      return entry;
    }
    if (typeof entry !== "string") return entry;
    return {
      id: unusedId(index), label: `World event ${index + 1}`, timing: "before",
      condition: entry.trim(), effect: entry.trim(), addTextAfter: false,
      triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null
    };
  });
}
