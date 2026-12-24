import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAST_FLESH_OUT_SYSTEM_PROMPT_V2, characterProfileSchema } from "../../packages/contracts/src/index.js";
import { CampaignCastError } from "../../packages/application/src/campaign-cast/ports.js";
import { buildCastFleshOutInput, createCastFleshOut, createCastFleshOutWorker, parseCastFleshOutAnswer } from "../../services/runtime/src/cast-flesh-out.js";
import { fleshOutEligiblePaths, fleshOutMissingPaths } from "../../packages/domain/src/cast-flesh-out.js";
import { logger } from "../../packages/logger/src/index.js";
import { ProviderTransportError } from "../../packages/story-engine/src/providers.js";
import { auxiliaryProfileId, withAuxiliaryText, type AuxiliaryMock } from "../helpers/auxiliary-text.js";
import { nativeTextPlans, nativeTextProfile, type StructuredOutput } from "../helpers/native-text-plans.js";

const ownerUserId = "11111111-1111-4111-8111-111111111111", campaignId = "22222222-2222-4222-8222-222222222222", id = "33333333-3333-4333-8333-333333333333", evidenceId = "44444444-4444-4444-8444-444444444444";
const scope = { ownerUserId, campaignId }, boundary = { turnNumber: 1, timelineRevision: 0 };
const request = { expectedCastRevision: 1, expectedBoundary: boundary };
const quote = "Mara has blue eyes.";
const evidence = { evidenceId, characterId: id, turnId: "55555555-5555-4555-8555-555555555555", turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", start: 0, end: quote.length, quote };
const character = { id, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, revision: 4, pinned: false, ignored: false, firstObservedTurn: 0, lastObservedTurn: 1 };
const result = (content: unknown) => ({ content: JSON.stringify(content), responseId: "x", finishReason: "stop", outputLimited: false, modelInstanceId: "m", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, reportedCost: null, rawMetadata: {} });
/** Leaves the character only these blank fields, so an answer with them is complete. */
const blank = (...paths: string[]) => ({ observedPaths: fleshOutEligiblePaths(character as never, null).filter(path => !paths.includes(path)) });
const contextOf = (extra: Record<string, unknown> = {}) => ({ character, boundary, castRevision: 1, evidence: [evidence], observedPaths: [], starting: null, textProviderProfileId: id, worldContent: { world: {} }, storyStyle: "", latestScene: "", you: { world: "Iven", latestScene: "Mara" }, ...extra });
function setup(proposals: unknown, extra: Record<string, unknown> = {}, contextWindowTokens = Number.POSITIVE_INFINITY, auxiliary: AuxiliaryMock | null = null) {
  const execute = vi.fn().mockResolvedValue(result({ proposals }));
  const repository = { draftPreviewContext: vi.fn().mockResolvedValue(contextOf(extra)) };
  const providers = withAuxiliaryText({ resolution: { resolveDirect: vi.fn().mockResolvedValue({ status: "resolved", providerProfileId: id, model: "m" }) }, execution: { text: vi.fn().mockResolvedValue({ execute, model: "m", contextWindowTokens, maxOutputTokens: 1000 }) } }, () => auxiliary);
  return { execute, repository, providers, service: createCastFleshOut(repository as never, providers as never), sent: () => JSON.parse((execute.mock.calls[0]![0] as { input: string }).input) as Record<string, any> };
}

describe("Flesh out preview", () => {
  it("tags each proposal on the server", async () => {
    const view = setup([{ path: "appearance.eyes", value: "blue eyes", evidenceIds: [evidenceId] }, { path: "story.personality", value: "Patient with strangers.", evidenceIds: [] }], blank("appearance.eyes", "story.personality"));
    expect(await view.service.preview(scope, id, request)).toEqual({ boundary, castRevision: 1, characterRevision: 4, profileRevision: null, omitted: [], proposals: [
      { path: "appearance.eyes", value: "blue eyes", tag: "story", evidence: [evidence] }, { path: "story.personality", value: "Patient with strangers.", tag: "suggested", evidence: [] }] });
    expect(view.providers.resolution.resolveDirect).toHaveBeenCalledWith({ ownerUserId, providerRole: "text", selectedProviderProfileId: id });
  });
  it("drops a story proposal whose quote does not support it, and an unknown citation", async () => {
    const { proposals, omitted } = await setup([{ path: "appearance.eyes", value: "green eyes", evidenceIds: [evidenceId] }, { path: "story.role", value: "guard", evidenceIds: ["66666666-6666-4666-8666-666666666666"] }], blank("appearance.eyes", "story.role")).service.preview(scope, id, request);
    expect(proposals).toEqual([]); expect(omitted).toEqual([{ path: "appearance.eyes", reason: "unsupported" }, { path: "story.role", reason: "unsupported" }]);
  });
  it("keeps the first of two proposals for one field", async () => {
    const { proposals, omitted } = await setup([{ path: "story.role", value: "Guard", evidenceIds: [] }, { path: "story.role", value: "Thief", evidenceIds: [] }], blank("story.role")).service.preview(scope, id, request);
    // The field has a value, so nothing is reported as left empty.
    expect(proposals.map(item => item.value)).toEqual(["Guard"]); expect(omitted).toEqual([]);
  });
  it("asks the provider about a character with no evidence, and not about one with no blank field", async () => {
    const bare = setup([{ path: "story.role", value: "Guard", evidenceIds: [] }], { evidence: [] });
    expect((await bare.service.preview(scope, id, request)).proposals).toHaveLength(1);
    const full = setup([], { observedPaths: ["appearance.ancestryOrSpecies", "appearance.apparentAge", "appearance.genderPresentation"] });
    const paths = (await full.service.preview(scope, id, request), full.sent().eligiblePaths as string[]);
    const done = setup([], { observedPaths: [...paths, "appearance.ancestryOrSpecies", "appearance.apparentAge", "appearance.genderPresentation"] });
    expect((await done.service.preview(scope, id, request)).proposals).toEqual([]); expect(done.execute).not.toHaveBeenCalled();
  });
  it("sends the world, the style, the scene and bounded fiction, and nothing private", async () => {
    const view = setup([], { worldContent: { world: { premise: "An island. <analysis>world canary</analysis>", tone: "Quiet", genre: "Mystery" }, secret: "private world canary", rpgStats: [{ name: "Grit" }] }, storyStyle: "Close and slow.", latestScene: "The ferry lands.",
      character: { ...character, origin: { kind: "starting_cast" }, profile: { "story.role": "Campaign guide" }, campaignProfile: characterProfileSchema.parse({ story: { role: "Old guide", background: "A sailor. <think>hidden canary</think>" } }), secretExtension: "private extension canary" } });
    await view.service.preview(scope, id, { ...request, direction: "Older than they look" });
    const text = JSON.stringify(view.sent());
    for (const part of ["Campaign guide", "A sailor.", "An island.", "Quiet", "Mystery", "Close and slow.", "The ferry lands.", "Older than they look", quote]) expect(text).toContain(part);
    expect(text).not.toMatch(/canary|Old guide|Grit/);
  });
  it("says whom the world and the scene call you", async () => {
    const view = setup([]); await view.service.preview(scope, id, request); expect(view.sent()).toMatchObject({ name: "Mara", you: { world: "Iven", latestScene: "Mara" } });
    const nobody = setup([], { you: { world: null, latestScene: null } }); await nobody.service.preview(scope, id, request); expect(nobody.sent().you).toEqual({});
  });
  it("cuts the scene first when the model is small", async () => {
    const view = setup([], { latestScene: "The ferry lands. ".repeat(300), storyStyle: "Close and slow." }, 2800);
    await view.service.preview(scope, id, request);
    const sent = view.sent(); expect(sent.latestScene.length).toBeLessThan(2000); expect(sent.storyStyle).toBe("Close and slow."); expect(sent.evidence).toHaveLength(1);
  });
  it.each([["the evidence", contextOf({ evidence: [] })], ["the recorded fields", contextOf({ observedPaths: ["story.role"] })]])("refuses a preview when %s changed during the call", async (_name, later) => {
    const view = setup([{ path: "story.role", value: "Guard", evidenceIds: [] }]);
    view.repository.draftPreviewContext.mockResolvedValueOnce(contextOf()).mockResolvedValueOnce(later);
    await expect(view.service.preview(scope, id, request)).rejects.toMatchObject({ code: "cast_draft_evidence_changed" });
  });
  it("refuses a preview when the cast changed during the call", async () => {
    const view = setup([]); view.repository.draftPreviewContext.mockResolvedValueOnce(contextOf()).mockRejectedValueOnce(new CampaignCastError("cast_revision_conflict"));
    await expect(view.service.preview(scope, id, request)).rejects.toMatchObject({ code: "cast_draft_evidence_changed" });
  });
  it("asks once more for the fields an answer left empty, and keeps what it already had", async () => {
    const view = setup([], { ...blank("story.role", "story.personality", "appearance.eyes", "story.goals"), evidence: [] });
    view.execute.mockReset().mockResolvedValueOnce(result({ proposals: [{ path: "story.role", value: "Guard", evidenceIds: [] }] }))
      .mockResolvedValueOnce(result({ proposals: [{ path: "story.role", value: "Thief", evidenceIds: [] }, { path: "story.personality", value: "Patient.", evidenceIds: [] }] }));
    const { proposals, omitted } = await view.service.preview(scope, id, request);
    expect(proposals.map(({ path, value }) => [path, value])).toEqual([["story.role", "Guard"], ["story.personality", "Patient."]]);
    expect(omitted).toEqual([{ path: "appearance.eyes", reason: "not_proposed" }]); expect(view.execute).toHaveBeenCalledTimes(2);
    expect(JSON.parse(view.execute.mock.calls[1]![0].recoveryInput)).toEqual({ missingPaths: ["story.personality", "appearance.eyes"], accepted: { "story.role": "Guard" } });
  });
  it("keeps the first answer when the second cannot be read", async () => {
    const view = setup([], blank("story.role", "story.personality"));
    view.execute.mockReset().mockResolvedValueOnce(result({ proposals: [{ path: "story.role", value: "Guard", evidenceIds: [] }] })).mockResolvedValueOnce({ ...result(null), content: "I cannot." });
    expect(await view.service.preview(scope, id, request)).toMatchObject({ proposals: [{ path: "story.role", value: "Guard" }], omitted: [{ path: "story.personality", reason: "not_proposed" }] });
  });
  it("takes a second answer that leaves fields empty when the first could not be read", async () => {
    const view = setup([], blank("story.role", "story.personality"));
    view.execute.mockReset().mockResolvedValueOnce({ ...result(null), content: "I cannot." }).mockResolvedValueOnce(result({ proposals: [{ path: "story.role", value: "Guard" }] }));
    expect(await view.service.preview(scope, id, request)).toMatchObject({ proposals: [{ path: "story.role", value: "Guard" }], omitted: [{ path: "story.personality", reason: "not_proposed" }] });
    expect(view.execute).toHaveBeenCalledTimes(2);
  });
  it("asks again for a value whose citation is wrong, and takes the new value as a suggestion", async () => {
    const view = setup([], blank("appearance.eyes"));
    view.execute.mockReset().mockResolvedValueOnce(result({ proposals: [{ path: "appearance.eyes", value: "green eyes", evidenceIds: [evidenceId] }] }))
      .mockResolvedValueOnce(result({ proposals: [{ path: "appearance.eyes", value: "grey", evidenceIds: [] }] }));
    expect(await view.service.preview(scope, id, request)).toMatchObject({ proposals: [{ path: "appearance.eyes", value: "grey", tag: "suggested" }], omitted: [] });
  });
  it.each([["no citation list", {}], ["a part of the input as a citation", { evidenceIds: ["latestScene", "current.appearance.eyes"] }], ["an object as a citation", { evidenceIds: [{ quote }] }], ["an extra key", { evidenceIds: [], tag: "suggested" }]])("reads a complete answer in which every value has %s in one request", async (_name, extra) => {
    const paths = fleshOutMissingPaths(fleshOutEligiblePaths(character as never, null), []);
    const view = setup(paths.map(path => ({ path, value: path === "identity.pronouns" ? "she/her" : "Plain", ...extra })), { evidence: [] });
    const { proposals, omitted } = await view.service.preview(scope, id, request);
    expect(proposals.map(({ path }) => path)).toEqual(paths); expect(proposals.every(({ tag }) => tag === "suggested")).toBe(true); expect(omitted).toEqual([]); expect(view.execute).toHaveBeenCalledTimes(1);
  });
  it("lets one value that cannot be used cost only its own field", async () => {
    const view = setup([{ path: "story.role", value: "Guard", evidenceIds: [] }, { path: "story.personality", value: "", evidenceIds: [] }, { path: "appearance.apparentAge", value: 17, evidenceIds: [] }, { path: "appearance.eyes", value: { color: "grey" }, evidenceIds: [] }, "note"],
      blank("story.role", "story.personality", "appearance.apparentAge", "appearance.eyes"));
    const { proposals, omitted } = await view.service.preview(scope, id, request);
    expect(proposals.map(({ path, value }) => [path, value])).toEqual([["story.role", "Guard"], ["appearance.apparentAge", "17"]]);
    expect(omitted.map(({ path }) => path).sort()).toEqual(["appearance.eyes", "story.personality"]);
  });
  it("sends the text of an import that is longer than a field holds", async () => {
    const tail = "She keeps a brass compass from the harbour.", profile = characterProfileSchema.parse({ story: { background: `${"She rows. ".repeat(80)}\n${tail}` }, unclassifiedNotes: "Hair: copper.\nDiscipline: 14" });
    const view = setup([], { character: { ...character, origin: { kind: "starting_cast" }, campaignProfile: profile } });
    await view.service.preview(scope, id, request); const sent = view.sent();
    expect(sent.authored["story.background"].length).toBeLessThanOrEqual(600); expect(sent.notes).toContain(tail); expect(JSON.stringify(sent)).toContain("Hair: copper."); expect(sent.eligiblePaths).toContain("appearance.hair");
  });
  it("rejects an answer without any usable value, after one repair that does not repeat it", async () => {
    const view = setup([]);
    view.execute.mockReset().mockResolvedValue(result({ proposals: [{ path: "story.role", value: null, evidenceIds: [] }], secret: "<think>private canary</think>" }));
    await expect(view.service.preview(scope, id, request)).rejects.toMatchObject({ code: "cast_discovery_unavailable" });
    expect(view.execute).toHaveBeenCalledTimes(2); expect(JSON.stringify(view.execute.mock.calls[1])).not.toContain("private canary");
  });
  it("shows the model the layout it has to answer in", async () => {
    const view = setup([]); await view.service.preview(scope, id, request);
    const prompt = (view.execute.mock.calls[0]![0] as { systemPrompt: string }).systemPrompt, layout = /\{"proposals":.*?\}\]\}/u.exec(prompt)![0];
    expect(parseCastFleshOutAnswer(layout)).toEqual({ proposals: [{ path: "story.role", value: "...", evidenceIds: [] }] });
  });
  it("reads an answer that uses the path as the key, and checks its values as usual", async () => {
    const view = setup([], blank("appearance.eyes", "story.personality", "story.goals"));
    view.execute.mockReset().mockResolvedValue(result({ "appearance.eyes": { value: "blue eyes", evidenceIds: [evidenceId] }, "story.personality": { value: "Patient with strangers." },
      "story.goals": { value: "To rest.", evidenceIds: [evidenceId] }, "secret.field": { value: "x" } }));
    const { proposals, omitted } = await view.service.preview(scope, id, request);
    expect(proposals).toEqual([{ path: "appearance.eyes", value: "blue eyes", tag: "story", evidence: [evidence] }, { path: "story.personality", value: "Patient with strangers.", tag: "suggested", evidence: [] }]);
    expect(omitted).toEqual([{ path: "story.goals", reason: "unsupported" }, { path: "secret.field", reason: "unavailable" }]);
    expect(view.execute).toHaveBeenCalledTimes(1);
  });
  it.each([["nothing", {}], ["bare texts", { "story.role": "Guard" }], ["another shape", { "story.role": { text: "Guard" } }], ["a list without any usable value", { proposals: [{ path: "story.role" }, "story.eyes"] }],
    ["more fields than there are", Object.fromEntries(Array.from({ length: 31 }, (_, index) => [`story.${index}`, { value: "x" }]))]])("still refuses %s", (_name, answer) => {
    expect(() => parseCastFleshOutAnswer(JSON.stringify(answer))).toThrow();
  });
  it("logs which rule and field an automatic answer broke, without its text", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    try {
      for (const [content, issues] of [[JSON.stringify({ proposals: [{ path: "story.role", value: { "private canary": 1 }, evidenceIds: ["private canary"] }], "private canary": 1 }), ["invalid_union proposals[].value"]],
        ["I cannot help with the private canary.", ["not_json"]]] as const) {
        const view = setup([]); view.execute.mockReset().mockResolvedValue({ ...result(null), content });
        const jobs = { claim: vi.fn().mockResolvedValue({ id, scope, context: contextOf() }), markDispatched: vi.fn().mockResolvedValue(true), renew: vi.fn().mockResolvedValue(undefined), fail: vi.fn(), complete: vi.fn() };
        expect(await createCastFleshOutWorker(jobs as never, view.providers as never).runNext("worker")).toBe(true);
        expect(jobs.fail).toHaveBeenCalledWith(expect.anything(), "invalid_output"); expect(jobs.complete).not.toHaveBeenCalled();
        expect(warn).toHaveBeenLastCalledWith(expect.objectContaining({ event: "cast_flesh_out_failed", diagnostic: "invalid_output", issues }));
      }
      expect(JSON.stringify(warn.mock.calls)).not.toContain("canary");
    } finally { warn.mockRestore(); }
  });
  it("stores what an automatic answer got right, in its one request", async () => {
    const view = setup([{ path: "story.role", value: "Guard", evidenceIds: ["latestScene"] }, { path: "story.personality", value: "Patient." }, { path: "appearance.eyes", value: "" }]);
    const jobs = { claim: vi.fn().mockResolvedValue({ id, scope, context: contextOf() }), markDispatched: vi.fn().mockResolvedValue(true), renew: vi.fn().mockResolvedValue(undefined), fail: vi.fn(), complete: vi.fn() };
    expect(await createCastFleshOutWorker(jobs as never, view.providers as never).runNext("worker")).toBe(true);
    expect(jobs.complete).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({ path: "story.role", tag: "suggested" }), expect.objectContaining({ path: "story.personality", tag: "suggested" })]);
    expect(jobs.fail).not.toHaveBeenCalled(); expect(view.execute).toHaveBeenCalledTimes(1);
  });
  it("allows the Starting Character and names its profile revision", async () => {
    const starting = { revision: 7, profile: characterProfileSchema.parse({ story: { role: "Scout" } }) };
    const view = setup([{ path: "story.role", value: "Guard", evidenceIds: [] }, { path: "appearance.distinguishingFeatures", value: "A scar; a limp", evidenceIds: [] }], { character: { ...character, origin: { kind: "protagonist", selectedCharacterId: null } }, starting });
    expect(await view.service.preview(scope, id, request)).toMatchObject({ profileRevision: 7, proposals: [{ path: "appearance.distinguishingFeatures", value: ["A scar", "a limp"], tag: "suggested" }], omitted: expect.arrayContaining([{ path: "story.role", reason: "unavailable" }, { path: "story.personality", reason: "not_proposed" }]) });
    await expect(view.service.draftPreview(scope, id, { ...request, expectedCharacterRevision: 4 })).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
  });
  it("answers an older client with story values only, in the old shape", async () => {
    const proposals = [{ path: "appearance.eyes", value: "blue eyes", evidenceIds: [evidenceId] }, { path: "story.personality", value: "Patient.", evidenceIds: [] }];
    const older = setup(proposals);
    expect(await older.service.draftPreview(scope, id, { ...request, expectedCharacterRevision: 4 })).toEqual({ boundary, characterRevision: 4, evidence: [evidence], omitted: [],
      proposals: [{ path: "appearance.eyes", value: "blue eyes", evidenceIds: [evidenceId], draftEvidenceFence: { path: "appearance.eyes", value: "blue eyes", evidence: [evidence] } }] });
    // It shows no suggestions, so the fields without a story value are not asked for again.
    expect(older.execute).toHaveBeenCalledTimes(1);
    const bare = setup(proposals, { evidence: [] });
    expect((await bare.service.draftPreview(scope, id, { ...request, expectedCharacterRevision: 4 })).proposals).toEqual([]); expect(bare.execute).not.toHaveBeenCalled();
  });
});

