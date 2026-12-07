import { parseHTML } from "linkedom";
import { expect, it, vi } from "vitest";
import { renderCastReview } from "../../apps/web/src/cast-review-queue.js";
import type { CampaignCastApi } from "../../packages/client-web/src/campaign-cast-api.js";

it("keeps a draft for another source while saving a decision in the same group", async () => {
  const { document } = parseHTML("<html><body></body></html>");
  const boundary = { turnNumber: 2, timelineRevision: 0 };
  const items = ["pier", "gate"].map((value, index) => ({
    id: value, resolvedCharacterId: "guide", proposal: { name: "Guide" },
    source: { turnNumber: index + 1, turnId: value, narrationRevision: 0 },
    details: [{ field: "state.location", value, observationIndex: 0, reason: "unsupported_subject", quote: value, sourceHash: value, canAcceptObservation: true }]
  }));
  const person = { id: "guide", name: "Guide", revision: 0, profile: {} };
  const api = { candidates: async () => ({ revision: 0, boundary, candidates: items.slice(), nextCursor: null }),
    list: async () => ({ revision: 0, boundary, characters: [person], nextCursor: null }),
    detail: async () => ({ character: person }),
    resolveDetail: async () => { items.shift(); } };
  renderCastReview({ document, container: document.body, api: api as unknown as CampaignCastApi, campaign: "campaign",
    current: () => true, editing: () => true, navigate() {}, back() {}, key: () => "test", clearKeys() {} });
  await vi.waitFor(() => expect(document.querySelectorAll("textarea")).toHaveLength(2));
  expect(document.body.textContent).toContain("Later observations can update this field");
  const draft = document.querySelectorAll("textarea")[1]!;
  draft.value = "Harbor office"; draft.dispatchEvent(new document.defaultView!.Event("input"));
  [...document.querySelectorAll("button")].find(button => button.textContent === "Apply and next")!.click();
  await vi.waitFor(() => expect(document.querySelectorAll("textarea")).toHaveLength(1));
  expect(document.querySelector("textarea")!.value).toBe("Harbor office");
});


it("offers only the actions permitted for each candidate detail", async () => {
  const { document } = parseHTML("<html><body></body></html>");
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  const candidate = { id: "one", resolvedCharacterId: "guide", proposal: { name: "Guide" }, source: { turnNumber: 1 },
    details: [{ field: "story.role", value: "captain", observationIndex: 0, reason: "claim", quote: "captain", sourceHash: "hash", canAcceptObservation: true, allowedActions: ["dismiss"] }] };
  const api = { candidates: async () => ({ revision: 0, boundary, candidates: [candidate], nextCursor: null }),
    list: async () => ({ revision: 0, boundary, characters: [{ id: "guide", name: "Guide", revision: 0, profile: {} }], nextCursor: null }) };
  renderCastReview({ document, container: document.body, api: api as unknown as CampaignCastApi, campaign: "campaign", current: () => true, editing: () => true, navigate() {}, back() {}, key: () => "test", clearKeys() {} });
  await vi.waitFor(() => expect(document.body.textContent).toContain("Dismiss detail"));
  expect(document.body.textContent).not.toContain("Keep as override");
  expect(document.body.textContent).not.toContain("Apply and next");
});


it("opens the selected candidate instead of the first pending item", async () => {
  const { document } = parseHTML("<html><body></body></html>");
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  const candidates = ["Ada", "Bea"].map(name => ({ id: name, resolvedCharacterId: name, proposal: { name }, source: { turnNumber: 1 }, details: [{ field: "story.role", value: name, observationIndex: 0, quote: name, sourceHash: name }] }));
  const api = { candidates: async () => ({ revision: 0, boundary, candidates, nextCursor: null }), list: async () => ({ revision: 0, boundary, characters: [], nextCursor: null }) };
  renderCastReview({ document, container: document.body, api: api as unknown as CampaignCastApi, campaign: "campaign", current: () => true, editing: () => true, navigate() {}, back() {}, key: () => "test", clearKeys() {}, initialItem: "detail:Bea:story.role" });
  await vi.waitFor(() => expect(document.body.textContent).toContain("Bea · Role"));
});


