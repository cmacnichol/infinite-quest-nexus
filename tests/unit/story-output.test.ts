import { describe, expect, it } from "vitest";
import { decryptCredential, encryptCredential } from "../../packages/story-engine/src/credentials.js";
import {
  extractPartialNarration,
  mechanicsLeakFields,
  parseHistoricalStoryOutput,
  parseStoryOutput
} from "../../packages/story-engine/src/output.js";
import {
  buildStoryMemoryUserPrompt,
  buildStoryUserPrompt,
  STORY_MEMORY_PROMPT_PROTOCOL_VERSION,
  STORY_PROMPT_PROTOCOL_VERSION,
  STORY_SYSTEM_PROMPT
} from "../../packages/story-engine/src/prompt.js";

function story(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    narration: "Location Alpha opens and Marker One becomes visible.",
    choices: ["Enter Location Alpha.", "Call Test Character.", "Inspect Marker One.", "Wait."],
    custom_action_suggestion: "Inspect Object Delta.",
    scratchpad: "Private synthetic continuity marker.",
    tracker_updates: [],
    image_prompt: "Synthetic Location Alpha with Marker One visible.",
    continuity_summary: "Object Delta is visible at Location Alpha.",
    canonical_facts: ["Marker One is visible."],
    superseded_facts: [],
    canonical_fact_updates: [],
    open_threads: ["Determine what Marker One indicates."],
    ...overrides
  });
}

