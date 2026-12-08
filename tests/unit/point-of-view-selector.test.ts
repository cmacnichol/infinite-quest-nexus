import { describe, expect, it, vi } from "vitest";
import type { PointOfViewSelection } from "../../packages/contracts/src/index.js";
import { createPointOfViewSession, currentPointOfView, pointOfViewForSubmission, pointOfViewSelectorView, reconcilePointOfView, type PointOfViewSelectorState } from "../../packages/client-core/src/index.js";

const ALDEN = "10000000-0000-4000-8000-000000000001", MARA = "10000000-0000-4000-8000-000000000002", ILSE = "10000000-0000-4000-8000-000000000003";
type Candidate = PointOfViewSelection["candidates"][number];
const person = (characterId: string, name: string, extra: Partial<Candidate> = {}): Candidate =>
  ({ characterId, name, startingCharacter: characterId === ALDEN, status: null, thin: false, lastKnownLocation: null, ...extra });
const selection = (extra: Partial<PointOfViewSelection> = {}): PointOfViewSelection => ({ playMode: "story_only", available: true, unavailableReason: null,
  startingCharacterId: ALDEN, selectedCharacterId: ALDEN, fallback: null, candidates: [person(ALDEN, "Alden Vey"), person(MARA, "Mara")], ...extra });
const state = (read: PointOfViewSelection, chosenId: string | null = null): PointOfViewSelectorState => ({ read, chosenId, lostName: null });
const played = { hasAcceptedTurn: true, generating: false, latestTurnCharacterId: ALDEN };

describe("point-of-view selector view", () => {
  it("shows the server's character until the player chooses one", () => {
    const view = pointOfViewSelectorView(state(selection()), played);
    expect(view).toMatchObject({ visible: true, enabled: true, notice: null, placeholder: "What does Alden Vey do?", selected: { id: ALDEN, initials: "AV", current: true } });
    expect(pointOfViewSelectorView(state(selection(), MARA), played)).toMatchObject({ placeholder: "What does Mara do?", selected: { id: MARA, current: false } });
  });

  it("hides in Game mode and before the first accepted turn", () => {
    for (const view of [pointOfViewSelectorView(state(selection({ playMode: "game", available: false })), played),
      pointOfViewSelectorView(state(selection()), { ...played, hasAcceptedTurn: false })]) {
      expect(view).toMatchObject({ visible: false, choicesVisible: true, notice: null });
    }
  });

  it("is disabled while a turn is being written", () => {
    expect(pointOfViewSelectorView(state(selection()), { ...played, generating: true })).toMatchObject({ visible: true, enabled: false });
  });

  it("describes status and last known location, and marks the current character", () => {
    const view = pointOfViewSelectorView(state(selection({ candidates: [person(ALDEN, "Alden"),
      person(MARA, "Mara", { status: "missing", lastKnownLocation: { value: "The harbor", turnNumber: 4 } }),
      person(ILSE, "Ilse", { status: "alive", lastKnownLocation: { value: "The inn", turnNumber: 0 } })] })), played);
    expect(view.options.map((option) => option.detail)).toEqual(["Current", "Missing · Last seen: The harbor (turn 4)", "Last seen: The inn"]);
  });

  it("two characters with the same name are told apart by detail", () => {
    const at = (value: string) => ({ lastKnownLocation: { value, turnNumber: 2 } });
    const details = pointOfViewSelectorView(state(selection({ candidates: [person(ALDEN, "Alden"), person(MARA, "Mara", at("Harbor")), person(ILSE, "Mara", at("Inn"))] })), played)
      .options.slice(1).map((option) => option.detail);
    expect(new Set(details).size).toBe(2);
  });

  it.each([
    ["story_memory_off", "Turn on Story Memory to change the point of view."],
    ["tracking_off", "Set Character tracking to Track and use in story to change the point of view."],
    ["installation_context_off", "Character context is turned off for this installation."]
  ] as const)("says what to turn on for %s", (unavailableReason, text) => {
    const view = pointOfViewSelectorView(state(selection({ available: false, unavailableReason, candidates: [person(ALDEN, "Alden")] })), played);
    expect(view).toMatchObject({ visible: true, enabled: false, notice: { kind: "unavailable", text } });
  });

  it("names the previous character after a fallback, until the player chooses", () => {
    const read = selection({ fallback: { reason: "not_eligible", previousName: "Ilse" } });
    expect(pointOfViewSelectorView(state(read), played).notice).toEqual({ kind: "fallback", text: "Ilse is no longer available as point of view. The next turn follows Alden Vey." });
    expect(pointOfViewSelectorView(state(read, MARA), played).notice).toBeNull();
  });

  it("says both that the character changed and what to turn on when context was turned off", () => {
    const read = selection({ available: false, unavailableReason: "story_memory_off", candidates: [person(ALDEN, "Alden")], fallback: { reason: "context_off", previousName: "Mara" } });
    expect(pointOfViewSelectorView(state(read), { ...played, latestTurnCharacterId: MARA }).notice?.text)
      .toBe("Mara is no longer available as point of view. The next turn follows Alden. Turn on Story Memory to change the point of view.");
  });

  it("warns about a name-only character and links to them, but not for the Starting Character", () => {
    const read = selection({ candidates: [person(ALDEN, "Alden", { thin: true }), person(MARA, "Mara", { thin: true })] });
    expect(pointOfViewSelectorView(state(read), played).notice).toBeNull();
    expect(pointOfViewSelectorView(state(read, MARA), played)).toMatchObject({ enabled: true,
      notice: { kind: "thin", text: "Only a name so far. The narrator will invent the rest.", characterLinkId: MARA } });
  });

  it("shows the latest turn's choices only to the character who led it", () => {
    expect(pointOfViewSelectorView(state(selection(), MARA), played).choicesVisible).toBe(false);
    expect(pointOfViewSelectorView(state(selection(), MARA), { ...played, latestTurnCharacterId: MARA }).choicesVisible).toBe(true);
    // A turn without an id was led by the Starting Character.
    expect(pointOfViewSelectorView(state(selection()), { ...played, latestTurnCharacterId: null }).choicesVisible).toBe(true);
  });
});

