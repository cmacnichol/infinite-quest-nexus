import { describe, expect, it, vi } from "vitest";
import { logger } from "../../packages/logger/src/index.js";
import { CastTrackingUnavailableError } from "../../services/runtime/src/cast-model-verification.js";
import { createCastTrackingAuxiliaryResolver, createCastTrackingProviderResolver, prepareCastTracking, readCastTrackingDefault, type CastTrackingCollaborators } from "../../services/runtime/src/cast-tracking-provider.js";
import type { RuntimeTextExecution } from "../../services/runtime/src/provider-credential-transport-adapter.js";

const ownerUserId = "11111111-1111-4111-8111-111111111111", campaignId = "22222222-2222-4222-8222-222222222222";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function ports(options: { campaignProfile: string | null; answer?: { status: string; providerProfileId?: string; model?: string } }) {
  return {
    readCampaignTrackingProfileId: vi.fn(async () => options.campaignProfile),
    resolveDirect: vi.fn(async (request: { selectedProviderProfileId: string }) =>
      options.answer ?? { status: "resolved", providerProfileId: request.selectedProviderProfileId, model: "tracking-model" }),
    loadTextExecution: vi.fn(async (_owner: string, id: string, model?: string) => ({ id, model }) as unknown as RuntimeTextExecution)
  };
}

describe("character tracking provider", () => {
  it("returns null and resolves nothing when the campaign names no provider", async () => {
    const p = ports({ campaignProfile: null });
    expect(await createCastTrackingProviderResolver(p)({ ownerUserId, campaignId })).toBeNull();
    expect(p.readCampaignTrackingProfileId).toHaveBeenCalledWith(ownerUserId, campaignId);
    expect(p.resolveDirect).not.toHaveBeenCalled(); expect(p.loadTextExecution).not.toHaveBeenCalled();
  });
  it("loads the campaign's provider with the model resolution chose", async () => {
    const p = ports({ campaignProfile: A });
    expect(await createCastTrackingProviderResolver(p)({ ownerUserId, campaignId })).toMatchObject({ id: A, model: "tracking-model" });
    expect(p.resolveDirect).toHaveBeenCalledWith({ ownerUserId, providerRole: "text", selectedProviderProfileId: A });
  });
  it("prefers the provider the request names and does not read the campaign", async () => {
    const p = ports({ campaignProfile: A });
    expect(await createCastTrackingProviderResolver(p)({ ownerUserId, campaignId, providerProfileId: B })).toMatchObject({ id: B });
    expect(p.readCampaignTrackingProfileId).not.toHaveBeenCalled();
  });
  it.each([["not resolved", { status: "unavailable" }], ["another profile", { status: "resolved", providerProfileId: C }]])(
    "throws when resolution is %s, and loads nothing", async (_label, answer) => {
      const p = ports({ campaignProfile: A, answer });
      await expect(createCastTrackingProviderResolver(p)({ ownerUserId, campaignId })).rejects.toMatchObject({ code: "cast_tracking_provider_unavailable" });
      expect(p.loadTextExecution).not.toHaveBeenCalled();
    });
});

