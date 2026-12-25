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

/** A shell whose profile is loaded, with the reading settings that it sends. `hold` keeps back the answers to a method until its result is called. */
async function openWithProfile() {
  const { document, window } = parseHTML("<body><div id=app></div></body>");
  let user = { id: "123e4567-e89b-42d3-a456-426614174000", systemKey: "initial-owner", displayName: "Owner", settings: {} };
  const sent: unknown[] = [];
  const held = new Map<string, Promise<void>>();
  vi.stubGlobal("fetch", vi.fn(async (_path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "PATCH") {
      const { settings } = JSON.parse(String(init!.body));
      sent.push({ settings });
      user = { ...user, settings: { ...user.settings, ...settings } };
    }
    const answer = new Response(JSON.stringify({ user }));
    await held.get(method);
    return answer;
  }));
  const root = document.querySelector<HTMLElement>("#app")!;
  const shell = mountAppShell(root, "<main>Page body</main>", "settings", { displayPreferences: createDisplayPreferences(null) });
  await vi.waitFor(() => expect(shell.reading.known()).toBe(true));
  return {
    shell, window, root, sent,
    hold(method: string): () => void {
      let release!: () => void;
      held.set(method, new Promise<void>((resolve) => { release = resolve; }));
      return () => { held.delete(method); release(); };
    }
  };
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

it("keeps a saved reading setting when an older answer with the profile arrives after it", async () => {
  const { shell, window, root, sent, hold } = await openWithProfile();
  const answer = hold("GET");
  // Opening the User Profile reads the profile again.
  const prototype = Object.getPrototypeOf(root.ownerDocument.createElement("dialog")) as { showModal?: () => void; close?: () => void };
  prototype.showModal ??= function showModal(this: HTMLElement): void { this.setAttribute("open", ""); };
  prototype.close ??= function close(this: HTMLElement): void { this.removeAttribute("open"); };
  const choice = new window.Event("wa-select", { bubbles: true });
  Object.defineProperty(choice, "detail", { value: { item: { value: "preferences" } } });
  root.querySelector("[data-shell-profile-menu] wa-dropdown")!.dispatchEvent(choice);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  shell.reading.change({ fontSizePx: 24 });
  shell.reading.flush();
  await vi.waitFor(() => expect(shell.reading.status()).toBe("saved"));
  const profile = vi.fn();
  shell.onProfile(profile);
  profile.mockClear();
  answer();
  await vi.waitFor(() => expect(profile).toHaveBeenCalled());
  expect(shell.reading.get().fontSizePx).toBe(24);

  shell.reading.change({ lineHeight: 1.9 });
  shell.reading.flush();
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toMatchObject({ settings: { readerPreferences: { fontSizePx: 24, lineHeight: 1.9 } } });
  shell.dispose();
});

it("tells the page nothing about its other settings when a reading setting is saved, because they can be older", async () => {
  const { shell } = await openWithProfile();
  const profile = vi.fn();
  shell.onProfile(profile);
  profile.mockClear();
  shell.reading.change({ fontSizePx: 24 });
  shell.reading.flush();
  await vi.waitFor(() => expect(shell.reading.status()).toBe("saved"));
  expect(profile).not.toHaveBeenCalled();
  shell.dispose();
});
