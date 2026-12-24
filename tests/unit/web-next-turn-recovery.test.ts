import { describe, expect, it, vi } from "vitest";
import type { CampaignProjection } from "../../packages/client-core/src/index.js";
import type { RetainedAppendPrompt } from "../../packages/client-web/src/index.js";
import type { CampaignSummary, CampaignSyncStatus, GenerationReviewDetail, ProviderListResponse } from "../../packages/contracts/src/index.js";
import { createFailedPromptKeeper, isUnrecoverableAppendFailure } from "../../apps/web-next/src/story/failed-prompt.js";
import { decideReview } from "../../apps/web-next/src/story/review-decision.js";
import { canResolveStoryTextProvider } from "../../apps/web-next/src/story/submission.js";

const campaignId = "11111111-1111-4111-8111-111111111111", generationId = "22222222-2222-4222-8222-222222222222";

describe("the text of a turn that failed", () => {
  const prompt: RetainedAppendPrompt = { campaignId, expectedTurnNumber: 8, generationId, action: "Open the gate", requestedInputMode: "action" };
  const campaign = (activeTurnNumber: number, id = campaignId) => ({ id, activeTurnNumber }) as CampaignProjection["campaign"];
  function setup(saved: RetainedAppendPrompt | null = null, sent: unknown = null) {
    const failedTurnPrompts = { save: vi.fn(), load: vi.fn(() => saved), clear: vi.fn() };
    const keeper = createFailedPromptKeeper({ failedTurnPrompts, pendingSubmissions: { load: () => { if (sent instanceof Error) throw sent; return sent; } } } as never);
    return { failedTurnPrompts, keeper };
  }
  const sync = (changes: Partial<CampaignSyncStatus>) => ({ campaign: { id: campaignId }, pendingGeneration: null, generationRecovery: null, ...changes }) as unknown as CampaignSyncStatus;
  const written = { id: generationId, operationKind: "append", expectedTurnNumber: 8 } as never;

  it("comes back once, and only for the turn it was written for", () => {
    const { failedTurnPrompts, keeper } = setup();
    keeper.keep(prompt);
    expect(failedTurnPrompts.save).toHaveBeenCalledWith(prompt);
    expect(keeper.take(campaign(8))).toBeNull();
    expect(keeper.take(campaign(7, "another"))).toBeNull();
    expect(keeper.take(campaign(7))).toEqual(prompt);
    expect(keeper.take(campaign(7))).toBeNull();
  });

  it("is not kept without a turn to come back to, and is forgotten when it is no longer wanted", () => {
    const { failedTurnPrompts, keeper } = setup();
    keeper.keep({ ...prompt, action: "" });
    keeper.keep({ ...prompt, expectedTurnNumber: 0 });
    expect(failedTurnPrompts.save).not.toHaveBeenCalled();
    keeper.keep(prompt);
    keeper.forget("another");
    expect(failedTurnPrompts.clear).toHaveBeenCalledWith(campaignId);
    expect(keeper.take(campaign(7))).toBeNull();
  });

  it("is found again after a reload, saved or still waiting to be sent", () => {
    const saved = setup(prompt);
    saved.keeper.readFrom(sync({ generationRecovery: written }));
    expect(saved.keeper.take(campaign(7))).toEqual(prompt);

    const sent = { operationKind: "append", jobId: generationId, expectedTurnNumber: 8, request: { action: "Open the gate", resolvedInputMode: "scene", pointOfViewCharacterId: "mira" } };
    const waiting = setup(null, sent);
    const status = sync({ pendingGeneration: written });
    waiting.keeper.readFrom(status);
    expect(waiting.keeper.pointOfView(status)).toBe("mira");
    expect(waiting.keeper.take(campaign(7))).toEqual({ ...prompt, requestedInputMode: "scene" });
  });

  it("is left out when it belongs to another turn or cannot be read", () => {
    const other = setup({ ...prompt, generationId: "another" });
    other.keeper.readFrom(sync({ generationRecovery: written }));
    expect(other.keeper.take(campaign(7))).toBeNull();
    const broken = setup(null, new Error("blocked"));
    broken.keeper.readFrom(sync({ pendingGeneration: written }));
    expect(broken.keeper.take(campaign(7))).toBeNull();
    expect(broken.keeper.pointOfView(sync({ pendingGeneration: written }))).toBeUndefined();
  });

  it.each([
    ["a new turn that failed", {}, true],
    ["a turn that is written again", { operation: { operationKind: "replace_latest" } }, false],
    ["a turn that is still written", { result: { state: "pending" } }, false],
    ["a turn that the server can go on with", { snapshot: { status: "recoverable" } }, false],
    ["a turn that waits for the player", { review: { summary: { state: "pending" } } }, false]
  ])("decides whether to go back into the input after %s", (_, changes, expected) => {
    const generation = { operation: { operationKind: "append" }, result: { state: "failed" }, snapshot: null, review: null, ...changes };
    expect(isUnrecoverableAppendFailure(generation as unknown as CampaignProjection["generation"])).toBe(expected);
    expect(isUnrecoverableAppendFailure(null)).toBe(false);
  });
});

