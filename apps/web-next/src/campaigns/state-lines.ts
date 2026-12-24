import type { CampaignRuntimeStateResponse } from "@infinite-quest/contracts";
import { make } from "../story/dom.js";

/** A heading and what is recorded under it, one line each. */
export function stateLines(document: Document, heading: string, values: readonly string[]): HTMLElement[] {
  const title = make(document, "h4", "", heading);
  if (!values.length) return [title, make(document, "p", "", "None recorded.")];
  const list = make(document, "ul");
  list.append(...values.map((value) => make(document, "li", "", value)));
  return [title, list];
}

/** The parts of a state that only the story changes. */
export function gameDataLines(document: Document, state: Pick<CampaignRuntimeStateResponse, "rpgStats" | "eventTriggers" | "pendingEventTriggers">): HTMLElement[] {
  return [
    ...stateLines(document, "RPG Stats", state.rpgStats.map((stat) => `${stat.name}: ${stat.value}${stat.note ? ` — ${stat.note}` : ""}`)),
    ...stateLines(document, "Event Triggers", state.eventTriggers.map((trigger) => `${trigger.label} (${trigger.timing}): ${trigger.condition} — ${trigger.effect}`)),
    ...stateLines(document, "Pending Triggers", state.pendingEventTriggers.map((trigger) => `${trigger.name} (${trigger.timing}): ${trigger.instructions}`))
  ];
}
