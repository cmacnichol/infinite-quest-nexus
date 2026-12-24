/**
 * After something was created, moved or deleted, the page left behind is out of date.
 * A browser that kept it for the Back button then has to load it again.
 */
export function reloadOnReturn(document: Document): void {
  const view = document.defaultView!;
  view.addEventListener("pageshow", (event) => { if (event.persisted) view.location.reload(); });
}

export function leaveFor(document: Document, path: string): void {
  reloadOnReturn(document);
  document.defaultView!.location.href = path;
}
