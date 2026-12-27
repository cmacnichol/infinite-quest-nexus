import { parseHTML } from "linkedom";
import { afterEach, expect, it, vi } from "vitest";
import { keepLinksInOldInterface, oldAddress } from "../../apps/web/src/old-address.js";

afterEach(() => vi.unstubAllGlobals());

it("keeps the links of the old interface under /old/", () => {
  vi.stubGlobal("location", { pathname: "/old/story/one" });
  expect(["/nexus/", "/nexus/#campaigns", "/story", "/story/one?turn=2", "/app/settings", "/story-notes"].map(oldAddress))
    .toEqual(["/old/", "/old/#campaigns", "/old/story", "/old/story/one?turn=2", "/app/settings", "/story-notes"]);

  const { document } = parseHTML('<a href="/nexus/#imports"></a><a href="#dashboard"></a><a href="/app/settings"></a><a></a>');
  keepLinksInOldInterface(document);
  expect([...document.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["/old/#imports", "#dashboard", "/app/settings", null]);
});

it("leaves the former addresses alone on a development server", () => {
  vi.stubGlobal("location", { pathname: "/nexus/index.html" });
  expect(oldAddress("/story/one")).toBe("/story/one");
});
