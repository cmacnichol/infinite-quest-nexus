import { parseHTML } from "linkedom";
import { expect, it, vi } from "vitest";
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
