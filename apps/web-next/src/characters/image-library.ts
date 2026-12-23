import { createButton, createCheckbox, createField, createSelect, setSelectOptions, type CheckControl, type ChoiceOption, type FieldControl, type SelectControl } from "../ui/controls.js";
import { mountDialog } from "../ui/dialog.js";
import "./image-library.css";

type LibraryImage = {
  id: string; url: string; thumbnailUrl?: string | null; title?: string | null; caption?: string | null; alt?: string | null; tags?: string[]; model?: string | null;
  width?: number | null; height?: number | null; origin: string; createdAt: string;
  reuseScope: string; reviewStatus: string; automaticReuseEnabled: boolean; favorite: boolean; metadataRevision: number;
};
type LibraryPage = { assets?: LibraryImage[]; nextCursor?: string | null; total?: number; facets?: Record<string, Record<string, number>> };
type FilterControl = FieldControl | SelectControl | CheckControl;
type Filter = { name: string; label: string; control: FilterControl; empty: string };

const words = (value: string) => value.replaceAll("_", " ").replace(/^./u, (first) => first.toUpperCase());
const choices = (...values: string[]): ChoiceOption[] => values.map((value) => ({ value, label: value === "owner_library" ? "Personal library" : words(value) }));
const ORIGINS = choices("generated", "imported", "uploaded"), REVIEWS = choices("unreviewed", "eligible", "restricted", "blocked"), REUSE = choices("private", "campaign", "world", "owner_library");
const nameOf = (image: LibraryImage) => image.title || "Untitled image";
const problem = (error: unknown) => error instanceof Error && error.message ? error.message : "The request failed. Please try again.";

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
  const body = await response.json().catch(() => ({})) as T & { message?: string; error?: string };
  if (!response.ok) throw new Error(body.message || body.error || `Request failed (${response.status}).`);
  return body;
}

