import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import type { CastMatchPage } from "../../packages/contracts/src/index.js";
import { renderMatchFeed, type MatchFeedOptions } from "../../apps/web/src/character-editor/match-feed-view.js";

type Match = CastMatchPage["matches"][number];
const LOCK = "Finish or resolve the current generation before editing characters.";
const boundary = { turnNumber: 9, timelineRevision: 0 };
const MARA = "11111111-1111-4111-8111-111111111111";
const match = (eventId: string, extra: Partial<Match> = {}): Match => ({ eventId, characterId: MARA, characterName: "Mara Vell", characterRevision: 3, kind: "automatic", turnNumber: 4, quote: "Mara nods.", matchedName: "Mara", learnedAlias: null, ...extra });
const confirmed = match("confirmed", { kind: "confirmed", matchedName: "your mother", learnedAlias: "your mother", quote: "Your mother nods.", turnNumber: 2 });
const pageOf = (matches: Match[], extra: Partial<CastMatchPage> = {}): CastMatchPage => ({ revision: 7, boundary, nextCursor: null, matches, ...extra });
const undone = (removed = false) => ({ character: { id: MARA, name: "Mara Vell", ...(removed ? { removed: true } : {}) }, revision: 8, boundary, detachedEventId: "a" });
const refused = (statusCode: number, domainCode: string | null = null) => Object.assign(new Error("Refused."), { statusCode, domainCode });
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

/** The feed over these pages; the last one answers every further read. */
async function feed(pages: CastMatchPage[], extra: Partial<MatchFeedOptions> = {}) {
  const { document, window } = parseHTML("<html><body><div id='host'></div></body></html>");
  const focused: Element[] = []; window.HTMLElement.prototype.focus = function () { focused.push(this); };
  const host = document.querySelector<HTMLElement>("#host")!;
  const matches = vi.fn(async (_campaign: string, _query?: { cursor?: string }) => pages.length > 1 ? pages.shift()! : pages[0]!);
  const detachAttachment = vi.fn(async (..._input: unknown[]): Promise<unknown> => undone());
  const options = { campaign: "campaign", editing: true, canWrite: vi.fn(async () => true), key: (operation: string, payload: unknown) => `${operation}:${JSON.stringify(payload)}`, current: () => true,
    openCharacter: vi.fn(), openTurn: vi.fn(), openReview: vi.fn(), api: { matches, detachAttachment }, ...extra };
  renderMatchFeed(host, options as unknown as MatchFeedOptions);
  await settle();
  const buttons = (text: string) => [...host.querySelectorAll("button")].filter(item => item.textContent === text);
  const click = (text: string, index = 0) => { const target = buttons(text)[index]; if (!target) throw new Error(`No button ${text}`); target.click(); };
  const rows = () => [...host.querySelectorAll<HTMLElement>(".match-row")];
  const status = () => host.querySelector('[role="status"]')?.textContent;
  return { host, matches, detachAttachment, options, buttons, click, rows, status, focused };
}

