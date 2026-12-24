import { expect, it, vi } from "vitest";
import { leaveFor } from "../../apps/web-next/src/navigation/leave.js";
import { provideRandomIds } from "../../apps/web-next/src/random-ids.js";

it("loads a page again when the browser kept it and the Back button shows it", () => {
  const view = Object.assign(new EventTarget(), { location: { href: "/app/campaigns", reload: vi.fn() } });
  leaveFor({ defaultView: view } as unknown as Document, "/app/story/one");
  expect(view.location.href).toBe("/app/story/one");
  view.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
  expect(view.location.reload).not.toHaveBeenCalled();
  view.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  expect(view.location.reload).toHaveBeenCalledOnce();
});

it("makes ids where the browser has no randomUUID, and leaves the browser's own one alone", () => {
  const plain = { getRandomValues: (bytes: Uint8Array) => bytes.fill(7) } as unknown as Crypto;
  provideRandomIds(plain);
  expect(plain.randomUUID()).toBe("07070707-0707-4707-8707-070707070707");
  const randomUUID = vi.fn(), secure = { randomUUID } as unknown as Crypto;
  provideRandomIds(secure);
  expect(secure.randomUUID).toBe(randomUUID);
});
