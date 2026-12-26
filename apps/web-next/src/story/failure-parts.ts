import type { FailureSettingPlace, GenerationStartFailurePresentation } from "@infinite-quest/client-core";
import { campaignEditorPath } from "../campaign-editor-model.js";
import { settingsPath } from "../settings/sections.js";
import { storyPlayerPath } from "../story-route.js";
import { make } from "./dom.js";
import "./failure-parts.css";

/** A turn that did not start, and the campaign whose settings may have to change. */
export type StartFailure = GenerationStartFailurePresentation & Readonly<{ campaignId: string }>;

const PLACES: Readonly<Record<FailureSettingPlace, readonly [label: string, path: (campaignId: string) => string]>> = {
  providers: ["Open provider settings", () => settingsPath("providers")],
  prompts: ["Open prompt settings", (campaignId) => campaignEditorPath(campaignId, "prompts")],
  campaign_story: ["Open campaign settings", (campaignId) => campaignEditorPath(campaignId, "story")],
  campaign_state: ["Open the campaign state", (campaignId) => campaignEditorPath(campaignId, "state")]
};

/** Leads to the setting that caused the failure, and from there back to the story. */
export function failureSettingLink(document: Document, place: FailureSettingPlace, campaignId: string): HTMLAnchorElement {
  const [label, path] = PLACES[place], target = path(campaignId);
  const link = make(document, "a", "story-setup", label);
  link.href = `${target}${target.includes("?") ? "&" : "?"}${new URLSearchParams({ returnTo: storyPlayerPath(campaignId) })}`;
  link.dataset.failureSetting = place;
  return link;
}

/** What an operator needs, closed until someone asks for it. */
export function technicalDetails(document: Document, lines: readonly string[], open = false): HTMLDetailsElement {
  const element = make(document, "details", "story-technical-details"), list = make(document, "ul");
  element.dataset.technicalDetails = "";
  element.open = open;
  for (const line of lines) list.append(make(document, "li", "", line));
  element.append(make(document, "summary", "", "Technical details"), list);
  return element;
}

/** As an alert it is read out as soon as it is on the page. */
function drawStartFailure(document: Document, failure: StartFailure): HTMLElement {
  const element = make(document, "section", "story-start-failure"), message = make(document, "div", "story-start-failure-message");
  element.dataset.startFailure = "";
  message.setAttribute("role", "alert");
  message.append(make(document, "p", "story-failure-cause", failure.cause), make(document, "p", "", failure.nextStep));
  element.append(message);
  if (failure.setting) element.append(failureSettingLink(document, failure.setting, failure.campaignId));
  if (failure.details.length) element.append(technicalDetails(document, failure.details));
  return element;
}

/** Says why a turn did not start, and stays as it is while nothing about that changes. */
export function mountStartFailure(document: Document) {
  const element = make(document, "div", "story-start-failure-slot");
  let drawn = "";
  return {
    element,
    update(failure: StartFailure | null): void {
      const signature = failure ? JSON.stringify(failure) : "";
      if (signature === drawn) return;
      drawn = signature;
      element.replaceChildren(...(failure ? [drawStartFailure(document, failure)] : []));
      // It belongs to the button that was pressed, which may be at the edge of the window.
      if (failure) element.scrollIntoView?.({ block: "nearest" });
    }
  };
}
