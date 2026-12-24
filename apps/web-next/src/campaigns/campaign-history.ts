import { campaignHidesGameData } from "@infinite-quest/client-core";
import type { AcceptedTurnCorrectionView, CampaignRuntimeStateResponse } from "@infinite-quest/contracts";
import { campaignApi } from "../campaign-editor-api.js";
import { campaignEditorPath, firstNarrationSentence } from "../campaign-editor-model.js";
import { openCorrectionDialog } from "../story/dialogs/correction-dialog.js";
import { openRestartDialog } from "../story/dialogs/info-dialogs.js";
import { mountStateDialog } from "../story/dialogs/state-dialog.js";
import { storyPlayerPath } from "../story-route.js";
import { problemText } from "../ui/blocks.js";
import { confirmAction } from "../ui/confirm-dialog.js";
import { createButton, focusWhenReady } from "../ui/controls.js";
import { loadPart } from "../ui/load-part.js";
import { mountMenu, type MenuHandle } from "../ui/menu.js";
import { chronicleRetrievalAudit, folded } from "./context-reports.js";
import { sectionHeading, type CampaignSettingsContext, type MountedSection } from "./section.js";
import { confirmTurnChange } from "./turn-confirmations.js";

const PAGE = 50;
type Turn = Readonly<{ id: string; turnNumber: number; action: string; narration: string; acceptedAt?: string | null; chronicleRetrieval?: unknown }>;
type TurnPage = Readonly<{ turns?: readonly Turn[]; nextCursor?: string | null }>;

