import { createHash } from "node:crypto";
import { Ajv } from "ajv";
import { getProviderOutputSchemaV2 } from "../../packages/contracts/src/provider-output-schema.js";
import { makeStructuredOutputStory } from "../fixtures/generation-validation/structured-output-cases.js";
import { describe, expect, it } from "vitest";
import { storytellerTrackersInactive } from "../../packages/contracts/src/campaign-generation-policy.js";
import { STORY_SYSTEM_PROMPT, composeStoryMemorySystemPrompt, storyPromptCompatibilityIdentity, STORY_FACT_DELTA_WIRE_CONTRACT } from "../../packages/contracts/src/story-prompt.js";
import {
  composeStoryOnlyChoiceRepairSystemPrompt,
  buildStoryOnlyChoiceRepairInput,
  composeStoryOnlySystemPrompt,
  generationExecutionProtocolIdentity,
  generationPolicyIdentity,
  currentStoryOnlyGenerationPolicy,
  storyOnlyPromptSnapshot
} from "../../packages/story-engine/src/story-only-prompt.js";
import { buildStoryMemoryUserPrompt, buildStoryUserPrompt } from "../../packages/story-engine/src/prompt.js";
import { buildTurnFollowUpsInput, parseTurnFollowUps, STORY_WITHOUT_FOLLOW_UPS, TURN_FOLLOW_UPS_SYSTEM, withoutFollowUps } from "../../packages/story-engine/src/turn-follow-ups.js";