it("puts the selected candidate first when several sources share a field", async () => {
  const { document } = parseHTML("<html><body></body></html>");
  const boundary = { turnNumber: 2, timelineRevision: 0 };
  const candidates = ["one", "two"].map((id, index) => ({ id, resolvedCharacterId: "guide", proposal: { name: "Guide" }, source: { turnNumber: index + 1 }, details: [{ field: "story.role", value: id, observationIndex: 0, quote: id, sourceHash: id }] }));
  const api = { candidates: async () => ({ revision: 0, boundary, candidates, nextCursor: null }), list: async () => ({ revision: 0, boundary, characters: [{ id: "guide", name: "Guide", profile: {} }], nextCursor: null }) };
  renderCastReview({ document, container: document.body, api: api as unknown as CampaignCastApi, campaign: "campaign", current: () => true, editing: () => true, navigate() {}, back() {}, key: () => "test", clearKeys() {}, initialItem: "detail:guide:story.role:two" });
  await vi.waitFor(() => expect(document.querySelectorAll("textarea")).toHaveLength(2));
  expect(document.querySelectorAll("textarea")[0]!.value).toBe("two");
});

it("dismisses an unresolved detail by its original index", async () => {
  const { document } = parseHTML("<html><body></body></html>");
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  const candidate = { id: "one", reviewRevision: 7, proposal: { name: "Ada", identityEvidence: [], observations: [{ field: "story.role", value: "old", quote: "old" }, { field: "story.role", value: "captain", quote: "captain" }] }, reviewDetails: [{ observationIndex: 1, observation: { field: "story.role", value: "captain", quote: "captain" } }], source: { turnNumber: 1, sourceHash: "hash" } };
  Object.defineProperty(document.createElement("select").constructor.prototype, "value", { configurable: true, get() { return this._testValue ?? ""; }, set(value) { this._testValue = value; } });
  const reviewDecision = vi.fn(async () => ({})); const resolveCandidate = vi.fn(async () => ({ character: { id: "guide" } }));
  const api = { candidates: async () => ({ revision: 0, boundary, candidates: [candidate], nextCursor: null }), list: async () => ({ revision: 0, boundary, characters: [], nextCursor: null }), reviewDecision, resolveCandidate };
  renderCastReview({ document, container: document.body, api: api as unknown as CampaignCastApi, campaign: "campaign", current: () => true, editing: () => true, navigate() {}, back() {}, key: () => "test", clearKeys() {}, reviewReadVersion: 1, reviewWrites: true } as Parameters<typeof renderCastReview>[0]);
  await vi.waitFor(() => expect(document.body.textContent).toContain("Dismiss detail"));
  expect(document.body.textContent).not.toContain("Proposed Role: old");
  [...document.querySelectorAll("button")].find(button => button.textContent === "Dismiss detail")!.click();
  await vi.waitFor(() => expect(reviewDecision).toHaveBeenCalledWith("campaign", "one", expect.objectContaining({ action: "dismiss_detail", observationIndex: 1, expectedReviewRevision: 7 })));
});

it("shows workflow dismissals read-only and does not expose new controls on an old API", async () => {
  const { document } = parseHTML("<html><body></body></html>");
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  const api = { candidates: async () => ({ revision: 0, boundary, candidates: [], nextCursor: null }), dismissedReview: vi.fn(async () => ({ revision: 0, boundary, reviewRevision: 1, nextCursor: null, decisions: [{ decisionId: "receipt", candidateId: "candidate", canRestore: true, source: { turnNumber: 1, sourceHash: "hash" }, target: { kind: "identity", proposal: { name: "Ada", identityEvidence: [{ quote: "<b>Ada</b>" }] } } }] })) };
  const common = { document, container: document.body, api: api as unknown as CampaignCastApi, campaign: "campaign", current: () => true, editing: () => false, navigate() {}, back() {}, key: () => "test", clearKeys() {} };
  renderCastReview(common);
  await vi.waitFor(() => expect(document.body.textContent).toContain("Nothing needs review"));
  expect(document.body.textContent).not.toContain("Dismissed");
  renderCastReview({ ...common, reviewReadVersion: 1, reviewWrites: false });
  await vi.waitFor(() => expect(document.body.textContent).toContain("Dismissed"));
  [...document.querySelectorAll("button")].find(button => button.textContent === "Dismissed")!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Dismissals made with this review workflow"));
  expect(document.body.textContent).toContain("<b>Ada</b>");
  expect(document.querySelector("blockquote b")).toBeNull();
  expect([...document.querySelectorAll("button")].find(button => button.textContent === "Undo")!.disabled).toBe(true);
});