/** Every accepted turn, the newest first, with what can be done about one that is not the latest any more. */
export function mountCampaignHistory(context: CampaignSettingsContext): MountedSection {
  const { document, campaign, signal } = context, element = document.createElement("div");
  element.className = "campaign-section-parts";
  const menus: MenuHandle[] = [];
  const read = (before: string | null) => campaignApi.get<TurnPage>(campaign.id, `/turns?${new URLSearchParams({ limit: String(PAGE), ...(before ? { before } : {}) })}`, signal);
  const state = mountStateDialog(element, {
    load: (turnNumber) => campaignApi.get<CampaignRuntimeStateResponse>(campaign.id, `/state?turnNumber=${turnNumber}`, signal),
    hidesGameData: () => campaignHidesGameData(campaign.turnControlStyle)
  });

  function row(turn: Turn): HTMLElement {
    const article = document.createElement("article"), header = document.createElement("header"), title = document.createElement("h3"), content = document.createElement("div");
    article.dataset.turnNumber = String(turn.turnNumber);
    title.textContent = `Turn ${turn.turnNumber}`;
    title.tabIndex = -1;
    header.append(title);
    if (turn.acceptedAt) {
      const time = document.createElement("time");
      time.dateTime = turn.acceptedAt;
      time.textContent = new Date(turn.acceptedAt).toLocaleDateString(undefined, { dateStyle: "medium" });
      time.title = new Date(turn.acceptedAt).toLocaleString();
      header.append(time);
    }
    const action = document.createElement("p"), narration = document.createElement("p"), tools = document.createElement("div"), open = document.createElement("a"), feedback = document.createElement("p");
    action.className = "turn-action";
    action.textContent = turn.action;
    narration.className = "turn-narration";
    narration.textContent = firstNarrationSentence(turn.narration);
    open.href = storyPlayerPath(campaign.id, turn.turnNumber);
    open.textContent = "Open in story";
    open.setAttribute("aria-label", `Open Turn ${turn.turnNumber} in the story`);
    feedback.className = "turn-feedback";
    feedback.setAttribute("role", "status");
    const say = (text: string) => { feedback.textContent = text; };
    const opener = () => menu.element.querySelector<HTMLElement>('[slot="trigger"]');

    const correct = () => openCorrectionDialog(element, opener(), {
      turnNumber: turn.turnNumber,
      load: () => campaignApi.get<AcceptedTurnCorrectionView>(campaign.id, `/turns/${encodeURIComponent(turn.id)}/correction`, signal),
      async save(correction, text) {
        if (!await confirmTurnChange(document, "correct-narration", turn.turnNumber)) return null;
        await campaignApi.patch(campaign.id, `/turns/${encodeURIComponent(turn.id)}/correction`, {
          narration: text, expectedCorrectionRevision: correction.correctionRevision, expectedActiveTurnNumber: campaign.activeTurnNumber, source: "user_edit"
        });
        narration.textContent = firstNarrationSentence(text);
        say("The correction is saved. The Chronicle now remembers the new text.");
        return true;
      }
    });
    const pictures = async () => {
      if (!await confirmAction(document, { title: `Make the pictures of Turn ${turn.turnNumber} again?`, message: "The text of the turn does not change.", details: ["Your image provider may charge for each picture."], confirm: "Make pictures again" }, opener())) return;
      say("Queueing the pictures…");
      try { await campaignApi.generalPost(`/api/v1/turns/${encodeURIComponent(turn.id)}/illustration-segments`, { mode: "rebuild" }); say("The pictures are queued."); }
      catch (error) { say(problemText(error)); }
    };
    const restart = () => {
      const dialog = openRestartDialog(element, opener(), {
        turnNumber: turn.turnNumber, generating: () => false, onClose: () => undefined,
        async restart(operation) {
          if (!await confirmTurnChange(document, operation, turn.turnNumber)) return false;
          const target = { targetTurnNumber: turn.turnNumber, expectedCurrentTurnNumber: campaign.activeTurnNumber };
          try {
            if (operation === "branch") {
              const branch = await campaignApi.post<{ id: string }>(campaign.id, "/branch", target);
              context.go(campaignEditorPath(branch.id));
              return true;
            }
            await campaignApi.post(campaign.id, "/rewind", target);
          } catch (error) { dialog.say(problemText(error)); return false; }
          void context.refresh(`The campaign continues from Turn ${turn.turnNumber}.`);
          return true;
        }
      });
    };
    const menu = mountMenu(document, "Manage turn", [
      { id: "inspect", label: "Inspect state" }, { id: "correct", label: "Correct narration" }, { id: "pictures", label: "Make pictures again" }, { id: "restart", label: "Restart from here" }
    ], (id) => {
      if (id === "inspect") void state.open(turn.turnNumber, opener());
      else if (id === "correct") correct();
      else if (id === "pictures") void pictures();
      else restart();
    });
    menus.push(menu);
    menu.element.querySelector('[slot="trigger"]')?.setAttribute("aria-label", `Manage Turn ${turn.turnNumber}`);
    tools.className = "turn-tools";
    tools.append(open, menu.element);
    content.className = "turn-content";
    content.append(action, narration);
    // Turns from an import, and very old ones, have no record of the search.
    if (turn.chronicleRetrieval) content.append(folded(document, "Chronicle search", chronicleRetrievalAudit(document, turn.chronicleRetrieval)));
    content.append(tools, feedback);
    article.append(header, content);
    return article;
  }

  async function turns(): Promise<Node> {
    const list = document.createElement("div"), status = document.createElement("p"), fragment = document.createDocumentFragment();
    list.className = "turn-ledger";
    status.setAttribute("role", "status");
    let cursor: string | null = null;
    const append = (page: TurnPage) => {
      const rows = [...page.turns ?? []].sort((a, b) => b.turnNumber - a.turnNumber).map(row);
      list.append(...rows);
      cursor = page.nextCursor ?? null;
      more.hidden = !cursor;
      return rows[0]?.querySelector<HTMLElement>("h3");
    };
    const more = createButton(document, "Show earlier turns", { onClick: async () => {
      if (more.disabled || !cursor) return;
      more.disabled = true;
      status.textContent = "Loading earlier turns…";
      try {
        const page = await read(cursor);
        if (!context.live()) return;
        const first = append(page);
        status.textContent = "";
        first?.focus();
      } catch (error) { if (context.live()) status.textContent = problemText(error); }
      more.disabled = false;
      if (!cursor) return;
      if (status.textContent) await focusWhenReady(more);
    } });
    append(await read(null));
    if (!list.childElementCount) status.textContent = "This campaign has no accepted turns yet.";
    fragment.append(list, more, status);
    return fragment;
  }
  element.append(sectionHeading(document, "History", "Every accepted turn: what was asked for and how it begins. The whole text is in the story."),
    loadPart(document, { name: "the turns", live: context.live, load: turns }));
  return { element, dispose() { state.dispose(); for (const menu of menus) menu.dispose(); } };
}
