import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CastCharacter } from "../../packages/contracts/src/campaign-cast.js";
import { NexusApiError } from "../../packages/client-core/src/errors.js";
import { groupReviewIdentities, type ReviewCandidate } from "../../packages/client-web/src/cast-review-groups.js";
import type { ReviewAnswerApi, ReviewFence } from "../../packages/client-web/src/cast-review-answers.js";
import { renderReviewGroups, type ReviewChoices, type ReviewOutcome } from "../../apps/web/src/character-editor/review-groups-view.js";
import { renderReviewCreateForm } from "../../apps/web/src/character-editor/review-create-form.js";

const LOCK = "Finish or resolve the current generation before editing characters.";
const RULE_HINT = 'A phrase may have been added to the campaign\'s "Not characters" list.';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DANA = uuid(901), BORIN = uuid(902), CREATED = uuid(903), boundary = { turnNumber: 9, timelineRevision: 0 };
const fence: ReviewFence = { revision: 5, boundary, reviewRevision: 2 };
const person = (id: string, name: string, extra: Partial<CastCharacter> = {}) => ({ id, name, aliases: [], profile: {}, revision: 1, pinned: false, ignored: false, origin: { kind: "manual" }, firstObservedTurn: 1, lastObservedTurn: 4, ...extra }) as unknown as CastCharacter;
const people = [person(BORIN, "Borin"), person(DANA, "Dana Reyes", { profile: { "story.role": "Captain" }, lastObservedTurn: 7 } as never)];
let next = 0;
type Answer = NonNullable<ReviewCandidate["suggestion"]>["answer"];
function item(name: string, answer: Answer = null, extra: { turn?: number; targets?: string[]; quotes?: string[]; observations?: { field: string; value: string; quote: string }[] } = {}): ReviewCandidate {
  const id = uuid(++next), turn = extra.turn ?? next;
  return { id, reason: "identity_needs_review", reviewRevision: 2,
    suggestion: { answer, targets: (extra.targets ?? (answer === "same_as" ? [DANA] : [])).map(characterId => ({ characterId, reason: "exact_name" as const })) },
    proposal: { localKey: id, name, aliases: [], existingCharacterId: null, identityEvidence: (extra.quotes ?? [`${name} speaks on turn ${turn}.`]).map(quote => ({ paragraphId: "p1", quote })),
      observations: (extra.observations ?? []).map(value => ({ ...value, mode: "fact", speakerCharacterId: null, paragraphId: "p1" })) },
    source: { turnId: uuid(10_000 + turn), turnNumber: turn, narrationRevision: 0, sourceHash: "a".repeat(64) } } as ReviewCandidate;
}