it("forwards the review revision when creating a character", async () => {
  const { document } = parseHTML("<html><body></body></html>");
  Object.defineProperty(document.createElement("select").constructor.prototype, "value", { configurable: true, get() { return this._testValue ?? ""; }, set(value) { this._testValue = value; } });
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  const candidate = { id: "one", reviewRevision: 7, proposal: { name: "Ada", identityEvidence: [], observations: [] }, source: { turnNumber: 1 } };
  const resolveCandidate = vi.fn(async () => ({ character: { id: "new" } }));
  const api = { candidates: async () => ({ revision: 0, boundary, candidates: [candidate], nextCursor: null }), list: async () => ({ revision: 0, boundary, characters: [], nextCursor: null }), resolveCandidate };
  renderCastReview({ document, container: document.body, api: api as unknown as CampaignCastApi, campaign: "campaign", current: () => true, editing: () => true, navigate() {}, back() {}, key: () => "test", clearKeys() {} });
  await vi.waitFor(() => expect(document.body.textContent).toContain("New character"));
  [...document.querySelectorAll("button")].find(button => button.textContent === "New character")!.click();
  await vi.waitFor(() => expect(resolveCandidate).toHaveBeenCalledWith("campaign", "one", expect.objectContaining({ action: "create", expectedReviewRevision: 7 })));
});

it("creates from remaining unresolved details after a detail dismissal", async () => {
  const { document } = parseHTML("<html><body></body></html>");
  Object.defineProperty(document.createElement("select").constructor.prototype, "value", { configurable: true, get() { return this._testValue ?? ""; }, set(value) { this._testValue = value; } });
  const boundary = { turnNumber: 1, timelineRevision: 0 }; let revision = 2;
  const observations = [{ field: "story.role", value: "old", quote: "old" }, { field: "story.role", value: "captain", quote: "captain" }];
  const candidate = () => ({ id: "one", reviewRevision: revision, proposal: { name: "Ada", identityEvidence: [], observations }, reviewDetails: observations.map((observation, observationIndex) => ({ observation, observationIndex })).filter(item => revision === 2 || item.observationIndex !== 0), source: { turnNumber: 1, sourceHash: "hash" } });
  const resolveCandidate = vi.fn(async () => ({ character: { id: "new" } }));
  const api = { candidates: async () => ({ revision: 0, boundary, candidates: [candidate()], nextCursor: null }), list: async () => ({ revision: 0, boundary, characters: [], nextCursor: null }), resolveCandidate,
    reviewDecision: vi.fn(async () => { revision++; return { candidateId: "one", decisionId: "receipt", reviewRevision: revision, revision: 0, boundary }; }) };
  renderCastReview({ document, container: document.body, api: api as unknown as CampaignCastApi, campaign: "campaign", current: () => true, editing: () => true, navigate() {}, back() {}, key: () => "test", clearKeys() {}, reviewReadVersion: 1, reviewWrites: true });
  await vi.waitFor(() => expect([...document.querySelectorAll("button")].filter(button => button.textContent === "Dismiss detail")).toHaveLength(2));
  [...document.querySelectorAll("button")].find(button => button.textContent === "Dismiss detail")!.click();
  await vi.waitFor(() => expect(document.body.textContent).not.toContain("Proposed Role: old"));
  expect(document.body.textContent).toContain("Proposed Role: captain");
  [...document.querySelectorAll("button")].find(button => button.textContent === "New character")!.click();
  await vi.waitFor(() => expect(resolveCandidate).toHaveBeenCalledWith("campaign", "one", expect.objectContaining({ action: "create", expectedReviewRevision: 3 })));
});

