import type { CampaignProjection } from "@infinite-quest/client-core";
import type { IllustrationSegment } from "@infinite-quest/contracts";
import { actionButton, make, setText } from "../dom.js";
import { drawNarration } from "../narration.js";
import { mountMenu, type MenuHandle } from "../../ui/menu.js";
import { pictureCanBeRetried, pictureIsActive, storyIllustrationCapabilities, type StoryIllustrationState } from "../../story-player-illustrations.js";

type Turn = CampaignProjection["turns"][number];

export type PictureAction = "edit-prompt" | "retry";

export interface ScenePicturesState {
  readonly turn: Pick<Turn, "id" | "turnNumber" | "narration" | "imageUrl">;
  readonly illustrations: Readonly<StoryIllustrationState>;
  /** The player hid the pictures of this turn, or of all turns. */
  readonly visible: boolean;
  /** Single pictures can be changed only on the latest turn. */
  readonly latest: boolean;
}

const oneSpace = (text: string): string => text.replace(/\s+/gu, " ").trim();

export function turnPictures(illustrations: Readonly<StoryIllustrationState>, turnId: string): readonly IllustrationSegment[] {
  return illustrations.segments.filter((segment) => segment.turnId === turnId).sort((left, right) => left.ordinal - right.ordinal);
}

/** A correction changes the narration but not the passages, and then a picture has no place in the text. */
export const passagesMatch = (segments: readonly IllustrationSegment[], narration: string): boolean =>
  segments.length > 0 && oneSpace(segments.map((segment) => segment.text).join(" ")) === oneSpace(narration);

function pictureStatus(segment: IllustrationSegment): string {
  if (pictureCanBeRetried(segment)) return segment.errorMessage ?? "This picture could not be made.";
  if (!pictureIsActive(segment)) return "";
  if (segment.promptJobStatus === "refining" || segment.status === "refining") return "Describing the picture…";
  const progress = segment.providerProgress;
  return progress !== null && Number.isFinite(progress) && progress > 0 ? `Making the picture… ${Math.round(progress)}%` : "Making the picture…";
}

const WITHOUT_PORTRAITS = {
  refused: "Made without portraits. The image provider did not accept them.",
  unsupported: "Made without portraits. The image model takes none.",
  unavailable: "Made without portraits. They could not be used this time."
} as const;

/** Said only on the latest turn, where the picture can be made again. */
const portraitNote = (segment: IllustrationSegment, latest: boolean): string =>
  latest && segment.variants.length > 0 && segment.referencePhotoProblem ? WITHOUT_PORTRAITS[segment.referencePhotoProblem] : "";

const hasPicture = (segment: IllustrationSegment): boolean => segment.variants.length > 0 || pictureStatus(segment) !== "";

function alternativeText(text: string, turnNumber: number): string {
  const line = oneSpace(text);
  if (!line) return `Picture for turn ${turnNumber}`;
  return `Picture for turn ${turnNumber}: ${line.length > 120 ? `${line.slice(0, 117).trimEnd()}…` : line}`;
}

interface PictureView {
  readonly element: HTMLElement;
  update(segment: IllustrationSegment, state: ScenePicturesState): void;
  dispose(): void;
}

