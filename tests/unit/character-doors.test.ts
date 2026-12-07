import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { renderCharacterEditor } from "../../apps/web/src/character-editor/renderer.js";

const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/gu, "\n");
const storyHtml = read("apps/web/public/story.html");
const nexusHtml = read("apps/web/public/index.html");
const nexusScript = read("apps/web/src/nexus.js");

/** The top-level statement that starts with `start` and ends at the next line that is exactly `});`. */
function statement(source: string, start: string): string {
  const from = source.indexOf(start);
  if (from < 0) throw new Error(`Missing ${start}`);
  const to = source.indexOf("\n});", from);
  return source.slice(from, to + 4);
}

describe("one Characters workspace: the other doors are closed", () => {
  it("story.html has a visible Characters button outside the Setup menu, and no Edit Character Profile dialog", () => {
    const { document } = parseHTML(storyHtml);
    const button = document.getElementById("btnOpenCast")!;
    expect(button).toBeTruthy();
    expect(button.textContent!.trim()).toBe("Characters");
    expect(button.hasAttribute("hidden")).toBe(false);
    expect(button.closest("#storySetupMenu")).toBeNull();
    expect(button.closest(".nav-menu")).toBeNull();
    expect(button.closest("#storyContainer")).not.toBeNull();
    expect(document.getElementById("btnOpenEditCharacterProfile")).toBeNull();
    expect(document.getElementById("editCharacterProfileDialog")).toBeNull();
  });

  it("the shared character form has no campaign-only controls", () => {
    const { document } = parseHTML(nexusHtml);
    renderCharacterEditor(document.getElementById("characterDialog") as unknown as HTMLElement, null, {});
    expect(document.getElementById("recheckCampaignCharacterGeneration")).toBeNull();
    expect(document.getElementById("recheckCampaignReviewGeneration")).toBeNull();
    expect(document.getElementById("campaignCharacterFeedback")).toBeNull();
  });

  it("the Nexus Overview Characters button opens the workspace with cast editing on and off", () => {
    const { document } = parseHTML(nexusHtml);
    const button = document.getElementById("editCampaignCharacter")!;
    expect(button.textContent!.trim()).toBe("Characters");
    const handler = statement(nexusScript, "elements.editCampaignCharacter.addEventListener(\"click\"");
    for (const [castRosterAvailable, castEditingEnabled] of [[true, true], [true, false], [false, false]] as const) {
      const listeners: Array<() => void> = [];
      const opener = { addEventListener: (_type: string, listener: () => void) => listeners.push(listener) };
      const open = vi.fn(async () => {});
      const openCampaignCharacterDialog = vi.fn();
      Function("elements", "campaignCastPanel", "castRosterAvailable", "castEditingEnabled", "openCampaignCharacterDialog", handler)(
        { editCampaignCharacter: opener }, { open }, castRosterAvailable, castEditingEnabled, openCampaignCharacterDialog);
      listeners[0]!();
      expect(open).toHaveBeenCalledWith(opener);
      expect(openCampaignCharacterDialog).not.toHaveBeenCalled();
    }
  });

  it("Nexus leaves Cast editing to the cast list until /meta turns it off, as the Story page does", () => {
    const option = nexusScript.match(/^ {2}castEditing: (\(\) => [^\n]+),$/mu)![1]!;
    for (const [value, expected] of [[undefined, true], [true, true], [false, false]] as const)
      expect([value, Function("castEditingEnabled", `return (${option})();`)(value)]).toEqual([value, expected]);
  });
});
