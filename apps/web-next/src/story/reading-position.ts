import type { ReaderPosition, ReaderPositionScope, ReaderPositionStore } from "@infinite-quest/client-web";
import type { ReadingPosition } from "./reader/viewport.js";

const SAVE_DELAY_MS = 250;
/** A blocked database must not keep the story from opening. */
const READ_LIMIT_MS = 1_000;

export interface ReadingPositionController {
  /** The place where the campaign was left on this device. */
  open(scope: ReaderPositionScope | null): Promise<ReaderPosition | null>;
  /** The page moved. The new place is saved once it stops moving. */
  changed(): void;
  /** Another turn was opened. Its place is saved at once, so a reload right after it finds the turn. */
  opened(): void;
  flush(): void;
  dispose(): void;
}

export function createReadingPositionController(options: Readonly<{
  store: ReaderPositionStore;
  /** Null while the page does not show a finished turn. */
  capture(): ReadingPosition | null;
}>): ReadingPositionController {
  let scope: ReaderPositionScope | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let saved = "";

  const flush = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const position = scope ? options.capture() : null;
    if (!scope || !position) return;
    const next = JSON.stringify([scope.campaignId, position]);
    if (next === saved) return;
    saved = next;
    void options.store.write(scope, position).catch(() => undefined);
  };

  return {
    async open(next) {
      scope = next;
      if (!next) return null;
      let limit: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([options.store.read(next), new Promise<null>((resolve) => { limit = setTimeout(() => resolve(null), READ_LIMIT_MS); })]);
      } catch {
        return null;
      } finally {
        clearTimeout(limit);
      }
    },
    changed() {
      if (!scope) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(flush, SAVE_DELAY_MS);
    },
    opened: flush,
    flush: () => { if (timer !== null) flush(); },
    dispose() {
      if (timer !== null) flush();
      scope = null;
    }
  };
}
