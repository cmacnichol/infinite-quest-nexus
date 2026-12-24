/** Stories of the first version of this application: a file with a world and its turns, or the same text in the browser. */
export const LEGACY_STORY_IMPORTS = "/api/v1/imports/legacy-story";

const LEGACY_STORY_KEY = "infiniteQuestNexusClientState.v1";

/** The story that the first version kept in this browser. */
export function readBrowserStory(document: Document): string | null {
  try { return document.defaultView!.localStorage.getItem(LEGACY_STORY_KEY); } catch { return null; }
}

/** Its title and size, or null when there is nothing in it to import. */
export function describeBrowserStory(text: string | null): string | null {
  try {
    const { world, turns } = JSON.parse(text ?? "null") as { world?: { title?: unknown }; turns?: unknown };
    return world && Array.isArray(turns) ? `“${typeof world.title === "string" && world.title ? world.title : "Untitled"}”, ${turns.length} ${turns.length === 1 ? "turn" : "turns"}` : null;
  } catch { return null; }
}
