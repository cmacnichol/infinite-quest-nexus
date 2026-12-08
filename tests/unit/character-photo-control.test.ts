import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { createPhotoControl, type CharacterPhotoControlOptions } from "../../apps/web/src/character-editor/photo-control.js";
import type { CharacterPhotoPort } from "../../packages/client-web/src/index.js";
import { CAST_PHOTO_MAXIMUM_BYTES, castPhotoErrorMessages, type CastPhotoHistory } from "../../packages/contracts/src/index.js";

const A = "aaaaaaaa-1111-4111-8111-111111111111", B = "bbbbbbbb-2222-4222-8222-222222222222";
type Job = CastPhotoHistory["generation"]["job"];
const at = "2026-12-01T10:00:00.000000Z";

function harness(initial: { photos?: string[]; current?: string | null; available?: boolean; hasAppearance?: boolean; linksFinished?: boolean; job?: Job } = {}, extra: Partial<CharacterPhotoControlOptions> = {}) {
  const { document, Event } = parseHTML("<html><body><form></form></body></html>");
  const server = { photos: initial.photos ?? [], current: initial.current ?? null, available: initial.available ?? true, hasAppearance: initial.hasAppearance ?? true, job: initial.job ?? null as Job, editable: true };
  const put = (assetId: string | null) => { if (assetId && !server.photos.includes(assetId)) server.photos.unshift(assetId); server.current = assetId; return assetId; };
  const port = {
    linksFinished: initial.linksFinished ?? true,
    read: vi.fn(async (): Promise<CastPhotoHistory> => ({ photos: server.photos.map((assetId) => ({ assetId, source: "uploaded" as const, setAt: at, current: assetId === server.current })), generation: { available: server.available, hasAppearance: server.hasAppearance, job: server.job } })),
    upload: vi.fn(async (_file: Blob, _shown: string | null) => put(B)), choose: vi.fn(async (assetId: string, _shown: string | null) => put(assetId)), remove: vi.fn(async (_shown: string | null) => put(null)),
    generate: vi.fn(async (_shown: string | null, _key: string) => { server.job = { id: "cccccccc-3333-4333-8333-333333333333", status: "running", assetId: null }; return server.job; })
  } satisfies CharacterPhotoPort;
  const changed = vi.fn();
  const control = createPhotoControl(document as unknown as Document, { port, name: () => "Mara Venn", editable: () => server.editable, changed, pollMs: 1, ...extra });
  document.querySelector("form")!.append(control.element as never);
  const named = (text: string) => [...control.element.querySelectorAll<HTMLElement>("button, label")].find((node) => node.textContent === text || node.getAttribute("aria-label")?.startsWith(text))!;
  return { document, Event, server, port, changed, control, named,
    click: (text: string) => named(text).dispatchEvent(new Event("click", { bubbles: true }) as never),
    status: () => control.element.querySelector(".character-photo-status")!.textContent,
    picture: () => control.element.querySelector(".character-photo-frame img")?.getAttribute("src") ?? null };
}
const settle = async (h: { control: { settled(): Promise<void> } }) => { await new Promise((resolve) => setTimeout(resolve, 0)); await h.control.settled(); await new Promise((resolve) => setTimeout(resolve, 0)); };
const pick = (h: ReturnType<typeof harness>, size: number) => {
  const input = h.control.element.querySelector("input")!;
  Object.defineProperty(input, "files", { configurable: true, value: [{ size, name: "x.png", type: "image/png" }] });
  input.dispatchEvent(new h.Event("change", { bubbles: true }) as never);
};

