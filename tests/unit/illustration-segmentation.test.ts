import { describe, expect, it } from "vitest";
import { DEFAULT_ILLUSTRATION_REFINEMENT_PROMPT } from "../../packages/contracts/src/generation.js";
import {
  composeIllustrationProviderPrompt,
  directIllustrationPrompt,
  illustrationPromptStyle,
  illustrationScenePrompt,
  isIllustrationSegmentEligible,
  MAX_ILLUSTRATION_PROVIDER_PROMPT_CHARACTERS,
  segmentIllustrationText
} from "../../packages/domain/src/illustrations.js";
import {
  buildBriefIllustrationStoryContext,
  buildIllustrationRefinementInput,
  parseRefinedIllustration,
  parseRefinedPrompt
} from "../../services/runtime/src/illustration-segment-job-adapter.js";
import { worldCoverPrompt } from "../../services/runtime/src/illustration-image-job-adapter.js";

describe("illustration segmentation", () => {
  it("keeps sentence boundaries within the configured word maximum", () => {
    const text = "One two three four. Five six seven. Eight nine ten eleven.";
    const segments = segmentIllustrationText(text, 6);
    expect(segments.map((segment) => segment.text.trim())).toEqual([
      "One two three four.",
      "Five six seven.",
      "Eight nine ten eleven."
    ]);
    expect(segments.every((segment) => segment.wordCount <= 6)).toBe(true);
  });

  it("splits an oversized sentence at a word boundary without losing text", () => {
    const text = "one two three four five six seven eight";
    const segments = segmentIllustrationText(text, 3);
    expect(segments.map((segment) => segment.wordCount)).toEqual([3, 3, 2]);
    expect(segments.map((segment) => segment.text).join("")).toBe(text);
  });

  it("skips a final section shorter than half the configured section length", () => {
    const segments = segmentIllustrationText("one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty one two three four five six seven eight nine", 20);

    expect(segments).toHaveLength(2);
    expect(isIllustrationSegmentEligible(segments[1]!, 20)).toBe(false);
    expect(isIllustrationSegmentEligible({ ...segments[1]!, wordCount: 10 }, 20)).toBe(true);
  });

  it("handles Unicode words and creates one segment when the maximum exceeds the turn", () => {
    const text = "Éowyn regarde l’aube. 東京の灯りが揺れる。";
    const segments = segmentIllustrationText(text, 500);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.text).toBe(text);
  });

  it("produces direct visual instructions from the accepted fiction segment", () => {
    const prompt = directIllustrationPrompt("The lantern swings above the rain-dark bridge.");
    expect(prompt).toContain("The lantern swings above the rain-dark bridge.");
    expect(prompt).toContain("Show a single scene.");
    expect(prompt).not.toContain("dice");
    expect(prompt).not.toContain("statistics");
  });

  it("keeps exclusions out of the positive direct prompt", () => {
    const prompt = directIllustrationPrompt("The lantern swings above the rain-dark bridge.");
    expect(prompt).not.toMatch(/\b(?:do not|don't|no|without|avoid)\b/i);
  });

  it("adds the campaign art style ahead of the character reference and strips both when recomposed", () => {
    const composed = composeIllustrationProviderPrompt(
      "A rope bridge over a black river", "Name: Mira\nHair: silver braid", undefined, { artStyle: "Ink and watercolor storybook" }
    );
    expect(composed.startsWith("Art style: Ink and watercolor storybook\n\nA rope bridge over a black river\n\nCANONICAL CHARACTER REFERENCE:")).toBe(true);
    expect(illustrationPromptStyle(composed)).toBe("Ink and watercolor storybook");
    expect(illustrationPromptStyle("A rope bridge over a black river")).toBeUndefined();
    expect(illustrationScenePrompt(composed)).toBe("A rope bridge over a black river");
    expect(composeIllustrationProviderPrompt(composed, "Name: Mira\nHair: silver braid", undefined, { artStyle: "Ink and watercolor storybook" }))
      .toBe(composed);
  });

  it("keeps the reference in a prompt that already has the current one, also when the player changed the text", () => {
    const composed = composeIllustrationProviderPrompt("A rope bridge", "Name: Mira\nHair: silver braid", undefined, { artStyle: "Ink wash" });
    const again = (prompt: string) => composeIllustrationProviderPrompt(prompt, "", undefined, { artStyle: "Ink wash", keepReference: true });
    expect(again(composed)).toBe(composed);
    expect(again(composed.replace("A rope bridge", "A stone bridge"))).toBe(composed.replace("A rope bridge", "A stone bridge"));
    expect(again("A rope bridge")).toBe("Art style: Ink wash\n\nA rope bridge");
    const long = again(composed.replace("A rope bridge", "Rain falls on the long causeway. ".repeat(200)));
    expect(long.length).toBeLessThanOrEqual(MAX_ILLUSTRATION_PROVIDER_PROMPT_CHARACTERS);
    expect(long).toContain("Hair: silver braid");
  });

  it("reads the scene out of a prompt that has the style at its end, as before", () => {
    expect(illustrationScenePrompt("A rope bridge\n\nART STYLE:\nInk wash\n\nCANONICAL CHARACTER REFERENCE:\nName: Mira")).toBe("A rope bridge");
    expect(composeIllustrationProviderPrompt("A rope bridge\n\nART STYLE:\nInk wash", "", undefined, { artStyle: "Oil\npainting" }))
      .toBe("Art style: Oil painting\n\nA rope bridge");
  });

  it("puts the people into a direct prompt and leaves no empty heading", () => {
    const people = "Mira (\"you\" in the passage): hair: silver braid.";
    expect(directIllustrationPrompt("You cross the bridge.", undefined, people)).toBe("Illustrate one moment from the passage below: its clearest visible action. "
      + `Show a single scene.\n\nPeople in it:\n${people}\n\nPassage:\nYou cross the bridge.`);
    expect(directIllustrationPrompt("Fog fills the harbor.")).not.toMatch(/People|\{\{/u);
    // A template that a user wrote without the people still gets them.
    expect(directIllustrationPrompt("You cross the bridge.", "Draw: {{segment}}", people)).toBe(`Draw: You cross the bridge.\n\nPeople in the picture:\n${people}`);
    expect(directIllustrationPrompt("You cross.", "{{characters}} in {{segment}}")).toBe("in You cross.");
  });

  it("keeps a long passage from pushing the people and the style out of a direct prompt", () => {
    const prompt = directIllustrationPrompt("Rain falls on the long causeway as the procession moves north. ".repeat(60), undefined, "Mira: hair: silver braid.");
    expect(prompt.length).toBeLessThan(1_750);
    expect(prompt).toContain("Mira: hair: silver braid.");
  });

  it("asks for a world cover without its title or empty lines", () => {
    const closing = "\n\nOne strong focal point that shows what makes this world distinct, with a clear silhouette and depth behind it. A full-bleed painting that fills the whole frame.";
    expect(worldCoverPrompt({ genre: "Gothic mystery", tone: "hushed", premise: "A drowned city\nrings its bells at night." }))
      .toBe(`Vertical key illustration for a story world.\nGenre: Gothic mystery. Tone: hushed.\nSetting: A drowned city rings its bells at night.${closing}`);
    expect(worldCoverPrompt({ title: "Saltmarsh", tone: "" })).toBe(`Vertical key illustration for a story world.${closing}`);
  });

  it("shortens an oversized scene so the provider prompt stays within its budget", () => {
    const scene = "Rain falls on the long causeway as the procession moves north. ".repeat(200);
    const composed = composeIllustrationProviderPrompt(scene, "Name: Mira\nHair: silver braid", undefined, { artStyle: "Oil painting" });
    expect(composed.length).toBeLessThanOrEqual(MAX_ILLUSTRATION_PROVIDER_PROMPT_CHARACTERS);
    expect(composed.startsWith("Art style: Oil painting\n\nRain falls on the long causeway")).toBe(true);
    expect(composed).toContain("Hair: silver braid");
  });

  it("keeps a scene that a model wrote on the same line as the style", () => {
    const answer = "Art style: ink wash, medium shot, a courier crosses the bridge";
    expect(illustrationScenePrompt(answer)).toBe("ink wash, medium shot, a courier crosses the bridge");
    expect(illustrationPromptStyle(answer)).toBeUndefined();
    expect(composeIllustrationProviderPrompt(answer, "", undefined, { artStyle: "Oil painting" }))
      .toBe("Art style: Oil painting\n\nink wash, medium shot, a courier crosses the bridge");
  });

  it("builds brief fiction-only context separately from the excerpt", () => {
    const illustrationContext = {
      campaignTitle: "The Lantern Road",
      worldContent: { world: { title: "Night Roads", genre: "Fantasy", tone: "Eerie", premise: "Roads move after dusk." } },
      characterSnapshot: { name: "Mira", characterText: "A traveler in a silver rain cloak." },
      previousNarration: "The bridge vanished into the fog.",
      // Runtime input is deliberately narrower than the database row. An
      // unexpected private field must not become illustration context.
      scratchpad_private: "PRIVATE_ILLUSTRATION_SCRATCHPAD"
    };
    const context = buildBriefIllustrationStoryContext(illustrationContext);
    const input = buildIllustrationRefinementInput("Mira raises the lantern as the road bends.", context);
    expect(context).toContain("Player character appearance:");
    expect(context).toContain("Mira");
    expect(context).toContain("A traveler in a silver rain cloak.");
    expect(context).toContain("Previous scene: The bridge vanished into the fog.");
    expect(context).not.toContain("PRIVATE_ILLUSTRATION_SCRATCHPAD");
    expect(context.length).toBeLessThanOrEqual(1_800);
    expect(input).toContain("STORY CONTEXT");
    expect(input).toContain("FICTION EXCERPT TO ILLUSTRATE");
    expect(input).not.toContain("CAST LIST");
    expect(buildIllustrationRefinementInput("Mira raises the lantern.", context, "[C1] Mira. Leads this turn."))
      .toMatch(/^STORY CONTEXT[\s\S]*\n\nCAST LIST:\n\[C1\] Mira\. Leads this turn\.\n\nFICTION EXCERPT TO ILLUSTRATE:\nMira raises the lantern\.$/u);
    expect(buildIllustrationRefinementInput("Fog.", "", "")).toContain("CAST LIST:\nNobody is known.");
  });

  it("keeps the end of the previous turn and the preceding excerpt for continuity", () => {
    const opening = "The caravan left the city at dawn. ".repeat(40);
    const context = buildBriefIllustrationStoryContext({
      campaignTitle: "The Lantern Road",
      worldContent: { world: { title: "Night Roads" } },
      characterSnapshot: null,
      previousNarration: `${opening}At dusk they reached the drowned chapel.`,
      precedingExcerpt: `${"Rain hammered the roof. ".repeat(40)}Mira lit the last candle.`
    });
    expect(context).toContain("At dusk they reached the drowned chapel.");
    expect(context).toContain("Earlier in this turn:");
    expect(context).toContain("Mira lit the last candle.");
    expect(context.length).toBeLessThanOrEqual(2_400);
  });

  it("tells the refiner the campaign's fixed art style", () => {
    const context = buildBriefIllustrationStoryContext({
      campaignTitle: "The Lantern Road",
      worldContent: { world: { title: "Night Roads" } },
      characterSnapshot: null,
      previousNarration: "",
      artStyle: "Ink and watercolor storybook"
    });
    expect(context).toContain("Art style (fixed for every illustration): Ink and watercolor storybook");
  });

  it("asks the refiner for one framed moment in plain sentences, with ids in place of names", () => {
    expect(DEFAULT_ILLUSTRATION_REFINEMENT_PROMPT).toMatch(/art style/i);
    expect(DEFAULT_ILLUSTRATION_REFINEMENT_PROMPT).toMatch(/\b\d+ to \d+ words\b/);
    expect(DEFAULT_ILLUSTRATION_REFINEMENT_PROMPT).toMatch(/framing/i);
    expect(DEFAULT_ILLUSTRATION_REFINEMENT_PROMPT).toContain("[C1]");
    expect(DEFAULT_ILLUSTRATION_REFINEMENT_PROMPT).toContain("Never write a name.");
  });

  it("accepts the default raw prompt output and legacy JSON output", () => {
    expect(parseRefinedPrompt("Mira, raising a glass lantern, fogbound road, eerie moonlight, cinematic fantasy illustration"))
      .toContain("fogbound road");
    expect(parseRefinedPrompt('{"image_prompt":"Mira, glass lantern, eerie moonlight"}'))
      .toBe("Mira, glass lantern, eerie moonlight");
  });

  it("reads who is visible and tolerates a list that is not complete", () => {
    expect(parseRefinedIllustration('```json\n{"image_prompt":"[C1] waits.","characters":[{"id":"C1","look":"a tall woman"},{"id":"C2"},"C3",7,null]}\n```'))
      .toEqual({ prompt: "[C1] waits.", characters: [{ id: "C1", look: "a tall woman" }, { id: "C2", look: "" }, { id: "C3", look: "" }] });
    expect(parseRefinedIllustration('{"image_prompt":"An empty quay.","characters":[]}')).toEqual({ prompt: "An empty quay.", characters: [] });
    // Without an enforced format, a model can put the answer into a list. A prompt that begins with a cast id is no list.
    expect(parseRefinedIllustration('[ {"image_prompt":"An empty quay.","characters":[]} ]')).toEqual({ prompt: "An empty quay.", characters: [] });
    expect(parseRefinedIllustration("[C1] waits on the quay.")).toEqual({ prompt: "[C1] waits on the quay." });
    expect(() => parseRefinedIllustration('[{"characters":[]}]')).toThrow("did not return image_prompt");
    expect(parseRefinedIllustration('{"image_prompt":"An empty quay.","characters":"nobody"}')).toEqual({ prompt: "An empty quay." });
  });
});