describe("who tracks characters", () => {
  const scope = { ownerUserId, campaignId }, story = { id: C, name: "Story", model: "story-model" } as unknown as RuntimeTextExecution;
  const auxiliary = { id: A, name: "House auxiliary", model: "small-model" } as unknown as RuntimeTextExecution;
  /** What each profile answers when its request is prepared: ready, or the problem that keeps it from tracking. */
  function graph(options: { named?: string; auxiliary?: boolean; refused?: Record<string, string>; checked?: string[] } = {}) {
    const p = ports({ campaignProfile: options.named ?? null, ...(options.named && options.refused?.[options.named] === "gone" ? { answer: { status: "unavailable" } } : {}) });
    const prepareCastDiscoveryExecution = vi.fn(async ({ execution, modelCheck }: { execution: RuntimeTextExecution; modelCheck?: string }) => {
      const problem = options.refused?.[execution.id];
      if (problem && !(modelCheck && options.checked?.includes(execution.id))) throw new CastTrackingUnavailableError(problem as "invalid_answer");
      return { providerProfileId: execution.id, plan: { of: execution.id } } as never;
    });
    const resolveCastTrackingAuxiliary = vi.fn(async () => options.auxiliary ? { source: "default_auxiliary" as const, execution: auxiliary } : null);
    const providers = { prepareCastDiscoveryExecution, resolveCastTrackingExecution: createCastTrackingProviderResolver(p), resolveCastTrackingAuxiliary } as unknown as CastTrackingCollaborators;
    return { providers, prepareCastDiscoveryExecution, resolveCastTrackingAuxiliary, story: vi.fn(async () => story) };
  }
  const frozen = (id: string) => ({ providerProfileId: id, plan: { of: id } });
  const requests = (g: ReturnType<typeof graph>) => g.prepareCastDiscoveryExecution.mock.calls.map(([input]) => [input.execution.id, input.modelCheck]);

  it("asks the story model exactly as before when there is no Auxiliary model", async () => {
    const g = graph();
    expect(await prepareCastTracking(g.providers, { ...scope, story: g.story })).toEqual(frozen(C));
    expect(g.prepareCastDiscoveryExecution.mock.calls).toEqual([[{ ...scope, execution: story }]]);
    // A server that knows nothing of Auxiliary models does the same.
    const { resolveCastTrackingAuxiliary: _absent, ...older } = g.providers;
    expect(await prepareCastTracking(older, { ...scope, modelCheck: "check", story: g.story })).toEqual(frozen(C));
    expect(g.prepareCastDiscoveryExecution).toHaveBeenLastCalledWith({ ...scope, execution: story, modelCheck: "check" });
  });
  it("lets the Auxiliary model track, with the story model behind it", async () => {
    const g = graph({ auxiliary: true });
    expect(await prepareCastTracking(g.providers, { ...scope, story: g.story })).toEqual({ ...frozen(A), storyFallback: { source: "default_auxiliary", execution: frozen(C) } });
  });
  it("puts the profile of a scan first, then the campaign's own, and neither has a fallback", async () => {
    for (const [providerProfileId, expected] of [[B, B], [undefined, C]] as const) {
      const g = graph({ named: C, auxiliary: true });
      expect(await prepareCastTracking(g.providers, { ...scope, ...(providerProfileId ? { providerProfileId } : {}), story: g.story })).toEqual(frozen(expected));
      expect(g.resolveCastTrackingAuxiliary).not.toHaveBeenCalled(); expect(g.story).not.toHaveBeenCalled();
    }
  });
  it.each([["cannot be reached", "gone"], ["fails the check", "invalid_answer"]])("never replaces a named profile that %s", async (_label, problem) => {
    const g = graph({ named: B, auxiliary: true, refused: { [B]: problem } });
    await expect(prepareCastTracking(g.providers, { ...scope, story: g.story })).rejects.toThrow();
    expect(g.resolveCastTrackingAuxiliary).not.toHaveBeenCalled(); expect(g.story).not.toHaveBeenCalled();
    expect(requests(g).some(([id]) => id !== B)).toBe(false);
  });
  it("passes over an Auxiliary model that cannot track, says why in the log and checks it beside the turn", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never), g = graph({ auxiliary: true, refused: { [A]: "check_running" }, checked: [A] });
    expect(await prepareCastTracking(g.providers, { ...scope, story: g.story })).toEqual(frozen(C));
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: "auxiliary_model_unavailable", source: "default_auxiliary", reason: "cannot_track", campaignId, providerProfileId: A }));
    expect(requests(g)).toEqual([[A, undefined], [A, "check"], [C, undefined]]);
    warn.mockRestore();
  });
  it("waits for the check when a scan starts, and then uses the model", async () => {
    const g = graph({ auxiliary: true, refused: { [A]: "check_running" }, checked: [A] });
    expect(await prepareCastTracking(g.providers, { ...scope, modelCheck: "recheck", story: g.story })).toMatchObject({ ...frozen(A), storyFallback: { execution: frozen(C) } });
    // Nobody asked for a new check of the story model.
    expect(requests(g)).toEqual([[A, "recheck"], [C, "check"]]);
  });
  it("still tracks with the Auxiliary model when the story model cannot track, without a fallback", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never), g = graph({ auxiliary: true, refused: { [C]: "provider_unsupported" } });
    expect(await prepareCastTracking(g.providers, { ...scope, story: g.story })).toEqual(frozen(A));
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: "cast_story_fallback_unavailable", providerProfileId: C }));
    warn.mockRestore();
  });
  it("looks up an Auxiliary model only for a campaign on the default", async () => {
    for (const [choice, expected] of [["default", { source: "default_auxiliary", execution: auxiliary }], ["story", null], [null, null]] as const) {
      const resolveAuxiliaryText = vi.fn(async () => ({ story, auxiliary: { source: "default_auxiliary" as const, execution: auxiliary } }));
      expect(await createCastTrackingAuxiliaryResolver({ readCampaignTrackingChoice: async () => choice, resolveAuxiliaryText: resolveAuxiliaryText as never })(scope)).toEqual(expected);
      expect(resolveAuxiliaryText).toHaveBeenCalledTimes(choice === "default" ? 1 : 0);
    }
  });
  it("tells the settings which model the default is, and checks it again only when asked", async () => {
    const described = { providerProfileId: A, name: "House auxiliary", model: "small-model" };
    const read = (g: ReturnType<typeof graph>, present = true, check?: "recheck") =>
      readCastTrackingDefault({ ...g.providers, resolveAuxiliaryText: async () => ({ story, auxiliary: present ? { source: "default_auxiliary", execution: auxiliary } : null }) as never }, scope, check);
    expect(await read(graph(), false)).toEqual({ auxiliary: null, problem: null });
    expect(await read(graph())).toEqual({ auxiliary: described, problem: null });
    const g = graph({ refused: { [A]: "invalid_answer" }, checked: [A] });
    expect(await read(g)).toEqual({ auxiliary: described, problem: "invalid_answer" });
    expect(await read(g, true, "recheck")).toEqual({ auxiliary: described, problem: null });
    expect(requests(g)).toEqual([[A, undefined], [A, "recheck"]]);
  });
});