const boundary = { turnNumber: 1, timelineRevision: 0 }, RULE_HINT = 'A phrase may have been added to the campaign\'s "Not characters" list.';
const guard = () => ({ id: "one", reviewRevision: 7, proposal: { name: "The guard", aliases: [], existingCharacterId: null, identityEvidence: [], observations: [] }, reviewDetails: [], suggestedCharacterId: "guide", source: { turnNumber: 1, sourceHash: "hash" } });
function review(api: Record<string, unknown>, options: Partial<Parameters<typeof renderCastReview>[0]> = {}) {
  const { document } = parseHTML("<html><body></body></html>"), keys = new Map<string, string>();
  Object.defineProperty(document.createElement("select").constructor.prototype, "value", { configurable: true, get() { return this._testValue ?? ""; }, set(value) { this._testValue = value; } });
  renderCastReview({ document, container: document.body, campaign: "campaign", current: () => true, editing: () => true, navigate() {}, back() {}, clearKeys() {}, reviewReadVersion: 1, reviewWrites: true,
    key: (operation, value) => { const id = JSON.stringify([operation, value]); if (!keys.has(id)) keys.set(id, `key-${keys.size}`); return keys.get(id)!; },
    api: { candidates: async () => ({ revision: 3, boundary, candidates: [guard()], nextCursor: null }), list: async () => ({ revision: 3, boundary, characters: [{ id: "guide", name: "Guide", aliases: [], profile: {}, lastObservedTurn: 1 }], nextCursor: null }), reviewDecision: vi.fn(), ...api } as unknown as CampaignCastApi, ...options });
  const button = (text: string) => [...document.querySelectorAll("button")].find(entry => entry.textContent === text);
  return { document, button };
}

it("names the four answers and keeps Skip for now", async () => {
  const { document, button } = review({});
  await vi.waitFor(() => expect(button("Same as Guide")).toBeDefined());
  for (const label of ["Same as Guide", "New character", "Not a character", "Dismiss", "Skip for now"]) expect(button(label)?.disabled).toBe(false);
  expect(document.body.textContent).not.toMatch(/Attach to selected|separate character|Dismiss discovery|Unique-name/u);
});

it.each([["confident_v3", "Clear matches are made automatically. These need your answer."], ["strict", "This campaign always asks before matching a character."]] as const)("states the matching setting %s", async (matching, line) => {
  const { document } = review({}, { matching });
  await vi.waitFor(() => expect(document.body.textContent).toContain(line));
});

it("Not a character adds the rule, dismisses the item and can be undone", async () => {
  let pending = true, reviewRevision = 7; const rules: string[] = [];
  const reviewDecision = vi.fn(async (_campaign: string, candidateId: string, input: { action: string }) => { pending = input.action === "restore"; return { decisionId: "receipt", candidateId, reviewRevision: ++reviewRevision, revision: 3, boundary }; });
  const nonCharacterRules = { list: async () => ({ rules }), add: vi.fn(async (_campaign: string, phrase: string) => { rules.push(phrase); return { rules }; }), remove: vi.fn(async () => { rules.length = 0; return { rules }; }) };
  const { document, button } = review({ candidates: async () => ({ revision: 3, boundary, candidates: pending ? [{ ...guard(), reviewRevision }] : [], nextCursor: null }), reviewDecision, nonCharacterRules });
  await vi.waitFor(() => expect(button("Not a character")).toBeDefined()); button("Not a character")!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Nothing needs review."));
  expect(document.body.textContent).toContain("Not a character: “The guard”. Saved to the campaign's \"Not characters\" list.");
  expect(rules).toEqual(["The guard"]); expect(reviewDecision).toHaveBeenLastCalledWith("campaign", "one", expect.objectContaining({ action: "dismiss_identity", sourceHash: "hash", expectedReviewRevision: 7, expectedCastRevision: 3 }));
  await vi.waitFor(() => expect(button("Undo")?.disabled).toBe(false)); button("Undo")!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Identity: The guard"));
  expect(rules).toEqual([]); expect(reviewDecision).toHaveBeenLastCalledWith("campaign", "one", expect.objectContaining({ action: "restore", decisionId: "receipt", expectedReviewRevision: 8 }));
  expect(document.body.textContent).toContain("Dismissal undone.");
});

