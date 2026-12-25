import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { parseSuggestedCharacters } from "../../services/runtime/src/provider-world-generation-adapter.js";

const iris = { name: "Iris", role: "Scout", concept: "Knows the marsh." }, corin = { name: "Corin", role: "Ferry pilot", concept: "Talks to the river." };
const read = (answer: unknown) => parseSuggestedCharacters(typeof answer === "string" ? answer : JSON.stringify(answer)).seeds;

describe("reading suggested characters", () => {
  // A small model in the JSON mode of its server often ends a good list with one of the first three.
  it.each([
    ["an empty object", {}],
    ["an entry without a concept", { name: "Oren", role: "A silent watcher" }],
    ["a line of text", "exactly_3_as_requested"],
    ["nothing", null],
    ["blank fields", { name: "", role: " ", concept: null }],
    ["a blank name", { ...corin, name: " " }],
    ["a list", []],
    ["a name that is too long", { ...corin, name: "x".repeat(201) }]
  ])("leaves out only the entry with %s", (_name, unusable) => {
    expect(read({ seeds: [iris, corin, unusable] })).toEqual([iris, corin]);
    expect(read({ seeds: [unusable, iris, unusable, corin] })).toEqual([iris, corin]);
  });

  it("leaves out a character whose role is written twice in the place of the concept", () => {
    expect(read(`{"seeds":[${JSON.stringify(iris)},{"name":"Oren","role":"A silent watcher","role":"A hooded figure."}]}`)).toEqual([iris]);
  });

  it("ignores fields that nobody asked for", () => {
    expect(read({ seeds: [iris, { ...corin, age: 40, notes: { mood: "calm" } }], count: 2 })).toEqual([iris, corin]);
  });

  it("reads a list that is longer than asked for, and a fenced answer", () => {
    expect(read({ seeds: Array.from({ length: 12 }, () => iris) })).toHaveLength(12);
    expect(read("```json\n" + JSON.stringify({ seeds: [iris, {}] }) + "\n```")).toEqual([iris]);
  });

  it("accepts a list without suggestions", () => {
    expect(read({ seeds: [] })).toEqual([]);
  });

  it.each([
    ["a list without one usable character", { seeds: [{}, null, { name: "Corin", role: "Ferry pilot" }] }],
    ["an answer without a list", { count: 3 }],
    ["an object in the place of the list", { seeds: {} }]
  ])("refuses %s", (_name, answer) => {
    expect(() => read(answer)).toThrow(ZodError);
  });

  it("refuses an answer that was cut off", () => {
    expect(() => read(JSON.stringify({ seeds: [iris, corin] }).slice(0, -12))).toThrow(SyntaxError);
  });
});
