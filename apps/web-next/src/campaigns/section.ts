import type { CampaignSummary } from "../campaign-editor-api.js";
import type { CampaignSection } from "../campaign-editor-model.js";

export interface CampaignSectionContext {
  readonly document: Document;
  readonly campaign: CampaignSummary;
  message(text: string, error?: boolean): void;
  go(path: string): void;
}

/** What a section with settings or lists also needs. */
export interface CampaignSettingsContext extends CampaignSectionContext {
  readonly signal: AbortSignal;
  /** False once the page shows something else. */
  live(): boolean;
  /** The page asks before it is left while something has unsaved changes. */
  unsaved(source: object, changed: boolean): void;
  /** Reads the campaign again and draws the section again. */
  refresh(notice?: string): Promise<void>;
  /** The address of a section of this campaign. It remembers where the player came from. */
  path(section: CampaignSection): string;
}

/** A section that has to stop something when the page is left. */
export type MountedSection = Readonly<{ element: Node; dispose(): void }>;

export function sectionHeading(document: Document, title: string, copy: string): HTMLElement {
  const header = document.createElement("header"), heading = document.createElement("h2"), text = document.createElement("p");
  header.className = "campaign-section-heading";
  heading.textContent = title;
  text.textContent = copy;
  header.append(heading, text);
  return header;
}
