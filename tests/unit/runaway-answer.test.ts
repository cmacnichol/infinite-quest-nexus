import { describe, expect, it } from "vitest";
import { runawayAnswer } from "../../packages/story-engine/src/index.js";

const cut = (content: string, outputTokens?: number) => runawayAnswer({ content, outputLimited: true, ...(outputTokens === undefined ? {} : { usage: { outputTokens } }) });
const person = (name: string, count: number) => JSON.stringify({ localKey: `p${count}`, name, aliases: [], existingCharacterId: null,
  identityEvidence: [{ paragraphId: `p${count}`, quote: `${name} waits at the gate of house ${count}.` }], observations: [] });
const NAMES = ["Mara", "Tomas", "Vera", "Elena", "Jonas", "Ida", "Ruben", "Sofia", "Karl", "Nadia", "Oskar", "Lena", "Pavel", "Greta", "Emil", "Clara", "Anton", "Marta", "Felix", "Rosa"];

describe("an answer that its output limit cut off", () => {
  it("is silent when most of the tokens gave no text", () => {
    // The model broke its own JSON after 150 tokens and then wrote tokens that show nothing.
    const broken = `{"version":3,"characters":[${person("Mara", 1)}],"},"`;
    expect(cut(broken, 4096)).toBe("silent");
    expect(cut(broken, 25_000)).toBe("silent");
    expect(cut("", 4096)).toBe("silent");
    expect(cut(`{"characters":[]${"\n".repeat(3000)}`, 3010)).toBe("silent");
  });
  it("is repeating when it ends in the same passage again and again", () => {
    const list = NAMES.map((name, index) => person(name, index + 1)).join(",");
    const endless = list + `,${person("Mara", 1)},${person("Vera", 2)}`.repeat(6);
    expect(cut(endless, Math.round(endless.length / 3))).toBe("repeating");
    // Numbers that count up do not make an entry new.
    expect(cut(Array.from({ length: 30 }, (_, index) => person("Mara", index + 1)).join(","))).toBe("repeating");
    expect(cut(`{"characters":[]${"\n".repeat(3000)}`)).toBe("repeating");
    // The cut falls anywhere, also inside the passage.
    for (const missing of [1, 40, 111]) expect(cut(`A list. ${"She lifts the lantern and looks at the river. ".repeat(20)}`.slice(0, -missing))).toBe("repeating");
  });
  it("is neither when it was only too long", () => {
    const list = `{"version":3,"characters":[${NAMES.map((name, index) => person(name, index + 1)).join(",")}`;
    expect(cut(list, Math.round(list.length / 3))).toBeNull();
    // Text of any language counts: such a letter can take more than one token.
    expect(cut("雨が降り始め、彼女は古い橋のそばで静かに川を見つめていた。町の灯りが一つずつ消えていく。", 90)).toBeNull();
    // A refrain and closing brackets are short.
    expect(cut(`${list}${"}]".repeat(8)}`, 1800)).toBeNull();
    // A server that reports no tokens leaves only the text to judge.
    expect(cut("{}")).toBeNull(); expect(cut("{}", 0)).toBeNull();
  });
  it("says nothing about a finished answer", () => {
    expect(runawayAnswer({ content: "", outputLimited: false, usage: { outputTokens: 4096 } })).toBeNull();
    expect(runawayAnswer({ content: "Again. ".repeat(500), outputLimited: false })).toBeNull();
  });
});
