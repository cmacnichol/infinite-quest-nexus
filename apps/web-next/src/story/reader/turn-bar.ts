import { actionButton, make, setText } from "../dom.js";
import type { ButtonControl } from "../../ui/controls.js";

export interface TurnBarState {
  readonly title: string;
  /** The turn on the page, or 0 in a story without turns. */
  readonly turnNumber: number;
  readonly latestTurnNumber: number;
  /** A turn that is on its way. */
  readonly openingTurnNumber: number | null;
  readonly readingPanelOpen: boolean;
}

export interface TurnBar {
  readonly element: HTMLElement;
  update(state: TurnBarState): void;
  /** How much of the window's top the bar covers while the page is scrolled. */
  inset(): number;
}

/** A button whose word gives way to a sign, mostly an arrow, on a phone. The word stays its name. */
function arrowButton(document: Document, action: string, label: string, arrow: string): ButtonControl {
  const button = actionButton(document, action, "", "quiet");
  const sign = make(document, "span", "turn-bar-arrow", arrow);
  sign.setAttribute("aria-hidden", "true");
  button.append(sign, make(document, "span", "turn-bar-word", label));
  return button;
}

export function mountTurnBar(document: Document): TurnBar {
  const element = make(document, "header", "story-turn-bar");
  const title = make(document, "h1", "story-title");
  title.dataset.storyTitle = "";
  const navigation = make(document, "nav", "story-turn-navigation");
  navigation.dataset.storyReaderToolbar = "";
  navigation.setAttribute("aria-label", "Turn navigation");
  const context = make(document, "p", "story-context");
  context.dataset.storyContext = "";
  context.setAttribute("aria-live", "polite");
  const previous = arrowButton(document, "previous-turn", "Previous", "‹");
  const next = arrowButton(document, "next-turn", "Next", "›");
  const latest = arrowButton(document, "jump-to-latest", "Latest", "»");
  const history = actionButton(document, "open-complete-history", "History", "quiet");
  history.dataset.history = "";
  const reading = arrowButton(document, "toggle-reading-panel", "Reading", "Aa");
  reading.setAttribute("aria-expanded", "false");
  navigation.append(previous, context, next, latest, history, reading);
  element.append(title, navigation);

  return {
    element,
    update(state) {
      const { turnNumber, latestTurnNumber, openingTurnNumber } = state;
      setText(title, state.title);
      if (title.title !== state.title) title.title = state.title;
      setText(context, openingTurnNumber !== null ? `Opening Turn ${openingTurnNumber}…`
        : turnNumber > 0 ? `Turn ${turnNumber} of ${latestTurnNumber}` : "No turns yet");
      previous.disabled = turnNumber <= 1;
      next.disabled = turnNumber >= latestTurnNumber;
      latest.disabled = turnNumber >= latestTurnNumber;
      history.disabled = latestTurnNumber < 1;
      reading.setAttribute("aria-expanded", String(state.readingPanelOpen));
    },
    inset() {
      // On a phone the title scrolls away and only the buttons stay.
      const view = document.defaultView;
      const alone = typeof view?.getComputedStyle === "function" && view.getComputedStyle(element).display === "contents";
      return (alone ? navigation : element).getBoundingClientRect().height;
    }
  };
}
