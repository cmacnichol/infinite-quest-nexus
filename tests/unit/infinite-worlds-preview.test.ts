import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { charactersToExpand, renderInfiniteWorldsPreview, type InfiniteWorldsPreview } from "../../apps/web/src/infinite-worlds-preview.js";
import { characterCompleteness } from "../../packages/contracts/src/character-completeness.js";
import { importInfiniteWorldsWorld } from "../../packages/domain/src/infinite-worlds.js";

const fixture = () => JSON.parse(readFileSync("tests/fixtures/infinite-worlds-export.json", "utf8")) as Record<string, unknown>;
function preview(source: Record<string, unknown>): InfiniteWorldsPreview {
  const { world, report: { warnings, ...report } } = importInfiniteWorldsWorld(source);
  return {
    duplicate: false, warnings, source: report, counts: { entities: 0, triggers: world.content.eventTriggers.length },
    characters: world.content.playableCharacters.map((character) => ({ name: character.name, completeness: characterCompleteness(character) }))
  };
}
function render(value: InfiniteWorldsPreview) {
  const { document } = parseHTML("<div id=host></div>");
  const host = document.getElementById("host") as unknown as HTMLElement;
  renderInfiniteWorldsPreview(host, value);
  return { host, lines: [...host.querySelectorAll("p, li")].map((node) => node.textContent) };
}

describe("the Infinite Worlds import preview", () => {
  it("rates each character and names what stories will not use", () => {
    const { lines } = render(preview(fixture()));
    expect(lines[0]).toContain("all 3 playable characters retained");
    expect(lines).toContain("Tobin Reed (Ferryman): needs expansion (personality, motivation)");
    expect(lines).toContain("Ansel: only a name");
    expect(lines.find((line) => line?.startsWith("Kept with the world, not used by stories: design notes"))).toBeTruthy();
    expect(lines).toContain("Not recognised, kept with the world: harbourBells");
    expect(lines.at(-1)).toMatch(/^The rules ask for first-person or third-person narration/u);
  });

  it("shows counts first when there are many characters", () => {
    const possibleCharacters = Array.from({ length: 11 }, (_, index) => ({ name: `Keeper ${index + 1}` }));
    const { host, lines } = render(preview({ title: "Many", background: "A town.", possibleCharacters }));
    expect(lines).toContain("Characters: 0 complete · 0 need expansion · 11 only a name");
    expect(host.querySelector("details")!.hasAttribute("open")).toBe(false);
    expect(host.querySelectorAll("details li")).toHaveLength(11);
  });

  it("shows markup in a name as text", () => {
    const { host, lines } = render(preview({ title: "Markup", background: "A town.", possibleCharacters: [{ name: "<img src=x onerror=alert(1)>" }] }));
    expect(host.querySelector("img")).toBeNull();
    expect(lines).toContain("<img src=x onerror=alert(1)>: only a name");
  });

  it("does not say that lost parts were kept", () => {
    const { lines } = render({ duplicate: false, counts: { entities: 0, triggers: 0 }, source: { original: "none", kept: ["design notes"], unknown: ["harbourBells"] } });
    expect(lines).toContain("Not kept: design notes");
    expect(lines).toContain("Not recognised and not kept: harbourBells");
  });

  it("still shows a preview that an older server made", () => {
    const old = { duplicate: true, characters: [{ name: "Ash" }], counts: { entities: 1, triggers: 0 }, warnings: [] };
    expect(render(old).lines).toEqual([expect.stringMatching(/^Duplicate .* all 1 playable character retained/u)]);
    expect(charactersToExpand(old)).toBe("");
  });

  it("says after the import how many characters are left to expand", () => {
    expect(charactersToExpand(preview(fixture()))).toBe(" 3 characters need expansion. Each one is marked under Characters in the world editor.");
  });
});
