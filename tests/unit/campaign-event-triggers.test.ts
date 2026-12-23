import { describe, expect, it } from "vitest";
import { playerEventTriggerSchema } from "../../packages/contracts/src/generation.js";
import { normalizeCampaignEventTriggers, validateCampaignEventTriggers } from "../../packages/contracts/src/campaign-event-triggers.js";

describe("campaign event trigger compatibility", () => {
  it("preserves a plain-text conditional rule for assessment and execution", () => {
    const rule = "When the gate opens, the keeper greets the traveler.\nKeep the lantern lit.";
    expect(normalizeCampaignEventTriggers([rule])).toEqual([{
      id: "world-event-1", label: "World event 1", timing: "before",
      condition: rule, effect: rule, addTextAfter: false,
      triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null
    }]);
    expect(playerEventTriggerSchema.array().safeParse(normalizeCampaignEventTriggers([rule])).success).toBe(true);
  });

  it("reserves structured IDs and retains their execution metadata across repeated reads", () => {
    const structured = {
      id: "world-event-1", label: "Keeper", timing: "after", condition: "The gate opens.",
      effect: "The keeper waves.", addTextAfter: true, triggeredCount: 2,
      lastTriggeredTurn: 7, lastTriggeredAt: "2026-08-31T00:00:00Z"
    };
    const source = ["When the bell rings, light the lantern.", structured];
    const result = normalizeCampaignEventTriggers(source);
    expect(result[0]).toMatchObject({ id: "world-event-1-2" });
    expect(result[1]).toEqual(structured);
    expect(normalizeCampaignEventTriggers(result)).toEqual(result);
    expect(source).toEqual(["When the bell rings, light the lantern.", structured]);
  });

  it("accepts historical named rules without losing their ID, effect, or metadata", () => {
    const source = [{
      id: "arrival", name: "Arrival", trigger_condition: "The traveler reaches the gate.",
      effect: "The keeper opens the gate.", triggeredCount: 2, lastTriggeredTurn: 4
    }];
    const normalized = normalizeCampaignEventTriggers(source);
    expect(normalized).toEqual([{
      id: "arrival", label: "Arrival", timing: "before",
      condition: "The traveler reaches the gate.", effect: "The keeper opens the gate.",
      triggeredCount: 2, lastTriggeredTurn: 4
    }]);
    expect(playerEventTriggerSchema.array().safeParse(normalized).success).toBe(true);
    expect(normalizeCampaignEventTriggers(normalized)).toEqual(normalized);
    expect(source[0]).toHaveProperty("name", "Arrival");
  });

  it("reads the action of a historical rule as its effect", () => {
    const source = [{
      id: "arrival", name: "Arrival", condition: "The traveler reaches the gate.",
      action: "The keeper opens the gate.", cooldownTurns: 3
    }];
    expect(validateCampaignEventTriggers(source)).toEqual({
      rules: [{
        id: "arrival", label: "Arrival", timing: "before",
        condition: "The traveler reaches the gate.", effect: "The keeper opens the gate.",
        addTextAfter: false, triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null
      }],
      issues: []
    });
    const normalized = normalizeCampaignEventTriggers(source);
    expect(normalizeCampaignEventTriggers(normalized)).toEqual(normalized);
    expect(source[0]).toHaveProperty("action", "The keeper opens the gate.");
  });

  it("gives a rule added in the editor an ID that no other rule uses", () => {
    const added = { name: "Alarm", condition: "The bell rings.", effect: "The guards arrive." };
    const source = [added, { ...added, id: "world-event-1" }, added];
    expect(validateCampaignEventTriggers(source).rules?.map(({ id }) => id)).toEqual(["world-event-1-2", "world-event-1", "world-event-3"]);
    expect(validateCampaignEventTriggers([{ ...added, id: " " }]).issues).toMatchObject([{ field: "id" }]);
  });

  it("keeps an authored effect over a historical action and still reports an empty one", () => {
    const rule = { id: "arrival", name: "Arrival", condition: "The gate opens.", action: "Old text." };
    expect(validateCampaignEventTriggers([{ ...rule, effect: "New text." }]).rules).toMatchObject([{ effect: "New text." }]);
    for (const invalid of [{ ...rule, effect: "" }, { ...rule, action: "  " }]) {
      expect(validateCampaignEventTriggers([invalid]).issues).toMatchObject([{ eventIndex: 0, field: "effect" }]);
    }
  });

  it("says how long a field is when it is over the limit, and keeps the wording for a missing one", () => {
    const rule = { id: "arrival", label: "Arrival", timing: "before", condition: "The gate opens.", effect: "The keeper waves." };
    const messages = (invalid: unknown) => validateCampaignEventTriggers([invalid]).issues.map(({ message }) => message);
    expect(validateCampaignEventTriggers([{ ...rule, effect: `  ${"x".repeat(4649)}\n` }]).issues).toEqual([{
      code: "invalid-event-rule", message: "Event rule 1's effect is 4,649 characters; the limit is 4,000.",
      eventIndex: 0, field: "effect", length: 4649, maximum: 4000
    }]);
    expect(messages({ ...rule, label: "x".repeat(301), condition: "x".repeat(4001) })).toEqual([
      "Event rule 1's label is 301 characters; the limit is 300.", "Event rule 1's condition is 4,001 characters; the limit is 4,000."
    ]);
    expect(messages({ ...rule, effect: undefined, action: "x".repeat(4001) })).toEqual(["Event rule 1's effect is 4,001 characters; the limit is 4,000."]);
    expect(messages({ ...rule, effect: " " })).toEqual(["Event rule 1 needs a valid effect."]);
    expect(messages({ ...rule, triggeredCount: 1_000_000 })).toEqual(["Event rule 1 needs a valid triggeredCount."]);
    expect(messages(null)).toEqual(["Event rule 1 is invalid."]);
    expect(validateCampaignEventTriggers([{ ...rule, effect: `${"x".repeat(4000)}  ` }]).issues).toEqual([]);
    expect(validateCampaignEventTriggers(Array(201).fill(rule)).issues).toEqual([
      { code: "invalid-event-rule", message: "This world version has too many event rules (maximum 200)." }
    ]);
  });

  it("does not silently erase unsupported or oversized authored rules", () => {
    const invalid = [null, 42, { condition: "Incomplete rule" }, "", "x".repeat(4001)];
    const result = normalizeCampaignEventTriggers(invalid);
    expect(result).toHaveLength(invalid.length);
    expect(result.slice(0, 3)).toEqual(invalid.slice(0, 3));
    expect(result[4]).toMatchObject({ effect: "x".repeat(4001) });
    expect(playerEventTriggerSchema.array().safeParse(result).success).toBe(false);
    expect(normalizeCampaignEventTriggers([])).toEqual([]);
  });
});