/** The images the user may choose from, with filters. `use` runs before the library closes; what it throws is shown in the library. */
export async function openImageLibrary(document: Document, use: (imageId: string) => Promise<void>): Promise<void> {
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => { const node = document.createElement(tag); node.className = className; node.textContent = text; return node; };
  const line = () => { const node = el("p", "image-library-status"); node.setAttribute("role", "status"); return node; };
  let images: LibraryImage[] = [], nextCursor: string | null = null, reads = 0, closed = false, timer: ReturnType<typeof setTimeout> | undefined, aborter: AbortController | null = null;

  const dialog = mountDialog(document, { label: "Image library", onClose: () => { closed = true; clearTimeout(timer); aborter?.abort(); dialog.dispose(); } });
  dialog.element.classList.add("image-library-dialog");
  const form = el("form", "image-library-filters"), more = el("details", "image-library-more-filters"), moreFields = el("div"), chips = el("div", "image-library-chips");
  const grid = el("div", "image-library-grid"), status = line(), loadMore = createButton(document, "Load more", { onClick: () => { if (nextCursor) void load(true); } });
  form.setAttribute("role", "search"); chips.setAttribute("role", "group"); chips.setAttribute("aria-label", "Active image filters"); loadMore.hidden = true;

  const filters: Filter[] = [];
  function add<T extends FilterControl>(host: HTMLElement, name: string, label: string, control: T, empty = ""): T { filters.push({ name, label, control, empty }); host.append(control); return control; }
  const text = (host: HTMLElement, name: string, label: string, options: Parameters<typeof createField>[2] = {}) => add(host, name, label, createField(document, label, { maxLength: 500, ...options }));
  const select = (host: HTMLElement, name: string, label: string, any: string, options: readonly ChoiceOption[]) => add(host, name, label, createSelect(document, label, [{ value: "", label: any }, ...options], ""));
  const search = text(form, "q", "Search image metadata", { type: "search", placeholder: "Title, caption, tags, or prompt" }); search.classList.add("image-library-search");
  add(form, "scope", "Scope", createSelect(document, "Scope", [{ value: "all", label: "All authorized images" }, { value: "owner_library", label: "Personal library" }], "all"), "all");
  const origin = select(form, "origin", "Origin", "Any origin", ORIGINS), review = select(form, "reviewStatus", "Review", "Any review state", REVIEWS);
  add(form, "sort", "Sort", createSelect(document, "Sort", [{ value: "newest", label: "Newest" }, { value: "oldest", label: "Oldest" }, { value: "title", label: "Title" }, { value: "most_used", label: "Most used" }], "newest"), "newest");
  more.append(el("summary", "", "More filters"), moreFields); form.append(more);
  text(moreFields, "tags", "Tags", { maxLength: 1000, placeholder: "portrait, night" }); text(moreFields, "provider", "Provider"); text(moreFields, "model", "Model");
  text(moreFields, "entityIds", "Entity IDs", { maxLength: 1000 }); text(moreFields, "locationIds", "Location IDs", { maxLength: 1000 });
  const reuse = select(moreFields, "reuseScope", "Reuse scope", "Any reuse scope", REUSE);
  select(moreFields, "aspect", "Aspect", "Any aspect", choices("portrait", "square", "landscape", "unknown"));
  text(moreFields, "createdFrom", "Created after", { type: "date" }); text(moreFields, "createdTo", "Created before", { type: "date" });
  add(moreFields, "favorite", "Favorites only", createCheckbox(document, "Favorites only")); add(moreFields, "eligible", "Automatic reuse eligible", createCheckbox(document, "Automatic reuse eligible"));

  const valueOf = ({ control }: Filter) => "checked" in control ? control.checked ? "true" : "" : (control.value ?? "").trim();
  const clear = ({ control, empty }: Filter) => { if ("checked" in control) control.checked = false; else control.value = empty; };
  /** The API takes a day as the first or the last moment of that day. */
  const moment = (name: string, day: string) => name === "createdFrom" ? `${day}T00:00:00.000Z` : name === "createdTo" ? `${day}T23:59:59.999Z` : day;

  function parameters(cursor: string | null): URLSearchParams {
    const result = new URLSearchParams({ limit: "40" });
    for (const filter of filters) { const value = valueOf(filter); if (value) result.set(filter.name, moment(filter.name, value)); }
    if (cursor) result.set("cursor", cursor);
    return result;
  }
  function drawChips(): void {
    const active = filters.filter((filter) => filter.name !== "sort" && valueOf(filter) !== filter.empty);
    chips.replaceChildren(...active.map((filter) => {
      const value = valueOf(filter), chip = createButton(document, `${filter.label}${"checked" in filter.control ? "" : `: ${words(value)}`} ×`, { onClick: () => { clear(filter); void load(false); search.focus(); } });
      chip.setAttribute("aria-label", `Remove the filter ${filter.label}`); return chip;
    }), ...(active.length ? [createButton(document, "Clear all", { kind: "quiet", onClick: () => { filters.forEach(clear); void load(false); search.focus(); } })] : []));
  }
  function drawFacets(facets: LibraryPage["facets"] = {}): void {
    for (const [name, any, control, options] of [["origin", "Any origin", origin, ORIGINS], ["reviewStatus", "Any review state", review, REVIEWS], ["reuseScope", "Any reuse scope", reuse, REUSE]] as const)
      setSelectOptions(control, [{ value: "", label: any }, ...options.map(({ value, label }) => ({ value, label: facets[name]?.[value] === undefined ? label : `${label} (${facets[name][value]})` }))], control.value ?? "");
  }
  async function choose(image: LibraryImage, button: ReturnType<typeof createButton>, after?: () => void): Promise<void> {
    button.disabled = true;
    try { await use(image.id); after?.(); dialog.close(); }
    catch (error) { after?.(); status.textContent = problem(error); button.disabled = false; }
  }
  /** One image at full size. */
  function view(image: LibraryImage, opener: HTMLElement): void {
    const viewer = mountDialog(document, { label: nameOf(image), onClose: () => viewer.dispose() }), picture = el("img", "image-library-full");
    viewer.element.classList.add("image-library-viewer"); picture.src = image.url; picture.alt = image.alt || nameOf(image);
    const about = [image.caption, image.tags?.length ? `Tags: ${image.tags.join(", ")}` : "", image.model, image.width && image.height ? `${image.width}×${image.height}` : ""].filter(Boolean).join(" · ");
    viewer.body.append(picture, ...(about ? [el("p", "", about)] : []));
    const pick = createButton(document, "Use this image", { kind: "primary", onClick: () => { void choose(image, pick, viewer.close); } });
    viewer.footer.append(pick); document.body.append(viewer.element); viewer.open(opener);
  }
  function edit(image: LibraryImage, opener: HTMLElement): void {
    const editor = mountDialog(document, { label: "Edit image metadata", onClose: () => editor.dispose() }), fields = el("form", "image-metadata-form"), result = line();
    const title = createField(document, "Title", { value: image.title ?? "", maxLength: 300 }), caption = createField(document, "Caption", { value: image.caption ?? "", maxLength: 2000, rows: 3 });
    const tags = createField(document, "Tags", { value: (image.tags ?? []).join(", "), maxLength: 1000, placeholder: "portrait, night" });
    const scope = createSelect(document, "Reuse scope", REUSE, image.reuseScope), reviewStatus = createSelect(document, "Review status", REVIEWS, image.reviewStatus);
    const automatic = createCheckbox(document, "Eligible for automatic reuse", image.automaticReuseEnabled), favorite = createCheckbox(document, "Favorite", image.favorite);
    const save = createButton(document, "Save metadata", { kind: "primary", submit: true });
    fields.append(title, caption, tags, scope, reviewStatus, automatic, favorite, result, save);
    fields.addEventListener("submit", async (event) => {
      event.preventDefault(); save.disabled = true; result.textContent = "Saving…";
      try {
        await request(`/api/v1/assets/${encodeURIComponent(image.id)}/library-metadata`, { method: "PATCH", body: JSON.stringify({ expectedRevision: image.metadataRevision, title: title.value, caption: caption.value,
          tags: tags.value.split(",").map((tag) => tag.trim()).filter(Boolean), reuseScope: scope.value, reviewStatus: reviewStatus.value, automaticReuseEnabled: automatic.checked, favorite: favorite.checked }) });
        editor.close(); await load(false);
      } catch (error) { result.textContent = problem(error); save.disabled = false; }
    });
    editor.body.append(fields); document.body.append(editor.element); editor.open(opener); title.focus();
  }
  function draw(): void {
    loadMore.hidden = !nextCursor;
    if (!images.length) { grid.replaceChildren(el("p", "image-library-empty", "No authorized images match these filters.")); return; }
    grid.replaceChildren(...images.map((image) => {
      const card = el("article", "image-library-item"), picture = el("img"), open = createButton(document, "", { kind: "quiet", onClick: () => view(image, open) });
      open.className = "image-library-preview"; open.setAttribute("aria-label", `Open ${nameOf(image)}`);
      picture.src = image.thumbnailUrl || image.url; picture.alt = image.alt ?? ""; picture.loading = "lazy"; open.append(picture);
      const pick = createButton(document, "Use image", { kind: "primary", onClick: () => { void choose(image, pick); } }), change = createButton(document, "Edit metadata", { onClick: () => edit(image, change) });
      card.append(open, el("strong", "", nameOf(image)), el("span", "", `${new Date(image.createdAt).toLocaleString()} · ${words(image.origin)}`), pick, change);
      return card;
    }));
  }
  async function load(append: boolean): Promise<void> {
    const read = ++reads; clearTimeout(timer); aborter?.abort(); aborter = new AbortController();
    if (!append) { images = []; nextCursor = null; grid.replaceChildren(); loadMore.hidden = true; status.textContent = "Loading images…"; }
    try {
      const page = await request<LibraryPage>(`/api/v1/assets?${parameters(append ? nextCursor : null)}`, { signal: aborter.signal });
      if (read !== reads || closed) return;
      images = append ? [...images, ...page.assets ?? []] : page.assets ?? []; nextCursor = page.nextCursor ?? null;
      draw(); drawChips(); drawFacets(page.facets);
      const total = page.total ?? images.length; status.textContent = `${total} matching image${total === 1 ? "" : "s"}; ${images.length} loaded.`;
    } catch (error) { if (read === reads && !closed) status.textContent = problem(error); }
  }

  form.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => { void load(false); }, 250); });
  form.addEventListener("submit", (event) => { event.preventDefault(); void load(false); });
  dialog.body.append(form, chips, status, grid, loadMore); document.body.append(dialog.element);
  dialog.open(); search.focus();
  await load(false);
}
