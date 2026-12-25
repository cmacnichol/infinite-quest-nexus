import { generationReviewTechnicalDiagnosticMessage, type CampaignProjection } from "@infinite-quest/client-core";
import { createStoryStreamRenderer } from "@infinite-quest/client-web";
import { actionButton, make, setText, statusLine } from "../dom.js";
import type { StoryIllustrationState } from "../../story-player-illustrations.js";
import { mountScenePictures, type ScenePicturesState } from "./scene-pictures.js";

type Generation = NonNullable<CampaignProjection["generation"]>;

/** The page was opened on a turn that had not been finished. Once its job goes on, it is a turn like any other. */
export const isLeftOver = ({ origin, snapshot }: Generation): boolean =>
  origin === "hydrated_recovery" && (snapshot === null || ["recoverable", "failed", "cancelled", "discarded"].includes(snapshot.status));

/** Nothing is wrong and nothing is asked: the turn is simply being written. */
export function isWriting(generation: Generation): boolean {
  return generation.result.state === "pending" && !isLeftOver(generation) && generation.monitoring !== "detached"
    && generation.review === null && generation.unsupportedReviewVersion === null;
}

/** The latest turn is being written again. Its new text stands where the old one was. */
export const isRewriting = (generation: Generation | null): boolean =>
  generation !== null && generation.operation.operationKind === "replace_latest" && isWriting(generation);

/** A new turn that can become part of the story as it is: it is being written, or the player decides whether to keep it. */
export const isNewTurn = (generation: Generation | null): boolean => generation !== null && generation.operation.operationKind === "append"
  && (generation.review?.summary.state === "pending" ? generation.review.summary.canKeep : generation.result.state !== "failed" && !isLeftOver(generation));

/** A saved turn whose structure was refused has its own preview in the review. */
export const showsPreview = (generation: Generation | null): generation is Generation => generation !== null
  && !(generation.origin === "hydrated_recovery" && generation.review?.summary.stage === "structure")
  && (isWriting(generation) || generation.narration !== "");

function previewStatus(generation: Generation, turnNumber: number): string {
  if (generationReviewTechnicalDiagnosticMessage(generation.snapshot?.continuityReviewDiagnostic) === "Retrying continuity review") return "Retrying continuity review";
  if (isLeftOver(generation) || generation.result.state === "failed") return `Turn ${turnNumber} was not finished`;
  if (!isWriting(generation)) return `Turn ${turnNumber} is not part of the story yet`;
  return `Writing Turn ${turnNumber}…`;
}

export interface StreamPreviewState {
  readonly generation: Generation | null;
  readonly turnNumber: number;
  readonly following: boolean;
  readonly illustrations: Readonly<StoryIllustrationState>;
  readonly picturesVisible: boolean;
}

export interface StreamPreview {
  readonly element: HTMLElement;
  update(state: StreamPreviewState): void;
  /** Draws text that is still waiting for the next frame. */
  flush(): void;
  dispose(): void;
}

/**
 * The turn that is being written. New text is added to what is there, so reading along stays calm,
 * and a picture takes its place beside its passage as soon as it is known.
 */
export function mountStreamPreview(document: Document, onText: () => void): StreamPreview {
  const element = make(document, "article", "story-generation-preview");
  element.dataset.storyGenerationPreview = "";
  element.tabIndex = -1;
  const head = make(document, "div", "story-generation-head");
  const status = statusLine(document, "story-generation-status");
  const follow = actionButton(document, "resume-generation-following", "Follow live", "secondary");
  const cancel = actionButton(document, "cancel-generation", "Cancel generation", "quiet");
  head.append(status, cancel);
  // A picture can be changed once its turn is accepted, so nothing is offered for it here.
  const text = mountScenePictures(document, () => undefined);
  // The finished turn is announced. Reading out every new word would talk over itself.
  text.element.setAttribute("aria-live", "off");
  const degraded = make(document, "p", "story-generation-degraded", "Connection is degraded; recovery monitoring remains active.");
  element.append(head, text.element);

  const view = document.defaultView;
  const framed = typeof view?.requestAnimationFrame === "function";
  const stream = createStoryStreamRenderer({
    scheduleFrame: (draw) => framed ? view!.requestAnimationFrame(() => draw()) : (draw(), 0),
    cancelFrame: (id) => { if (framed) view!.cancelAnimationFrame(id); },
    renderSafe: (narration) => draw({ narration }),
    onFollow: onText
  });
  let epoch = 0, jobId: string | null = null, drawn = "";
  let turn: ScenePicturesState["turn"] = { id: "", turnNumber: 0, narration: "", imageUrl: null };
  let shown: Pick<StreamPreviewState, "illustrations" | "picturesVisible"> | null = null;
  function draw(changes: Partial<ScenePicturesState["turn"]>): void {
    if (Object.entries(changes).some(([name, value]) => turn[name as keyof typeof turn] !== value)) turn = { ...turn, ...changes };
    if (shown) text.update({ turn, illustrations: shown.illustrations, visible: shown.picturesVisible, latest: false, writing: true });
  }

  return {
    element,
    update({ generation, turnNumber, following, illustrations, picturesVisible }) {
      shown = { illustrations, picturesVisible };
      const nextJob = generation?.jobId ?? null;
      if (nextJob !== jobId) {
        jobId = nextJob;
        drawn = "";
        stream.reset(++epoch);
        draw({ narration: "" });
      }
      if (!generation) return;
      draw({ turnNumber });
      element.dataset.generationFollowing = String(following);
      setText(status, previewStatus(generation, turnNumber));
      const writing = isWriting(generation);
      if (writing && !cancel.parentElement) head.append(cancel); else if (!writing) cancel.remove();
      if (writing && !following) { if (!follow.parentElement) status.after(follow); } else follow.remove();
      if (generation.transport.state === "degraded") { if (!degraded.parentElement) element.append(degraded); } else degraded.remove();
      // The server drops the partial text once the turn is complete. The words stay until the finished turn takes their place.
      const complete = generation.narration === "" && generation.snapshot?.status === "completed";
      if (generation.narration !== drawn && !complete) {
        drawn = generation.narration;
        // A retry begins its text again.
        if (drawn) stream.push(drawn, epoch); else { stream.reset(++epoch); draw({ narration: "" }); }
      }
    },
    flush: () => stream.flush(),
    dispose() { stream.dispose(); text.dispose(); }
  };
}