describe("character photo control", () => {
  it("shows initials without a photo, and the photo with a name for screen readers", async () => {
    const h = harness(); await settle(h);
    expect(h.picture()).toBeNull(); expect(h.control.element.querySelector(".character-photo-initials")!.textContent).toBe("MV");
    expect(h.named("Upload photo")).toBeTruthy(); expect(h.named("Remove photo").hidden).toBe(true);
    const shown = harness({ photos: [A], current: A }); await settle(shown);
    expect(shown.picture()).toBe(`/api/v1/assets/${A}`); expect(shown.control.element.querySelector(".character-photo-frame img")!.getAttribute("alt")).toBe("Reference photo of Mara Venn");
  });

  it("uploads, and brings an earlier photo back", async () => {
    const h = harness({ photos: [A], current: A }); await settle(h);
    pick(h, 10); await settle(h);
    expect(h.port.upload).toHaveBeenCalledWith(expect.objectContaining({ name: "x.png" }), A);
    expect(h.picture()).toBe(`/api/v1/assets/${B}`); expect(h.status()).toBe("Photo saved."); expect(h.changed).toHaveBeenLastCalledWith(B);
    h.click("Use the photo from"); await settle(h);
    expect(h.port.choose).toHaveBeenCalledWith(A, B); expect(h.picture()).toBe(`/api/v1/assets/${A}`);
    h.click("Remove photo"); await settle(h);
    expect(h.port.remove).toHaveBeenCalledWith(A); expect(h.picture()).toBeNull(); expect(h.control.element.querySelector("summary")!.textContent).toBe("Earlier photos (2)");
  });

  it("refuses a file that is too large before it sends it", async () => {
    const h = harness(); await settle(h); pick(h, CAST_PHOTO_MAXIMUM_BYTES + 1); await settle(h);
    expect(h.port.upload).not.toHaveBeenCalled(); expect(h.status()).toBe(castPhotoErrorMessages.cast_photo_too_large);
  });

  it("keeps the photo and says why when a change fails", async () => {
    const h = harness({ photos: [A], current: A }); await settle(h);
    h.port.upload.mockRejectedValueOnce(new Error("The picture cannot be read.")); pick(h, 10); await settle(h);
    expect(h.picture()).toBe(`/api/v1/assets/${A}`); expect(h.status()).toBe("The picture cannot be read."); expect(h.changed).not.toHaveBeenCalled();
  });

  it("does not pass its own events to the form around it", async () => {
    const h = harness(), seen = vi.fn(); h.document.querySelector("form")!.addEventListener("change", seen); await settle(h);
    pick(h, 10); await settle(h); expect(seen).not.toHaveBeenCalled();
  });

  it("explains why Generate is off without an image provider", async () => {
    const h = harness({ available: false }); await settle(h);
    expect((h.named("Generate") as HTMLButtonElement).disabled).toBe(true);
    expect(h.document.getElementById(h.named("Generate").getAttribute("aria-describedby")!)!.textContent).toBe(castPhotoErrorMessages.cast_photo_provider_missing);
  });

  it("asks before it generates from no appearance, and sends nothing on Cancel", async () => {
    const h = harness({ hasAppearance: false }); await settle(h);
    h.click("Generate"); expect(h.control.element.textContent).toContain("The picture will be a guess."); h.click("Cancel"); await settle(h);
    expect(h.port.generate).not.toHaveBeenCalled();
    h.click("Generate"); h.click("Generate anyway"); await settle(h); expect(h.port.generate).toHaveBeenCalledTimes(1); h.control.dispose();
  });

  it("follows a campaign portrait until the server has set it", async () => {
    const h = harness({ photos: [A], current: A }); await settle(h); h.click("Generate"); await settle(h);
    expect(h.named("Generating…")).toBeTruthy();
    h.server.photos.unshift(B); h.server.current = B; h.server.job = { ...h.server.job!, status: "completed", assetId: B };
    await vi.waitFor(() => expect(h.status()).toBe("The picture is ready.")); expect(h.port.choose).not.toHaveBeenCalled(); expect(h.changed).toHaveBeenLastCalledWith(B); h.control.dispose();
  });

  it("chooses a finished world portrait itself, but not over a photo chosen meanwhile", async () => {
    const h = harness({ linksFinished: false }); await settle(h); h.click("Generate"); await settle(h);
    h.server.photos = [B]; h.server.job = { ...h.server.job!, status: "completed", assetId: B };
    await vi.waitFor(() => expect(h.port.choose).toHaveBeenCalledWith(B, null)); await vi.waitFor(() => expect(h.picture()).toBe(`/api/v1/assets/${B}`)); h.control.dispose();
    const other = harness({ linksFinished: false }); await settle(other); other.click("Generate"); await settle(other);
    other.server.photos = [B, A]; other.server.current = A; other.server.job = { ...other.server.job!, status: "completed", assetId: B };
    await vi.waitFor(() => expect(other.status()).toBe("The picture is ready under Earlier photos.")); expect(other.port.choose).not.toHaveBeenCalled(); other.control.dispose();
  });

  it("reports a failed portrait", async () => {
    const h = harness(); await settle(h); h.click("Generate"); await settle(h); h.server.job = { ...h.server.job!, status: "failed" };
    await vi.waitFor(() => expect(h.status()).toBe("The picture could not be generated. You can try again.")); expect((h.named("Generate") as HTMLButtonElement).disabled).toBe(false); h.control.dispose();
  });

  it("gives the library a choice that throws what went wrong", async () => {
    let use!: (assetId: string) => Promise<void>;
    const h = harness({}, { chooseFromLibrary: async (given) => { use = given; } }); await settle(h); h.click("Choose from library"); await settle(h);
    h.port.choose.mockRejectedValueOnce(new Error("Not available.")); await expect(use(B)).rejects.toThrow("Not available."); await use(B); expect(h.picture()).toBe(`/api/v1/assets/${B}`);
  });

  it("shows only the photo when editing is off", async () => {
    const h = harness({ photos: [A, B], current: A }); await settle(h); h.server.editable = false; h.control.update();
    expect(h.control.element.querySelector<HTMLElement>(".character-photo-actions")!.hidden).toBe(true); expect(h.control.element.querySelector("details")!.hidden).toBe(true); expect(h.picture()).toBeTruthy();
  });
});
