import { GAME_DATA_KEPT_NOTE, GAME_TRACKERS_TITLE } from "@infinite-quest/client-core";
import type { CampaignRuntimeStateResponse } from "@infinite-quest/contracts";
import { make } from "../dom.js";
import { mountToolDialog } from "./tool-dialog.js";

function drawState(document: Document, state: CampaignRuntimeStateResponse, hidesGameData: boolean): HTMLElement {
  const inspector = make(document, "section", "story-state-inspector");
  inspector.dataset.storyStateInspector = "";
  const text = (heading: string, value: string) => inspector.append(make(document, "h4", "", heading), make(document, "p", "", value));
  const lines = (heading: string, values: readonly string[]) => {
    if (!values.length) { text(heading, "None recorded."); return; }
    const list = make(document, "ul");
    for (const value of values) list.append(make(document, "li", "", value));
    inspector.append(make(document, "h4", "", heading), list);
  };
  inspector.append(make(document, "h3", "", `Historical State — Turn ${state.viewedTurnNumber}`), make(document, "p", "", "Read-only historical state inspection."));
  text("Continuity", state.continuitySummary);
  lines("Open Threads", state.openThreads);
  lines("Canonical Facts", state.canonicalFacts.map((fact) => fact.content));
  text("Scratchpad", state.scratchpad || "No scratchpad entry.");
  if (hidesGameData) { inspector.append(make(document, "p", "", GAME_DATA_KEPT_NOTE)); return inspector; }
  lines(GAME_TRACKERS_TITLE, state.trackers.map((tracker) => `${tracker.name}: ${tracker.value}${tracker.rules ? ` — ${tracker.rules}` : ""}`));
  lines("RPG Stats", state.rpgStats.map((stat) => `${stat.name}: ${stat.value}${stat.note ? ` — ${stat.note}` : ""}`));
  lines("Event Triggers", state.eventTriggers.map((trigger) => `${trigger.label} (${trigger.timing}): ${trigger.condition} — ${trigger.effect}`));
  lines("Pending Triggers", state.pendingEventTriggers.map((trigger) => `${trigger.name} (${trigger.timing}): ${trigger.instructions}`));
  if (state.recordedResolution !== null) {
    const { statName, roll, target, success, base, modifier, difficultyLabel } = state.recordedResolution;
    text("Resolve Check", `${statName}: ${roll} / ${target} (${success ? "success" : "failure"})`);
    inspector.append(make(document, "p", "", `Base ${base}; modifier ${modifier >= 0 ? "+" : ""}${modifier}; ${difficultyLabel}.`));
  }
  return inspector;
}

/** What the campaign knew after one turn. */
export function mountStateDialog(slot: HTMLElement, options: Readonly<{
  load: (turnNumber: number) => Promise<CampaignRuntimeStateResponse | null>;
  hidesGameData: () => boolean;
}>) {
  let request = 0;
  const dialog = mountToolDialog(slot, { label: "Inspect State", onClose: () => { request += 1; } });
  dialog.element.dataset.storyStateDialog = "";
  return {
    async open(turnNumber: number, opener: HTMLElement | null): Promise<void> {
      const current = ++request;
      dialog.body.replaceChildren();
      dialog.say(`Loading the state after Turn ${turnNumber}…`);
      dialog.open(opener);
      const state = await options.load(turnNumber).catch(() => null);
      if (current !== request) return;
      if (!state || state.viewedTurnNumber !== turnNumber) { dialog.say("The state of this turn could not be loaded."); return; }
      dialog.say("");
      dialog.body.replaceChildren(drawState(dialog.document, state, options.hidesGameData()));
    },
    isOpen: dialog.isOpen,
    dispose: dialog.dispose
  };
}