describe("matched automatically", () => {
  it("lists automatic and confirmed matches with links to the character and the turn", async () => {
    const view = await feed([pageOf([match("a"), confirmed])]);
    const [automatic, taught] = view.rows();
    expect(automatic!.querySelector("h4")?.textContent).toBe("“Mara” is Mara Vell");
    expect(automatic!.querySelector("blockquote")?.textContent).toBe("Mara nods.");
    expect(automatic!.textContent).not.toContain("You confirmed this.");
    expect(taught!.textContent).toContain("You confirmed this. “your mother” is now a name for Mara Vell.");
    expect(view.buttons("Not this person")).toHaveLength(2);
    view.click("Open Mara Vell"); view.click("Turn 2");
    expect(view.options.openCharacter).toHaveBeenCalledWith(MARA); expect(view.options.openTurn).toHaveBeenCalledWith(2);
    expect(view.host.textContent).not.toContain("Restore"); expect(view.focused).toEqual([]);
  });

  it("shows names and quotes as text", async () => {
    const view = await feed([pageOf([match("a", { quote: "<b>Mara</b>", matchedName: "<i>M</i>", characterName: "<img>" })])]);
    expect(view.host.querySelector("b,i,img")).toBeNull(); expect(view.rows()[0]!.querySelector("h4")?.textContent).toBe("“<i>M</i>” is <img>");
  });

  it("says when there are no matches", async () => {
    const view = await feed([pageOf([])]);
    expect(view.host.textContent).toContain("No automatic matches yet."); expect(view.rows()).toHaveLength(0);
  });

  it("Load more adds the next page and focuses its first match", async () => {
    const view = await feed([pageOf([match("a")], { nextCursor: "a" }), pageOf([match("b", { matchedName: "Vell" })])]);
    view.click("Load more"); await settle();
    expect(view.matches).toHaveBeenLastCalledWith("campaign", { cursor: "a" });
    expect(view.rows().map(row => row.querySelector("h4")?.textContent)).toEqual(["“Mara” is Mara Vell", "“Vell” is Mara Vell"]);
    expect(view.focused.at(-1)?.textContent).toBe("“Vell” is Mara Vell"); expect(view.buttons("Load more")).toHaveLength(0);
  });

  it.each([["revision", { revision: 8 }], ["boundary", { boundary: { turnNumber: 10, timelineRevision: 0 } }]])("reloads from the top when a later page has another %s", async (_name, changed) => {
    const view = await feed([pageOf([match("a")], { nextCursor: "a" }), pageOf([match("b")], changed), pageOf([match("c", { matchedName: "New" })], changed)]);
    view.click("Load more"); await settle();
    expect(view.matches.mock.calls.map(call => call[1]?.cursor)).toEqual([undefined, "a", undefined]);
    expect(view.status()).toBe("The list changed and was reloaded.");
    expect(view.rows().map(row => row.querySelector("h4")?.textContent)).toEqual(["“New” is Mara Vell"]); expect(view.focused.at(-1)?.tagName).toBe("H3");
  });

  it("a failed Load more keeps the list and can be tried again", async () => {
    const view = await feed([pageOf([match("a")], { nextCursor: "a" }), pageOf([match("b")])]);
    view.matches.mockRejectedValueOnce(new Error("offline")); view.click("Load more"); await settle();
    expect(view.status()).toBe("Could not load more matches."); expect(view.rows()).toHaveLength(1); expect(view.buttons("Reload")).toHaveLength(1);
    expect(view.focused.at(-1)?.textContent).toBe("Load more");
    view.click("Load more"); await settle();
    expect(view.rows()).toHaveLength(2); expect(view.status()).toBe(""); expect(view.buttons("Reload")).toHaveLength(0);
  });

  it("Not this person sends the fences it was listed with, reloads and links to Needs attention", async () => {
    const view = await feed([pageOf([match("a"), match("b", { matchedName: "Vell" })]), pageOf([match("b", { matchedName: "Vell" })], { revision: 8 })]);
    view.click("Not this person"); await settle();
    expect(view.detachAttachment).toHaveBeenCalledWith("campaign", MARA, "a", { expectedCastRevision: 7, expectedBoundary: boundary, expectedCharacterRevision: 3, idempotencyKey: expect.stringContaining("detach") });
    expect(view.matches).toHaveBeenCalledTimes(2); expect(view.status()).toBe("Undone. The passage is back in Needs attention.");
    expect(view.focused.at(-1)?.textContent).toBe("“Vell” is Mara Vell");
    view.click("Open Needs attention"); expect(view.options.openReview).toHaveBeenCalledTimes(1);
  });

  it("undoing a confirmed match says its name is gone, and focuses the heading when no match follows", async () => {
    const view = await feed([pageOf([confirmed]), pageOf([])]);
    view.click("Not this person"); await settle();
    expect(view.status()).toBe("Undone. The passage is back in Needs attention. “your mother” is no longer a name for Mara Vell.");
    expect(view.focused.at(-1)?.tagName).toBe("H3");
  });

  it("says when the character left the cast, and offers no Restore", async () => {
    const view = await feed([pageOf([confirmed]), pageOf([])]); view.detachAttachment.mockResolvedValue(undone(true));
    view.click("Not this person"); await settle();
    expect(view.status()).toBe("Undone. Mara Vell had no other evidence and left the cast."); expect(view.host.textContent).not.toContain("Restore");
  });

  it.each([[409, "The story or characters changed. Reload the list and try again."], [503, "Could not confirm the undo. Reload the list and try again."]])("after a %s nothing can be written until the list is read again", async (code, text) => {
    const view = await feed([pageOf([match("a"), match("b")], { nextCursor: "b" }), pageOf([match("a"), match("b")], { revision: 9 })]);
    view.detachAttachment.mockRejectedValueOnce(refused(code)); view.click("Not this person"); await settle();
    expect(view.status()).toBe(text); expect(view.matches).toHaveBeenCalledTimes(1);
    expect(view.buttons("Not this person").every(item => item.disabled)).toBe(true); expect(view.buttons("Load more")).toHaveLength(0);
    expect(view.focused.at(-1)?.textContent).toBe("Reload");
    view.click("Not this person", 1); await settle(); expect(view.detachAttachment).toHaveBeenCalledTimes(1);
    view.click("Reload"); await settle();
    expect(view.status()).toBe(""); view.click("Not this person"); await settle();
    expect(view.detachAttachment.mock.calls[1]![3]).toMatchObject({ expectedCastRevision: 9 });
  });

  it("a write the server refuses for a generation shows the lock copy and Check again", async () => {
    const view = await feed([pageOf([match("a")])]);
    view.detachAttachment.mockRejectedValueOnce(refused(409, "cast_generation_active")); view.click("Not this person"); await settle();
    expect([...view.host.querySelectorAll('[role="status"]')].map(item => item.textContent)).toContain(LOCK); expect(view.buttons("Not this person")[0]!.disabled).toBe(true); expect(view.focused.at(-1)?.textContent).toBe("Check again");
    view.click("Check again"); await settle();
    expect(view.host.textContent).not.toContain(LOCK); expect(view.buttons("Not this person")[0]!.disabled).toBe(false); expect(view.matches).toHaveBeenCalledTimes(2);
  });

  it("is read-only with the reason while locked, and Check again unlocks it", async () => {
    const canWrite = vi.fn(async () => false), view = await feed([pageOf([match("a")], { nextCursor: "a" })], { canWrite });
    expect(view.host.textContent).toContain(LOCK); expect(view.buttons("Not this person")[0]!.disabled).toBe(true); expect(view.buttons("Load more")[0]!.disabled).toBe(false);
    canWrite.mockResolvedValue(true); view.click("Check again"); await settle();
    expect(view.host.textContent).not.toContain(LOCK); expect(view.buttons("Not this person")[0]!.disabled).toBe(false);
  });

  it("checks the lock before the write", async () => {
    const canWrite = vi.fn(async () => true), view = await feed([pageOf([match("a")])], { canWrite });
    canWrite.mockResolvedValue(false); view.click("Not this person"); await settle();
    expect(view.detachAttachment).not.toHaveBeenCalled(); expect([...view.host.querySelectorAll('[role="status"]')].map(item => item.textContent)).toContain(LOCK); expect(view.status()).toBe(""); expect(view.focused.at(-1)?.textContent).toBe("Check again");
  });

  it("is read-only with the reason while editing is off", async () => {
    const view = await feed([pageOf([match("a")])], { editing: false });
    expect(view.host.textContent).toContain("Character editing is disabled. Saved characters remain available to read.");
    expect(view.buttons("Not this person")[0]!.disabled).toBe(true); expect(view.buttons("Check again")).toHaveLength(0);
  });

  it("runs one request at a time, and shows no usable control while a write runs", async () => {
    const view = await feed([pageOf([match("a"), match("b")], { nextCursor: "b" })]);
    const write = deferred<unknown>(); view.detachAttachment.mockReturnValueOnce(write.promise);
    view.click("Not this person"); await settle();
    expect(view.status()).toBe("Undoing…"); expect([...view.host.querySelectorAll("button")].every(item => item.disabled)).toBe(true);
    view.click("Not this person", 1); view.click("Load more"); await settle();
    expect(view.detachAttachment).toHaveBeenCalledTimes(1); expect(view.matches).toHaveBeenCalledTimes(1);
    const read = deferred<CastMatchPage>(); view.matches.mockReturnValueOnce(read.promise); write.resolve(undone()); await settle();
    expect(view.buttons("Not this person")).toHaveLength(0);
    read.resolve(pageOf([match("b")])); await settle(); expect(view.buttons("Not this person")[0]!.disabled).toBe(false);
  });

  it("starts no write while Load more is reading", async () => {
    const view = await feed([pageOf([match("a")], { nextCursor: "a" })]), next = deferred<CastMatchPage>(); view.matches.mockReturnValueOnce(next.promise);
    view.click("Load more"); view.click("Not this person"); await settle(); expect(view.detachAttachment).not.toHaveBeenCalled();
    next.resolve(pageOf([match("b")])); await settle(); expect(view.rows()).toHaveLength(2); expect(view.buttons("Not this person").every(item => !item.disabled)).toBe(true);
  });

  it("starts no write and draws nothing once the screen is gone", async () => {
    let live = true; const lock = deferred<boolean>(), canWrite = vi.fn(async () => true), view = await feed([pageOf([match("a")])], { canWrite, current: () => live });
    canWrite.mockReturnValueOnce(lock.promise); view.click("Not this person"); live = false; const drawn = view.host.innerHTML;
    lock.resolve(true); await settle(); expect(view.detachAttachment).not.toHaveBeenCalled(); expect(view.host.innerHTML).toBe(drawn);
  });

  it("keeps the result of the undo when the list cannot be read again", async () => {
    const view = await feed([pageOf([match("a")]), pageOf([])]);
    view.matches.mockRejectedValueOnce(new Error("offline")); view.click("Not this person"); await settle();
    expect(view.status()).toBe("Undone. The passage is back in Needs attention."); expect(view.host.textContent).toContain("Could not load the matches."); expect(view.rows()).toHaveLength(0);
    expect(view.focused.at(-1)?.textContent).toBe("Reload");
    view.click("Reload"); await settle(); expect(view.host.textContent).toContain("No automatic matches yet."); expect(view.status()).toBe("Undone. The passage is back in Needs attention.");
  });
});
