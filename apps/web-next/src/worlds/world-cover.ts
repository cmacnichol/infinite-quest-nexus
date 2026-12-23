import { openImageLibrary } from "../characters/image-library.js";
import { problemText } from "../ui/blocks.js";
import { confirmAction } from "../ui/confirm-dialog.js";
import { createButton, createField } from "../ui/controls.js";
import { worldApi, type CoverJob, type WorldApi } from "./world-api.js";

export interface WorldCoverPorts {
  readonly api: Pick<WorldApi, "setCover" | "generateCover" | "coverJob" | "imageJob">;
  readonly library: typeof openImageLibrary;
  /** How long to wait before a running picture is asked about again. */
  readonly pause?: (signal: AbortSignal) => Promise<void>;
}

export interface WorldCover {
  readonly element: HTMLElement;
  update(url: string, readOnly: boolean): void;
  dispose(): void;
}

const RUNNING = new Set(["queued", "generating", "provider_pending", "downloading"]);
const FAILED = "The cover could not be generated.";
const second = (signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, 1000);
  signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason as Error); }, { once: true });
});

function progressText(job: CoverJob): string {
  const progress = Number(job.providerProgress), ends = Date.parse(job.providerEtaAt ?? "");
  return [
    job.status === "queued" ? job.providerStatus === "retrying" ? "The provider did not answer in time, so the cover is waiting for another try" : "The cover is waiting to be generated" : "Generating the cover",
    progress > 0 ? `${Math.min(100, Math.round(progress))}%` : "", job.providerQueuePosition ? `number ${job.providerQueuePosition} in the queue` : "",
    Number.isNaN(ends) ? "" : `about ${Math.max(0, Math.ceil((ends - Date.now()) / 1000))} seconds left`
  ].filter(Boolean).join(" · ") + ". You can go on editing.";
}

/** The world's cover. Every change here is saved at once and does not touch the draft. */
export function mountWorldCover(document: Document, worldId: string, { api, library, pause = second }: WorldCoverPorts = { api: worldApi, library: openImageLibrary }): WorldCover {
  const controller = new AbortController(), { signal } = controller;
  let url = "", readOnly = false, busy = false, running = false;

  const element = document.createElement("section"), heading = document.createElement("h3"), artwork = document.createElement("div"), side = document.createElement("div"), actions = document.createElement("div");
  element.className = "cover-editor";
  element.setAttribute("aria-labelledby", "cover-editor-heading");
  heading.id = "cover-editor-heading";
  heading.textContent = "World cover";
  artwork.className = "cover-artwork";
  side.className = "cover-controls";
  actions.className = "action-block-actions";
  const status = document.createElement("p");
  status.dataset.coverStatus = "";
  status.setAttribute("role", "status");
  const form = document.createElement("form");
  form.className = "cover-prompt";
  form.hidden = true;
  const prompt = createField(document, "What the cover shows (optional)", { rows: 3, maxLength: 20_000, hint: "Left empty, the cover follows the world's own description." });
  prompt.dataset.coverPrompt = "";

  const choose = createButton(document, "Choose from the image library", { onClick: () => void library(document, async (assetId) => { await set(assetId, "The cover is changed."); }) });
  const describe = createButton(document, "Generate a cover", { onClick: () => { form.hidden = !form.hidden; describe.setAttribute("aria-expanded", String(!form.hidden)); if (!form.hidden) prompt.focus(); } });
  const remove = createButton(document, "Remove cover", { onClick: async () => {
    if (!await confirmAction(document, { title: "Remove the cover?", message: "The picture stays in the image library.", confirm: "Remove cover" }, remove)) return;
    await attempt(async () => { await set(null, "The cover is removed."); choose.focus(); });
  } });
  const generate = createButton(document, "Generate", { kind: "primary", submit: true });
  choose.dataset.action = "choose-cover";
  describe.dataset.action = "describe-cover";
  describe.setAttribute("aria-expanded", "false");
  remove.dataset.action = "remove-cover";
  generate.dataset.action = "generate-cover";
  form.append(prompt, generate);
  actions.append(choose, describe, remove);
  side.append(actions, form, status);
  element.append(heading, artwork, side);

  function draw(): void {
    choose.disabled = describe.disabled = generate.disabled = readOnly || busy || running;
    prompt.disabled = readOnly || busy || running;
    remove.disabled = readOnly || busy || running;
    remove.hidden = !url;
    describe.textContent = url ? "Generate a new cover" : "Generate a cover";
    if (artwork.dataset.url === url) return;
    artwork.dataset.url = url;
    if (url) {
      const image = document.createElement("img");
      image.dataset.coverArt = "";
      image.src = url;
      image.alt = "Current world cover";
      artwork.replaceChildren(image);
    } else artwork.replaceChildren(Object.assign(document.createElement("p"), { textContent: "This world has no cover." }));
  }
  function show(next: string, text: string): void { url = next; status.textContent = text; draw(); }
  async function set(assetId: string | null, text: string): Promise<void> { show(await api.setCover(worldId, assetId), text); }
  async function attempt(action: () => Promise<void>): Promise<void> {
    busy = true;
    draw();
    try { await action(); } catch (error) { if (!signal.aborted) status.textContent = problemText(error); }
    finally { busy = false; draw(); }
  }

  function showFailure(text: string): void {
    const link = document.createElement("a");
    link.href = "/app/settings?section=providers";
    link.textContent = "Check the image provider";
    status.replaceChildren(`${text} `, link);
  }

  /** Follows a picture until it is done. A page that is closed leaves it running on the server. */
  async function follow(job: CoverJob): Promise<void> {
    running = true;
    draw();
    try {
      let current = job;
      while (RUNNING.has(current.status)) {
        status.textContent = progressText(current);
        await pause(signal);
        current = await api.imageJob(current.id, signal);
      }
      running = false;
      if (current.status === "completed" && current.assetUrl) show(current.assetUrl, "The new cover is ready. It is also in the image library.");
      else showFailure(current.errorMessage || FAILED);
    } catch (error) { if (!signal.aborted) showFailure(problemText(error)); }
    finally { running = false; draw(); }
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (generate.disabled) return;
    busy = true;
    status.textContent = "Starting…";
    draw();
    let job: CoverJob;
    try { job = await api.generateCover(worldId, prompt.value.trim(), Boolean(url)); }
    catch (error) { if (!signal.aborted) showFailure(problemText(error)); return; }
    finally { busy = false; draw(); }
    form.hidden = true;
    describe.setAttribute("aria-expanded", "false");
    await follow(job);
  });

  draw();
  // A cover that was started earlier, for example with the world, goes on here.
  void api.coverJob(worldId, signal).then((job) => {
    if (!job || signal.aborted || running) return;
    if (RUNNING.has(job.status)) return follow(job);
    if (job.status !== "completed" && !url) showFailure(job.errorMessage || FAILED);
  }, () => undefined);

  return {
    element,
    update(next, locked) { url = next; readOnly = locked; draw(); },
    dispose() { controller.abort(new DOMException("World Editor closed", "AbortError")); }
  };
}
