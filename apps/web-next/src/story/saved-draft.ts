import type { Draft, DraftScope, StoryActionDraftStore } from "@infinite-quest/client-web";

const SAVE_DELAY_MS = 250;

/** The accepted turn that a draft continues. */
export type DraftBase = Readonly<{ turnId: string | null; turnNumber: number }>;
export type DraftText = Readonly<{ text: string; inputMode: "action" | "scene" }>;
export type SavedDraftStatus = "none" | "saving" | "saved" | "failed";
export type DraftConflict = Readonly<{
  /** `story`: the story went on without this draft. `tab`: another tab saved a different text. */
  kind: "story" | "tab";
  text: string;
}>;

export interface SavedDraftController {
  /** Brings back what was typed for this campaign on this device. */
  open(scope: DraftScope | null): Promise<void>;
  /** The player changed the text. */
  changed(draft: DraftText): void;
  /** The story changed, or a turn began or ended. */
  sync(): void;
  resolve(choice: "restore" | "discard" | "keep"): void;
  status(): SavedDraftStatus;
  conflict(): DraftConflict | null;
  flush(): Promise<void>;
  dispose(): void;
}

export interface SavedDraftOptions {
  readonly store: StoryActionDraftStore;
  readonly createId: () => string;
  readonly now: () => string;
  /** Null while no campaign is open. */
  readonly base: () => DraftBase | null;
  /** While a turn is written, its text is still in the store but no longer in the input. */
  readonly busy: () => boolean;
  /** The text of a turn that needs attention. It comes back into the input when that turn is given up. */
  readonly unsettledAction: () => string | null;
  /** What the player wrote for an accepted turn, or null when the turn is not known. */
  readonly acceptedAction: (turnNumber: number) => string | null;
  readonly current: () => DraftText;
  /** Puts a saved text into the input. */
  readonly restore: (draft: DraftText) => void;
  readonly onExpired: () => void;
  readonly onChange: () => void;
}

type Stored = Readonly<DraftText & { base: DraftBase }>;

/**
 * Keeps the unsent text in the browser's database, one draft for each campaign. It is the database of the Nexus reader,
 * so a draft that was begun there is found here too.
 */
