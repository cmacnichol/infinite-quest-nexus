import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { readInfiniteWorldsOriginal, renderInfiniteWorldsOriginal } from "../../apps/shared-ui/world/infinite-worlds-original.js";
import { convertInfiniteWorldsWorld } from "../../packages/domain/src/infinite-worlds.js";

const fixture = () => JSON.parse(readFileSync("tests/fixtures/infinite-worlds-export.json", "utf8")) as Record<string, unknown>;
const content = (changes: Record<string, unknown> = {}) => convertInfiniteWorldsWorld({ ...fixture(), ...changes }).content;

describe("the original Infinite Worlds file in a world editor", () => {
  it("lists what stories do not use, design notes first", () => {
    const parts = readInfiniteWorldsOriginal(content())!;
    expect(parts[0]).toMatchObject({ label: "Design notes", text: expect.stringContaining("DESIGN-NOTE-MARKER") });
    expect(parts.at(-1)).toEqual({ label: "harbourBells", text: "Three bells mean fog." });
    expect(parts.find(({ label }) => label === "Portraits")!.text).toContain("Mira Vale · portrait: https://images.example.test/mira-small.webp");
    // The world already shows these.
    expect(parts.map(({ label }) => label)).not.toContain("background");
  });

  it("ignores a world without this file, and text that is not an export", () => {
    const { sourceMaterial, ...rest } = content();
    const document = sourceMaterial!.documents[0]!;
    for (const other of [
      null, {}, rest,
      { sourceMaterial: { documents: [{ ...document, id: "a-story" }] } },
      { sourceMaterial: { documents: [{ ...document, text: "{ not json" }] } },
      { sourceMaterial: { documents: [{ ...document, text: "[]" }] } },
      { sourceMaterial: { documents: [{ ...document, text: "{\"title\":\"Only used parts\"}" }] } }
    ]) expect(readInfiniteWorldsOriginal(other)).toBeNull();
  });

  it("shows the file as text in a closed section, and clears it for the next world", () => {
    const { document } = parseHTML("<details id=host hidden></details>");
    const host = document.getElementById("host") as unknown as HTMLElement;
    renderInfiniteWorldsOriginal(host, content({ designNotes: "<img src=x onerror=alert(1)>" }));
    expect(host.hidden).toBe(false);
    expect(host.hasAttribute("open")).toBe(false);
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector(".original-file-body p")!.textContent).toBe("<img src=x onerror=alert(1)>");
    renderInfiniteWorldsOriginal(host, {});
    expect(host.hidden).toBe(true);
    expect(host.childNodes).toHaveLength(0);
  });
});
