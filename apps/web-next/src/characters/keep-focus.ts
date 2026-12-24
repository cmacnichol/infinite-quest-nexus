import { CONTROL_SELECTOR, readCursor, restoreCursor } from "../ui/controls.js";

const FOCUSABLE = `${CONTROL_SELECTOR}, input, summary, a, h1, h2`;
const usable = (el: Element | null | undefined): el is HTMLElement => Boolean(el?.isConnected && !(el as HTMLElement & { disabled?: boolean }).disabled && !el.closest("[inert], [hidden]"));
/** What a control keeps when it is drawn again. Equal controls are told apart by their order. */
const identity = (el: Element) => JSON.stringify([el.tagName, el.id, el.id ? "" : el.getAttribute("aria-label") ?? el.getAttribute("label") ?? el.textContent,
  el.closest<HTMLElement>("[data-path]")?.dataset.path, el.closest<HTMLElement>("[data-section]")?.dataset.section]);

/**
 * Remembers the focused control in `root`. The returned function, called after `root` was drawn again, focuses its
 * replacement and restores the text selection. When that is gone, hidden or disabled, it focuses the menu's button, the section's
 * heading, the page's heading or the first heading of `root`. It does nothing when the focus was outside `root` or has moved since.
 */
export function keepFocus(root: HTMLElement): () => void {
  const doc = root.ownerDocument, active = doc.activeElement as HTMLElement | null;
  if (!active || active === root || !root.contains(active)) return () => {};
  const matching = (key: string) => [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => identity(el) === key);
  const key = identity(active), index = matching(key).indexOf(active), inMenu = active.matches("wa-dropdown-item");
  const section = active.closest<HTMLElement>("[data-section]")?.dataset.section;
  const cursor = readCursor(active);
  return () => {
    const now = doc.activeElement;
    if (now && now !== active && now !== doc.body && now.tagName !== "DIALOG") return;
    if (usable(active)) { if (now !== active) active.focus({ preventScroll: true }); return; }
    const replacement = index < 0 ? undefined : matching(key)[index];
    if (usable(replacement)) {
      if (/^H\d$/u.test(replacement.tagName)) replacement.tabIndex = -1;
      replacement.focus({ preventScroll: true });
      restoreCursor(replacement, cursor);
      return;
    }
    const trigger = inMenu ? root.querySelector<HTMLElement>(".command-menu__trigger") : null;
    if (usable(trigger)) { trigger.focus({ preventScroll: true }); return; }
    const heading = [...root.querySelectorAll<HTMLElement>("[data-section]")].find(item => item.dataset.section === section)?.querySelector<HTMLElement>("h2") ?? root.querySelector<HTMLElement>("h1") ?? root.querySelector<HTMLElement>("h2");
    if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  };
}
