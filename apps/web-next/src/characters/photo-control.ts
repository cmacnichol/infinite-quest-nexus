import { CAST_PHOTO_MAXIMUM_BYTES, CAST_PHOTO_TYPES, castPhotoErrorMessages, type CastPhotoHistory } from "@infinite-quest/contracts";
import type { CharacterPhotoPort } from "@infinite-quest/client-web";
import { initialsOf } from "@infinite-quest/client-core";
import { photoThumbnailUrl } from "./character-avatar.js";
import { openImageLibrary } from "./image-library.js";
import { BUTTON_SELECTOR, createButton, type ButtonControl } from "../ui/controls.js";

export type CharacterPhotoControl = {
  element: HTMLElement;
  /** Reads the photo again. Call it when the character may have changed. */
  refresh(): Promise<void>;
  /** Follows a change of `name` or `editable`. */
  update(): void;
  /** Resolves when no change is on its way, so that a host can save with the latest revision. */
  settled(): Promise<void>;
  dispose(): void;
};
export type CharacterPhotoControlOptions = {
  port: CharacterPhotoPort; name(): string; editable(): boolean;
  /** The photo changed here, or a portrait was finished. */
  changed?(assetId: string | null): void;
  chooseFromLibrary?(use: (assetId: string) => Promise<void>): Promise<void>;
  pollMs?: number;
};

const GUESS = "No appearance is recorded. The picture will be a guess.";
let sequence = 0;

