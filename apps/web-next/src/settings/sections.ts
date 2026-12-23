import { campaignEditorPath, type CampaignSection } from "../campaign-editor-model.js";
import { safeReturnTo } from "../navigation/return-to.js";

/** The order of the sections on the Settings page. */
export const SETTINGS_GROUPS = [
  { title: "Your account", sections: [["providers", "Providers"], ["prompts", "Prompts"], ["transfer", "Import and export"]] },
  { title: "This installation", sections: [
    ["characters", "Characters and AI Authoring"], ["sharing", "Sharing and transfer limits"], ["performance", "Performance and Requests"], ["diagnostics", "Diagnostics and Deployment"]
  ] }
] as const;

export type SettingsSection = typeof SETTINGS_GROUPS[number]["sections"][number][0];
/** The sections that change the whole installation. */
export type InstallationSection = Exclude<SettingsSection, "providers" | "prompts" | "transfer">;
export interface SettingsRoute { readonly section: Exclude<SettingsSection, "transfer"> }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const isSettings = (url: URL) => /^\/app\/settings\/?$/u.test(url.pathname);

export const settingsTitle = (section: SettingsSection): string => SETTINGS_GROUPS.flatMap((group) => [...group.sections]).find(([key]) => key === section)![1];
export const settingsPath = (section: SettingsSection): string => section === "transfer" ? "/app/data-transfer" : `/app/settings?section=${section}`;

export function parseSettingsRoute(url: URL): SettingsRoute | null {
  if (!isSettings(url)) return null;
  const section = url.searchParams.get("section");
  const known = SETTINGS_GROUPS.flatMap((group) => [...group.sections]).map(([key]) => key).find((key) => key === section);
  return { section: known && known !== "transfer" ? known : "providers" };
}

/** What the groups of the former campaign settings became. All others are on the Story page. */
const FORMER_GROUPS = new Map<string, readonly [section: CampaignSection, hash?: string]>([
  ["memory", ["story", "#memory"]], ["characters", ["characters"]], ["chronicle", ["chronicle"]], ["illustrations", ["illustrations"]]
]);

/** The settings of a campaign were once a part of Settings. Links to them lead to the page of that campaign. */
export function movedSettingsPath(url: URL): string | null {
  if (!isSettings(url)) return null;
  const section = url.searchParams.get("section"), campaignId = url.searchParams.get("campaignId"), prompts = section === "prompts" && campaignId !== null;
  if (section === "transfer") return settingsPath("transfer");
  if (section !== "campaign" && !prompts) return null;
  if (!campaignId || !UUID.test(campaignId)) return campaignEditorPath();
  const [target, hash = ""]: readonly [CampaignSection, string?] = prompts ? ["prompts"] : FORMER_GROUPS.get(url.hash.slice(1)) ?? ["story"];
  const query = new URLSearchParams(), prompt = url.searchParams.get("prompt"), returnTo = safeReturnTo(url.searchParams.get("returnTo"));
  if (prompts && prompt) query.set("prompt", prompt);
  if (returnTo) query.set("returnTo", returnTo);
  return `${campaignEditorPath(campaignId, target)}${query.size ? `?${query}` : ""}${hash}`;
}