describe("submission and refresh", () => {
  it("shows the replaced turn's character, also when they are no longer offered for new turns", () => {
    const replacing = { ...played, latestTurnCharacterId: MARA, generating: true, replacing: true };
    const unticked = state(selection({ candidates: [person(ALDEN, "Alden Vey")], fallback: { reason: "not_eligible", previousName: "Mara" } }));
    expect(pointOfViewSelectorView(unticked, replacing)).toMatchObject({ enabled: false, notice: null, choicesVisible: true, placeholder: "What does Mara do?", selected: { id: MARA, name: "Mara", current: true } });
    expect(pointOfViewSelectorView(unticked, replacing).options.map((option) => option.id)).toEqual([ALDEN, MARA]);
    expect(pointOfViewSelectorView(unticked, { ...replacing, generating: false, replacing: false }).options.map((option) => option.id)).toEqual([ALDEN]);
    // The player's choice for the next turn does not change whom a replacement follows.
    expect(pointOfViewSelectorView(state(selection(), ALDEN), replacing).selected.id).toBe(MARA);
  });

  it("sends the selected character, and nothing in Game mode", () => {
    expect(pointOfViewForSubmission(state(selection()))).toBe(ALDEN);
    expect(pointOfViewForSubmission(state(selection(), MARA))).toBe(MARA);
    expect(pointOfViewForSubmission(state(selection({ playMode: "game", available: false }), MARA))).toBeUndefined();
    expect(pointOfViewForSubmission(state(selection({ startingCharacterId: null, selectedCharacterId: null, candidates: [{ ...person(ALDEN, "Alden"), characterId: null }] })))).toBeUndefined();
  });

  it("keeps the choice while it is offered, and follows the server again once it is the default", () => {
    const chosen = state(selection(), MARA);
    expect(reconcilePointOfView(chosen, selection()).chosenId).toBe(MARA);
    expect(reconcilePointOfView(chosen, selection({ selectedCharacterId: MARA })).chosenId).toBeNull();
  });

  it("falls back to the server's character when the choice is gone, and says so", () => {
    const next = reconcilePointOfView(state(selection(), MARA), selection({ candidates: [person(ALDEN, "Alden")] }));
    expect(next.chosenId).toBeNull();
    expect(pointOfViewSelectorView(next, played).notice).toEqual({ kind: "fallback", text: "Mara is no longer available as point of view. The next turn follows Alden." });
    // The notice survives an ordinary refresh.
    expect(reconcilePointOfView(next, selection({ candidates: [person(ALDEN, "Alden")] })).lostName).toBe("Mara");
  });
});