describe("Flesh out and the Auxiliary model", () => {
  const role = (value: string) => [{ path: "story.role", value, evidenceIds: [] }], fields = blank("story.role");
  /** Both models answer on their own, so a test can see who was asked. */
  function both(auxiliaryAnswer: (execute: ReturnType<typeof vi.fn>) => void, auxiliary: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
    const execute = vi.fn(); auxiliaryAnswer(execute);
    return { ...setup(role("Story model"), { ...fields, ...extra }, 100_000, { execute, ...auxiliary }), auxiliary: execute };
  }
  const works = (execute: ReturnType<typeof vi.fn>) => { execute.mockResolvedValue(result({ proposals: role("Auxiliary model") })); };
  function automatic(view: { providers: unknown }) {
    const jobs = { claim: vi.fn().mockResolvedValue({ id, scope, context: contextOf(fields) }), markDispatched: vi.fn().mockResolvedValue(true), renew: vi.fn().mockResolvedValue(undefined), fail: vi.fn(), complete: vi.fn() };
    return { jobs, run: () => createCastFleshOutWorker(jobs as never, view.providers as never).runNext("worker") };
  }
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never); });
  afterEach(() => { warn.mockRestore(); });

  it("asks the Auxiliary model, and not the story model", async () => {
    const view = both(works);
    expect((await view.service.preview(scope, id, request)).proposals).toMatchObject([{ value: "Auxiliary model", tag: "suggested" }]);
    expect(view.auxiliary).toHaveBeenCalledTimes(1); expect(view.execute).not.toHaveBeenCalled(); expect(view.providers.resolution.resolveDirect).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled();
  });
  it("sends the same request as before to the same model when no Auxiliary model is set, or it is disabled", async () => {
    const extra = { ...fields, latestScene: "The ferry lands. ".repeat(300) }, wire = { systemPrompt: CAST_FLESH_OUT_SYSTEM_PROMPT_V2, responseFormatFallback: "forbid", maxOutputTokens: 8192 };
    const view = setup(role("Guard"), extra, 2800); await view.service.preview(scope, id, { ...request, direction: "Older" });
    // The window of 2,800 tokens leaves 1,520 after the reserve, so the scene is cut exactly as it was.
    const input = buildCastFleshOutInput(contextOf(extra) as never, "Older", 1520); expect(input.latestScene.length).toBeLessThan(extra.latestScene.length);
    expect(view.execute.mock.calls).toEqual([[{ ...wire, input: JSON.stringify(input) }]]);
    expect(view.providers.resolution.resolveDirect.mock.calls).toEqual([[{ ownerUserId, providerRole: "text", selectedProviderProfileId: id }]]);
    expect(view.providers.execution.text.mock.calls).toEqual([[{ ownerUserId }, id, "text", "m"]]);
    const job = automatic(setup(role("Guard"), fields)); await job.run();
    expect(job.jobs.markDispatched).toHaveBeenCalledWith(expect.anything(), { providerProfileId: id, model: "m" }); expect(warn).not.toHaveBeenCalled();
  });
  it("leaves the work to the story model when the Auxiliary model cannot be used", async () => {
    const view = setup(role("Story model"), fields, 100_000, new Error("Select a model for this auxiliary provider profile."));
    expect((await view.service.preview(scope, id, request)).proposals).toMatchObject([{ value: "Story model" }]);
    expect(warn.mock.calls).toEqual([[expect.objectContaining({ event: "auxiliary_model_unavailable", campaignId })]]);
  });
  it("sends a request that is too large for the Auxiliary model to the story model, uncut", async () => {
    const latestScene = "The ferry lands. ".repeat(300), view = both(works, { contextWindowTokens: 3000 }, { latestScene });
    expect((await view.service.preview(scope, id, request)).proposals).toMatchObject([{ value: "Story model" }]);
    expect(view.auxiliary).not.toHaveBeenCalled(); expect(view.sent().latestScene).toBe(latestScene.trim());
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "auxiliary_model_fallback", task: "cast_flesh_out", reason: "too_large", providerProfileId: auxiliaryProfileId, storyProviderProfileId: id }));
  });
  it.each([
    ["fails", 2, "provider_failed", (execute: ReturnType<typeof vi.fn>) => { execute.mockRejectedValue(new ProviderTransportError("private canary", { operation: "text generation", timedOut: true } as never)); }],
    ["gives an answer that cannot be read twice", 2, "invalid_output", (execute: ReturnType<typeof vi.fn>) => { execute.mockResolvedValue({ ...result(null), content: "I cannot help with the private canary." }); }],
    ["offers nothing that can be used", 2, "invalid_output", (execute: ReturnType<typeof vi.fn>) => { execute.mockResolvedValue(result({ proposals: [{ path: "story.role", value: "guard", evidenceIds: ["66666666-6666-4666-8666-666666666666"] }] })); }]
  ])("asks the story model once when the Auxiliary model %s", async (_name, calls, reason, answer) => {
    const view = both(answer);
    expect((await view.service.preview(scope, id, request)).proposals).toMatchObject([{ value: "Story model" }]);
    expect(view.auxiliary).toHaveBeenCalledTimes(calls); expect(view.execute).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([[expect.objectContaining({ event: "auxiliary_model_fallback", reason })]]); expect(JSON.stringify(warn.mock.calls)).not.toContain("canary");
  });
  it("shows the usual error when the story model fails too", async () => {
    const view = both(execute => { execute.mockRejectedValue(new Error("down")); }); view.execute.mockReset().mockRejectedValue(new Error("down"));
    await expect(view.service.preview(scope, id, request)).rejects.toMatchObject({ code: "cast_discovery_unavailable" }); expect(view.execute).toHaveBeenCalledTimes(1);
  });
  it("runs the automatic action on the Auxiliary model, and stores which one it was", async () => {
    const view = both(works), job = automatic(view); await job.run();
    expect(job.jobs.markDispatched.mock.calls).toEqual([[expect.anything(), { providerProfileId: auxiliaryProfileId, model: "auxiliary-model" }]]);
    expect(job.jobs.complete).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({ value: "Auxiliary model" })]); expect(view.execute).not.toHaveBeenCalled();
  });
  it("lets the story model run the automatic action only while nothing was sent", async () => {
    const small = both(works, { contextWindowTokens: 1500 }), fits = automatic(small); await fits.run();
    expect(small.auxiliary).not.toHaveBeenCalled(); expect(fits.jobs.markDispatched.mock.calls).toEqual([[expect.anything(), { providerProfileId: id, model: "m" }]]); expect(fits.jobs.complete).toHaveBeenCalledTimes(1);
    for (const [answer, diagnostic] of [[() => Promise.reject(new Error("socket hang up")), "provider_failed"], [async () => ({ ...result(null), content: "I cannot." }), "invalid_output"]] as const) {
      const sent = both(execute => { execute.mockImplementation(answer); }), job = automatic(sent); await job.run();
      expect(sent.auxiliary).toHaveBeenCalledTimes(1); expect(sent.execute).not.toHaveBeenCalled(); expect(job.jobs.markDispatched).toHaveBeenCalledTimes(1);
      expect(job.jobs.fail).toHaveBeenCalledWith(expect.anything(), diagnostic);
    }
    // Another worker took the job over, or the database did not answer. Nobody knows what was sent, so nothing more is.
    const lost = both(works), claim = automatic(lost); claim.jobs.markDispatched.mockResolvedValue(false); await claim.run();
    expect(lost.auxiliary).not.toHaveBeenCalled(); expect(lost.execute).not.toHaveBeenCalled(); expect(claim.jobs.fail).not.toHaveBeenCalled();
  });
});

