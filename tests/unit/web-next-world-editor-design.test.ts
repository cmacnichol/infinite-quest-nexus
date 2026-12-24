import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const source = path.resolve(import.meta.dirname, "../../apps/web-next/src");
const worldStyles = fs.readdirSync(path.join(source, "worlds")).filter((name) => name.endsWith(".css")).map((name) => `worlds/${name}`);
const sheets = [...worldStyles, "characters/character-workspace.css", "ui/file-field.css"];
const read = (sheet: string) => fs.readFileSync(path.join(source, sheet), "utf8");

describe("World and character editor design contract", () => {
  it.each(sheets)("takes every color in %s from the theme", (sheet) => {
    expect(read(sheet).match(/#[\da-f]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(|\bcolor-mix\s*\(/gi) ?? []).toEqual([]);
  });

  it("shades a cover the same way in every theme", () => {
    expect(worldStyles).toContain("worlds/world-editor.css");
    expect(/\.cover-artwork::after \{([^}]*)\}/.exec(read("worlds/world-editor.css"))?.[1]).toMatch(/var\(--artwork-overlay\)/);
  });
});