function mount(candidates: ReviewCandidate[], options: { editing?: boolean; canWrite?: () => Promise<boolean>; api?: Partial<ReviewAnswerApi>; people?: CastCharacter[]; choices?: ReviewChoices } = {}) {
  const { document, window } = parseHTML("<html><body><div></div></body></html>"), host = document.querySelector("div")!;
  const focused: Element[] = [];
  window.HTMLElement.prototype.focus = function () { focused.push(this); };
  let revision = fence.revision, reviewRevision = fence.reviewRevision;
  const api = {
    resolveCandidate: vi.fn(async (_campaign: string, candidateId: string, input: { action: string; characterId?: string }) => ({ candidateId, revision: ++revision, boundary, observationIds: [], character: person(input.characterId ?? CREATED, "Created") })),
    reviewDecision: vi.fn(async (_campaign: string, candidateId: string, input: { action: string }) => ({ candidateId, decisionId: uuid(700 + reviewRevision), reviewRevision: ++reviewRevision, revision, boundary, disposition: input.action })),
    nonCharacterRules: { list: vi.fn(async () => ({ rules: [] })), add: vi.fn(async (_campaign: string, phrase: string) => ({ rules: [phrase] })), remove: vi.fn(async () => ({ rules: [] })) },
    ...options.api
  };
  const cast = options.people ?? people, groups = groupReviewIdentities(candidates, new Set(cast.map(entry => entry.id)));
  const changed: ReviewOutcome[] = [], onCreate = vi.fn(), onOneAtATime = vi.fn();
  const handle = renderReviewGroups(host, { groups, people: cast, editing: options.editing ?? true, fence, choices: options.choices ?? new Map(), onCreate, onOneAtATime,
    context: { api: api as unknown as ReviewAnswerApi, campaign: "campaign", key: (operation, payload) => JSON.stringify([operation, payload]), canWrite: options.canWrite ?? (async () => true) },
    source(candidate, quote) { const line = document.createElement("p"); line.className = "source"; line.textContent = `Source turn ${candidate.source.turnNumber}: ${quote}`; return line; },
    onChanged: outcome => { changed.push(outcome); } });
  const cards = () => [...host.querySelectorAll<HTMLElement>(".review-group")];
  const radio = (card: HTMLElement, kind: string) => card.querySelector<HTMLInputElement>(`input[value="${kind}"]`)!;
  const button = (root: HTMLElement, text: string) => [...root.querySelectorAll("button")].find(entry => entry.textContent === text)!;
  const choose = (card: HTMLElement, kind: string) => { radio(card, kind).checked = true; radio(card, kind).dispatchEvent(new window.Event("change")); };
  const select = (card: HTMLElement, id: string) => { const list = card.querySelector("select")!; [...list.querySelectorAll("option")].find(option => option.value === id)!.selected = true; list.dispatchEvent(new window.Event("change")); };
  return { document, window, host, api, groups, handle, changed, onCreate, onOneAtATime, focused, cards, radio, button, choose, select };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const conflict = (domainCode = "cast_revision_conflict", statusCode = 409) => new NexusApiError("Refused.", { statusCode, domainCode });
afterEach(() => { next = 0; });

describe("review groups", () => {
  it("shows a group's names, its passages and three quotes with their turns; the rest are in a closed disclosure", () => {
    const view = mount([item("Dana", "same_as", { turn: 1 }), item("The captain", "same_as", { turn: 2 }), ...[3, 4, 5].map(turn => item("Dana", "same_as", { turn }))]);
    const card = view.cards()[0]!;
    expect(view.cards()).toHaveLength(1);
    expect(card.querySelector("h4")?.textContent).toBe("Dana, The captain");
    expect(card.textContent).toContain("5 passages");
    const more = card.querySelector("details")!;
    expect(more.querySelector("summary")?.textContent).toBe("2 more"); expect(more.hasAttribute("open")).toBe(false);
    expect([...more.querySelectorAll("blockquote")].map(quote => quote.textContent)).toEqual(["Dana speaks on turn 4.", "Dana speaks on turn 5."]);
    expect([...card.querySelectorAll("blockquote")].filter(quote => !more.contains(quote)).map(quote => quote.textContent)).toEqual(["Dana speaks on turn 1.", "The captain speaks on turn 2.", "Dana speaks on turn 3."]);
    expect(card.querySelectorAll(".source")[1]?.textContent).toBe("Source turn 2: The captain speaks on turn 2.");
    const single = mount([item("<b>Mara</b>")]).cards()[0]!;
    expect(single.textContent).toContain("1 passage"); expect(single.textContent).not.toContain("passages");
    expect(single.querySelector("details")).toBeNull(); expect(single.querySelector("b")).toBeNull();
  });

  it("checks the suggested answer, and leaves a group without one unanswered until the user chooses", async () => {
    const view = mount([item("Dana", "same_as"), item("Mara", "new_character"), item("The guard", "not_a_character"), item("Someone")]);
    const checked = (card: HTMLElement) => [...card.querySelectorAll<HTMLInputElement>('input[type="radio"]')].filter(entry => entry.checked).map(entry => entry.value);
    expect(view.cards().map(checked)).toEqual([["same_as"], ["new_character"], ["not_a_character"], []]);
    expect(view.cards().map(card => view.button(card, "Accept").disabled)).toEqual([false, false, false, true]);
    const open = view.cards()[3]!;
    expect([...open.querySelectorAll("label")].map(label => label.textContent)).toEqual(expect.arrayContaining(["New character", "Not a character"]));
    view.choose(open, "not_a_character");
    expect(view.button(open, "Accept").disabled).toBe(false);
    expect(checked(open)).toEqual(["not_a_character"]);
  });

  it("lists likely characters first, names the selected one in the label and previews it", () => {
    const unknown = uuid(999), view = mount([item("Dana", null, { targets: [unknown, DANA] })]), card = view.cards()[0]!;
    const options = () => [...card.querySelectorAll("option")];
    expect(options().map(option => option.value)).toEqual([DANA, BORIN]);
    const label = () => view.radio(card, "same_as").closest("label")?.textContent;
    expect(label()).toBe("Same as Dana Reyes");
    expect(card.querySelector(".review-preview")?.textContent).toContain("Role: Captain"); expect(card.querySelector(".review-preview")?.textContent).toContain("Last observed turn 7");
    view.select(card, BORIN);
    expect(label()).toBe("Same as Borin"); expect(card.querySelector(".review-preview")?.textContent).toContain("Last observed turn 4");
    // Choosing a character is choosing the answer.
    expect(view.radio(card, "same_as").checked).toBe(true); expect(view.button(card, "Accept").disabled).toBe(false);
  });

  it("asks for a character when none is likely, and tells two with the same label apart", () => {
    const twins = [person(DANA, "Dana"), person(BORIN, "Dana")], view = mount([item("Someone")], { people: twins }), card = view.cards()[0]!;
    const labels = [...card.querySelectorAll("option")].map(option => option.textContent);
    expect(labels[0]).toBe("Choose a character"); expect(new Set(labels).size).toBe(3);
    view.choose(card, "same_as"); expect(view.button(card, "Accept").disabled).toBe(true);
    view.select(card, BORIN); expect(view.button(card, "Accept").disabled).toBe(false);
    const empty = mount([item("Someone")], { people: [] });
    expect(empty.radio(empty.cards()[0]!, "same_as").disabled).toBe(true);
  });

  it("counts the suggestions in Accept all and leaves it out when there are none", () => {
    const view = mount([item("Dana", "same_as"), item("Borin", "same_as", { targets: [BORIN] }), item("Mara", "new_character"), item("The guard", "not_a_character"), item("Someone")]);
    expect(view.button(view.host, "Accept all suggestions (4)")).toBeDefined();
    expect(view.host.textContent).toContain("2 same as · 1 new · 1 not a character");
    expect(mount([item("Someone")]).host.textContent).not.toContain("Accept all suggestions");
  });

  const acceptAll = (view: ReturnType<typeof mount>) => view.host.querySelector<HTMLButtonElement>(".review-accept-all button")!;
  const summary = (view: ReturnType<typeof mount>) => view.host.querySelector(".review-accept-all span")!.textContent;
  it("Accept all leaves a card whose answer was changed, and its count follows the cards", async () => {
    const [dana, mara, guard] = [item("Dana", "same_as"), item("Mara", "new_character"), item("The guard", "not_a_character")], view = mount([dana, mara, guard]);
    view.choose(view.cards()[0]!, "not_a_character");
    expect(acceptAll(view).textContent).toBe("Accept all suggestions (2)"); expect(summary(view)).toBe("1 new · 1 not a character");
    acceptAll(view).click(); await settle();
    expect(vi.mocked(view.api.resolveCandidate).mock.calls.map(call => call[1])).toEqual([mara.id]); expect(vi.mocked(view.api.reviewDecision).mock.calls.map(call => call[1])).toEqual([guard.id]);
    expect(vi.mocked(view.api.nonCharacterRules.add).mock.calls.map(call => call[1])).toEqual(["The guard"]);
    expect(view.changed.map(outcome => outcome.message)).toEqual(["Saved 2 groups. 1 group is left to answer."]);
  });

  it("Accept all leaves a card whose character was changed, and an unsure card that was answered", async () => {
    const dana = item("Dana", "same_as"), view = mount([dana, item("Borin", "same_as", { targets: [BORIN] }), item("Someone")]);
    view.select(view.cards()[1]!, DANA); view.choose(view.cards()[2]!, "new_character");
    expect(acceptAll(view).textContent).toBe("Accept all suggestions (1)"); expect(summary(view)).toBe("1 same as");
    acceptAll(view).click(); await settle();
    expect(vi.mocked(view.api.resolveCandidate).mock.calls.map(call => call[1])).toEqual([dana.id]);
    expect(view.changed[0]?.message).toBe("Saved 1 group. 2 groups are left to answer.");
  });

  it("a card changed back to its suggestion is included again", async () => {
    const view = mount([item("Dana", "same_as"), item("Mara", "new_character")]), [dana, mara] = view.cards();
    view.choose(dana!, "not_a_character"); view.select(dana!, BORIN); view.select(mara!, BORIN);
    expect(acceptAll(view).textContent).toBe("Accept all suggestions (0)");
    view.select(dana!, DANA); expect(summary(view)).toBe("1 same as");
    // The character left in the list does not matter to an answer that names none.
    view.choose(mara!, "new_character");
    expect(acceptAll(view).textContent).toBe("Accept all suggestions (2)"); expect(summary(view)).toBe("1 same as · 1 new");
    acceptAll(view).click(); await settle();
    expect(view.changed[0]?.message).toBe("Saved all 2 groups.");
  });

  it("with every suggestion changed, Accept all cannot be used", async () => {
    const view = mount([item("Dana", "same_as"), item("Someone")]), card = view.cards()[0]!;
    view.choose(card, "new_character");
    expect(acceptAll(view).textContent).toBe("Accept all suggestions (0)"); expect(acceptAll(view).disabled).toBe(true); expect(summary(view)).toBe("");
    view.choose(card, "same_as"); expect(acceptAll(view).disabled).toBe(false);
    expect(view.api.resolveCandidate).not.toHaveBeenCalled();
  });

  it("a changed card before the one that failed does not hide that a phrase may have been added", async () => {
    const view = mount([item("Dana", "same_as"), item("The guard", "not_a_character")], { api: { reviewDecision: vi.fn(async () => { throw conflict(); }) } as never });
    view.choose(view.cards()[0]!, "new_character"); acceptAll(view).click(); await settle();
    expect(view.changed[0]?.message).toBe(`Saved 0 of 1 groups. The story or characters changed, so the rest are still here. ${RULE_HINT}`);
  });

  it("shows a kept choice again, unless the group's suggestion, passages or the chosen character changed", () => {
    const choices: ReviewChoices = new Map(), dana = item("Dana", "same_as"), first = mount([dana], { choices });
    first.select(first.cards()[0]!, BORIN);
    const shown = (candidates: ReviewCandidate[], cast = people) => {
      const view = mount(candidates, { choices, people: cast });
      return [view.cards()[0]!.querySelector("label")!.textContent, acceptAll(view)?.textContent];
    };
    expect(shown([dana])).toEqual(["Same as Borin", "Accept all suggestions (0)"]);
    const suggestion = ["Same as Dana Reyes", "Accept all suggestions (1)"];
    expect(shown([dana, item("Dana", "same_as")])).toEqual(suggestion);
    expect(shown([{ ...dana, source: { ...dana.source, sourceHash: "b".repeat(64) } }])).toEqual(suggestion);
    expect(shown([{ ...dana, suggestion: { answer: null, targets: dana.suggestion!.targets } }])).toEqual(["Same as Dana Reyes", undefined]);
    expect(shown([dana], [people[1]!])).toEqual(suggestion);
  });

  it("saves one answer and names the next group", async () => {
    const candidates = [item("Dana", "same_as"), item("Mara", "new_character")], view = mount(candidates);
    view.button(view.cards()[0]!, "Accept").click(); await settle();
    expect(view.api.resolveCandidate).toHaveBeenCalledWith("campaign", candidates[0]!.id, expect.objectContaining({ action: "attach", characterId: DANA, expectedCastRevision: 5, expectedBoundary: boundary, expectedReviewRevision: 2 }));
    expect(view.changed).toEqual([{ message: "Saved “Dana” as Dana Reyes.", undo: null, fence: { revision: 6, boundary, reviewRevision: 2 }, next: candidates[1]!.id }]);
    expect(view.handle.focus(candidates[1]!.id)).toBe(true); expect(view.focused.at(-1)?.textContent).toBe("Mara");
    expect(view.handle.focus("gone")).toBe(false);
  });

  it("New character opens the form without writing; One at a time opens the group's items", async () => {
    const view = mount([item("Mara", "new_character")]), card = view.cards()[0]!;
    view.button(card, "Accept").click(); await settle();
    expect(view.onCreate).toHaveBeenCalledWith(view.groups[0]); expect(view.api.resolveCandidate).not.toHaveBeenCalled(); expect(view.changed).toEqual([]);
    view.button(card, "One at a time").click(); expect(view.onOneAtATime).toHaveBeenCalledWith(view.groups[0]);
  });

  it("Not a character and Dismiss return an undo", async () => {
    const guard = item("The guard", "not_a_character"), view = mount([guard]);
    view.button(view.cards()[0]!, "Accept").click(); await settle();
    expect(view.changed[0]).toMatchObject({ message: 'Not a character: “The guard”. Saved to the campaign\'s "Not characters" list.', undo: { rules: ["The guard"], restore: [{ candidateId: guard.id }] }, next: null });
    const dismissed = mount([item("Someone")]);
    dismissed.button(dismissed.cards()[0]!, "Dismiss").click(); await settle();
    expect(dismissed.changed[0]).toMatchObject({ message: "Dismissed “Someone”.", undo: { rules: [], restore: [{}] } });
    expect(dismissed.api.nonCharacterRules.add).not.toHaveBeenCalled();
  });

  it("says which passages the server refused", async () => {
    let calls = 0;
    const resolveCandidate = vi.fn(async (_campaign: string, candidateId: string) => { if (calls++) throw conflict("cast_invalid_request", 422); return { candidateId, revision: 6, boundary, observationIds: [], character: people[1]! }; });
    const view = mount([item("Dana", "same_as"), item("Dana", "same_as")], { api: { resolveCandidate } as never });
    view.button(view.cards()[0]!, "Accept").click(); await settle();
    expect(view.changed[0]?.message).toBe("Saved 1 of 2 passages as Dana Reyes. “Dana” could not be saved from this passage and is still in review.");
  });

  it("shows progress with every control disabled, then says what was saved", async () => {
    const waiting: (() => void)[] = [];
    const resolveCandidate = vi.fn((_campaign: string, candidateId: string) => new Promise(resolve => waiting.push(() => resolve({ candidateId, revision: 6, boundary, observationIds: [], character: people[1]! }))));
    const view = mount([item("Dana", "same_as"), item("Borin", "same_as", { targets: [BORIN] }), item("Someone")], { api: { resolveCandidate } as never });
    view.button(view.host, "Accept all suggestions (2)").click(); await settle();
    const status = view.host.querySelector('[role="status"]')!;
    expect(status.textContent).toBe("Saving 1 of 2…");
    expect([...view.host.querySelectorAll<HTMLButtonElement>("button,input,select")].every(control => control.disabled)).toBe(true);
    waiting.shift()!(); await settle(); expect(status.textContent).toBe("Saving 2 of 2…");
    waiting.shift()!(); await settle();
    expect(view.changed).toEqual([expect.objectContaining({ message: "Saved all 2 groups.", undo: null, next: null })]);
    expect(resolveCandidate).toHaveBeenCalledTimes(2);
    const one = mount([item("Dana", "same_as")]);
    one.button(one.host, "Accept all suggestions (1)").click(); await settle();
    expect(one.changed[0]?.message).toBe("Saved 1 group.");
  });

  it("never reports plain success when a group kept a refused passage", async () => {
    const resolveCandidate = vi.fn(async (_campaign: string, candidateId: string, input: { characterId?: string }) => { if (input.characterId === BORIN) throw conflict("cast_invalid_request", 422); return { candidateId, revision: 6, boundary, observationIds: [], character: people[1]! }; });
    const view = mount([item("Borin", "same_as", { targets: [BORIN] }), item("Dana", "same_as")], { api: { resolveCandidate } as never });
    view.button(view.host, "Accept all suggestions (2)").click(); await settle();
    expect(view.changed[0]?.message).toBe("Saved 1 of 2 groups. “Borin” could not be saved from this passage and is still in review.");
  });

  it.each([
    ["the cast changed", conflict(), "The story or characters changed, so the rest are still here."],
    ["a generation started", conflict("cast_generation_active"), LOCK],
    ["anything else", new Error("offline"), "The rest could not be saved and are still here."]
  ])("Accept all that stops partway says so when %s", async (_case, error, sentence) => {
    let calls = 0;
    const resolveCandidate = vi.fn(async (_campaign: string, candidateId: string) => { if (++calls === 4) throw error; return { candidateId, revision: 5 + calls, boundary, observationIds: [], character: people[0]! }; });
    const ids = Array.from({ length: 7 }, (_, index) => uuid(800 + index)), cast = ids.map((id, index) => person(id, `Person ${index}`));
    const view = mount(ids.map((id, index) => item(`Name ${index}`, "same_as", { targets: [id] })), { api: { resolveCandidate } as never, people: cast });
    view.button(view.host, "Accept all suggestions (7)").click(); await settle();
    expect(view.changed).toHaveLength(1); expect(view.changed[0]?.message).toBe(`Saved 3 of 7 groups. ${sentence}`);
    expect(resolveCandidate).toHaveBeenCalledTimes(4);
  });

  it("a lock found before a write stops the run with the lock copy", async () => {
    let asked = 0;
    const view = mount([item("Dana", "same_as"), item("Borin", "same_as", { targets: [BORIN] })], { canWrite: async () => ++asked < 2 });
    view.button(view.host, "Accept all suggestions (2)").click(); await settle();
    expect(view.changed[0]?.message).toBe(`Saved 1 of 2 groups. ${LOCK}`); expect(view.api.resolveCandidate).toHaveBeenCalledTimes(1);
  });

  it("a failed Not a character warns that a phrase may have been added", async () => {
    const failing = { reviewDecision: vi.fn(async () => { throw conflict(); }) } as never;
    const one = mount([item("The guard", "not_a_character")], { api: failing });
    one.button(one.cards()[0]!, "Accept").click(); await settle();
    expect(one.changed[0]?.message).toBe(`The story or characters changed, so “The guard” was not fully saved. ${RULE_HINT}`);
    const all = mount([item("The guard", "not_a_character")], { api: failing });
    all.button(all.host, "Accept all suggestions (1)").click(); await settle();
    expect(all.changed[0]?.message).toBe(`Saved 0 of 1 groups. The story or characters changed, so the rest are still here. ${RULE_HINT}`);
    const dismissed = mount([item("The guard")], { api: failing });
    dismissed.button(dismissed.cards()[0]!, "Dismiss").click(); await settle();
    expect(dismissed.changed[0]?.message).toBe("The story or characters changed, so “The guard” was not fully saved.");
  });

  it("starts no write and draws nothing after dispose", async () => {
    const waiting: (() => void)[] = [];
    const resolveCandidate = vi.fn((_campaign: string, candidateId: string) => new Promise(resolve => waiting.push(() => resolve({ candidateId, revision: 6, boundary, observationIds: [], character: people[1]! }))));
    const view = mount([item("Dana", "same_as"), item("Borin", "same_as", { targets: [BORIN] })], { api: { resolveCandidate } as never });
    view.button(view.host, "Accept all suggestions (2)").click(); await settle();
    view.handle.dispose(); const before = view.host.innerHTML;
    waiting.shift()!(); await settle();
    expect(resolveCandidate).toHaveBeenCalledTimes(1); expect(view.changed).toEqual([]); expect(view.host.innerHTML).toBe(before);
  });

  it("with editing off, answers are disabled and passages can still be read", () => {
    const view = mount([item("Dana", "same_as")], { editing: false }), card = view.cards()[0]!;
    expect([view.button(view.host, "Accept all suggestions (1)"), view.button(card, "Accept"), view.button(card, "Dismiss"), view.radio(card, "new_character"), card.querySelector("select")!].map(control => control.disabled)).toEqual([true, true, true, true, true]);
    expect(view.button(card, "One at a time").disabled).toBe(false);
  });
});

describe("create from review form", () => {
  function form(submit = vi.fn(async () => {}), cancel = vi.fn()) {
    const observations = [{ field: "story.role", value: "gatekeeper", quote: "Mara keeps the gate." }];
    const view = mount([item("Mara", "new_character", { observations }), item("Mara", "new_character", { observations })]);
    const host = view.document.createElement("section"); view.document.body.append(host);
    const handle = renderReviewCreateForm(host, { group: view.groups[0]!, fieldLabel: path => path === "story.role" ? "Role" : path, submit, cancel });
    const input = host.querySelector("input")!, type = (value: string) => { input.value = value; input.dispatchEvent(new view.window.Event("input")); };
    const send = () => host.querySelector("form")!.dispatchEvent(new view.window.Event("submit", { cancelable: true }));
    return { ...view, host, handle, input, type, send, submit, cancel };
  }
  it("fills in the name, lists each story detail once and knows when the name changed", async () => {
    const view = form();
    expect(view.input.value).toBe("Mara"); expect(view.handle.dirty()).toBe(false);
    expect([...view.host.querySelectorAll("li p")].map(line => line.textContent)).toEqual(["Role: gatekeeper"]);
    expect(view.host.querySelector("blockquote")?.textContent).toBe("Mara keeps the gate.");
    view.type("Mara Vell"); expect(view.handle.dirty()).toBe(true);
    view.type("  "); expect(view.button(view.host, "Create character").disabled).toBe(true);
    view.type(" Mara Vell "); view.send(); await settle(); expect(view.submit).toHaveBeenCalledWith("Mara Vell");
    view.button(view.host, "Back to review").click(); expect(view.cancel).toHaveBeenCalledTimes(1);
  });
  it("keeps the name when saving fails and does not send twice", async () => {
    let fail!: (error: Error) => void;
    const view = form(vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; })));
    view.type("Mara Vell"); view.send(); view.send(); expect(view.submit).toHaveBeenCalledTimes(1);
    expect(view.button(view.host, "Create character").disabled).toBe(true);
    fail(new Error("Not saved.")); await settle();
    expect(view.host.querySelector('[role="alert"]')?.textContent).toBe("Not saved."); expect(view.input.value).toBe("Mara Vell");
    expect(view.button(view.host, "Create character").disabled).toBe(false);
  });
});