describe("the Characters workspace's current point of view", () => {
  it("is the selector's character, with who the next turn follows without them", () => {
    const TOBIN = "a3333333-3333-4333-8333-333333333333";
    const read = selection({ selectedCharacterId: MARA, candidates: [person(ALDEN, "Alden"), person(MARA, "Mara"), person(TOBIN, "Tobin")] });
    expect(currentPointOfView(state(read))).toEqual({ characterId: MARA, fallbackName: "Alden" });
    // A choice that differs from the server's goes back to the server's.
    expect(currentPointOfView(state(read, TOBIN))).toEqual({ characterId: TOBIN, fallbackName: "Mara" });
    expect(currentPointOfView(state(selection({ playMode: "game", available: false })))).toBeNull();
  });
});

describe("selector session", () => {
  const deferred = <T>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

  it("omits the id until the list is read and for the opening turn", async () => {
    const session = createPointOfViewSession({ load: async () => selection(), onChange: () => undefined });
    expect(session.view(played)).toBeNull();
    expect(session.submissionId(true)).toBeUndefined();
    await session.open("a");
    expect(session.submissionId(false)).toBeUndefined();
    expect(session.submissionId(true)).toBe(ALDEN);
  });

  it("a failed refresh keeps the last list and the choice", async () => {
    const load = vi.fn(async () => selection());
    const session = createPointOfViewSession({ load, onChange: () => undefined });
    await session.open("a"); session.choose(MARA);
    load.mockRejectedValueOnce(new Error("offline"));
    await session.refresh();
    expect(session.submissionId(true)).toBe(MARA);
  });

  it("ignores an answer for another campaign and an older answer", async () => {
    const first = deferred<PointOfViewSelection>(), second = deferred<PointOfViewSelection>(), third = deferred<PointOfViewSelection>();
    const load = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    const session = createPointOfViewSession({ load, onChange: () => undefined });
    const opened = session.open("a"), other = session.open("b"), refreshed = session.refresh();
    third.resolve(selection({ selectedCharacterId: MARA })); await refreshed;
    first.resolve(selection()); second.resolve(selection()); await Promise.all([opened, other]);
    expect(session.current()?.characterId).toBe(MARA);
  });

  it("after a reload it keeps the character of the turn being written, and another campaign starts fresh", async () => {
    const session = createPointOfViewSession({ load: async () => selection(), onChange: () => undefined });
    await session.open("a", MARA);
    expect(session.submissionId(true)).toBe(MARA);
    await session.open("a");
    expect(session.submissionId(true)).toBe(MARA);
    await session.open("b");
    expect(session.submissionId(true)).toBe(ALDEN);
  });

  it("drops the notice about a lost choice once a turn is accepted", async () => {
    const load = vi.fn(async () => selection());
    const session = createPointOfViewSession({ load, onChange: () => undefined });
    await session.open("a"); session.choose(MARA);
    load.mockResolvedValue(selection({ candidates: [person(ALDEN, "Alden")] }));
    await session.refresh();
    expect(session.view(played)?.notice?.kind).toBe("fallback");
    await session.accepted();
    expect(session.view(played)?.notice).toBeNull();
  });

  it("choosing the server's character again follows the server, also after an undo changes it", async () => {
    const load = vi.fn(async () => selection({ selectedCharacterId: MARA }));
    const session = createPointOfViewSession({ load, onChange: () => undefined });
    await session.open("a"); session.choose(ALDEN); session.choose(MARA);
    expect(session.submissionId(true)).toBe(MARA);
    load.mockResolvedValue(selection());
    await session.refresh();
    expect(session.submissionId(true)).toBe(ALDEN);
  });

  it("refuses a character that is not offered", async () => {
    const session = createPointOfViewSession({ load: async () => selection(), onChange: () => undefined });
    await session.open("a"); session.choose(ILSE);
    expect(session.submissionId(true)).toBe(ALDEN);
  });
});
