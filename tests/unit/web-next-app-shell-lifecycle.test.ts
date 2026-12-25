import { parseHTML } from "linkedom";
import { afterEach, expect, it, vi } from "vitest";
import { mountAppShell } from "../../apps/web-next/src/app-shell-lifecycle.js";
import { createDisplayPreferences } from "../../apps/web-next/src/preferences/display-preferences.js";

it("does not dispose borrowed preferences on shell remount", () => {
  const { document } = parseHTML("<body><div id=app></div></body>");
  const display = createDisplayPreferences(null);
  const dispose = vi.spyOn(display, "dispose");
  const root = document.querySelector<HTMLElement>("#app")!;

  const shell = mountAppShell(root, "<main>Page body</main>", "world-library", {
    displayPreferences: display
  });

  shell.dispose();
  shell.dispose();

  expect(dispose).not.toHaveBeenCalled();
  expect(root.querySelector("main")?.textContent).toBe("Page body");
});

it.each([
  ["home", "Home"], ["world-library", "World Library"], ["world-editor", "World Editor"], ["campaigns", "Campaigns"], ["story", "Story"],
  ["data-transfer", "Import and export"], ["setup", "Setup"], ["settings", "Settings"]
] as const)("names the browser tab after the %s section", (navigation, title) => {
  const { document } = parseHTML("<html><head><title>World Library · Infinite Quest Nexus</title></head><body><div id=app></div></body></html>");
  const root = document.querySelector<HTMLElement>("#app")!;
  const shell = mountAppShell(root, "<main>Page body</main>", navigation, { displayPreferences: createDisplayPreferences(null) });
  expect(document.title).toBe(`${title} · Infinite Quest Nexus`);
  shell.dispose();
});

afterEach(() => { vi.unstubAllGlobals(); });

/** A shell whose profile is loaded, with the reading settings that it sends. */
async function openWithProfile() {
  const { document, window } = parseHTML("<body><div id=app></div></body>");
  const user = { id: "123e4567-e89b-42d3-a456-426614174000", systemKey: "initial-owner", displayName: "Owner", settings: {} };
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === "PATCH") sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ user }));
  }));
  const shell = mountAppShell(document.querySelector<HTMLElement>("#app")!, "<main>Page body</main>", "settings", { displayPreferences: createDisplayPreferences(null) });
  await vi.waitFor(() => expect(shell.reading.known()).toBe(true));
  return { shell, window, sent };
}

it("still sends the last reading setting when the page is left", async () => {
  const { shell, sent } = await openWithProfile();
  shell.reading.change({ fontSizePx: 24 });
  shell.dispose();
  expect(sent).toEqual([{ settings: { readerPreferences: expect.objectContaining({ fontSizePx: 24 }) } }]);
});

it("does not save a waiting reading setting in the profile of the next user", async () => {
  const { shell, window, sent } = await openWithProfile();
  shell.reading.change({ fontSizePx: 24 });
  window.dispatchEvent(new window.Event("app-identity-changed"));
  shell.reading.flush();
  await vi.waitFor(() => expect(shell.reading.status()).toBe("failed"));
  expect(sent).toEqual([]);
  shell.dispose();
});
