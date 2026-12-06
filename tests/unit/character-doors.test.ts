import { existsSync, readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { renderCharacterEditor } from "../../apps/web/src/character-editor/renderer.js";

const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/gu, "\n");
const storyHtml = read("apps/web/public/story.html");
const storyScript = read("apps/web/src/story.js");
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
    expect(storyHtml).not.toMatch(/Edit Character Profile/u);
    expect(read("apps/web/public/story.css")).not.toMatch(/editCharacterProfileDialog|\.character-profile-field/u);
  });

  it("story.js no longer references openEditCharacterProfile, createCampaignMainController or createCharacterProfileForm", () => {
    for (const name of ["openEditCharacterProfile", "createCampaignMainController", "createCharacterProfileForm", "campaign-main-form", "editCharacterProfileDialog", "btnOpenEditCharacterProfile", "characterProfileEditSession"]) {
      expect(storyScript, name).not.toContain(name);
    }
    expect(existsSync("apps/web/src/character-editor/campaign-main-form.ts")).toBe(false);
  });

  it("nexus.js no longer references openCampaignCharacterDialog or mountMainCharacterWorkspace, and #characterDialog has no campaign-mode branch", () => {
    for (const name of ["openCampaignCharacterDialog", "mountMainCharacterWorkspace", "createCampaignMainController", "buildCampaignProfileUpdate", "campaignCharacterController",
      "campaignCharacterPresentation", "refreshCampaignCharacterLock", "setCampaignCharacterReviewLock", "recheckCampaignCharacterGeneration", "recheckCampaignReviewGeneration", "Edit campaign character profile", "\"campaign-main\""]) {
      expect(nexusScript, name).not.toContain(name);
    }
    expect(existsSync("apps/web/src/character-editor/main-workspace.ts")).toBe(false);
    // The shared character form no longer carries the campaign controller's feedback host or generation re-check.
    const { document } = parseHTML(nexusHtml);
    renderCharacterEditor(document.getElementById("characterDialog") as unknown as HTMLElement, null, {});
    expect(document.getElementById("recheckCampaignCharacterGeneration")).toBeNull();
    expect(document.getElementById("recheckCampaignReviewGeneration")).toBeNull();
    expect(document.getElementById("campaignCharacterFeedback")).toBeNull();
    // Saving the shared form outside the world editor does nothing: there is no campaign mode to save.
    const save = nexusScript.slice(nexusScript.indexOf("async function saveCharacterFromModal(event)"));
    expect(save.slice(0, save.indexOf("\n}\n"))).toContain("if (!worldCharacterEditor) return false;");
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
    // Unknown until /meta answers; a failed or pending /meta never shows Starting-only mode.
    expect(nexusScript).toMatch(/^let castEditingEnabled;$/mu);
    expect(nexusScript.match(/castEditingEnabled = /gu)).toHaveLength(1);
    expect(nexusScript).toContain("castEditingEnabled = metadata?.capabilities?.castEditing === true;");
    const option = nexusScript.match(/^ {2}castEditing: (\(\) => [^\n]+),$/mu)![1]!;
    for (const [value, expected] of [[undefined, true], [true, true], [false, false]] as const)
      expect([value, Function("castEditingEnabled", `return (${option})();`)(value)]).toEqual([value, expected]);
  });

  it("?character=<id> still opens that character", () => {
    expect(storyScript).toContain('const character = new URLSearchParams(window.location.search).get("character");');
    expect(storyScript).toContain('await castPanel?.open(character, $("btnOpenCast"));');
    // The story-view button opens the same workspace and returns focus to itself.
    const handler = statement(storyScript.replace(/\n  /gu, "\n"), 'if (castButton && castPanel) castButton.addEventListener("click"');
    expect(handler).toContain("castPanel.open(castButton)");
    expect(handler).not.toContain("storySetupMenu");
  });
});
