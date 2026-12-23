import type { CampaignProjection } from "@infinite-quest/client-core";
import { actionButton, make, setText, statusLine } from "../dom.js";
import { mountMenu, type MenuHandle, type MenuItem } from "../../ui/menu.js";
import { storyIllustrationCapabilities, type StoryIllustrationState } from "../../story-player-illustrations.js";
import { mountScenePictures, turnPictures, type PictureAction } from "./scene-pictures.js";

export type StoryTurn = CampaignProjection["turns"][number];
export type ScenePicturesAction = "generate-missing" | "rebuild" | "rematch" | "provenance" | "refresh" | "show" | "hide";

export interface SceneState {
  readonly turn: StoryTurn;
  readonly latest: boolean;
  /** Several scenes are on the page, so each one names its turn. */
  readonly titled: boolean;
  /** A turn is being written, so nothing that changes the story is offered. */
  readonly locked: boolean;
  /** A new version of this turn is being written and shown instead. */
  readonly rewriting: boolean;
  readonly illustrations: Readonly<StoryIllustrationState>;
  readonly picturesVisible: boolean;
}

export interface SceneActions {
  picture(action: PictureAction, segmentId: string, opener: HTMLElement): void;
  pictures(action: ScenePicturesAction, turnId: string): void;
}

export interface Scene {
  readonly element: HTMLElement;
  update(state: SceneState): void;
  dispose(): void;
}

function pictureItems(state: SceneState): readonly MenuItem[] {
  const { illustrations, turn, picturesVisible } = state;
  const known = illustrations.status !== "idle" && illustrations.status !== "disabled" && (illustrations.config !== null || illustrations.status === "unavailable");
  const { busy, canGenerate, canMatch } = storyIllustrationCapabilities(illustrations);
  const existing = turnPictures(illustrations, turn.id).length > 0;
  return [
    ...(canGenerate ? [
      { id: "generate-missing", label: existing ? "Make missing pictures" : "Make pictures for this turn", disabled: busy },
      ...(existing ? [{ id: "rebuild", label: "Make all pictures again", disabled: busy }] : [])
    ] : []),
    ...(canMatch ? [
      { id: "rematch", label: "Find a match in the image library", disabled: busy },
      ...(existing ? [{ id: "provenance", label: "Why these pictures?", disabled: busy }] : [])
    ] : []),
    ...(existing || turn.imageUrl ? [picturesVisible ? { id: "hide", label: "Hide pictures of this turn" } : { id: "show", label: "Show pictures of this turn" }] : []),
    ...(known ? [{ id: "refresh", label: "Refresh pictures", disabled: busy }] : [])
  ];
}

/** One accepted turn: what the player wrote, what followed, and what can be done with it. */
export function mountScene(document: Document, actions: SceneActions): Scene {
  const element = make(document, "article", "story-scene");
  element.dataset.storyLeaf = "";
  element.tabIndex = -1;
  const title = make(document, "h2", "story-scene-title");
  const said = make(document, "details", "story-said");
  const summary = make(document, "summary");
  const saidLabel = make(document, "span", "story-said-label");
  const action = make(document, "span", "story-action");
  summary.append(saidLabel, action);
  said.append(summary);
  const text = mountScenePictures(document, actions.picture);
  const foot = make(document, "footer", "story-scene-actions");
  const edit = actionButton(document, "edit-response", "Edit Response", "quiet");
  const inspect = actionButton(document, "inspect-state", "Inspect State", "quiet");
  const undo = actionButton(document, "undo-latest", "Undo Latest", "quiet");
  const cost = make(document, "span", "story-reported-cost");
  const message = statusLine(document, "story-pictures-message");
  foot.append(inspect);
  element.append(text.element, foot);
  let menu: MenuHandle | null = null;
  let turnId = "";

  const place = (part: HTMLElement, wanted: boolean, insert: () => void) => {
    if (wanted && !part.parentElement) insert();
    else if (!wanted && part.parentElement) part.remove();
  };

  return {
    element,
    update(state) {
      const { turn, latest, titled, locked, illustrations } = state;
      turnId = turn.id;
      element.hidden = state.rewriting;
      element.dataset.turnId = turn.id;
      element.dataset.turnNumber = String(turn.turnNumber);
      setText(title, `Turn ${turn.turnNumber}`);
      place(title, titled, () => element.prepend(title));
      if (titled) element.removeAttribute("aria-label"); else element.setAttribute("aria-label", `Turn ${turn.turnNumber}`);
      setText(saidLabel, turn.inputMode === "scene" ? "Your direction" : "Your action");
      setText(action, turn.action.trim());
      place(said, turn.action.trim() !== "", () => element.insertBefore(said, text.element));
      text.update({ turn, illustrations, visible: state.picturesVisible, latest: latest && !locked });

      for (const button of [edit, inspect, undo]) button.dataset.turnNumber = String(turn.turnNumber);
      place(edit, latest, () => foot.prepend(edit));
      place(undo, latest, () => inspect.after(undo));
      edit.disabled = undo.disabled = locked;
      const items = pictureItems(state);
      if (!items.length) { menu?.element.remove(); menu?.dispose(); menu = null; }
      else if (menu) menu.update(items);
      else {
        menu = mountMenu(document, "Pictures", items, (id) => actions.pictures(id as ScenePicturesAction, turnId));
        menu.element.dataset.scenePictures = "";
        menu.element.querySelector("wa-button")?.setAttribute("appearance", "plain");
        foot.append(menu.element);
      }
      setText(cost, turn.reportedCost === null ? "" : `${turn.reportedCost.amount} ${turn.reportedCost.currency}`);
      place(cost, turn.reportedCost !== null, () => foot.append(cost));
      const about = illustrations.messageTurnId ?? (latest ? turn.id : null);
      const note = illustrations.message !== null && about === turn.id ? illustrations.message : "";
      setText(message, note);
      place(message, note !== "", () => foot.after(message));
    },
    dispose() { text.dispose(); menu?.dispose(); }
  };
}