export function createSavedDraftController(options: SavedDraftOptions): SavedDraftController {
  let scope: DraftScope | null = null;
  let epoch = 0;
  let revision: string | null = null;
  /** What the store holds or is about to hold. */
  let local: Stored | null = null;
  let dirty = false;
  let status: SavedDraftStatus = "none";
  let conflict: (DraftConflict & Readonly<{ draft: Stored }>) | null = null;
  /** A draft that was found before its own turn was settled. */
  let waiting: Stored | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let queue: Promise<void> = Promise.resolve();
  let disposed = false;

  const tell = () => { if (!disposed) options.onChange(); };
  const setStatus = (next: SavedDraftStatus) => { if (status !== next) { status = next; tell(); } };
  const stored = (draft: Draft): Stored =>
    ({ text: draft.text, inputMode: draft.inputMode, base: { turnId: draft.baseTurnId, turnNumber: draft.baseTurnNumber } });
  const mustWait = (draft: Stored): boolean => options.busy() || options.unsettledAction()?.trim() === draft.text.trim();
  const wasAccepted = (draft: Stored): boolean => {
    const action = options.acceptedAction(draft.base.turnNumber + 1);
    return action !== null && action.trim() === draft.text.trim();
  };

  const save = async (): Promise<void> => {
    const owner = scope, current = epoch;
    if (!owner || !dirty || conflict?.kind === "tab") return;
    dirty = false;
    const draft = local;
    const stale = () => current !== epoch;
    try {
      if (!draft) {
        if (revision !== null) await options.store.removeIfRevision(owner, revision);
        if (stale()) return;
        revision = null;
        if (!dirty) setStatus("none");
        return;
      }
      const result = await options.store.write(owner, {
        schemaVersion: 1, draftRevision: options.createId(), text: draft.text, inputMode: draft.inputMode,
        baseTurnId: draft.base.turnId, baseTurnNumber: draft.base.turnNumber, updatedAt: options.now()
      }, { expectedRevision: revision });
      if (stale()) return;
      if (result.outcome === "saved") {
        revision = result.currentRevision;
        if (!dirty) setStatus("saved");
        return;
      }
      if (result.outcome !== "conflict") { setStatus("failed"); return; }
      const other = await options.store.read(owner);
      if (stale()) return;
      revision = other?.draftRevision ?? null;
      if (other && other.text !== draft.text) {
        conflict = { kind: "tab", text: other.text, draft: stored(other) };
        status = "failed";
        tell();
        return;
      }
      if (other) { setStatus("saved"); return; }
      dirty = true;
      await save();
    } catch {
      if (!stale()) setStatus("failed");
    }
  };
  const flush = (): Promise<void> => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    queue = queue.then(save, save);
    return queue;
  };
  const change = (next: Stored | null, soon = false) => {
    local = next;
    dirty = true;
    setStatus("saving");
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (soon) void flush(); else timer = setTimeout(() => { void flush(); }, SAVE_DELAY_MS);
  };

  /** Decides what happens with a text that came from the store. */
  const consider = (draft: Stored) => {
    const base = options.base();
    if (!base) return;
    if (mustWait(draft)) { waiting = draft; return; }
    waiting = null;
    if (wasAccepted(draft)) { change(null, true); return; }
    const typed = options.current().text;
    if (typed.trim() === draft.text.trim()) { local = draft; setStatus("saved"); return; }
    if (draft.base.turnNumber === base.turnNumber && !typed.trim()) {
      local = draft;
      status = "saved";
      options.restore(draft);
      tell();
      return;
    }
    conflict = { kind: "story", text: draft.text, draft };
    tell();
  };

  return {
    async open(next) {
      if (scope?.campaignId === next?.campaignId && scope?.userId === next?.userId) return;
      const current = ++epoch;
      scope = next;
      revision = null;
      local = conflict = waiting = null;
      dirty = false;
      status = "none";
      if (!next) return;
      const draft = await options.store.read(next).catch(() => null);
      if (current !== epoch) return;
      if (!draft) {
        if (await options.store.readExpiryNotice(next).catch(() => false) && current === epoch) options.onExpired();
        return;
      }
      revision = draft.draftRevision;
      // Something was typed while the store was read. It is saved in its place, and the older text is offered.
      if (local !== null) { conflict = { kind: "story", text: draft.text, draft: stored(draft) }; tell(); return; }
      consider(stored(draft));
    },
    changed(draft) {
      const base = options.base();
      if (!scope || !base) return;
      waiting = null;
      change(draft.text.trim() ? { ...draft, base } : null);
    },
    sync() {
      const base = options.base();
      if (!scope || !base) return;
      if (waiting) { consider(waiting); return; }
      if (!local || (local.base.turnId === base.turnId && local.base.turnNumber === base.turnNumber)) return;
      if (local.base.turnNumber === base.turnNumber) { change({ ...local, base }); return; }
      const left = local;
      local = null;
      if (wasAccepted(left)) { change(null, true); return; }
      // The input was emptied for the new turn, but the text was never sent.
      if (options.current().text.trim() === left.text.trim()) { change({ ...left, base }); return; }
      conflict = { kind: "story", text: left.text, draft: left };
      tell();
    },
    resolve(choice) {
      const settled = conflict;
      const base = options.base();
      if (!settled || !base) return;
      conflict = null;
      if (choice === "restore") {
        options.restore(settled.draft);
        change({ ...settled.draft, base }, true);
      } else if (choice === "keep") {
        const { text, inputMode } = options.current();
        change(text.trim() ? { text, inputMode, base } : null, true);
      } else if (!local) change(null, true);
      tell();
    },
    status: () => status,
    conflict: () => conflict,
    flush: () => dirty ? flush() : queue,
    dispose() {
      disposed = true;
      if (dirty) void flush();
    }
  };
}