/** The reference photo of one character: the picture, the ways to change it, and the earlier photos. One control for campaigns and world drafts. */
export function createPhotoControl(document: Document, options: CharacterPhotoControlOptions): CharacterPhotoControl {
  const { port } = options, id = `character-photo-${++sequence}`;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => { const node = document.createElement(tag); node.className = className; node.textContent = text; return node; };
  const button = (text: string, action: () => void) => createButton(document, text, { onClick: action });

  const element = el("section", "character-photo"), title = el("h2", "character-photo-title", "Reference photo"), frame = el("div", "character-photo-frame"), body = el("div", "character-photo-body");
  const actions = el("div", "character-photo-actions"), upload = el("label", "character-photo-upload"), uploadText = el("span"), file = el("input");
  const library = button("Choose from library", () => { void openLibrary(); }), generate = button("Generate", () => askGenerate()), remove = button("Remove photo", () => { void change("Removing the photo…", (shown) => port.remove(shown), "Photo removed. You can choose it again under Earlier photos."); });
  const note = el("p", "character-photo-note"), question = el("div", "character-photo-question"), status = el("p", "character-photo-status"), earlier = el("details", "character-photo-earlier"), summary = el("summary"), list = el("ul");
  title.id = `${id}-title`; note.id = `${id}-note`; element.setAttribute("aria-labelledby", title.id);
  status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
  file.type = "file"; file.accept = CAST_PHOTO_TYPES.join(","); upload.append(uploadText, file);
  actions.append(upload, library, generate, remove); earlier.append(summary, list); body.append(title, actions, note, question, status, earlier); element.append(frame, body);
  question.hidden = true;

  let history: CastPhotoHistory | null = null, pending: Promise<void> | null = null, disposed = false, reads = 0, timer: ReturnType<typeof setTimeout> | undefined, failedPicture: string | null = null;
  /** The portrait this control waits for, and the photo it may replace. */
  let watched: { jobId: string; shown: string | null } | null = null;
  const current = () => history?.photos.find((photo) => photo.current)?.assetId ?? null;
  const running = () => history?.generation.job?.status === "running";
  const problem = (error: unknown) => error instanceof Error && error.message ? error.message : "The photo could not be changed. Try again.";

  function drawPicture() {
    const assetId = current(), name = options.name(), shown = assetId && assetId !== failedPicture ? assetId : null;
    const image = frame.querySelector("img");
    if (shown && image?.dataset.assetId === shown) { image.alt = `Reference photo of ${name}`; return; }
    if (!shown) { const initials = el("span", "character-photo-initials", initialsOf(name)); initials.setAttribute("aria-hidden", "true"); frame.replaceChildren(initials); return; }
    const next = el("img"); next.alt = `Reference photo of ${name}`; next.dataset.assetId = shown; next.decoding = "async";
    next.addEventListener("error", () => { if (next.isConnected || frame.contains(next)) { failedPicture = shown; drawPicture(); } });
    next.src = `/api/v1/assets/${encodeURIComponent(shown)}`; frame.replaceChildren(next);
  }
  function draw() {
    if (disposed) return;
    const assetId = current(), editable = options.editable(), locked = pending !== null || history === null;
    drawPicture();
    actions.hidden = !editable; uploadText.textContent = assetId ? "Upload another" : "Upload photo";
    file.disabled = library.disabled = locked; upload.classList.toggle("is-disabled", file.disabled);
    remove.hidden = assetId === null; remove.disabled = locked;
    generate.disabled = locked || running() || !history?.generation.available; generate.textContent = running() ? "Generating…" : "Generate";
    const why = editable && history && !history.generation.available ? castPhotoErrorMessages.cast_photo_provider_missing : "";
    if (note.textContent !== why) note.textContent = why;
    note.hidden = !why; if (why) generate.setAttribute("aria-describedby", note.id); else generate.removeAttribute("aria-describedby");
    for (const item of question.querySelectorAll<ButtonControl>(BUTTON_SELECTOR)) item.disabled = locked;
    if (!editable || running()) { question.hidden = true; question.replaceChildren(); }
    const old = editable ? history?.photos.filter((photo) => !photo.current) ?? [] : [];
    earlier.hidden = !old.length; summary.textContent = `Earlier photos (${old.length})`;
    const drawn = old.map((photo) => photo.assetId).join();
    if (list.dataset.drawn !== drawn) {
      list.dataset.drawn = drawn;
      list.replaceChildren(...old.map((photo) => {
        const item = el("li"), use = button("", () => { void change("Changing the photo…", (shown) => port.choose(photo.assetId, shown), "Photo changed."); }), image = el("img");
        use.className = "character-photo-use";
        use.setAttribute("aria-label", `Use the photo from ${new Date(photo.setAt).toLocaleString()}`);
        image.alt = ""; image.loading = "lazy"; image.src = photoThumbnailUrl(photo.assetId); image.addEventListener("error", () => image.replaceWith(initialsOf(options.name())));
        use.append(image); item.append(use); return item;
      }));
    }
    for (const item of list.querySelectorAll<ButtonControl>(BUTTON_SELECTOR)) item.disabled = locked;
  }

  async function read(): Promise<void> {
    const mine = ++reads; clearTimeout(timer);
    let next: CastPhotoHistory;
    try { next = await port.read(); } catch (error) { if (mine === reads && !disposed) { if (!history) status.textContent = problem(error); else poll(); } return; }
    if (mine !== reads || disposed) return;
    const known = history !== null, before = current(); history = next;
    const job = next.generation.job;
    if (job?.status === "running") { watched ??= { jobId: job.id, shown: current() }; if (!pending && !status.textContent) status.textContent = "Generating a picture. You can go on with other things."; poll(); }
    else if (watched && !pending) {
      const finished = watched; watched = null;
      if (job?.id === finished.jobId && job.status === "completed" && job.assetId) {
        if (!port.linksFinished && current() !== job.assetId && current() === finished.shown) { draw(); await change("Adding the picture…", (shown) => port.choose(job.assetId!, shown), "The picture is ready."); return; }
        status.textContent = current() === job.assetId ? "The picture is ready." : "The picture is ready under Earlier photos.";
      } else status.textContent = "The picture could not be generated. You can try again.";
    }
    draw();
    if (known && before !== current()) options.changed?.(current());
  }
  function poll() { clearTimeout(timer); if (!disposed) timer = setTimeout(() => { void (pending ?? Promise.resolve()).then(read); }, options.pollMs ?? 3_000); }

  /** Runs one change at a time. A change that fails is thrown only to a caller that shows it, such as the library. */
  async function change(progress: string, send: (shown: string | null) => Promise<unknown>, done: string, rethrow = false): Promise<void> {
    if (pending || !history) return;
    const focused = element.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    question.hidden = true; question.replaceChildren(); status.textContent = progress; reads++; clearTimeout(timer);
    let failure: unknown = null, finish!: () => void;
    pending = new Promise((resolve) => { finish = resolve; }); draw();
    try { await send(current()); } catch (error) { failure = error ?? new Error(); }
    if (!disposed) { await read(); status.textContent = failure ? problem(failure) : done; }
    pending = null; finish(); draw(); if (watched) poll();
    // A control that went away or was locked gives the focus to the first one that can be used.
    if (focused && !disposed && (!document.activeElement || document.activeElement === document.body || element.contains(document.activeElement))) (focused.isConnected && !focused.hidden && !(focused as ButtonControl).disabled ? focused : file).focus();
    if (failure && rethrow) throw new Error(problem(failure));
  }
  file.addEventListener("change", () => {
    const chosen = file.files?.[0]; file.value = "";
    if (!chosen) return;
    if (chosen.size > CAST_PHOTO_MAXIMUM_BYTES) { status.textContent = castPhotoErrorMessages.cast_photo_too_large; return; }
    void change("Uploading the picture…", (shown) => port.upload(chosen, shown), "Photo saved.");
  });
  async function openLibrary() {
    try { await (options.chooseFromLibrary ?? ((use) => openImageLibrary(document, use)))((assetId) => change("Changing the photo…", (shown) => port.choose(assetId, shown), "Photo changed.", true)); }
    catch { status.textContent = "The image library could not be loaded. Try again."; }
  }
  const start = () => { void change("Starting…", async (shown) => { watched = { jobId: (await port.generate(shown, globalThis.crypto.randomUUID())).id, shown }; }, "Generating a picture. You can go on with other things."); };
  function askGenerate() {
    if (!history || history.generation.hasAppearance) { start(); return; }
    const go = button("Generate anyway", start), text = el("p", "", GUESS); text.id = `${id}-guess`; go.setAttribute("aria-describedby", text.id);
    question.replaceChildren(text, go, button("Cancel", () => { question.hidden = true; question.replaceChildren(); generate.focus(); })); question.hidden = false; go.focus();
  }
  // A host that watches its form for edits must not see this control: it saves by itself.
  for (const type of ["input", "change"]) element.addEventListener(type, (event) => event.stopPropagation());
  draw(); void read();
  return { element, refresh: async () => { if (!pending) await read(); }, update: draw, settled: async () => { while (pending) await pending; }, dispose() { disposed = true; clearTimeout(timer); } };
}
