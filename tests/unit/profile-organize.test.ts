import { characterProfileSchema } from "../../packages/contracts/src/index.js";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { organizeProfileAction, type OrganizeResult } from "../../apps/web/src/character-editor/profile-organize.js";
import { createLegacyCastPanel } from "../../apps/web/src/campaign-cast-panel.js";

const LOCK = "Finish or resolve the current generation before editing characters.";
const IVEN = "22222222-2222-4222-8222-222222222222", MARA = "11111111-1111-4111-8111-111111111111";
const boundary = { turnNumber: 2, timelineRevision: 0 };
const current = characterProfileSchema.parse({ story: { role: "Scout", background: "Raised in the marsh" } });
const proposal = (): OrganizeResult => ({
  name: "Iven Ash", revision: 3, current,
  candidate: characterProfileSchema.parse({ story: { role: "Marsh scout", background: "Raised in the marsh", goals: "Find the lost ferry" } }),
  evidence: [{ path: "story.goals", source: "notes", quote: "Iven wants the lost ferry." }],
  unassignedText: ["Likes soup"], conflicts: [], warnings: ["One note was ambiguous"], protocolVersion: "organizer-1"
});

function mount() {
  const { document, window } = parseHTML("<html><body></body></html>");
  vi.stubGlobal("document", document); vi.stubGlobal("window", window); vi.stubGlobal("HTMLElement", window.HTMLElement);
  const host = document.createElement("div"); document.body.append(host);
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const button = (text: string) => [...host.querySelectorAll("button")].find(item => item.textContent === text) as HTMLButtonElement | undefined;
  return { document, host, settle, button };
}
afterEach(() => { vi.unstubAllGlobals(); });

describe("organize the Starting Character's profile", () => {
  it("Organize shows the proposed changes and applies them through the profile authority", async () => {
    const { host, button } = mount();
    const apply = vi.fn(async () => {});
    const { action } = organizeProfileAction({ organize: async () => proposal(), apply, checkLock: async () => false, host });
    expect(action.textContent).toBe("Organize with AI");
    action.click();
    await vi.waitFor(() => expect(host.textContent).toContain("Proposed: Find the lost ferry"));
    expect(host.textContent).toContain("Existing: Scout");
    expect(host.textContent).toContain("Proposed: Marsh scout");
    expect(host.textContent).toContain("notes: “Iven wants the lost ferry.”");
    expect(host.textContent).toContain("One note was ambiguous");
    expect(host.textContent).toContain("Unassigned: Likes soup");
    expect(apply).not.toHaveBeenCalled();
    const role = host.querySelector<HTMLInputElement>('input[data-profile-path="story.role"]')!;
    role.checked = false;
    button("Apply selected")!.click();
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    const [profile, revision, result] = apply.mock.calls[0] as unknown as [typeof current, number, OrganizeResult];
    expect(revision).toBe(3);
    expect(result.protocolVersion).toBe("organizer-1");
    expect(profile.story.goals).toBe("Find the lost ferry");
    expect(profile.story.role).toBe("Scout");
    await vi.waitFor(() => expect(host.querySelector("input[data-profile-path]")).toBeNull());
    expect(host.textContent).toContain("Applied");
  });

  it("Organize is refused while a generation is active", async () => {
    const { host, settle } = mount();
    const organize = vi.fn(async () => proposal());
    let active = true;
    const { action } = organizeProfileAction({ organize, apply: vi.fn(), checkLock: async () => active, host });
    action.click(); await settle();
    expect(organize).not.toHaveBeenCalled();
    expect(host.textContent).toContain(LOCK);
    active = false; action.click();
    await vi.waitFor(() => expect(organize).toHaveBeenCalledTimes(1));
  });

  it("keeps the proposal and refuses Apply when a generation starts meanwhile", async () => {
    const { host, button, settle } = mount();
    const apply = vi.fn(async () => {});
    let active = false;
    organizeProfileAction({ organize: async () => proposal(), apply, checkLock: async () => active, host }).action.click();
    await vi.waitFor(() => expect(button("Apply selected")).toBeDefined());
    active = true;
    button("Apply selected")!.click(); await settle();
    expect(apply).not.toHaveBeenCalled();
    expect(host.textContent).toContain(LOCK);
    expect(host.querySelector('input[data-profile-path="story.goals"]')).not.toBeNull();
  });

  it("shows why Organize or Apply failed and keeps the proposal", async () => {
    const { host, button } = mount();
    organizeProfileAction({ organize: async () => { throw new Error("Provider unavailable"); }, apply: vi.fn(), checkLock: async () => false, host }).action.click();
    await vi.waitFor(() => expect(host.textContent).toContain("Provider unavailable"));
    const second = mount();
    const apply = vi.fn(async () => { throw new Error("This character changed."); });
    organizeProfileAction({ organize: async () => proposal(), apply, checkLock: async () => false, host: second.host }).action.click();
    await vi.waitFor(() => expect(second.button("Apply selected")).toBeDefined());
    second.button("Apply selected")!.click();
    await vi.waitFor(() => expect(second.host.textContent).toContain("This character changed."));
    expect(second.host.querySelector('input[data-profile-path="story.goals"]')).not.toBeNull();
    void button;
  });
});

