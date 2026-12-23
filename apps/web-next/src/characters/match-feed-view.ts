import { EDITING_OFF_REASON, GENERATION_LOCK_REASON } from "@infinite-quest/client-core";
import type { CampaignCastApi } from "@infinite-quest/client-web";
import type { CastMatchPage } from "@infinite-quest/contracts";
import { isGenerationConflict, isReviewConflict } from "./review-groups-view.js";
import { BUTTON_SELECTOR, createButton, type ButtonControl } from "../ui/controls.js";

export type MatchFeedOptions = {
  api: Pick<CampaignCastApi, "matches" | "detachAttachment">; campaign: string; editing: boolean;
  /** Re-reads the generation lock; false while nothing may be written. */
  canWrite(): Promise<boolean>;
  key(operation: string, payload: unknown): string;
  /** False once the screen is gone: nothing is written or drawn after that. */
  current(): boolean;
  openCharacter(id: string): void; openTurn(turn: number): void; openReview(): void;
};
type Match = CastMatchPage["matches"][number];
/** What led to a read. `next` is the match to focus once it is drawn; null is the list heading. */
type Outcome = { message: string; review: boolean; next: string | null };

/** What to tell the user after a match was undone. `alias` is the name the undo took back; `left` is true when the character had no other evidence. */
export function matchUndoMessage(name: string, alias: string | null, left: boolean): string {
  if (left) return `Undone. ${name} had no other evidence and left the cast.`;
  return `Undone. The passage is back in Needs attention.${alias ? ` “${alias}” is no longer a name for ${name}.` : ""}`;
}

