import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { renderCastReview } from "../../apps/web/src/cast-review-queue.js";
import type { CampaignCastApi } from "../../packages/client-web/src/campaign-cast-api.js";
import { buildReviewQueue, reviewPassProgress } from "../../packages/client-web/src/cast-review-queue.js";

describe("character review queue", () => {
  it("groups repeated details by character and field while placing identities first", () => {
    const candidate = (id: string, turnNumber: number) => ({ id, resolvedCharacterId: "person", proposal: { name: "Ada" }, source: { turnNumber }, details: [{ observationIndex: 0, field: "story.role", value: "captain", quote: id }] });
    const identity = { id: "match", proposal: { name: "Ada" }, source: { turnNumber: 3 } };
    const queue = buildReviewQueue([identity] as never, [candidate("one", 1), candidate("two", 2)] as never);
    expect(queue.map(item => item.kind)).toEqual(["identity", "detail"]);
    const detail = queue[1]!;
    expect(detail.kind === "detail" && detail.entries.map(entry => entry.candidate.id)).toEqual(["one", "two"]);
  });
  it("counts suggestions the same way as the Needs attention total and names the grouped decisions", () => {
    const candidate = (id: string, turnNumber: number) => ({ id, resolvedCharacterId: "person", proposal: { name: "Ada" }, source: { turnNumber }, details: [{ observationIndex: 0, field: "story.role", value: "captain", quote: id }] });
    const identity = { id: "match", proposal: { name: "Ada" }, source: { turnNumber: 3 } };
    const grouped = buildReviewQueue([identity] as never, [candidate("one", 1), candidate("two", 2)] as never);
    expect(reviewPassProgress(grouped)).toBe("3 suggestions left in this pass, in 2 decisions.");
    expect(reviewPassProgress(buildReviewQueue([identity] as never, [candidate("one", 1)] as never))).toBe("2 suggestions left in this pass.");
    expect(reviewPassProgress(buildReviewQueue([identity] as never, []))).toBe("1 suggestion left in this pass.");
  });

  it("marks a profile_edit_proposal group so it renders apart from observations", () => {
    const candidate = (reason: string) => ({ id: reason, resolvedCharacterId: "person", proposal: { name: "Ada" }, source: { turnNumber: 4 }, details: [{ observationIndex: 0, field: "story.role", value: "captain", quote: "q", reason }] });
    const [proposal] = buildReviewQueue([], [candidate("profile_edit_proposal")] as never), [plain] = buildReviewQueue([], [candidate("claim")] as never);
    expect(proposal).toMatchObject({ kind: "detail", profileProposal: true });
    expect(plain).toMatchObject({ kind: "detail", profileProposal: false });
  });

  it("a proposal group carries the authored value Apply replaces and names a differing profile field", () => {
    const candidate = (field: string, currentValue?: string) => ({ id: field, resolvedCharacterId: "person", proposal: { name: "Ada" }, source: { turnNumber: 4 },
      details: [{ observationIndex: 0, field, value: "tall", quote: "q", reason: "profile_edit_proposal", ...(currentValue ? { currentValue } : {}) }] });
    const [appearance] = buildReviewQueue([], [candidate("appearance.description", "a scar")] as never), [role] = buildReviewQueue([], [candidate("story.role")] as never);
    expect(appearance).toMatchObject({ profileProposal: true, currentValue: "a scar", replacesField: "Other visual details" });
    expect(role).toMatchObject({ profileProposal: true });
    expect(role).not.toHaveProperty("currentValue");
    expect(role).not.toHaveProperty("replacesField");
  });

  it("a Starting Character appearance proposal shows the authored value it replaces as Current", async () => {
    const { document } = parseHTML("<html><body></body></html>");
    const boundary = { turnNumber: 6, timelineRevision: 0 };
    const candidate = { id: "one", resolvedCharacterId: "ada", proposal: { name: "Ada" }, source: { turnNumber: 6 },
      details: [{ field: "appearance.description", value: "tall", currentValue: "a scar", observationIndex: 0, reason: "profile_edit_proposal", quote: "q", sourceHash: "hash", allowedActions: ["dismiss", "confirm"] }] };
    const person = { id: "ada", name: "Ada", revision: 2, origin: { kind: "protagonist", selectedCharacterId: null }, profile: { "appearance.description": "Hair: black braid. Other visual details: a scar" } };
    const api = { candidates: async () => ({ revision: 3, boundary, candidates: [candidate], nextCursor: null }),
      list: async () => ({ revision: 3, boundary, characters: [person], nextCursor: null }), detail: async () => ({ character: person }), resolveDetail: async () => {} };
    renderCastReview({ document, container: document.body, api: api as unknown as CampaignCastApi, campaign: "campaign", current: () => true, editing: () => true, navigate() {}, back() {}, key: () => "test", clearKeys() {} });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Proposed profile change"));
    expect(document.body.textContent).toContain("Current: a scar");
    expect(document.body.textContent).toContain("Replaces Other visual details");
    expect(document.body.textContent).not.toContain("black braid");
  });

  it.each([["status_after_death", "alive", "Ada was recorded as dead. The story now says otherwise.", "Set status to Alive"],
    ["status_claim", "dead", "Someone in the story says this about Ada. The narration does not confirm it.", "Set status to Dead"]])("asks about a %s in its own words and sends confirm", async (reason, value, text, label) => {
    const { document } = parseHTML("<html><body></body></html>"), boundary = { turnNumber: 6, timelineRevision: 0 }, sent: unknown[] = [];
    const detail = { field: "state.status", value, observationIndex: 0, reason, quote: "Ada came back.", sourceHash: "hash", allowedActions: ["dismiss", "confirm"] };
    const person = { id: "ada", name: "Ada", aliases: [], revision: 2, origin: { kind: "discovered" }, profile: { "state.status": "dead" } };
    const api = { candidates: async () => ({ revision: 3, boundary, candidates: [{ id: "one", resolvedCharacterId: "ada", proposal: { name: "Ada" }, source: { turnNumber: 6 }, details: [detail] }], nextCursor: null }),
      list: async () => ({ revision: 3, boundary, characters: [person], nextCursor: null }), detail: async () => ({ character: person }), resolveDetail: async (...args: unknown[]) => { sent.push(args[2]); } };
    renderCastReview({ document, container: document.body, api: api as unknown as CampaignCastApi, campaign: "campaign", current: () => true, editing: () => true, navigate() {}, back() {}, key: () => "test", clearKeys() {} } as never);
    await vi.waitFor(() => expect(document.body.textContent).toContain(text));
    expect(document.body.querySelector("textarea")).toBeNull();
    const buttons = [...document.body.querySelectorAll("button")];
    expect(buttons.some(button => button.textContent === "Dismiss")).toBe(true);
    buttons.find(button => button.textContent === label)!.click();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ action: "confirm", observationIndex: 0 });
    expect(sent[0]).not.toHaveProperty("confirmedValue");
  });

  const proposalReview = (resolveDetail: (...args: unknown[]) => Promise<void>, detailCalls: { count: number }) => {
    const { document } = parseHTML("<html><body></body></html>");
    const boundary = { turnNumber: 6, timelineRevision: 0 };
    const candidate = { id: "one", resolvedCharacterId: "ada", proposal: { name: "Ada" }, source: { turnNumber: 6 },
      details: [{ field: "story.role", value: "Captain", observationIndex: 0, reason: "profile_edit_proposal", quote: "q", sourceHash: "hash", allowedActions: ["dismiss", "confirm"] }] };
    const person = { id: "ada", name: "Ada", origin: { kind: "protagonist", selectedCharacterId: null }, profile: {} };
    const api = { candidates: async () => ({ revision: 3, boundary, candidates: [candidate], nextCursor: null }), list: async () => ({ revision: 3, boundary, characters: [person], nextCursor: null }),
      detail: async () => { detailCalls.count++; return { character: { ...person, revision: 2 } }; }, resolveDetail };
    renderCastReview({ document, container: document.body, api: api as unknown as CampaignCastApi, campaign: "campaign", current: () => true, editing: () => true, navigate() {}, back() {}, key: () => "test", clearKeys() {} });
    return document;
  };

  it("retrying Apply to profile reuses the pending request", async () => {
    const calls: unknown[] = [], detailCalls = { count: 0 };
    let fail = true;
    const document = proposalReview(async (...args) => { calls.push(args[2]); if (fail) { fail = false; throw new Error("network"); } }, detailCalls);
    const click = () => [...document.querySelectorAll("button")].find(button => button.textContent === "Apply to profile")!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Apply to profile"));
    click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await vi.waitFor(() => expect([...document.querySelectorAll("button")].find(button => button.textContent === "Apply to profile")!.disabled).toBe(false));
    click();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toBe(calls[0]);
    expect(detailCalls.count).toBe(1);
  });

  it("Dismiss on a proposal sends dismiss", async () => {
    const calls: unknown[] = [];
    const document = proposalReview(async (...args) => { calls.push(args[2]); }, { count: 0 });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Proposed profile change"));
    [...document.querySelectorAll("button")].find(button => button.textContent === "Dismiss")!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ action: "dismiss", observationIndex: 0, sourceHash: "hash" });
  });

  it("a profile_edit_proposal detail renders as Proposed profile change with Apply to profile and Dismiss and sends confirm", async () => {
    const { document } = parseHTML("<html><body></body></html>");
    const boundary = { turnNumber: 6, timelineRevision: 0 };
    const candidate = { id: "one", resolvedCharacterId: "ada", proposal: { name: "Ada" }, source: { turnNumber: 6 },
      details: [{ field: "story.role", value: "Captain", observationIndex: 0, reason: "profile_edit_proposal", quote: "They crowned her captain.", sourceHash: "hash", allowedActions: ["dismiss", "confirm"] }] };
    const resolveDetail = vi.fn(async () => { candidate.details = []; });
    const person = { id: "ada", name: "Ada", revision: 2, origin: { kind: "protagonist", selectedCharacterId: null }, profile: {} };
    const api = { candidates: async () => ({ revision: 3, boundary, candidates: candidate.details.length ? [candidate] : [], nextCursor: null }),
      list: async () => ({ revision: 3, boundary, characters: [person], nextCursor: null }), detail: async () => ({ character: person }), resolveDetail };
    renderCastReview({ document, container: document.body, api: api as unknown as CampaignCastApi, campaign: "campaign", current: () => true, editing: () => true, navigate() {}, back() {}, key: () => "test", clearKeys() {} });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Proposed profile change"));
    const labels = [...document.querySelectorAll("button")].map(button => button.textContent);
    expect(labels).toEqual(expect.arrayContaining(["Apply to profile", "Dismiss"]));
    expect(labels).not.toContain("Apply and next");
    expect(labels).not.toContain("Keep as override");
    expect(document.body.textContent).toContain('From turn 6: "They crowned her captain."');
    [...document.querySelectorAll("button")].find(button => button.textContent === "Apply to profile")!.click();
    await vi.waitFor(() => expect(resolveDetail).toHaveBeenCalledTimes(1));
    expect(resolveDetail).toHaveBeenCalledWith("campaign", "one", expect.objectContaining({ action: "confirm", observationIndex: 0, sourceHash: "hash" }));
    expect((resolveDetail.mock.calls as unknown[][])[0]![2]).not.toHaveProperty("confirmedValue");
    expect((resolveDetail.mock.calls as unknown[][])[0]![2]).not.toHaveProperty("expectedProfileRevision");
  });

  it("Apply to profile on a Starting Character proposal sends the profile revision it was listed at, and Dismiss does not", async () => {
    const { document } = parseHTML("<html><body></body></html>");
    const boundary = { turnNumber: 6, timelineRevision: 0 };
    const candidate = { id: "one", resolvedCharacterId: "ada", proposal: { name: "Ada" }, source: { turnNumber: 6 },
      details: [{ field: "story.role", value: "Captain", observationIndex: 0, reason: "profile_edit_proposal", quote: "They crowned her captain.", sourceHash: "hash",
        allowedActions: ["dismiss", "confirm"], currentValue: "Deckhand", profileRevision: 7 }] };
    const resolveDetail = vi.fn(async () => {});
    const person = { id: "ada", name: "Ada", revision: 2, origin: { kind: "protagonist", selectedCharacterId: null }, profile: {} };
    const api = { candidates: async () => ({ revision: 3, boundary, candidates: [candidate], nextCursor: null }),
      list: async () => ({ revision: 3, boundary, characters: [person], nextCursor: null }), detail: async () => ({ character: person }), resolveDetail };
    renderCastReview({ document, container: document.body, api: api as unknown as CampaignCastApi, campaign: "campaign", current: () => true, editing: () => true, navigate() {}, back() {}, key: () => "test", clearKeys() {} });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Apply to profile"));
    [...document.querySelectorAll("button")].find(button => button.textContent === "Apply to profile")!.click();
    await vi.waitFor(() => expect(resolveDetail).toHaveBeenCalledTimes(1));
    expect((resolveDetail.mock.calls as unknown[][])[0]![2]).toMatchObject({ action: "confirm", expectedProfileRevision: 7 });
    await vi.waitFor(() => expect([...document.querySelectorAll("button")].find(button => button.textContent === "Dismiss")!.disabled).toBe(false));
    [...document.querySelectorAll("button")].find(button => button.textContent === "Dismiss")!.click();
    await vi.waitFor(() => expect(resolveDetail).toHaveBeenCalledTimes(2));
    expect((resolveDetail.mock.calls as unknown[][])[1]![2]).toMatchObject({ action: "dismiss" });
    expect((resolveDetail.mock.calls as unknown[][])[1]![2]).not.toHaveProperty("expectedProfileRevision");
  });

  it("points a Starting Character detail to the character's page, never to a main character profile", async () => {
    const { document } = parseHTML("<html><body></body></html>");
    const boundary = { turnNumber: 6, timelineRevision: 0 };
    const candidate = { id: "one", resolvedCharacterId: "ada", proposal: { name: "Ada" }, source: { turnNumber: 6 },
      details: [{ field: "story.role", value: "Captain", observationIndex: 0, quote: "They crowned her captain.", sourceHash: "hash" }] };
    const person = { id: "ada", name: "Ada", revision: 2, origin: { kind: "protagonist", selectedCharacterId: null }, profile: {} };
    const api = { candidates: async () => ({ revision: 3, boundary, candidates: [candidate], nextCursor: null }),
      list: async () => ({ revision: 3, boundary, characters: [person], nextCursor: null }), detail: async () => ({ character: person }), resolveDetail: vi.fn() };
    renderCastReview({ document, container: document.body, api: api as unknown as CampaignCastApi, campaign: "campaign", current: () => true, editing: () => true, navigate() {}, back() {}, key: () => "test", clearKeys() {} });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Proposed: Captain"));
    expect(document.body.textContent).toContain("Change this field on the character's page, or dismiss the suggestion.");
    expect(document.body.textContent).not.toMatch(/main character/iu);
  });
});