it.each([[409, "The story or cast changed, so this was not fully saved."], [503, "This could not be fully saved."]])("a Not a character that fails with %s is read again before any answer is offered", async (statusCode, reason) => {
  let release = () => {};
  const snapshot = async () => ({ revision: 3, boundary, candidates: [guard()], nextCursor: null });
  const candidates = vi.fn(snapshot), reviewDecision = vi.fn(async () => { throw Object.assign(new Error("failed"), { statusCode }); }), add = vi.fn(async () => ({ rules: ["The guard"] }));
  const { document, button } = review({ candidates, reviewDecision, nonCharacterRules: { list: async () => ({ rules: [] }), add, remove: async () => ({ rules: [] }) } });
  await vi.waitFor(() => expect(button("Not a character")).toBeDefined());
  candidates.mockImplementationOnce(() => new Promise(resolve => { release = () => { void snapshot().then(resolve); }; }));
  button("Not a character")!.click();
  await vi.waitFor(() => expect(candidates).toHaveBeenCalledTimes(2));
  expect(document.querySelectorAll("button")).toHaveLength(0);
  release(); await vi.waitFor(() => expect(button("Not a character")?.disabled).toBe(false));
  expect(document.querySelector('[role="status"]')!.textContent).toBe(`${reason} ${RULE_HINT}`);
  expect(button("Undo")).toBeUndefined(); expect(add).toHaveBeenCalledTimes(1); expect(reviewDecision).toHaveBeenCalledTimes(1);
});

it("a failed Not a character whose re-read also fails offers only Retry", async () => {
  const candidates = vi.fn(async () => ({ revision: 3, boundary, candidates: [guard()], nextCursor: null as string | null }));
  const { document, button } = review({ candidates, reviewDecision: vi.fn(async () => { throw Object.assign(new Error("failed"), { statusCode: 503 }); }), nonCharacterRules: { list: async () => ({ rules: [] }), add: async () => ({ rules: [] }), remove: async () => ({ rules: [] }) } });
  await vi.waitFor(() => expect(button("Not a character")).toBeDefined());
  candidates.mockRejectedValueOnce(new Error("Offline.")); button("Not a character")!.click();
  await vi.waitFor(() => expect(button("Retry")).toBeDefined());
  expect([...document.querySelectorAll("button")].map(entry => entry.textContent)).toEqual(["Retry", "Back to characters"]);
  expect(document.querySelector('[role="status"]')?.textContent).toContain(RULE_HINT);
  button("Retry")!.click(); await vi.waitFor(() => expect(button("Not a character")).toBeDefined());
  expect(document.querySelector('[role="status"]')!.textContent).toContain(RULE_HINT);
});

it("a lock found before a write keeps the item and says why", async () => {
  const reviewDecision = vi.fn(), list = vi.fn(async () => ({ rules: [] })), add = vi.fn();
  const { document, button } = review({ reviewDecision, nonCharacterRules: { list, add, remove: vi.fn() } }, { checkWrite: async () => false });
  await vi.waitFor(() => expect(button("Not a character")).toBeDefined()); button("Not a character")!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Finish or resolve generation before changing this match."));
  expect(add).not.toHaveBeenCalled(); expect(reviewDecision).not.toHaveBeenCalled();
});

it.each(["unverified", "profile_edit_proposal"])("a pending %s detail whose character is gone offers only Dismiss detail, through review decisions", async reason => {
  const candidate = { id: "one", reviewRevision: 7, resolvedCharacterId: "gone", proposal: { name: "Ada" }, source: { turnNumber: 1, sourceHash: "hash" },
    details: [{ field: "story.role", value: "captain", observationIndex: 2, reason, quote: "captain", sourceHash: "hash", canAcceptObservation: true, allowedActions: ["dismiss", "confirm", "accept"] }] };
  const reviewDecision = vi.fn(async () => ({ decisionId: "receipt", candidateId: "one", reviewRevision: 8, revision: 3, boundary })), resolveDetail = vi.fn(), detail = vi.fn();
  const { document, button } = review({ candidates: async () => ({ revision: 3, boundary, candidates: [candidate], nextCursor: null }), reviewDecision, resolveDetail, detail });
  await vi.waitFor(() => expect(button("Dismiss detail")).toBeDefined());
  for (const label of ["Apply and next", "Keep as override", "Apply to profile", "Dismiss"]) expect(button(label)).toBeUndefined();
  expect(document.querySelector("textarea")).toBeNull();
  button("Dismiss detail")!.click();
  await vi.waitFor(() => expect(reviewDecision).toHaveBeenCalledWith("campaign", "one", expect.objectContaining({ action: "dismiss_detail", observationIndex: 2, sourceHash: "hash", expectedReviewRevision: 7, expectedCastRevision: 3 })));
  expect(resolveDetail).not.toHaveBeenCalled(); expect(detail).not.toHaveBeenCalled();
});
