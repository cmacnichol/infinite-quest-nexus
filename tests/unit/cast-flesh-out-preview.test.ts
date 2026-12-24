import { describe, expect, it, vi } from "vitest";
import { characterProfileSchema } from "../../packages/contracts/src/index.js";
import { CampaignCastError } from "../../packages/application/src/campaign-cast/ports.js";
import { createCastFleshOut, createCastFleshOutWorker, parseCastFleshOutAnswer } from "../../services/runtime/src/cast-flesh-out.js";
import { logger } from "../../packages/logger/src/index.js";

const ownerUserId = "11111111-1111-4111-8111-111111111111", campaignId = "22222222-2222-4222-8222-222222222222", id = "33333333-3333-4333-8333-333333333333", evidenceId = "44444444-4444-4444-8444-444444444444";
const scope = { ownerUserId, campaignId }, boundary = { turnNumber: 1, timelineRevision: 0 };
const request = { expectedCastRevision: 1, expectedBoundary: boundary };
const quote = "Mara has blue eyes.";
const evidence = { evidenceId, characterId: id, turnId: "55555555-5555-4555-8555-555555555555", turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", start: 0, end: quote.length, quote };
const character = { id, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, revision: 4, pinned: false, ignored: false, firstObservedTurn: 0, lastObservedTurn: 1 };
const result = (content: unknown) => ({ content: JSON.stringify(content), responseId: "x", finishReason: "stop", outputLimited: false, modelInstanceId: "m", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, reportedCost: null, rawMetadata: {} });
const contextOf = (extra: Record<string, unknown> = {}) => ({ character, boundary, castRevision: 1, evidence: [evidence], observedPaths: [], starting: null, textProviderProfileId: id, worldContent: { world: {} }, storyStyle: "", latestScene: "", ...extra });
function setup(proposals: unknown, extra: Record<string, unknown> = {}, contextWindowTokens = Number.POSITIVE_INFINITY) {
  const execute = vi.fn().mockResolvedValue(result({ proposals }));
  const repository = { draftPreviewContext: vi.fn().mockResolvedValue(contextOf(extra)) };
  const providers = { resolution: { resolveDirect: vi.fn().mockResolvedValue({ status: "resolved", providerProfileId: id, model: "m" }) }, execution: { text: vi.fn().mockResolvedValue({ execute, model: "m", contextWindowTokens, maxOutputTokens: 1000 }) } };
  return { execute, repository, providers, service: createCastFleshOut(repository as never, providers as never), sent: () => JSON.parse((execute.mock.calls[0]![0] as { input: string }).input) as Record<string, any> };
}

describe("Flesh out preview", () => {
  it("tags each proposal on the server", async () => {
    const view = setup([{ path: "appearance.eyes", value: "blue eyes", evidenceIds: [evidenceId] }, { path: "story.personality", value: "Patient with strangers.", evidenceIds: [] }]);
    expect(await view.service.preview(scope, id, request)).toEqual({ boundary, castRevision: 1, characterRevision: 4, profileRevision: null, omitted: [], proposals: [
      { path: "appearance.eyes", value: "blue eyes", tag: "story", evidence: [evidence] }, { path: "story.personality", value: "Patient with strangers.", tag: "suggested", evidence: [] }] });
    expect(view.providers.resolution.resolveDirect).toHaveBeenCalledWith({ ownerUserId, providerRole: "text", selectedProviderProfileId: id });
  });
  it("drops a story proposal whose quote does not support it, and an unknown citation", async () => {
    const { proposals, omitted } = await setup([{ path: "appearance.eyes", value: "green eyes", evidenceIds: [evidenceId] }, { path: "story.role", value: "guard", evidenceIds: ["66666666-6666-4666-8666-666666666666"] }]).service.preview(scope, id, request);
    expect(proposals).toEqual([]); expect(omitted).toEqual([{ path: "appearance.eyes", reason: "unsupported" }, { path: "story.role", reason: "unsupported" }]);
  });
  it("keeps the first of two proposals for one field", async () => {
    const { proposals, omitted } = await setup([{ path: "story.role", value: "Guard", evidenceIds: [] }, { path: "story.role", value: "Thief", evidenceIds: [] }]).service.preview(scope, id, request);
    expect(proposals.map(item => item.value)).toEqual(["Guard"]); expect(omitted).toEqual([{ path: "story.role", reason: "unavailable" }]);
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
  it("rejects a malformed answer whole, after one repair that does not repeat it", async () => {
    const view = setup([]);
    view.execute.mockReset().mockResolvedValue(result({ proposals: [{ path: "story.role", value: 12, evidenceIds: [] }], secret: "<think>private canary</think>" }));
    await expect(view.service.preview(scope, id, request)).rejects.toMatchObject({ code: "cast_discovery_unavailable" });
    expect(view.execute).toHaveBeenCalledTimes(2); expect(JSON.stringify(view.execute.mock.calls[1])).not.toContain("private canary");
  });
  it("shows the model the layout it has to answer in", async () => {
    const view = setup([]); await view.service.preview(scope, id, request);
    const prompt = (view.execute.mock.calls[0]![0] as { systemPrompt: string }).systemPrompt, layout = /\{"proposals":.*\}\]\}/u.exec(prompt)![0];
    expect(parseCastFleshOutAnswer(layout)).toEqual({ proposals: [{ path: "story.role", value: "...", evidenceIds: [] }] });
  });
  it("reads an answer that uses the path as the key, and checks its values as usual", async () => {
    const view = setup([]);
    view.execute.mockReset().mockResolvedValue(result({ "appearance.eyes": { value: "blue eyes", evidenceIds: [evidenceId] }, "story.personality": { value: "Patient with strangers." },
      "appearance.hair": { value: "red hair", evidenceIds: [evidenceId] }, "secret.field": { value: "x" } }));
    const { proposals, omitted } = await view.service.preview(scope, id, request);
    expect(proposals).toEqual([{ path: "appearance.eyes", value: "blue eyes", tag: "story", evidence: [evidence] }, { path: "story.personality", value: "Patient with strangers.", tag: "suggested", evidence: [] }]);
    expect(omitted).toEqual([{ path: "appearance.hair", reason: "unsupported" }, { path: "secret.field", reason: "unavailable" }]);
    expect(view.execute).toHaveBeenCalledTimes(1);
  });
  it.each([["nothing", {}], ["bare texts", { "story.role": "Guard" }], ["another shape", { "story.role": { value: "Guard", note: "x" } }], ["a wrong citation", { "story.role": { value: "Guard", evidenceIds: ["p1"] } }],
    ["more fields than there are", Object.fromEntries(Array.from({ length: 31 }, (_, index) => [`story.${index}`, { value: "x" }]))]])("still refuses %s", (_name, answer) => {
    expect(() => parseCastFleshOutAnswer(JSON.stringify(answer))).toThrow();
  });
  it("logs which rule and field an automatic answer broke, without its text", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    try {
      for (const [content, issues] of [[JSON.stringify({ proposals: [{ path: "story.role", value: 12, evidenceIds: ["private canary"] }], "private canary": 1 }), ["invalid_type proposals[].value", "invalid_format proposals[].evidenceIds[]", "unrecognized_keys answer"]],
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
  it("allows the Starting Character and names its profile revision", async () => {
    const starting = { revision: 7, profile: characterProfileSchema.parse({ story: { role: "Scout" } }) };
    const view = setup([{ path: "story.role", value: "Guard", evidenceIds: [] }, { path: "appearance.distinguishingFeatures", value: "A scar; a limp", evidenceIds: [] }], { character: { ...character, origin: { kind: "protagonist", selectedCharacterId: null } }, starting });
    expect(await view.service.preview(scope, id, request)).toMatchObject({ profileRevision: 7, proposals: [{ path: "appearance.distinguishingFeatures", value: ["A scar", "a limp"], tag: "suggested" }], omitted: [{ path: "story.role", reason: "unavailable" }] });
    await expect(view.service.draftPreview(scope, id, { ...request, expectedCharacterRevision: 4 })).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
  });
  it("answers an older client with story values only, in the old shape", async () => {
    const proposals = [{ path: "appearance.eyes", value: "blue eyes", evidenceIds: [evidenceId] }, { path: "story.personality", value: "Patient.", evidenceIds: [] }];
    expect(await setup(proposals).service.draftPreview(scope, id, { ...request, expectedCharacterRevision: 4 })).toEqual({ boundary, characterRevision: 4, evidence: [evidence], omitted: [],
      proposals: [{ path: "appearance.eyes", value: "blue eyes", evidenceIds: [evidenceId], draftEvidenceFence: { path: "appearance.eyes", value: "blue eyes", evidence: [evidence] } }] });
    const bare = setup(proposals, { evidence: [] });
    expect((await bare.service.draftPreview(scope, id, { ...request, expectedCharacterRevision: 4 })).proposals).toEqual([]); expect(bare.execute).not.toHaveBeenCalled();
  });
});
