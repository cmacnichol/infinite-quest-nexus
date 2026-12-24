export const photoThumbnailUrl = (assetId: string) => `/api/v1/assets/${encodeURIComponent(assetId)}/thumbnail`;

type Avatar = { initials: string; photoAssetId: string | null };

/**
 * A character's photo, or the initials without one. It always stands next to a visible name, so it is decorative.
 * The initials stay below the picture, so they show while it loads and when it cannot be loaded.
 */
export function characterAvatar(document: Document, className: string, initial: Avatar): { element: HTMLElement; update(next: Avatar): void } {
  const element = document.createElement("span"), text = document.createElement("span");
  element.className = `${className} character-avatar`; element.setAttribute("aria-hidden", "true"); element.append(text);
  let shown: string | null = null, image: HTMLImageElement | null = null;
  const update = ({ initials, photoAssetId }: Avatar) => {
    if (text.textContent !== initials) text.textContent = initials;
    if (photoAssetId === shown) return;
    shown = photoAssetId; image?.remove(); image = null;
    if (!photoAssetId) return;
    const next = document.createElement("img");
    next.alt = ""; next.loading = "lazy"; next.decoding = "async";
    next.addEventListener("error", () => next.remove());
    next.src = photoThumbnailUrl(photoAssetId); element.append(next); image = next;
  };
  update(initial);
  return { element, update };
}