describe("Organize under the generation lock", () => {
  it("is disabled with the reason beside it, and enabled again when the lock clears", () => {
    const { host } = mount();
    const { action, setLocked } = organizeProfileAction({ organize: async () => proposal(), apply: vi.fn(), checkLock: async () => false, host });
    expect(action.disabled).toBe(false); expect(host.textContent).not.toContain(LOCK);
    setLocked(true);
    expect(action.disabled).toBe(true); expect(host.textContent).toContain(LOCK);
    setLocked(false);
    expect(action.disabled).toBe(false); expect(host.textContent).not.toContain(LOCK);
  });

  it("keeps an open proposal and its ticks, says the reason once, and drops it when the lock clears", async () => {
    const { host, button, settle } = mount();
    let active = false;
    const apply = vi.fn(async () => {});
    const { action, setLocked } = organizeProfileAction({ organize: async () => proposal(), apply, checkLock: async () => { setLocked(active); return active; }, host });
    action.click(); await vi.waitFor(() => expect(button("Apply selected")).toBeDefined());
    const role = host.querySelector<HTMLInputElement>('input[data-profile-path="story.role"]')!; role.checked = false;
    setLocked(true);
    expect(host.textContent).toContain("Review the evidence-backed proposals before applying them.");
    active = true; button("Apply selected")!.click(); await settle();
    expect(host.textContent!.split(LOCK)).toHaveLength(2); expect(host.textContent).toContain("Proposals are kept."); expect(action.disabled).toBe(true);
    active = false; setLocked(false);
    expect(host.textContent).not.toContain(LOCK); expect(host.querySelector('input[data-profile-path="story.role"]')).toBe(role); expect(role.checked).toBe(false);
    button("Apply selected")!.click(); await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
  });

  it("stays disabled when the lock starts while the organizer is working", async () => {
    const { host } = mount();
    let answer!: (result: OrganizeResult) => void;
    const { action, setLocked } = organizeProfileAction({ organize: () => new Promise(resolve => { answer = resolve; }), apply: vi.fn(), checkLock: async () => false, host });
    action.click(); await vi.waitFor(() => expect(answer).toBeDefined());
    setLocked(true); answer(proposal());
    await vi.waitFor(() => expect(host.textContent).toContain("Proposed: Find the lost ferry"));
    expect(action.disabled).toBe(true);
    setLocked(false); expect(action.disabled).toBe(false);
  });
});