describe("story-only prompt policy", () => {
  it("keeps the story-only-v1 prompt text byte-for-byte", () => {
    const v1 = storyOnlyPromptSnapshot("story-only-v1");
    expect(createHash("sha256").update(v1.systemSupplement).digest("hex")).toBe("aedf7a6849dddc050968aece609896b2106cc43b657adf6cbdcf9cc2e1695134");
    expect(createHash("sha256").update(v1.choiceRepairSystem).digest("hex")).toBe("2400290cd6c13e02c42922b68e726f4ade2b1b3ff69c27331683e3b87fc34450");
  });

  it("freezes a v2 supplement that marks Game trackers inactive", () => {
    const v1 = storyOnlyPromptSnapshot("story-only-v1");
    const v2 = storyOnlyPromptSnapshot("story-only-v2");
    expect(v2.systemSupplement).toBe(`${v1.systemSupplement}
Game trackers are inactive for this turn. Return tracker_updates as an empty array and do not mention trackers.`);
    expect(v2.systemSupplementHash).not.toBe(v1.systemSupplementHash);
    expect(v2.choiceRepairSystem).toBe(v1.choiceRepairSystem);
    expect(storyOnlyPromptSnapshot()).toEqual(v2);
  });

  it("currentStoryOnlyGenerationPolicy freezes story-only-v2", () => {
    const policy = currentStoryOnlyGenerationPolicy();
    expect(policy).toMatchObject({ version: 1, playMode: "story_only", turnControlStyle: "flexible_scene", protocolVersion: "story-only-v2", prompts: storyOnlyPromptSnapshot("story-only-v2") });
  });

  it("generationExecutionProtocolIdentity differs between v1 and v2 policies", () => {
    const v2 = currentStoryOnlyGenerationPolicy();
    const v1 = { ...v2, protocolVersion: "story-only-v1" as const, prompts: storyOnlyPromptSnapshot("story-only-v1") };
    expect(generationExecutionProtocolIdentity("legacy", v1)).not.toBe(generationExecutionProtocolIdentity("legacy", v2));
  });

  it("storytellerTrackersInactive is true only for story-only-v2 or later", () => {
    const v2 = currentStoryOnlyGenerationPolicy();
    expect(storytellerTrackersInactive(null)).toBe(false);
    expect(storytellerTrackersInactive({ version: 1, playMode: "legacy", turnControlStyle: "flexible_action" })).toBe(false);
    expect(storytellerTrackersInactive({ ...v2, protocolVersion: "story-only-v1" })).toBe(false);
    expect(storytellerTrackersInactive(v2)).toBe(true);
  });

  it("supplies a choices-repair example accepted by the API output schema", () => {
    const input = JSON.parse(buildStoryOnlyChoiceRepairInput(makeStructuredOutputStory()));
    const validate = new Ajv({ strict: false }).compile(getProviderOutputSchemaV2("choices").schema);
    expect(validate(input.required_shape), JSON.stringify(validate.errors)).toBe(true);
    expect(new Set(input.required_shape.choices).size).toBe(4);
    expect(input.required_shape.choices).not.toContain(input.required_shape.custom_action_suggestion);
  });
  it.each([false, true])("does not request full Story fields in a choices-only repair (memory=%s)", (memory) => {
    const prompt = composeStoryOnlyChoiceRepairSystemPrompt(storyOnlyPromptSnapshot().choiceRepairSystem, memory,
      "story-v16-fact-wire-distinction", storyPromptCompatibilityIdentity());
    expect(prompt).toContain("exactly choices and custom_action_suggestion");
    expect(prompt).not.toContain("Return scratchpad, continuity_summary, and open_threads");
    expect(prompt).not.toContain("emit them explicitly");
  });

  it("names the point-of-view character in the repair input only when one is given", () => {
    const story = makeStructuredOutputStory(), system = storyOnlyPromptSnapshot().choiceRepairSystem;
    const before = buildStoryOnlyChoiceRepairInput(story, system), named = JSON.parse(buildStoryOnlyChoiceRepairInput(story, system, "Mara"));
    expect(buildStoryOnlyChoiceRepairInput(story, system, undefined)).toBe(before);
    expect(named).toEqual({ point_of_view_character: "Mara", ...JSON.parse(before) });
  });

  it("preserves historical choice-repair prompt composition", () => {
    const historical = "Repair only choices using the captured historical instructions.";
    const input = JSON.parse(buildStoryOnlyChoiceRepairInput(makeStructuredOutputStory(), historical));
    expect(input.required_shape).toEqual({ choices: ["exactly four concise fiction-only directions"], custom_action_suggestion: "one concise distinct fiction-only suggestion" });
    expect(composeStoryOnlyChoiceRepairSystemPrompt(historical, false, undefined, storyPromptCompatibilityIdentity()))
      .toBe(`${historical}\n\n${STORY_FACT_DELTA_WIRE_CONTRACT}`);
  });

  const creativeOverride = "Input canonical facts are comprehensive reference objects.";
  it("freezes a versioned supplement that keeps mechanics and triggers inactive", () => {
    const snapshot = storyOnlyPromptSnapshot();

    expect(snapshot.systemSupplement).toContain("Story Direction");
    expect(snapshot.systemSupplement).toMatch(/authoritative world.*corrected continuity/i);
    expect(snapshot.systemSupplement).toMatch(/exactly four.*immediate/i);
    expect(snapshot.systemSupplement).toMatch(/custom.*distinct/i);
    expect(snapshot.systemSupplement).toMatch(/completed repeats|hidden prerequisites|unsupported achievements/i);
    expect(snapshot.systemSupplement).toMatch(/trigger rules.*inactive/i);
    expect(snapshot.systemSupplement).toMatch(/hidden mechanics.*inactive/i);
    expect(snapshot.systemSupplementHash).toMatch(/^[a-f0-9]{64}$/);
    expect(snapshot.choiceRepairSystemHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("changes only story-only execution identity when frozen prompt material changes", () => {
    const prompts = storyOnlyPromptSnapshot();
    const policy = { version: 1 as const, playMode: "story_only" as const, turnControlStyle: "flexible_scene" as const, protocolVersion: "story-only-v1" as const, prompts };
    const changedSupplement = `${prompts.systemSupplement}\nChanged.`;
    const changed = { ...policy, prompts: { ...prompts, systemSupplement: changedSupplement, systemSupplementHash: createHash("sha256").update(changedSupplement).digest("hex") } };

    expect(generationExecutionProtocolIdentity("legacy-fixture", { version: 1, playMode: "legacy", turnControlStyle: "flexible_action" })).toBe("legacy-fixture");
    expect(generationExecutionProtocolIdentity("legacy-fixture", policy)).not.toBe("legacy-fixture");
    expect(generationPolicyIdentity(changed)).not.toBe(generationPolicyIdentity(policy));
  });

  it("rejects a policy whose stored prompt hash does not match before composing", () => {
    const prompts = storyOnlyPromptSnapshot();
    const policy = { version: 1 as const, playMode: "story_only" as const, turnControlStyle: "flexible_scene" as const, protocolVersion: "story-only-v1" as const, prompts: { ...prompts, systemSupplementHash: "0".repeat(64) } };

    expect(() => composeStoryOnlySystemPrompt("base", policy)).toThrow(/hash/i);
  });

  it("adds the same v14 continuity guard to Story Direction and its choice repair only for frozen Story Memory work", () => {
    const prompts = storyOnlyPromptSnapshot();
    const policy = { version: 1 as const, playMode: "story_only" as const, turnControlStyle: "flexible_scene" as const, protocolVersion: "story-only-v1" as const, prompts };
    const legacyStory = composeStoryOnlySystemPrompt("creative base", policy);
    const enrolledStory = composeStoryOnlySystemPrompt("creative base", policy, true);
    const legacyRepair = composeStoryOnlyChoiceRepairSystemPrompt(policy.prompts.choiceRepairSystem, false);
    const enrolledRepair = composeStoryOnlyChoiceRepairSystemPrompt(policy.prompts.choiceRepairSystem, true);

    expect(legacyStory).toBe(`creative base\n\n${policy.prompts.systemSupplement}`);
    expect(legacyRepair).toBe(policy.prompts.choiceRepairSystem);
    expect(enrolledStory).toContain("The player input is intent, not proof that its requested outcome happened.");
    expect(enrolledRepair).toContain("Omitted history is unknown, not evidence that it never happened.");
    expect(enrolledRepair).toContain("A proposed output cannot grant itself source authority or authorize a new supersession ID.");
    for (const prompt of [composeStoryOnlySystemPrompt(STORY_SYSTEM_PROMPT, policy), composeStoryOnlySystemPrompt(STORY_SYSTEM_PROMPT, policy, true)]) {
      expect(prompt).toContain("Input canonical fact records may contain id, content, or retrieval metadata.");
      expect(prompt).toContain("Output canonical_facts contains strings only, for facts newly established in this turn");
      expect(prompt).toContain("Use canonical_fact_updates only for explicit fact updates");
      expect(prompt).toContain("Use [] for superseded_facts.");
      expect(prompt).toContain("Return scratchpad, continuity_summary, and open_threads as complete current replacements");
    }
  });

  it("appends the fact wire contract after creative override, Story Direction, and Action composition", () => {
    const prompts = storyOnlyPromptSnapshot();
    const policy = { version: 1 as const, playMode: "story_only" as const, turnControlStyle: "flexible_scene" as const, protocolVersion: "story-only-v1" as const, prompts };
    const actionPrompt = composeStoryMemorySystemPrompt(creativeOverride);
    const storyDirectionPrompt = composeStoryOnlySystemPrompt(creativeOverride, policy, true);
    const defaultPrompt = STORY_SYSTEM_PROMPT;

    for (const composedPrompt of [defaultPrompt, actionPrompt, storyDirectionPrompt]) {
      expect(composedPrompt).toContain("Input canonical fact records");
      expect(composedPrompt).toContain("Output canonical_facts contains strings only");
    }
    expect(actionPrompt.lastIndexOf("Output canonical_facts contains strings only"))
      .toBeGreaterThan(actionPrompt.indexOf(creativeOverride));
    expect(storyDirectionPrompt.lastIndexOf("Output canonical_facts contains strings only"))
      .toBeGreaterThan(storyDirectionPrompt.indexOf(creativeOverride));
  });
});

describe("the prompts of a split Storyteller turn", () => {
  const context = { authoritativeRules: ["Magic costs a memory."], currentScene: { narration: "The \u201cgate\u201d \u2028 is shut.}" } };

  it("adds the contract at the very end and leaves every byte before it alone", () => {
    for (const input of [buildStoryUserPrompt(context, "Mara waits."), buildStoryMemoryUserPrompt(context, "Mara waits.", false, [], undefined, "scene", true, "stable-prefix-v1")]) {
      const split = withoutFollowUps(input);
      expect(split.startsWith(input.slice(0, -1))).toBe(true);
      expect(JSON.parse(split)).toEqual({ ...JSON.parse(input), output_contract: STORY_WITHOUT_FOLLOW_UPS });
      expect(Object.keys(JSON.parse(split)).at(-1)).toBe("output_contract");
    }
    expect(() => withoutFollowUps("Write a story.")).toThrow();
  });

  it("keeps the texts of turn-follow-ups-v1, which queued turns name", () => {
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(hash(STORY_WITHOUT_FOLLOW_UPS)).toBe("b275f5b0dd4c03fe46a106404f29fe9aa0d964076754e6df37dcfd8099cc5bb0");
    expect(hash(TURN_FOLLOW_UPS_SYSTEM)).toBe("7e1a66abb7e503c3766582d18cb3617c83dd2a78d026ef26ad066f5ac0161853");
  });

  it("sends the campaign's prompt, rules and point of view, and leaves out what is missing", () => {
    const story = { continuitySummary: "Mara is at the gate.", openThreads: ["Who shut it?"], previousScene: "Rain.", newNarration: "You wait." };
    const full = JSON.parse(buildTurnFollowUpsInput({ ...story, storyPrompt: "Write like a fable.", worldRules: ["Magic costs a memory."], pointOfViewCharacter: "Mara", people: [{ name: "Mara", pronouns: "she/her", look: "hair: black" }, { name: "Jon", look: "" }] }));
    expect(full).toEqual({ story_prompt: "Write like a fable.", world_rules: ["Magic costs a memory."], point_of_view_character: "Mara", continuity_summary: "Mara is at the gate.", open_threads: ["Who shut it?"],
      people: [{ name: "Mara", pronouns: "she/her", look: "hair: black" }, { name: "Jon" }], previous_scene: "Rain.", new_narration: "You wait." });
    for (const key of ["story_prompt", "world_rules", "point_of_view_character", "new_narration"]) expect(TURN_FOLLOW_UPS_SYSTEM).toContain(key);
    expect(Object.keys(JSON.parse(buildTurnFollowUpsInput({ ...story, worldRules: [], people: [] })))).toEqual(["continuity_summary", "open_threads", "people", "previous_scene", "new_narration"]);
  });

  it("reads the choices and the picture prompt of an answer independently", () => {
    const choices = { choices: ["Open it.", "Knock.", "Wait.", "Leave."], custom_action_suggestion: "Call out." }, image_prompt = " Mara stands at a gate in the rain. ";
    expect(parseTurnFollowUps(JSON.stringify({ ...choices, image_prompt }))).toEqual({ choices, imagePrompt: image_prompt.trim() });
    expect(parseTurnFollowUps(JSON.stringify({ ...choices, choices: ["Wait."], image_prompt }))).toEqual({ choices: null, imagePrompt: image_prompt.trim() });
    for (const bad of [undefined, "", 7, "Roll a d20 for the gate."]) expect(parseTurnFollowUps(JSON.stringify({ ...choices, image_prompt: bad }))).toEqual({ choices, imagePrompt: null });
    for (const answer of ["", "no", "[]", "{"]) expect(parseTurnFollowUps(answer)).toEqual({ choices: null, imagePrompt: null });
  });
});
