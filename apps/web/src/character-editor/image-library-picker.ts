type LibraryBrowser = { open(options: { mode: "picker"; onSelect(asset: { id: string }): Promise<void>; context: object }): Promise<void> };
type Elements = { dialog: HTMLDialogElement; grid: HTMLElement; status: HTMLElement; filterContainer: HTMLElement; loadMore: HTMLButtonElement; closeButton: HTMLButtonElement };

const MODULE_URL = "/nexus/image-library-browser.js", STYLE_URL = "/nexus/image-library-browser.css";
let opened: { document: Document; browser: Promise<LibraryBrowser> } | null = null;

function elements(document: Document): Elements {
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "") => { const node = document.createElement(tag); node.className = className; return node; };
  const dialog = make("dialog", "image-library-dialog asset-library-dialog character-photo-library"), title = make("h2"), closeButton = make("button", "button secondary"), filterContainer = make("div");
  const grid = make("div", "asset-library-grid"), row = make("div", "image-library-load-row"), loadMore = make("button", "button secondary"), status = make("div", "status");
  title.id = "characterPhotoLibraryTitle"; title.textContent = "Image library"; dialog.setAttribute("aria-labelledby", title.id);
  closeButton.type = "button"; closeButton.textContent = "Close"; loadMore.type = "button"; loadMore.textContent = "Load more"; loadMore.hidden = true;
  status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite"); row.append(loadMore);
  // The picker's own fields and buttons are not part of the editor that opened it.
  const header = make("header"); header.append(title, closeButton); dialog.append(header, filterContainer, grid, row, status); document.body.append(dialog);
  return { dialog, grid, status, filterContainer, loadMore, closeButton };
}

/** The image library that both clients use for world covers. `use` runs before it closes; what it throws is shown in the picker. */
export async function openImageLibrary(document: Document, use: (assetId: string) => Promise<void>): Promise<void> {
  if (opened?.document !== document) {
    if (!document.querySelector(`link[href="${STYLE_URL}"]`)) { const link = document.createElement("link"); link.rel = "stylesheet"; link.href = STYLE_URL; document.head.append(link); }
    const browser = (import(/* @vite-ignore */ `${MODULE_URL}`) as Promise<{ createImageLibraryBrowser(parts: Elements): LibraryBrowser }>).then((module) => module.createImageLibraryBrowser(elements(document)));
    opened = { document, browser };
    browser.catch(() => { opened = null; });
  }
  await (await opened!.browser).open({ mode: "picker", context: {}, onSelect: ({ id }) => use(id) });
}
