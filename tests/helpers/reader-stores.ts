import type { Draft, ReaderPositionInput, ReaderPositionStore, StoryActionDraftStore } from "../../packages/client-web/src/index.js";

export type FakeReaderStores = {
  readerPositions: ReaderPositionStore;
  actionDrafts: StoryActionDraftStore;
  /** What the stores hold now. A test can change it, as another tab does. */
  saved: { position: ReaderPositionInput | null; draft: Draft | null };
};

/** The stores for unsent text and reading positions, in memory. They answer as the ones in the browser do. */
export function readerStores(saved: Partial<FakeReaderStores["saved"]> = {}): FakeReaderStores {
  const held: FakeReaderStores["saved"] = { position: null, draft: null, ...saved };
  return {
    saved: held,
    readerPositions: {
      read: async () => held.position && { schemaVersion: 1, updatedAt: "2026-10-03T12:00:00.000Z", ...held.position },
      write: async (_scope, position) => { held.position = position; return "saved"; }
    },
    actionDrafts: {
      read: async () => held.draft,
      async write(_scope, draft, { expectedRevision }) {
        const current = held.draft?.draftRevision ?? null;
        if (current !== expectedRevision) return { outcome: "conflict", ...(current ? { currentRevision: current } : {}) };
        held.draft = draft;
        return { outcome: "saved", currentRevision: draft.draftRevision };
      },
      async removeIfRevision(_scope, revision) {
        if (!held.draft) return { outcome: "absent" };
        if (held.draft.draftRevision !== revision) return { outcome: "conflict" };
        held.draft = null;
        return { outcome: "removed" };
      },
      readExpiryNotice: async () => false
    }
  };
}
