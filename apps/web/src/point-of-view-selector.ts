import type { PointOfViewSelectorView } from "@infinite-quest/client-core";
import { characterAvatar } from "./character-editor/character-avatar.js";

export type PointOfViewSelectorHandle = { update(view: PointOfViewSelectorView | null): void };

/**
 * The **Point of view** control beside the Story Direction input. It changes its own elements in place,
 * so an open list, the focus and the live region survive an update. Both Story pages use it.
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
  const label = create("label", "point-of-view-label"), caption = create("span", "point-of-view-caption");
  const picture = characterAvatar(document, "point-of-view-initials", { initials: "", photoAssetId: null }), select = create("select", "point-of-view-select");
  const detail = create("p", "point-of-view-detail"), notice = create("div", "point-of-view-notice");
  const text = create("span", "point-of-view-notice-text"), link = create("button", "point-of-view-notice-link");
  caption.textContent = "Point of view";
  select.id = "pointOfViewSelect"; label.setAttribute("for", select.id);
  detail.id = "pointOfViewDetail"; text.id = "pointOfViewNotice";
  text.setAttribute("role", "status"); text.setAttribute("aria-live", "polite");
  link.type = "button";
  label.append(caption);
  const control = create("div", "point-of-view-control");
  control.append(picture.element, select);
  notice.append(text, link);
  host.append(label, control, detail, notice);
  host.hidden = true;

  let shownOptions = "", linkId: string | null = null, fleshOut = false;
  select.addEventListener("change", () => options.onChoose(select.value));
  link.addEventListener("click", () => { if (linkId) options.onOpenCharacter(linkId, link, fleshOut); });

  const setText = (element: HTMLElement, value: string) => { if (element.textContent !== value) element.textContent = value; };
  return {
    update(view) {
      host.hidden = !view?.visible;
      if (!view?.visible) { setText(text, ""); return; }
      const nextOptions = JSON.stringify(view.options.map(({ id, name, detail: about }) => [id, name, about]));
      if (nextOptions !== shownOptions) {
        shownOptions = nextOptions;
        select.replaceChildren(...view.options.map((option) => {
          const item = document.createElement("option");
          item.value = option.id;
          item.textContent = option.detail ? `${option.name} — ${option.detail}` : option.name;
          return item;
        }));
      }
      const chosen = [...select.querySelectorAll("option")].find((item) => item.value === view.selected.id);
      if (chosen && !chosen.selected) chosen.selected = true;
      select.disabled = !view.enabled;
      picture.update(view.selected);
      setText(detail, view.selected.detail);
      detail.hidden = !view.selected.detail;
      setText(text, view.notice?.text ?? "");
      select.setAttribute("aria-describedby", [view.selected.detail ? detail.id : "", view.notice ? text.id : ""].filter(Boolean).join(" "));
      linkId = view.notice?.characterLinkId ?? null;
      fleshOut = view.notice?.kind === "thin";
      setText(link, fleshOut ? "Flesh out" : "Open character");
      link.hidden = linkId === null;
    }
  };
}
