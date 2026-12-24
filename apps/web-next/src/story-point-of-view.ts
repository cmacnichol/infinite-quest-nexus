import { createPointOfViewSession, type PointOfViewSelectorView } from "@infinite-quest/client-core";
import type { PointOfViewSelection } from "@infinite-quest/contracts";
import { mountPointOfViewSelector } from "./characters/point-of-view-selector.js";

/** What a Story presentation draws: the control to place beside the input, and what it shows. Null when the page has none. */
export type StoryPointOfViewControl = Readonly<{ element: HTMLElement; view: PointOfViewSelectorView }> | null;

export interface StoryPointOfViewOptions {
  load(campaignId: string): Promise<PointOfViewSelection>;
  /** The open campaign, or null while none is loaded. `replacing` is true while the latest turn is edited or written again. */
  scope(): Readonly<{ campaignId: string; storyteller: boolean; hasAcceptedTurn: boolean; generating: boolean; replacing: boolean; latestTurnCharacterId: string | null }> | null;
  onChange(): void;
  onOpenCharacter(characterId: string, opener: HTMLElement, fleshOut: boolean): void;
}

/**
 * The host of the point-of-view control. The Story page replaces its content on every render, so
 * the control lives in one element that each presentation puts back. Only Storyteller campaigns ask for the list.
 */
export function createStoryPointOfView(document: Document, options: StoryPointOfViewOptions) {
  const element = document.createElement("div");
  element.className = "point-of-view-selector";
  const session = createPointOfViewSession({ load: options.load, onChange: options.onChange });
  const selector = mountPointOfViewSelector(element, { onChoose: session.choose, onOpenCharacter: options.onOpenCharacter });
  const storyteller = () => { const scope = options.scope(); return scope?.storyteller ? scope : null; };
  const currentView = (replacing?: boolean) => {
    const scope = storyteller();
    return scope && session.view({ hasAcceptedTurn: scope.hasAcceptedTurn, generating: scope.generating, replacing: replacing ?? scope.replacing, latestTurnCharacterId: scope.latestTurnCharacterId });
  };
  return {
    /** Brings the control up to date and returns it for a render. */
    control(): StoryPointOfViewControl {
      const view = currentView();
      selector.update(view);
      return view?.visible ? { element, view } : null;
    },
    /** `submittedId` is the character of a turn that was being written when the page was reloaded. */
    async open(submittedId?: string): Promise<void> {
      const scope = storyteller();
      if (scope) await session.open(scope.campaignId, submittedId);
    },
    async refresh(): Promise<void> { if (storyteller()) await session.refresh(); },
    async accepted(): Promise<void> { if (storyteller()) await session.accepted(); },
    /** Reads the list again and says who the next turn follows. Null in a Game campaign. */
    async current() {
      if (!storyteller()) return null;
      await session.refresh();
      return session.current();
    },
    /** The name of the character who leads the latest turn, also when that turn is written again. */
    latestLeader(): string | null {
      const view = currentView(true);
      return view?.visible ? view.options.find((option) => option.current)?.name ?? null : null;
    },
    /** After a replacement the next turn follows its character, unless the player chooses again. */
    followLatestTurn(): void {
      const leader = currentView()?.options.find((option) => option.current);
      if (leader) session.choose(leader.id);
    },
    /** The character to send with a new turn. */
    submissionId(): string | undefined {
      const scope = storyteller();
      return scope ? session.submissionId(scope.hasAcceptedTurn) : undefined;
    }
  };
}
