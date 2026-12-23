import type { PointOfViewSelectorView } from "@infinite-quest/client-core";
import { createButton, createSelect, setSelectOptions } from "../ui/controls.js";
import { characterAvatar } from "./character-avatar.js";

export type PointOfViewSelectorHandle = { update(view: PointOfViewSelectorView | null): void };

/**
 * The **Point of view** control beside the Story Direction input. It changes its own elements in place,
 * so an open list, the focus and the live region survive an update.
 */
export function mountPointOfViewSelector(host: HTMLElement, options: {
  onChoose(characterId: string): void;
  /** `fleshOut` asks for the character's Flesh out panel as well. */
  onOpenCharacter(characterId: string, opener: HTMLElement, fleshOut: boolean): void;
}): PointOfViewSelectorHandle {
  const document = host.ownerDocument;
  const create = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string) => {
    const element = document.createElement(tag);
    element.className = className;
    return element;
  };
  const picture = characterAvatar(document, "point-of-view-initials", { initials: "", photoAssetId: null }), select = createSelect(document, "Point of view", [], "");
  const notice = create("div", "point-of-view-notice");
  const text = create("span", "point-of-view-notice-text"), link = createButton(document, "", { kind: "quiet" });
  select.className = "point-of-view-select"; select.id = "pointOfViewSelect"; text.id = "pointOfViewNotice";
  text.setAttribute("role", "status"); text.setAttribute("aria-live", "polite");
  const control = create("div", "point-of-view-control");
  control.append(picture.element, select);
  notice.append(text, link);
  host.append(control, notice);
  host.hidden = true;

  let shownOptions = "", linkId: string | null = null, fleshOut = false;
  select.addEventListener("change", () => { if (select.value) options.onChoose(select.value); });
  link.addEventListener("click", () => { if (linkId) options.onOpenCharacter(linkId, link, fleshOut); });

  const setText = (element: HTMLElement, value: string) => { if (element.textContent !== value) element.textContent = value; };
  return {
    update(view) {
      host.hidden = !view?.visible;
      if (!view?.visible) { setText(text, ""); return; }
      const nextOptions = JSON.stringify(view.options.map(({ id, name, detail: about }) => [id, name, about]));
      if (nextOptions !== shownOptions) {
        shownOptions = nextOptions;
        setSelectOptions(select, view.options.map(({ id, name, detail }) => ({ value: id, label: detail ? `${name} — ${detail}` : name })), view.selected.id);
      } else if (select.value !== view.selected.id) select.value = view.selected.id;
      select.disabled = !view.enabled;
      picture.update(view.selected);
      if (select.getAttribute("hint") !== view.selected.detail) select.setAttribute("hint", view.selected.detail);
      setText(text, view.notice?.text ?? "");
      linkId = view.notice?.characterLinkId ?? null;
      fleshOut = view.notice?.kind === "thin";
      setText(link, fleshOut ? "Flesh out" : "Open character");
      link.hidden = linkId === null;
    }
  };
}
