import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openImageLibrary } from "../../apps/web-next/src/characters/image-library.js";

type Control = HTMLElement & { value: string; checked: boolean; disabled: boolean };
const image = (id: string, extra: object = {}) => ({ id, url: `/images/${id}.png`, thumbnailUrl: `/images/${id}-small.png`, title: `Image ${id}`, caption: null, alt: null, tags: ["night"], origin: "generated",
  createdAt: "2026-12-01T00:00:00.000Z", reuseScope: "private", reviewStatus: "eligible", automaticReuseEnabled: false, favorite: false, metadataRevision: 3, ...extra });

async function open(pages: object[], use = vi.fn(async (_id: string) => {})) {
  const { document, window } = parseHTML("<html><body></body></html>");
  const prototype = Object.getPrototypeOf(document.createElement("dialog")) as { showModal?: () => void; close?: () => void };
  prototype.showModal ??= function (this: HTMLElement) { this.setAttribute("open", ""); };
  prototype.close ??= function (this: HTMLElement) { this.removeAttribute("open"); this.dispatchEvent(new window.Event("close")); };
  const fetch = vi.fn(async (_path: string, _init?: RequestInit) => {
    const page = pages.length > 1 ? pages.shift()! : pages[0]!;
    return page instanceof Response ? page : new Response(JSON.stringify(page), { status: 200 });
  });
  vi.stubGlobal("fetch", fetch);
  await openImageLibrary(document as unknown as Document, use);
  const control = (label: string, root: ParentNode = document) => [...root.querySelectorAll<Control>("wa-input, wa-textarea, wa-select, wa-checkbox")].find((item) => (item.getAttribute("label") ?? item.textContent) === label)!;
  const button = (label: string, root: ParentNode = document) => [...root.querySelectorAll<Control>("wa-button")].find((item) => (item.getAttribute("aria-label") ?? item.textContent) === label);
  const asked = () => new URL(String(fetch.mock.lastCall![0]), "http://localhost").searchParams;
  const send = (element: Element, name: string) => element.dispatchEvent(new window.Event(name, { bubbles: true, cancelable: true }));
  const search = async (label: string, value: string) => { control(label).value = value; send(control(label), "input"); await vi.advanceTimersByTimeAsync(250); };
  return { document, fetch, use, control, button, asked, send, search, cards: () => [...document.querySelectorAll(".image-library-item")], library: () => document.querySelector(".image-library-dialog") };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("image library", () => {
  it("lists the images as text, loads more, and closes after one was used", async () => {
    const view = await open([{ assets: [image("a", { title: "<b>Lantern</b>" })], nextCursor: "next", total: 2 }, { assets: [image("b")], nextCursor: null, total: 2 }]);
    expect(view.cards()).toHaveLength(1);
    expect(view.document.querySelector(".image-library-item b")).toBeNull();
    expect(view.library()?.textContent).toContain("2 matching images; 1 loaded.");
    view.button("Load more")!.click();
    await vi.waitFor(() => expect(view.cards()).toHaveLength(2));
    expect(view.asked().get("cursor")).toBe("next");
    expect(view.button("Load more")!.hidden).toBe(true);
    view.button("Use image", view.cards()[1])!.click();
    await vi.waitFor(() => expect(view.library()).toBeNull());
    expect(view.use).toHaveBeenCalledExactlyOnceWith("b");
  });

  it("asks the server once per pause in typing, and shows each filter as a button that removes it", async () => {
    vi.useFakeTimers();
    const view = await open([{ assets: [], total: 0, facets: { origin: { uploaded: 4 } } }]);
    expect(view.library()?.textContent).toContain("No authorized images match these filters.");
    expect(view.control("Origin").textContent).toContain("Uploaded (4)");
    const reads = view.fetch.mock.calls.length;
    view.control("Search image metadata").value = "lan"; view.send(view.control("Search image metadata"), "input");
    await view.search("Search image metadata", "lantern"); await view.search("Created before", "2026-12-05");
    expect(view.fetch).toHaveBeenCalledTimes(reads + 2);
    expect([view.asked().get("q"), view.asked().get("createdTo"), view.asked().get("scope")]).toEqual(["lantern", "2026-12-05T23:59:59.999Z", "all"]);
    view.button("Remove the filter Search image metadata")!.click(); await vi.advanceTimersByTimeAsync(0);
    expect([view.asked().get("q"), view.asked().get("createdTo")]).toEqual([null, "2026-12-05T23:59:59.999Z"]);
    view.button("Clear all")!.click(); await vi.advanceTimersByTimeAsync(0);
    expect(view.asked().get("createdTo")).toBeNull();
    expect(view.button("Clear all")).toBeUndefined();
  });

  it("stays open with the reason when an image cannot be used", async () => {
    const view = await open([{ assets: [image("a")], total: 1 }], vi.fn(async () => { throw new Error("This character changed."); }));
    view.button("Use image")!.click();
    await vi.waitFor(() => expect(view.library()?.textContent).toContain("This character changed."));
    expect(view.button("Use image")!.disabled).toBe(false);
  });

  it("saves edited details against the revision that was shown, and keeps the form when that fails", async () => {
    const listed = { assets: [image("a")], total: 1 };
    const view = await open([listed, new Response(JSON.stringify({ message: "This image changed." }), { status: 409 }), new Response("{}", { status: 200 }), listed]);
    view.button("Edit metadata")!.click();
    const form = view.document.querySelector(".image-metadata-form")!;
    expect(view.control("Tags", form).value).toBe("night");
    view.control("Title", form).value = "Harbor"; view.control("Tags", form).value = " night, rain ,"; view.control("Favorite", form).checked = true;
    view.send(form, "submit");
    await vi.waitFor(() => expect(form.textContent).toContain("This image changed."));
    const [path, request] = view.fetch.mock.lastCall!;
    expect([path, request?.method]).toEqual(["/api/v1/assets/a/library-metadata", "PATCH"]);
    expect(JSON.parse(String(request?.body))).toMatchObject({ expectedRevision: 3, title: "Harbor", tags: ["night", "rain"], favorite: true, reuseScope: "private" });
    view.send(form, "submit");
    await vi.waitFor(() => expect(view.document.querySelector(".image-metadata-form")).toBeNull());
    expect(view.library()).not.toBeNull();
  });

  it("opens an image at full size and can use it from there", async () => {
    const view = await open([{ assets: [image("a", { alt: "A lantern", caption: "By the pier" })], total: 1 }]);
    view.button("Open Image a")!.click();
    const viewer = view.document.querySelector(".image-library-viewer")!;
    expect([viewer.querySelector("img")?.getAttribute("src"), viewer.querySelector("img")?.getAttribute("alt")]).toEqual(["/images/a.png", "A lantern"]);
    expect(viewer.textContent).toContain("By the pier · Tags: night");
    view.button("Use this image", viewer)!.click();
    await vi.waitFor(() => expect(view.library()).toBeNull());
    expect(view.document.querySelector(".image-library-viewer")).toBeNull();
    expect(view.use).toHaveBeenCalledExactlyOnceWith("a");
  });
});
