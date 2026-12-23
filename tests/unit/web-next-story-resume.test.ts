import { describe, expect, it } from "vitest";
import { createStoryResumeStore, isAppEntryPath, nextStory } from "../../apps/web-next/src/navigation/story-resume.js";

const STORAGE_KEY = "infinite-quest.story-resume.v1";

class MemoryStorage {
  readonly values = new Map<string, string>();
  failReads = false;
  failWrites = false;
  failRemovals = false;

  getItem(key: string): string | null {
    if (this.failReads) throw new Error("storage denied");
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failWrites) throw new Error("storage denied");
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    if (this.failRemovals) throw new Error("storage denied");
    this.values.delete(key);
  }
}

describe("Story resume navigation", () => {
  it("goes on with the story that was read last while it is active, and else with the first active one", () => {
    const active = { id: "a", status: "active" }, other = { id: "b", status: "active" }, archived = { id: "c", status: "archived" };
    expect(nextStory("b", [active, other])).toBe(other);
    expect(nextStory("c", [archived, active, other])).toBe(active);
    expect(nextStory("foreign", [active])).toBe(active);
    expect(nextStory(null, [archived, other])).toBe(other);
    expect(nextStory("c", [archived])).toBeNull();
    expect(nextStory(null, [])).toBeNull();
  });

  it("opens Home only at the bare address of the application", () => {
    expect(isAppEntryPath("/app")).toBe(true);
    expect(isAppEntryPath("/app/")).toBe(true);
    expect(isAppEntryPath("/app/worlds")).toBe(false);
    expect(isAppEntryPath("/app/worlds/world-a")).toBe(false);
    expect(isAppEntryPath("/app/story/campaign-a")).toBe(false);
  });

  it("uses a versioned campaign-id marker rather than a stored route", () => {
    const storage = new MemoryStorage();
    const store = createStoryResumeStore(storage);

    store.remember("campaign 1");

    expect(storage.values.get(STORAGE_KEY)).toBe(JSON.stringify({ version: 1, campaignId: "campaign 1" }));
    expect(store.read()).toBe("campaign 1");
  });

  it.each([
    ["malformed JSON", "{"],
    ["a wrong version", JSON.stringify({ version: 2, campaignId: "campaign-a" })],
    ["a stored URL", JSON.stringify({ version: 1, campaignId: "/app/story/campaign-a" })],
    ["an empty campaign id", JSON.stringify({ version: 1, campaignId: "" })],
    ["an oversized campaign id", JSON.stringify({ version: 1, campaignId: "a".repeat(513) })]
  ])("rejects %s", (_label, marker) => {
    const storage = new MemoryStorage();
    storage.values.set(STORAGE_KEY, marker);

    expect(createStoryResumeStore(storage).read()).toBeNull();
  });

  it("does not leak storage errors into navigation", () => {
    const storage = new MemoryStorage();
    storage.failReads = true;
    storage.failWrites = true;
    storage.failRemovals = true;
    const store = createStoryResumeStore(storage);

    expect(store.read()).toBeNull();
    expect(() => store.remember("campaign-a")).not.toThrow();
    expect(() => store.forget()).not.toThrow();
  });
});
