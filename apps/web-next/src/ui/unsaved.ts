export interface UnsavedChanges {
  mark(source: object, changed: boolean): void;
  /** Whatever was there is gone, or is given up on purpose. */
  clear(): void;
  dispose(): void;
}

/** The browser asks before the page is left, for as long as something on it is not saved. */
export function trackUnsaved(view: Window | null): UnsavedChanges {
  const changed = new Set<object>();
  const ask = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
  const clear = () => { changed.clear(); view?.removeEventListener("beforeunload", ask); };
  return {
    mark(source, isChanged) {
      const before = changed.size;
      if (isChanged) changed.add(source); else changed.delete(source);
      // A page with this listener is not kept for the Back button, so it is there only while it is needed.
      if (!before && changed.size) view?.addEventListener("beforeunload", ask);
      if (before && !changed.size) view?.removeEventListener("beforeunload", ask);
    },
    clear,
    dispose: clear
  };
}