describe("a decision about a turn that needs a review", () => {
  const shown = { reviewId: "review", revision: 3 };
  const review = { ...shown, version: 2, state: "pending", canKeep: true, canRetry: true, canRepairFormat: true, formatRepair: { planHash: "plan" } } as unknown as GenerationReviewDetail;
  function setup(current: unknown = review, accepted = true) {
    const generation = { readCurrentReview: vi.fn(async () => current), decideReview: vi.fn(async () => accepted) };
    return { generation, decide: (decision: "keep" | "retry" | "repair_format", refresh = vi.fn(async () => undefined)) => decideReview(generation as never, shown, decision, refresh) };
  }

  it.each([
    ["keep", { ...shown, decision: "keep" }],
    ["retry", { ...shown, decision: "retry" }],
    ["repair_format", { ...shown, decision: "repair_format", repairPlanHash: "plan" }]
  ] as const)("sends %s for the review that was read just before", async (decision, request) => {
    const { decide, generation } = setup();
    await expect(decide(decision)).resolves.toBeNull();
    expect(generation.decideReview).toHaveBeenCalledExactlyOnceWith(request);
  });

  it.each([null, { ...review, revision: 4 }, { ...review, reviewId: "another" }, { ...review, state: "resolved" }])("sends nothing once the review has changed", async (current) => {
    const { decide, generation } = setup(current);
    const refresh = vi.fn(async () => undefined);
    await expect(decide("keep", refresh)).resolves.toContain("The review changed.");
    expect(generation.decideReview).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("says when a decision is no longer offered or could not be saved", async () => {
    await expect(setup({ ...review, canKeep: false }).decide("keep")).resolves.toBe("This review no longer offers that decision.");
    await expect(setup({ ...review, formatRepair: null }).decide("repair_format")).resolves.toBe("This review no longer offers that decision.");
    const refresh = vi.fn(async () => undefined);
    await expect(setup(review, false).decide("retry", refresh)).resolves.toContain("could not be saved");
    expect(refresh).toHaveBeenCalledOnce();
  });
});

describe("a text provider for a new story", () => {
  const provider = (id: string, changes = {}) => ({ id, providerRole: "text", enabled: true, isDefault: false, ...changes }) as unknown as ProviderListResponse["providers"][number];
  const using = (textProviderProfileId: string | null) => ({ textProviderProfileId }) as CampaignSummary;
  it.each([
    ["the campaign's own one", using("a"), [provider("a"), provider("b")], true],
    ["the campaign's own one, turned off", using("a"), [provider("a", { enabled: false }), provider("b", { isDefault: true })], false],
    ["the only one", using(null), [provider("a"), provider("b", { providerRole: "image" })], true],
    ["the default one", using(null), [provider("a"), provider("b", { isDefault: true })], true],
    ["no clear one", using(null), [provider("a"), provider("b")], false],
    ["no story provider, only an Auxiliary model", using(null), [provider("a", { providerRole: "auxiliary", isDefault: true })], false],
    ["no campaign", null, [provider("a")], false]
  ])("is found for %s", (_, campaign, providers, expected) => {
    expect(canResolveStoryTextProvider(campaign, providers)).toBe(expected);
  });
});