function mountPicture(document: Document, onAction: (action: PictureAction, segmentId: string, opener: HTMLElement) => void): PictureView {
  const element = make(document, "figure", "story-picture");
  const image = make(document, "img", "story-picture-image");
  image.loading = "lazy";
  image.decoding = "async";
  const waiting = make(document, "p", "story-picture-status");
  waiting.setAttribute("role", "status");
  const bar = make(document, "div", "story-picture-bar");
  const back = actionButton(document, "previous-picture", "‹", "quiet"), forward = actionButton(document, "next-picture", "›", "quiet");
  back.setAttribute("aria-label", "Previous picture");
  forward.setAttribute("aria-label", "Next picture");
  const count = make(document, "span", "story-picture-count");
  element.append(waiting, bar);
  let menu: MenuHandle | null = null;
  let segmentId = "";

  const setMenu = (items: readonly { id: PictureAction; label: string; disabled: boolean }[]) => {
    if (!items.length) { menu?.element.remove(); menu?.dispose(); menu = null; return; }
    if (menu) menu.update(items);
    else {
      menu = mountMenu(document, "Change picture", items, (id) => onAction(id as PictureAction, segmentId, menu!.element.querySelector<HTMLElement>("wa-button")!));
      menu.element.querySelector("wa-button")?.setAttribute("appearance", "plain");
    }
    if (menu.element.parentElement !== bar) bar.append(menu.element);
  };

  return {
    element,
    update(segment, { turn, illustrations, latest }) {
      segmentId = segment.id;
      element.dataset.segmentId = segment.id;
      const { variants } = segment;
      const index = Math.min(illustrations.shown[segment.id] ?? 0, Math.max(variants.length - 1, 0));
      const shown = variants[index];
      if (shown) {
        if (image.getAttribute("src") !== shown.url) image.setAttribute("src", shown.url);
        const alt = alternativeText(segment.text, turn.turnNumber);
        if (image.getAttribute("alt") !== alt) image.setAttribute("alt", alt);
        // Keeps room for the picture while it loads, so the text does not move.
        const shape = /^(\d+):(\d+)$/u.exec(illustrations.config?.aspectRatio ?? "");
        if (image.style) image.style.aspectRatio = shape ? `auto ${shape[1]} / ${shape[2]}` : "";
        if (!image.parentElement) element.prepend(image);
      } else image.remove();
      setText(waiting, pictureStatus(segment) || portraitNote(segment, latest));
      waiting.hidden = !waiting.textContent;
      for (const button of [back, forward]) button.dataset.segmentId = segment.id;
      if (variants.length > 1) {
        setText(count, `${index + 1} of ${variants.length}`);
        if (!back.parentElement) bar.prepend(back, count, forward);
      } else for (const part of [back, count, forward]) part.remove();
      const { canGenerate, busy } = storyIllustrationCapabilities(illustrations);
      setMenu(!latest || !canGenerate ? [] : [
        { id: "edit-prompt", label: "Describe it differently…", disabled: busy || pictureIsActive(segment) },
        ...(pictureCanBeRetried(segment) ? [{ id: "retry" as const, label: "Try again", disabled: busy }] : [])
      ]);
      bar.hidden = !bar.childElementCount;
    },
    dispose() { menu?.dispose(); }
  };
}

export interface ScenePictures {
  /** The narration, with each picture beside its passage. */
  readonly element: HTMLElement;
  update(state: ScenePicturesState): void;
  dispose(): void;
}

export function mountScenePictures(document: Document, onAction: (action: PictureAction, segmentId: string, opener: HTMLElement) => void): ScenePictures {
  const element = make(document, "div", "story-scene-text");
  element.dataset.narration = "";
  const pictures = new Map<string, PictureView>();
  let layout = "";
  let drawn: ScenePicturesState | null = null;

  const forget = () => { for (const picture of pictures.values()) picture.dispose(); pictures.clear(); };
  const pictureFor = (segment: IllustrationSegment): PictureView => {
    const existing = pictures.get(segment.id);
    if (existing) return existing;
    const created = mountPicture(document, onAction);
    pictures.set(segment.id, created);
    return created;
  };

  return {
    element,
    update(state) {
      if (drawn && drawn.turn === state.turn && drawn.illustrations === state.illustrations && drawn.visible === state.visible && drawn.latest === state.latest) return;
      drawn = state;
      const { turn, visible } = state;
      const segments = visible ? turnPictures(state.illustrations, turn.id) : [];
      const shown = segments.filter(hasPicture);
      const beside = shown.length > 0 && passagesMatch(segments, turn.narration);
      // The passages, the pictures and which of them stand beside the text decide the elements. The rest is updated in them.
      const nextLayout = JSON.stringify([beside, segments.map((segment) => [segment.id, hasPicture(segment)]), visible && !segments.length ? turn.imageUrl : null]);
      if (nextLayout !== layout) {
        layout = nextLayout;
        forget();
        element.replaceChildren();
        element.dataset.pictures = beside ? "beside" : shown.length || (visible && turn.imageUrl) ? "after" : "none";
        if (beside) for (const segment of segments) {
          const passage = make(document, "section", "story-passage");
          const prose = make(document, "div", "story-prose");
          passage.append(prose);
          if (hasPicture(segment)) passage.append(pictureFor(segment).element);
          element.append(passage);
        } else {
          element.append(make(document, "div", "story-prose"));
          if (shown.length || (visible && turn.imageUrl)) {
            const group = make(document, "aside", "story-pictures-after");
            group.setAttribute("aria-label", `Pictures for turn ${turn.turnNumber}`);
            if (shown.length) {
              group.append(make(document, "p", "story-pictures-note", "The text of this turn was corrected, so its pictures may no longer match."));
              for (const segment of shown) group.append(pictureFor(segment).element);
            } else {
              const image = make(document, "img", "story-picture-image");
              image.loading = "lazy";
              image.src = turn.imageUrl!;
              image.alt = `Picture for turn ${turn.turnNumber}`;
              group.append(image);
            }
            element.append(group);
          }
        }
      }
      const texts = element.querySelectorAll<HTMLElement>(".story-prose");
      if (beside) segments.forEach((segment, index) => drawNarration(texts[index]!, segment.text));
      else drawNarration(texts[0]!, turn.narration);
      for (const segment of shown) pictures.get(segment.id)?.update(segment, state);
    },
    dispose: forget
  };
}
