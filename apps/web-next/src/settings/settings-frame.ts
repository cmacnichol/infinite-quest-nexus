import { SETTINGS_GROUPS, settingsPath, settingsTitle, type SettingsSection } from "./sections.js";
import "../ui/section-layout.css";
import "./settings.css";

/** The Settings page around one of its sections. `content` is markup of the application, never of a player. */
export function settingsFrame(current: SettingsSection, content = "", page = "settings"): string {
  const groups = SETTINGS_GROUPS.map(({ title, sections }) => `<h2>${title}</h2>${sections.map(([key, label]) =>
    `<a href="${settingsPath(key)}"${key === current ? ' aria-current="page"' : ""}>${label}</a>`).join("")}`).join("");
  return `<main id="main-content" class="settings-page" data-page="${page}"><h1>Settings</h1><div class="section-layout"><nav class="section-nav" aria-label="Settings sections">${groups}</nav><section class="settings-content" aria-labelledby="settings-section-title"><h2 id="settings-section-title">${settingsTitle(current)}</h2><div data-settings-section>${content}</div></section></div></main>`;
}
