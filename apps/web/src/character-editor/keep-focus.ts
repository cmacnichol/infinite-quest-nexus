const CONTROLS = "button, input, textarea, select, summary, a, h1, h2";
const usable = (el: Element | null | undefined): el is HTMLElement => Boolean(el?.isConnected && !(el as HTMLButtonElement).disabled && !el.closest("[inert]"));
/** What a control keeps when it is drawn again. Equal controls are told apart by their order. */
const identity = (el: Element) => JSON.stringify([el.tagName, el.id, el.id ? "" : el.getAttribute("aria-label") ?? (el.closest("label") ?? el).textContent,
  el.closest<HTMLElement>("[data-path]")?.dataset.path, el.closest<HTMLElement>("[data-section]")?.dataset.section]);

/**
 * Remembers the focused control in `root`. The returned function, called after `root` was drawn again, focuses its
 * replacement and restores the text selection. When that is gone or disabled, it focuses the menu's button, the section's
 * heading or the page's heading. It does nothing when the focus was outside `root` or has moved since.
 */
export function keepFocus(root: HTMLElement): () => void {
  const doc = root.ownerDocument, active = doc.activeElement as HTMLElement | null;
  if (!active || active === root || !root.contains(active)) return () => {};
  const matching = (key: string) => [...root.querySelectorAll<HTMLElement>(CONTROLS)].filter(el => identity(el) === key);
  const key = identity(active), index = matching(key).indexOf(active), inMenu = active.closest('[role="menu"]') !== null;
  const section = active.closest<HTMLElement>("[data-section]")?.dataset.section;
  const { selectionStart: start, selectionEnd: end, selectionDirection: direction, scrollTop } = active as HTMLTextAreaElement;
  return () => {
    const now = doc.activeElement;
    if (now && now !== active && now !== doc.body && now.tagName !== "DIALOG") return;
    if (usable(active)) { if (now !== active) active.focus({ preventScroll: true }); return; }
    const replacement = index < 0 ? undefined : matching(key)[index];
    if (usable(replacement)) {
      if (/^H\d$/u.test(replacement.tagName)) replacement.tabIndex = -1;
      replacement.focus({ preventScroll: true });
      if (typeof start === "number" && typeof end === "number") { (replacement as HTMLTextAreaElement).setSelectionRange(start, end, direction ?? undefined); replacement.scrollTop = scrollTop; }
      return;
    }
    const trigger = inMenu ? root.querySelector<HTMLElement>("[data-menu-trigger]") : null;
    if (usable(trigger)) { trigger.focus({ preventScroll: true }); return; }
    const heading = [...root.querySelectorAll<HTMLElement>("[data-section]")].find(item => item.dataset.section === section)?.querySelector<HTMLElement>("h2") ?? root.querySelector<HTMLElement>("h1");
    if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  };
}
