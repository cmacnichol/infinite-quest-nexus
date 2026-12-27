import { campaignEditorPath } from "../campaign-editor-model.js";
import { settingsPath } from "../settings/sections.js";
import { worldEditorPath } from "../world-editor-model.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * The page for a view of the old library, for example `#campaigns?campaignId=…`.
 * The server forwards the old library to Home, and the browser keeps the part after `#`. Null means Home itself.
 */
export function oldLibraryTarget(hash: string): string | null {
  const [view, query] = hash.slice(1).split("?", 2);
  const parameters = new URLSearchParams(query);
  const id = (name: string) => { const value = parameters.get(name); return value !== null && UUID.test(value) ? value.toLowerCase() : undefined; };
  const worldId = id("worldId"), campaignId = id("campaignId");
  switch (view) {
    case "world-library": return worldId ? worldEditorPath(worldId) : "/app/worlds";
    case "campaigns": return campaignEditorPath(campaignId);
    case "providers": return settingsPath("providers");
    case "prompt-library": return campaignId ? campaignEditorPath(campaignId, "prompts") : settingsPath("prompts");
    case "data-transfer": case "imports": return settingsPath("transfer");
    default: return null;
  }
}