/** Matched automatically: the matches that can be undone, newest first. One request runs at a time. */
export function renderMatchFeed(host: HTMLElement, options: MatchFeedOptions): void {
  const doc = host.ownerDocument, { api, campaign, current } = options;
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") => { const result = doc.createElement(tag); result.textContent = text; if (className) result.className = className; return result; };
  const button = (text: string, action: () => void) => createButton(doc, text, { onClick: () => { if (!busy) action(); } });
  /** `writable` is false while locked, with editing off, and from a failed write until the list is read again. */
  let busy = false, writable = false;
  const root = node("div", "", "match-feed"), result = node("div", "", "review-result"), message = node("p"), follow = node("div");
  const blocked = node("div"), heading = node("h3", "Newest first"), list = node("div"), more = node("div");
  message.setAttribute("role", "status"); heading.tabIndex = -1; result.append(message, follow);
  root.append(result, blocked, heading, list, more); host.replaceChildren(root);

  function sync(next: boolean) {
    busy = next;
    for (const control of root.querySelectorAll<ButtonControl>(BUTTON_SELECTOR)) control.disabled = busy || control.dataset.undo !== undefined && !writable;
  }
  function showLock(next: string | null) {
    const lock = node("div", "", "character-page-lock"), again = button("Check again", () => { void load({ message: "", review: false, next }); });
    const reason = node("p", GENERATION_LOCK_REASON); reason.setAttribute("role", "status"); lock.append(reason, again); blocked.replaceChildren(lock); return again;
  }
  const reloadButton = (outcome: Outcome) => button("Reload", () => { void load(outcome); });

  /** Reads the list from the top. The first read leaves the focus where the caller put it. */
  async function load(outcome?: Outcome) {
    message.textContent = outcome?.message ?? ""; follow.replaceChildren(...(outcome?.review ? [button("Open Needs attention", options.openReview)] : []));
    blocked.replaceChildren(); more.replaceChildren(); list.replaceChildren(node("p", "Loading matches…")); sync(true);
    if (outcome) heading.focus();
    try {
      const [page, allowed] = await Promise.all([api.matches(campaign), options.canWrite()]);
      if (!current()) return;
      writable = options.editing && allowed;
      list.replaceChildren(...(page.matches.length ? [] : [node("p", "No automatic matches yet.")]));
      if (page.matches.length && !options.editing) blocked.replaceChildren(node("p", EDITING_OFF_REASON));
      else if (page.matches.length && !allowed) showLock(null);
      const headings = append(page, page);
      sync(false);
      if (outcome?.next) headings.get(outcome.next)?.focus();
    } catch {
      if (!current()) return;
      const reload = reloadButton(outcome ?? { message: "", review: false, next: null });
      list.replaceChildren(node("p", "Could not load the matches."), reload); sync(false);
      if (outcome) reload.focus();
    }
  }
  /** Adds a page's rows and its Load more. Every page shares the first one's fences. */
  function append(page: CastMatchPage, first: CastMatchPage): Map<string, HTMLElement> {
    const headings = new Map<string, HTMLElement>();
    page.matches.forEach((match, index) => {
      const row = node("section", "", "match-row"), title = node("h4", `“${match.matchedName}” is ${match.characterName}`), actions = node("div", "", "review-group-actions");
      title.id = `match-${match.eventId}`; title.tabIndex = -1; row.setAttribute("aria-labelledby", title.id); headings.set(match.eventId, title);
      const undoing = button("Not this person", () => { void undo(match, first, page.matches[index + 1]?.eventId ?? null); });
      undoing.dataset.undo = ""; undoing.setAttribute("aria-describedby", title.id);
      actions.append(undoing, button(`Open ${match.characterName}`, () => options.openCharacter(match.characterId)), button(`Turn ${match.turnNumber}`, () => options.openTurn(match.turnNumber)));
      row.append(title, node("blockquote", match.quote), ...(match.learnedAlias === null ? [] : [node("p", `You confirmed this. “${match.learnedAlias}” is now a name for ${match.characterName}.`)]), actions);
      list.append(row);
    });
    const cursor = page.nextCursor;
    more.replaceChildren(...(cursor ? [button("Load more", () => { void loadMore(cursor, first); })] : []));
    return headings;
  }
  async function loadMore(cursor: string, first: CastMatchPage) {
    message.textContent = ""; follow.replaceChildren(); sync(true);
    try {
      const page = await api.matches(campaign, { cursor });
      if (!current()) return;
      if (page.revision !== first.revision || JSON.stringify(page.boundary) !== JSON.stringify(first.boundary)) { await load({ message: "The list changed and was reloaded.", review: false, next: null }); return; }
      const headings = append(page, first);
      sync(false); (headings.values().next().value ?? heading).focus();
    } catch {
      if (!current()) return;
      message.textContent = "Could not load more matches."; follow.replaceChildren(reloadButton({ message: "", review: false, next: null }));
      sync(false); more.querySelector<HTMLElement>(BUTTON_SELECTOR)?.focus();
    }
  }
  async function undo(match: Match, { revision, boundary }: CastMatchPage, next: string | null) {
    if (!writable) return;
    message.textContent = "Undoing…"; follow.replaceChildren(); sync(true);
    const { characterId, eventId, characterRevision } = match;
    let focus: HTMLElement;
    try {
      const allowed = await options.canWrite();
      if (!current()) return;
      if (allowed) {
        const { character } = await api.detachAttachment(campaign, characterId, eventId, { expectedCastRevision: revision, expectedBoundary: boundary, expectedCharacterRevision: characterRevision,
          idempotencyKey: options.key("detach", [campaign, characterId, eventId, revision, boundary, characterRevision]) });
        if (current()) await load({ message: matchUndoMessage(match.characterName, match.learnedAlias, character.removed === true), review: true, next });
        return;
      }
      message.textContent = ""; focus = showLock(eventId);
    } catch (error) {
      if (!current()) return;
      if (isGenerationConflict(error)) { message.textContent = ""; focus = showLock(eventId); }
      else {
        message.textContent = isReviewConflict(error) ? "The story or characters changed. Reload the list and try again." : "Could not confirm the undo. Reload the list and try again.";
        follow.replaceChildren(focus = reloadButton({ message: "", review: false, next: eventId }));
      }
    }
    // Nothing more is written from this list: Reload and Check again both read it again.
    writable = false; more.replaceChildren(); sync(false); focus.focus();
  }
  void load();
}