describe("Flesh out with native text plans and a model without a verification", () => {
  const role = (value: string) => ({ proposals: [{ path: "story.role", value, evidenceIds: [] }] }), fields = blank("story.role");
  /** Both models answer on their own. `auxiliary` null: there is no Auxiliary model. */
  function models(story: StructuredOutput, auxiliary: StructuredOutput | null = null, options: { verified?: "cast_draft"[]; auxiliaryLimits?: Record<string, unknown> } = {}) {
    const profile = nativeTextProfile(story), plans = nativeTextPlans(profile, options.verified);
    const plain = { story: vi.fn().mockResolvedValue(result(role("Story model"))), auxiliary: vi.fn().mockResolvedValue(result(role("Auxiliary model"))) };
    plans.execute.mockResolvedValue(result(role("Schema")));
    const providers = { ...withAuxiliaryText({ resolution: { resolveDirect: vi.fn().mockResolvedValue({ status: "resolved", providerProfileId: profile.id, model: profile.model }) }, execution: { text: async () => ({ ...profile, execute: plain.story }) } },
      () => auxiliary === null ? null : { ...nativeTextProfile(auxiliary, { id: auxiliaryProfileId, providerRole: "auxiliary", ...options.auxiliaryLimits }) as object, execute: plain.auxiliary }), authoringTextPlans: plans.options };
    const jobs = { claim: vi.fn().mockResolvedValue({ id, scope, context: contextOf(fields) }), markDispatched: vi.fn().mockResolvedValue(true), renew: vi.fn().mockResolvedValue(undefined), fail: vi.fn(), complete: vi.fn() };
    const sent = () => [plain.auxiliary, plain.story, plans.execute].map(execute => execute.mock.calls.length);
    return { plain, plans, sent, jobs, preview: () => createCastFleshOut({ draftPreviewContext: async () => contextOf(fields) } as never, providers as never).preview(scope, id, request),
      automatic: () => createCastFleshOutWorker(jobs as never, providers as never).runNext("worker") };
  }
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never); });
  afterEach(() => { warn.mockRestore(); });

  it.each(["legacy", "auto"] as const)("asks for plain JSON with %s", async (structuredOutput) => {
    const view = models(structuredOutput); expect((await view.preview()).proposals).toMatchObject([{ value: "Story model" }]); expect(view.sent()).toEqual([0, 1, 0]);
    const both = models("required", structuredOutput); expect((await both.preview()).proposals).toMatchObject([{ value: "Auxiliary model" }]); expect(both.sent()).toEqual([1, 0, 0]);
    expect(warn).not.toHaveBeenCalled();
  });
  it("sends the schema of a verified model", async () => {
    const view = models("auto", null, { verified: ["cast_draft"] }); expect((await view.preview()).proposals).toMatchObject([{ value: "Schema" }]); expect(view.sent()).toEqual([0, 0, 1]);
  });
  it.each(["legacy", "auto"] as const)("sends one automatic request with %s, also when its answer cannot be read", async (structuredOutput) => {
    const view = models(structuredOutput); await view.automatic(); expect(view.sent()).toEqual([0, 1, 0]); expect(view.jobs.complete).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({ value: "Story model" })]);
    const unread = models("auto", structuredOutput); unread.plain.auxiliary.mockResolvedValue({ ...result(null), content: "I cannot." }); await unread.automatic();
    expect(unread.sent()).toEqual([1, 0, 0]); expect(unread.jobs.fail).toHaveBeenCalledWith(expect.anything(), "invalid_output");
  });
  it("says in the log and to the player that a model which requires a schema is not verified", async () => {
    const view = models("required", "required");
    await expect(view.preview()).rejects.toMatchObject({ code: "cast_model_unverified", explanation: expect.stringMatching(/not verified for this task.*Structured output/u) }); expect(view.sent()).toEqual([0, 0, 0]);
    expect(warn.mock.calls).toEqual([[expect.objectContaining({ event: "auxiliary_model_fallback", reason: "schema_not_verified" })], [{ event: "cast_flesh_out_preview_failed", campaignId, diagnostic: "schema_not_verified" }]]);
    warn.mockClear(); await view.automatic(); expect(view.sent()).toEqual([0, 0, 0]);
    // The stored reason stays the one that says nothing was sent.
    expect(view.jobs.fail).toHaveBeenCalledWith(expect.anything(), "provider_unavailable");
    expect(warn).toHaveBeenLastCalledWith(expect.objectContaining({ event: "cast_flesh_out_failed", diagnostic: "provider_unavailable", reason: "schema_not_verified" }));
  });
  it("leaves the work to the story model when only the Auxiliary model requires a schema", async () => {
    const view = models("auto", "required"); expect((await view.preview()).proposals).toMatchObject([{ value: "Story model" }]);
    expect(warn.mock.calls).toEqual([[expect.objectContaining({ event: "auxiliary_model_fallback", reason: "schema_not_verified" })]]);
    await view.automatic(); expect(view.jobs.markDispatched).toHaveBeenCalledTimes(1); expect(view.jobs.complete).toHaveBeenCalledTimes(1);
  });
  it("keeps the saved request overrides in plain JSON", async () => {
    const view = models("auto", "legacy", { auxiliaryLimits: { configuration: { textResponseFormatPolicy: "legacy", textExecutionOverrides: { parameters: { temperature: 0.1, max_tokens: 700 } } } } });
    await view.preview(); await view.automatic(); expect(view.sent()).toEqual([2, 0, 0]);
    for (const call of view.plain.auxiliary.mock.calls) expect(call[1]).toEqual({ maxOutputTokens: 700, temperature: 0.1 });
  });
  it("counts the whole output limit of the Auxiliary profile only for a request with a schema", async () => {
    const auxiliaryLimits = { contextWindowTokens: 30_000, maxOutputTokens: 29_000 };
    const plain = models("auto", "auto", { auxiliaryLimits }); await plain.preview(); expect(plain.sent()).toEqual([1, 0, 0]);
    const schema = models("auto", "auto", { auxiliaryLimits, verified: ["cast_draft"] }); await schema.preview(); expect(schema.sent()).toEqual([0, 0, 1]);
    expect(warn.mock.calls).toEqual([[expect.objectContaining({ event: "auxiliary_model_fallback", reason: "too_large" })]]);
  });
});
