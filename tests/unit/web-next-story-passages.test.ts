import { describe, expect, it } from "vitest";
import { placePassages } from "../../apps/web-next/src/story/passages.js";

const passages = ["Rain crossed the roof.", "The lamp went out."].map((text) => ({ text }));

describe("finding the passages of a narration", () => {
  it.each([
    ["Rain crossed the roof.\n\nThe lamp went out.", 2, ""],
    ["Rain crossed  the roof. The lamp\nwent out.\n\nNobody spoke.", 2, "Nobody spoke."],
    ["Rain crossed the roof.\n\nThe la", 1, "The la"],
    ["Rain crossed the roof.", 1, ""],
    ["Rain cro", 0, "Rain cro"],
    ["", 0, ""]
  ])("in %j", (narration, count, rest) => {
    expect(placePassages(passages, narration)).toEqual({ count, rest });
  });

  it.each(["Snow crossed the roof. The lamp went out.", "Rain crossed the roof. The lamp was lit again.", "Rain crossed the roof. The lamb"])("finds none in %j", (narration) => {
    expect(placePassages(passages, narration)).toBeNull();
  });
});