describe("story output integrity", () => {
  it("keeps the first four valid provider choices without changing other fields or raw output", () => {
    const original = JSON.parse(story());
    const raw = JSON.stringify({ ...original, choices: [...original.choices, "Study the doorway.", "Return home."] });
    const result = parseStoryOutput(raw);
    expect(result).toMatchObject({ ok: true, story: original });
    expect(JSON.parse(raw).choices).toHaveLength(6);
  });

  it.each([null, "", "x".repeat(2001), "Roll a d20."])("does not hide an invalid surplus choice (%s)", (extra) => {
    const original = JSON.parse(story());
    expect(parseStoryOutput(story({ choices: [...original.choices, extra] })).ok).toBe(false);
  });

  it.each([
    { narration: "Roll a d20." },
    { canonical_facts: "invalid" },
    { custom_action_suggestion: "" },
    { scratchpad: undefined }
  ])("does not bypass other validation when trimming choices (%j)", (invalid) => {
    const original = JSON.parse(story());
    expect(parseStoryOutput(story({ ...invalid, choices: [...original.choices, "Study the doorway."] })).ok).toBe(false);
  });

  it("accepts a complete fiction-only story object", () => {
    const result = parseStoryOutput(`\`\`\`json\n${story()}\n\`\`\``);
    expect(result.ok).toBe(true);
  });

  it("requires an explicit replacement scratchpad instead of silently clearing continuity", () => {
    const parsed = JSON.parse(story());
    delete parsed.scratchpad;
    const result = parseStoryOutput(JSON.stringify(parsed));
    expect(result).toMatchObject({ ok: false, code: "invalid_schema" });
  });

  it("accepts omitted Chronicle metadata only through the named historical parser", () => {
    const incomplete = JSON.parse(story());
    delete incomplete.continuity_summary;
    delete incomplete.canonical_facts;
    delete incomplete.superseded_facts;
    delete incomplete.open_threads;
    expect(parseStoryOutput(JSON.stringify(incomplete))).toMatchObject({ ok: false, code: "invalid_schema" });
    const result = parseHistoricalStoryOutput(JSON.stringify(incomplete), {
      continuitySummary: "Earlier campaign continuity remains authoritative.",
      openThreads: ["Resolve the existing mystery."]
    });
    expect(result).toMatchObject({
      ok: true,
      story: {
        continuity_summary: "Earlier campaign continuity remains authoritative.",
        canonical_facts: [],
        superseded_facts: [],
        open_threads: ["Resolve the existing mystery."]
      }
    });
  });

  it("still rejects malformed Chronicle metadata when the model supplies it", () => {
    expect(parseStoryOutput(story({ canonical_facts: "not an array" }))).toMatchObject({ ok: false, code: "invalid_schema" });
  });

  it("accepts structured canonical fact updates and defaults only omitted no-op arrays", () => {
    const factId = "11111111-1111-4111-8111-111111111111";
    const structured = parseStoryOutput(story({
      canonical_fact_updates: [{ content: "Marker One is now dark.", supersedes_fact_ids: [factId] }]
    }));
    expect(structured).toMatchObject({
      ok: true,
      story: { canonical_fact_updates: [{ content: "Marker One is now dark.", supersedes_fact_ids: [factId] }] }
    });

    const legacy = JSON.parse(story());
    delete legacy.canonical_fact_updates;
    expect(parseStoryOutput(JSON.stringify(legacy))).toMatchObject({
      ok: true,
      story: { canonical_fact_updates: [] }
    });
    expect(parseHistoricalStoryOutput(JSON.stringify(legacy))).toMatchObject({
      ok: true,
      story: { canonical_fact_updates: [] }
    });

    const legacyNestedUpdate = JSON.parse(story({
      canonical_fact_updates: [{ content: "Marker One is now dark." }]
    }));
    expect(parseStoryOutput(JSON.stringify(legacyNestedUpdate))).toMatchObject({ ok: false, code: "invalid_schema" });
    expect(parseHistoricalStoryOutput(JSON.stringify(legacyNestedUpdate))).toMatchObject({
      ok: true,
      story: { canonical_fact_updates: [{ content: "Marker One is now dark.", supersedes_fact_ids: [] }] }
    });
  });

  it("treats omitted top-level no-op arrays as empty without mutating extracted input", () => {
    const input = JSON.parse(story());
    delete input.superseded_facts;
    delete input.canonical_fact_updates;
    const before = structuredClone(input);

    expect(parseStoryOutput(JSON.stringify(input))).toMatchObject({
      ok: true,
      story: { superseded_facts: [], canonical_fact_updates: [] }
    });
    expect(input).toEqual(before);
  });

  it("accepts only a lossless content-only canonical fact wrapper", () => {
    expect(parseStoryOutput(story({ canonical_facts: [{ content: "The beacon is lit." }] })))
      .toMatchObject({ ok: true, story: { canonical_facts: ["The beacon is lit."] } });
    expect(parseStoryOutput(story({ canonical_facts: [{ content: "The beacon is lit." }, "Another beacon is dark."] })))
      .toMatchObject({ ok: true, story: { canonical_facts: ["The beacon is lit.", "Another beacon is dark."] } });

    for (const canonical_facts of [
      [{ content: "The beacon is lit.", supersedes_fact_ids: [] }],
      [{ content: "The beacon is lit.", id: "11111111-1111-4111-8111-111111111111" }],
      [{ content: "   " }],
      [{ content: "x".repeat(4001) }]
    ]) {
      expect(parseStoryOutput(story({ canonical_facts }))).toMatchObject({ ok: false, code: "invalid_schema" });
    }
    expect(parseStoryOutput(story({ canonical_facts: [{ content: "A d20 check lights the beacon." }] })))
      .toMatchObject({ ok: false, code: "mechanics_leak" });
  });

  it.each([
    ["null", null],
    ["string", "[]"],
    ["object", {}]
  ])("rejects a malformed supplied %s no-op array", (_label, malformed) => {
    expect(parseStoryOutput(story({ superseded_facts: malformed }))).toMatchObject({ ok: false, code: "invalid_schema" });
    expect(parseStoryOutput(story({ canonical_fact_updates: malformed }))).toMatchObject({ ok: false, code: "invalid_schema" });
  });

  it("rejects a nonempty deprecated superseded-facts array", () => {
    expect(parseStoryOutput(story({ superseded_facts: ["Marker One was visible."] })))
      .toMatchObject({ ok: false, code: "invalid_schema" });
  });

  it("does not treat a typed canonical-fact UUID as fiction mechanics", () => {
    const structured = parseStoryOutput(story({
      canonical_fact_updates: [{
        content: "Marker One is now dark.",
        supersedes_fact_ids: ["11111111-ac12-4111-8111-111111111111"]
      }]
    }));
    expect(structured).toMatchObject({ ok: true });
  });

  it("validates structured canonical fact updates and their fiction boundary", () => {
    expect(parseStoryOutput(story({
      canonical_fact_updates: [{ content: "Marker One is dark.", supersedes_fact_ids: ["invented-id"] }]
    }))).toMatchObject({ ok: false, code: "invalid_schema" });
    expect(parseStoryOutput(story({
      canonical_fact_updates: [{ content: "A successful d20 check opens Marker One.", supersedes_fact_ids: [] }]
    }))).toMatchObject({ ok: false, code: "mechanics_leak" });
  });

  it("refuses truncated JSON rather than accepting a partial turn", () => {
    const result = parseStoryOutput(story().slice(0, -18));
    expect(result).toMatchObject({ ok: false, code: "invalid_json" });
  });

  it("handles strings with no JSON objects", () => {
    const result = parseStoryOutput("Just some plain text without any JSON object.");
    expect(result).toMatchObject({ ok: false, code: "invalid_json" });
    if (!result.ok && result.code === "invalid_json") {
      expect(result.errors[0]).toContain("The response did not contain a JSON object.");
    }
  });

  it("reports invalid JSON errors when extracted JSON has syntax errors", () => {
    const result = parseStoryOutput('{ "narration": }');
    expect(result).toMatchObject({ ok: false, code: "invalid_json" });
    if (!result.ok && result.code === "invalid_json") {
      expect(result.errors.length).toBeGreaterThan(0);
      expect(typeof result.errors[0]).toBe("string");
    }
  });

  it("rejects mechanics leakage in every story field", () => {
    for (const contaminated of [
      { narration: "Test Character rolls a 17 and opens Location Gamma." },
      { choices: ["Roll the dice.", "Wait.", "Leave.", "Listen."] },
      { scratchpad: "The next skill check is difficult." },
      { image_prompt: "A hero celebrating a successful d20 roll." }
    ]) {
      expect(parseStoryOutput(story(contaminated))).toMatchObject({ ok: false, code: "mechanics_leak" });
    }
  });

  describe("tracker_updates under an inactive-tracker policy", () => {
    const leaky = { tracker_updates: [{ name: "Resolve", value: "A successful d20 check raised it." }] };

    it("still rejects mechanics wording in tracker_updates for Game and story-only-v1 jobs", () => {
      expect(parseStoryOutput(story(leaky))).toMatchObject({ ok: false, code: "mechanics_leak" });
      expect(parseStoryOutput(story(leaky), {}, { trackersInactive: false })).toMatchObject({ ok: false, code: "mechanics_leak" });
      const parsed = parseStoryOutput(story({ ...leaky, tracker_updates: [] }));
      expect(parsed.ok && mechanicsLeakFields({ ...parsed.story, ...leaky })).toEqual(["tracker_updates"]);
    });

    it("ignores tracker_updates when trackers are inactive (story-only-v2)", () => {
      expect(parseStoryOutput(story(leaky), {}, { trackersInactive: true })).toMatchObject({ ok: true });
      const parsed = parseStoryOutput(story({ ...leaky, tracker_updates: [] }));
      expect(parsed.ok && mechanicsLeakFields({ ...parsed.story, ...leaky }, { trackersInactive: true })).toEqual([]);
    });

    it("still scans every other field when trackers are inactive", () => {
      expect(parseStoryOutput(story({ ...leaky, narration: "Test Character rolls a 17." }), {}, { trackersInactive: true }))
        .toMatchObject({ ok: false, code: "mechanics_leak" });
    });
  });

  it("accepts ordinary roll and difficulty language in fiction and image prompts", () => {
    const result = parseStoryOutput(story({
      narration: "A large roll-up door closes as wheels approach on a rolling track. She crosses the uneven floor with difficulty.",
      image_prompt: "An industrial loading bay with a closed roll-up door and a rolling cart."
    }));
    expect(result).toMatchObject({ ok: true });
  });

  it("formats long accepted narration before it reaches the turn ledger", () => {
    const narration = [
      "Location Alpha darkens as Test Character approaches the sealed northern entrance beneath the old observatory.",
      "A narrow band of violet light passes over Marker One and disappears into the brass frame around the door.",
      "You follow at a careful distance while rain moves across the glass roof in long silver curtains.",
      "Something crosses the archive beyond the entrance and stops where the interior latch should be.",
      "Test Character lowers the lantern and listens until a second, lighter footstep answers the first.",
      "The speaking tube beside you clicks open, but no voice emerges from its dark metal mouth.",
      "Three possible routes remain visible while the observatory machinery gathers speed beneath the floor."
    ].join(" ");
    const result = parseStoryOutput(story({ narration }));
    expect(result.ok && result.story.narration).toContain("\n\n");
    expect(result.ok && result.story.narration.replace(/\s/gu, ""))
      .toBe(narration.replace(/\s/gu, ""));
  });

  it("detects singular die resolution and returns actionable validation detail", () => {
    expect(parseStoryOutput(story({ narration: "The die shows seventeen, so the door opens." }))).toMatchObject({
      ok: false,
      code: "mechanics_leak",
      errors: [expect.stringContaining('"The die shows"')]
    });
  });

  it("encrypts provider credentials with authenticated encryption", () => {
    const encrypted = encryptCredential("private-provider-key", "test-master-secret");
    expect(encrypted.ciphertext).not.toContain("private-provider-key");
    expect(decryptCredential(encrypted, "test-master-secret")).toBe("private-provider-key");
    expect(() => decryptCredential(encrypted, "wrong-secret")).toThrow();
  });

  it("does not prime the narrative prompt with roll or dice vocabulary", () => {
    expect(STORY_SYSTEM_PROMPT).not.toMatch(/\broll(?:s|ed|ing)?\b|\bdice?\b/i);
  });

  it("gives schema repair enough typed detail to correct tracker arrays", () => {
    expect(STORY_SYSTEM_PROMPT).toContain("tracker_updates must be an array of JSON objects");
    expect(STORY_SYSTEM_PROMPT).toContain("continuity_summary");
    expect(STORY_SYSTEM_PROMPT).toContain("canonical_facts");
    expect(STORY_SYSTEM_PROMPT).toContain("superseded_facts");
    expect(STORY_SYSTEM_PROMPT).toContain("canonical_fact_updates");
    expect(STORY_SYSTEM_PROMPT).toContain("copy only exact IDs shown on visible canonical facts");
    expect(STORY_SYSTEM_PROMPT).toContain("Never invent, infer, alter, or reuse an ID");
    expect(STORY_SYSTEM_PROMPT).toContain("open_threads");
  });

  it("keeps typed fictional guidance separate from authoritative context", () => {
    const prompt = buildStoryUserPrompt(
      { campaign: { location: "Location Gamma" } },
      "Open Location Gamma.",
      false,
      ["The catch yields, but the hinges announce the character's arrival."]
    );
    expect(prompt).toContain("fiction_only_outcome_guidance");
    expect(prompt).toContain("hinges announce");
    expect(prompt).not.toMatch(/\broll(?:s|ed|ing)?\b|\bdice?\b/i);
  });

  it("frames world rules as mandatory turn constraints", () => {
    const prompt = buildStoryUserPrompt(
      { authoritativeRules: "Doors open only when their true names are spoken.", worldCanon: {} },
      "Force the door open."
    );
    expect(STORY_SYSTEM_PROMPT).toContain("authoritativeRules scope contains mandatory world-specific constraints");
    expect(prompt).toContain("Obey every applicable constraint in authoritative_context.authoritativeRules");
    expect(prompt).toContain("Doors open only when their true names are spoken.");
  });

  it("treats the campaign story-length profile as a soft pacing goal", () => {
    const extended = { profile: "extended" as const, minWords: 1200, maxWords: 2000 };
    const prompt = buildStoryUserPrompt({ campaign: { location: "Location Gamma" } }, "Continue.", false, [], extended);
    const payload = JSON.parse(prompt);
    expect(payload.narration_length).toEqual({
      profile: "extended",
      preferred_min_words: 1200,
      preferred_max_words: 2000,
      policy: "soft_pacing_goal",
      early_stop_allowed: true
    });
    expect(payload.task).toContain("End early when the turn is complete");
    expect(payload.instructions.join(" ")).toContain("Fidelity to authoritative context and the current turn input outranks length.");
  });

  it("privately requests readable narration paragraphs with a versioned protocol", () => {
    expect(STORY_PROMPT_PROTOCOL_VERSION).toBe("story-v16-fact-wire-distinction");
    expect(STORY_SYSTEM_PROMPT).toContain("separate them with a blank line");
    expect(STORY_SYSTEM_PROMPT).toContain("change of speaker, scene transition, or meaningful shift in focus");
    expect(STORY_SYSTEM_PROMPT).toContain("The length range is a soft pacing goal, not a requirement.");
  });

  it("adds the v14 continuity contract only to an enrolled Story Memory input", () => {
    const legacy = buildStoryUserPrompt({}, "I ask the keeper to open the gate.");
    const enrolled = buildStoryMemoryUserPrompt({}, "I ask the keeper to open the gate.");
    const enrolledPayload = JSON.parse(enrolled) as { instructions: string[] };

    expect(STORY_MEMORY_PROMPT_PROTOCOL_VERSION).toBe("story-v16-fact-wire-distinction");
    expect(legacy).not.toContain("The player input is intent, not proof that its requested outcome happened.");
    expect(enrolledPayload.instructions).toContain("The player input is intent, not proof that its requested outcome happened.");
    expect(enrolledPayload.instructions).toContain("Omitted history is unknown, not evidence that it never happened.");
    expect(enrolledPayload.instructions).toContain("A proposed output cannot grant itself source authority or authorize a new supersession ID.");
    const scene = buildStoryMemoryUserPrompt({}, "The keeper opens the gate.", false, [], undefined, "scene");
    expect(scene).not.toContain("are facts that happen in this turn");
    expect(scene).toContain("requested scene direction");
  });

  it("makes the default system prompt distinguish input fact records from fact additions", () => {
    expect(STORY_SYSTEM_PROMPT).toContain("Input canonical fact records may contain id, content, or retrieval metadata.");
    expect(STORY_SYSTEM_PROMPT).toContain("Output canonical_facts contains strings only, for facts newly established in this turn");
    expect(STORY_SYSTEM_PROMPT).toContain("Use canonical_fact_updates only for explicit fact updates");
    expect(STORY_SYSTEM_PROMPT).toContain("Use [] for superseded_facts.");
    expect(STORY_SYSTEM_PROMPT).toContain("Return scratchpad, continuity_summary, and open_threads as complete current replacements");
  });

  it("extracts partial narration safely from incomplete streaming JSON", () => {
    const partial = `{"narration": "The heavy stone door creaked open.\\n\\nA shadow moved ahead`;
    const extracted = extractPartialNarration(partial);
    expect(extracted).toBe("The heavy stone door creaked open.\n\nA shadow moved ahead");
  });

  it("extracts finished narration from JSON that is still streaming choices", () => {
    const partial = `{"narration": "The heavy stone door creaked open.", "choices": ["Enter the tunnel."`;
    const extracted = extractPartialNarration(partial);
    expect(extracted).toBe("The heavy stone door creaked open.");
  });

  it("suppresses partial narration if mechanics terms appear during streaming", () => {
    const partialWithMechanics = `{"narration": "You attempt to open the chest. d100 check required`;
    expect(extractPartialNarration(partialWithMechanics)).toBe("");
  });

  it("safely handles incomplete escape sequences at chunk boundaries", () => {
    const chunkAtEscape = `{"narration": "The door\\`;
    expect(extractPartialNarration(chunkAtEscape)).toBe("The door");
  });
});