describe("Organize review edge cases", () => {
  it("disables Apply selected when no field is ticked", async () => {
    const { host, button } = mount();
    organizeProfileAction({ organize: async () => proposal(), apply: vi.fn(), checkLock: async () => false, host }).action.click();
    await vi.waitFor(() => expect(button("Apply selected")).toBeDefined());
    expect(button("Apply selected")!.disabled).toBe(false);
    for (const box of host.querySelectorAll<HTMLInputElement>("input[data-profile-path]")) { box.checked = false; box.dispatchEvent(new window.Event("change")); }
    expect(button("Apply selected")!.disabled).toBe(true);
  });

  it("shows a message instead of an empty review when there is nothing to assign", async () => {
    const { host, button } = mount();
    const empty = { ...proposal(), current: characterProfileSchema.parse({}), candidate: characterProfileSchema.parse({}) };
    organizeProfileAction({ organize: async () => empty, apply: vi.fn(), checkLock: async () => false, host }).action.click();
    await vi.waitFor(() => expect(host.textContent).toContain("Nothing to organize"));
    expect(button("Apply selected")).toBeUndefined();
  });
});

describe("Organize on the page", () => {
  const person = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 1, firstObservedTurn: 0, lastObservedTurn: 2, lastMentionedTurn: null, ...extra });
  const starting = () => person(IVEN, "Iven Ash", { origin: { kind: "protagonist", selectedCharacterId: null } });
  const people = [starting(), person(MARA, "Mara Vell")];
  const castApi = (read: () => unknown, editStartingProfile: unknown = vi.fn()) => ({ editStartingProfile, list: vi.fn(async () => ({ revision: 1, boundary, capabilities: { castEditing: true }, characters: people, nextCursor: null })),
    detail: vi.fn(async (_c: string, id: string) => ({ revision: 1, boundary, capabilities: { castEditing: true }, character: people.find(item => item.id === id)!, observations: [], overrides: [], identityEvents: [], unresolvedCandidateIds: [], autoMatches: [],
      ...(id === IVEN ? { startingProfile: read() } : {}) })),
    candidates: async () => ({ revision: 1, boundary, capabilities: { castEditing: true }, candidates: [], nextCursor: null }),
    discoveryStatus: async () => null, workspaceStatus: async () => { throw new Error("unavailable"); } });
  const shown = (profile: unknown, revision: number) => ({ name: "Iven Ash", profile, revision, inheritedFromSnapshot: false, legacyCharacterText: "" });
  function setup({ startingProfile = shown(current, 3), editStartingProfile, ...options }: Record<string, unknown> = {}) {
    const { document, window } = parseHTML("<html><body></body></html>");
    vi.stubGlobal("document", document); vi.stubGlobal("window", window); vi.stubGlobal("HTMLElement", window.HTMLElement);
    const proto = Object.getPrototypeOf(document.createElement("dialog")) as { showModal?: () => void; close?: () => void };
    proto.showModal ??= function (this: HTMLElement) { this.setAttribute("open", ""); };
    proto.close ??= function (this: HTMLElement) { this.removeAttribute("open"); };
    const panel = createLegacyCastPanel({ api: castApi(() => startingProfile, editStartingProfile) as never, campaignId: () => "campaign", generationActive: () => false, playMode: () => "game", castEditing: () => true,
      loadState: async () => ({ rpgStats: [] }), navigateToTurn: async () => {}, ...options } as never);
    const dialog = document.querySelector<HTMLDialogElement>("#campaignCastDialog")!;
    Object.defineProperty(dialog, "open", { get: () => dialog.hasAttribute("open") });
    dialog.showModal = () => dialog.setAttribute("open", ""); dialog.close = () => dialog.removeAttribute("open");
    const find = (text: string) => [...dialog.querySelectorAll("button")].find(item => item.textContent === text) as HTMLButtonElement | undefined;
    return { panel, dialog, find, settle: () => new Promise(resolve => setTimeout(resolve, 0)) };
  }

  it("Organize is offered only on the Starting Character page", async () => {
    const organizeCharacter = vi.fn();
    const { panel, dialog, find, settle } = setup({ organizeCharacter });
    await panel.open();
    find("Iven Ash")!.click(); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    expect(find("Organize with AI")).toBeDefined();
    find("Back to characters")!.click(); await settle();
    await vi.waitFor(() => expect(find("Mara Vell")).toBeDefined());
    find("Mara Vell")!.click(); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page h1")?.textContent).toBe("Mara Vell"));
    expect(find("Organize with AI")).toBeUndefined();
    panel.requestClose();
  });

  it("is not offered without a host organizer", async () => {
    const { panel, dialog, find, settle } = setup();
    await panel.open(); find("Iven Ash")!.click(); await settle();
    await vi.waitFor(() => expect(dialog.querySelector(".character-page")).not.toBeNull());
    expect(find("Organize with AI")).toBeUndefined();
    panel.requestClose();
  });

  const organized = () => ({ candidate: proposal().candidate, evidence: [], unassignedText: [], conflicts: [], warnings: [], protocolVersion: "organizer-1" });

  it("a save refused for an active generation keeps the proposal and shows the lock reason; a plain 409 says the character changed", async () => {
    for (const [domainCode, expected] of [["generation_in_progress", LOCK], ["character_profile_revision_conflict", "This character changed."]] as const) {
      const editStartingProfile = vi.fn(async () => { throw Object.assign(new Error("refused"), { statusCode: 409, domainCode }); });
      const { panel, dialog, find } = setup({ organizeCharacter: vi.fn(async () => organized()), editStartingProfile, castEditing: () => false });
      await panel.open();
      await vi.waitFor(() => expect(find("Organize with AI")).toBeDefined());
      find("Organize with AI")!.click();
      await vi.waitFor(() => expect(find("Apply selected")).toBeDefined());
      find("Apply selected")!.click();
      await vi.waitFor(() => expect(dialog.querySelector(".cast-organize")?.textContent).toContain(expected));
      expect(dialog.querySelector('.cast-organize input[data-profile-path="story.goals"]')).not.toBeNull();
      panel.requestClose();
    }
  });

  it("does not call the organizer for an empty profile", async () => {
    const organizeCharacter = vi.fn();
    const { panel, dialog, find } = setup({ organizeCharacter, castEditing: () => false, startingProfile: shown(characterProfileSchema.parse({}), 1) });
    await panel.open();
    await vi.waitFor(() => expect(find("Organize with AI")).toBeDefined());
    find("Organize with AI")!.click();
    await vi.waitFor(() => expect(dialog.querySelector(".cast-organize")?.textContent).toContain("Add notes or story details"));
    expect(organizeCharacter).not.toHaveBeenCalled();
    panel.requestClose();
  });

  it("applies the organized profile with the current revision, also when cast editing is off", async () => {
    const organizeCharacter = vi.fn(async () => ({ candidate: proposal().candidate, evidence: [], unassignedText: [], conflicts: [], warnings: [], protocolVersion: "organizer-1" }));
    const editStartingProfile = vi.fn(async (_campaign: string, _id: string, body: { name: string; profile: unknown }) => ({ revision: 2, boundary, character: starting(), startingProfile: { ...shown(body.profile, 4), name: body.name } }));
    const { panel, dialog, find } = setup({ organizeCharacter, editStartingProfile, castEditing: () => false });
    await panel.open();
    await vi.waitFor(() => expect(find("Organize with AI")).toBeDefined());
    find("Organize with AI")!.click();
    await vi.waitFor(() => expect(find("Apply selected")).toBeDefined());
    expect(organizeCharacter).toHaveBeenCalledWith("campaign", expect.objectContaining({ expectedRevision: 3, character: expect.objectContaining({ name: "Iven Ash" }) }));
    find("Apply selected")!.click();
    await vi.waitFor(() => expect(editStartingProfile).toHaveBeenCalledTimes(1));
    expect(editStartingProfile.mock.calls[0]![2]).toMatchObject({ name: "Iven Ash", expectedProfileRevision: 3, editSource: "ai_organized", organizerProtocolVersion: "organizer-1", profile: { story: { goals: "Find the lost ferry" } } });
    panel.requestClose();
    void dialog;
  });
});
