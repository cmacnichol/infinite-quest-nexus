import {
  generationDiagnosticPresentation, generationProviderFailurePresentation, generationResponseFormatPresentation, generationReviewPresentation,
  type CampaignProjection
} from "@infinite-quest/client-core";
import { actionButton, make } from "../dom.js";
import { narrationLines } from "../narration.js";
import { isWriting } from "./stream-preview.js";
import type { ButtonKind } from "../../ui/controls.js";

type Generation = NonNullable<CampaignProjection["generation"]>;

export interface RecoveryState {
  readonly generation: Generation | null;
  readonly decisionInFlight: boolean;
  readonly decisionError: string | null;
}

export interface Recovery {
  readonly element: HTMLElement;
  /** False when there is nothing to show. */
  update(state: RecoveryState): boolean;
}

function detailList(document: Document, label: string, lines: readonly string[]): HTMLElement {
  const list = make(document, "ul", "story-recovery-details");
  list.setAttribute("aria-label", label);
  for (const line of lines) list.append(make(document, "li", "", line));
  return list;
}

function draw(document: Document, element: HTMLElement, generation: Generation, state: RecoveryState): void {
  const add = (...parts: HTMLElement[]) => element.append(...parts);
  const text = (value: string, className = "") => make(document, "p", className, value);
  const { review } = generation;
  const detail = review?.detail.state === "loaded" ? review.detail.value : null;
  const diagnostic = generation.snapshot?.diagnostic ?? generation.hydratedGeneration?.diagnostic;
  const reviewView = review !== null ? generationReviewPresentation(review.summary, diagnostic, detail)
    : generation.unsupportedReviewVersion === null ? null : generationReviewPresentation({ version: generation.unsupportedReviewVersion });

  if (reviewView !== null) {
    add(make(document, "h2", "", reviewView.state === "review" ? "This turn needs your review" : "Generation review unavailable"), text(reviewView.message, "story-recovery-diagnostic"));
    if (detail) {
      add(detailList(document, "Review findings", [
        ...(detail.validationIssues ?? []).map((issue) => issue.code === "missing_array" ? `The response omitted ${issue.field}; an array is required.`
          : issue.code === "expected_string_item" ? `${issue.field} must contain text entries.` : `The response has an invalid ${issue.field} shape.`),
        ...detail.findings.map((finding) => finding.message)
      ]));
      if (detail.narration !== null) {
        const preview = make(document, "article", "story-review-preview");
        preview.dataset.storyReviewPreview = "";
        const prose = make(document, "div", "story-prose");
        prose.append(...narrationLines(detail.narration).map((line) => make(document, "p", "story-narration", line)));
        preview.append(make(document, "h3", "", "Saved turn preview"), prose);
        if (detail.choices.length) preview.append(detailList(document, "Saved choices", detail.choices));
        add(preview);
      }
    } else if (review?.detail.state === "loading") add(text("Loading the saved preview…"));
    else if (review?.detail.state === "failed") add(text("The saved preview could not be loaded. Reload the generation status to try again.", "story-recovery-diagnostic"));

    const decisions = make(document, "div", "story-review-decisions");
    const decide = (offered: boolean, action: string, label: string, kind: ButtonKind, description: string) => {
      if (!offered) return;
      const button = actionButton(document, action, label, kind);
      button.disabled = state.decisionInFlight;
      decisions.append(button, text(description));
    };
    decide(reviewView.canKeep, "keep-generation-review", "Keep this turn", "primary", reviewView.keepDescription);
    decide(reviewView.canRetry, "retry-generation-review", review?.summary.technicalDiagnostic ? "Retry continuity review" : "Continue with retry", "secondary", reviewView.retryDescription);
    decide(reviewView.canRepairFormat, "repair-format-generation-review", "Repair fact formatting", "secondary", reviewView.repairDescription || "");
    if (state.decisionInFlight) decisions.append(text("Saving your decision…"));
    if (state.decisionError) decisions.append(text(state.decisionError, "story-recovery-diagnostic"));
    if (reviewView.retryFailure) decisions.append(text(reviewView.retryFailure, "story-recovery-diagnostic"));
    if (decisions.childElementCount) add(decisions);
  }

  const failed = generation.result.state === "failed" || generation.origin === "hydrated_recovery";
  const responseFormat = generationResponseFormatPresentation(generation.snapshot?.responseFormat ?? generation.hydratedGeneration?.responseFormat);
  const formatRecovery = failed && reviewView === null ? responseFormat?.recovery : undefined;
  const presentation = diagnostic ? generationDiagnosticPresentation(diagnostic) : null;
  if (reviewView === null) {
    add(make(document, "h2", "", failed ? "Story generation needs attention" : "Story generation in progress"),
      text(formatRecovery?.message ?? (failed ? "Try again when the text provider is ready." : "The accepted story remains unchanged until completion.")));
    const failure = generation.snapshot?.failureDiagnostic ?? generation.hydratedGeneration?.failureDiagnostic;
    if (failed && failure) {
      add(text(failure.message, "story-recovery-diagnostic"));
      const provider = generationProviderFailurePresentation(failure.providerFailure, Date.now(), {
        parseTimestamp: (value) => Date.parse(value), formatTimestamp: (value) => new Date(value).toLocaleString()
      });
      if (provider?.details.length) add(detailList(document, "Provider failure details", provider.details));
    }
    if (presentation && !formatRecovery) {
      add(text(presentation.message, "story-recovery-diagnostic"));
      if (presentation.details.length) add(detailList(document, "Safe generation context details", presentation.details));
    }
  }
  if (responseFormat !== null) {
    const format = make(document, "section", "story-response-format");
    format.dataset.storyResponseFormat = "";
    format.append(make(document, "h3", "", responseFormat.heading), detailList(document, "Saved response format details", responseFormat.details));
    add(format);
  }

  const actions = make(document, "div", "story-generation-actions");
  const unavailable = generation.result.state === "unavailable";
  if (generation.monitoring === "detached" && reviewView === null && !formatRecovery) actions.append(actionButton(document, "resume-generation", "Resume monitoring", "primary"));
  if (reviewView === null && (unavailable || (failed && (formatRecovery?.retryable ?? presentation?.retryable ?? true)))) {
    actions.append(actionButton(document, "retry-generation", unavailable ? "Load accepted result" : "Retry generation", "primary"));
  }
  if (generation.result.state === "pending") actions.append(actionButton(document, "cancel-generation", "Cancel generation"));
  if (failed) actions.append(actionButton(document, "discard-generation", presentation?.discardLabel ?? "Discard generation job", "danger"));
  if (actions.childElementCount) add(actions);
}

/** What the player has to know or decide about a turn that did not simply finish. */
export function mountRecovery(document: Document): Recovery {
  const element = make(document, "section", "story-recovery");
  element.dataset.storyRecovery = "";
  element.setAttribute("role", "status");
  element.setAttribute("aria-live", "polite");
  let drawn = "";
  return {
    element,
    update(state) {
      const { generation } = state;
      if (generation === null || isWriting(generation)) { drawn = ""; element.replaceChildren(); return false; }
      // New text does not concern this panel, so it stays as it is while a turn streams.
      const { narration: _narration, ...shown } = generation;
      const signature = JSON.stringify([shown, state.decisionInFlight, state.decisionError]);
      if (signature === drawn) return true;
      drawn = signature;
      const active = document.activeElement as HTMLElement | null;
      const focused = active && element.contains(active) ? active.dataset.action : undefined;
      element.replaceChildren();
      draw(document, element, generation, state);
      if (focused) element.querySelector<HTMLElement>(`[data-action="${focused}"]`)?.focus({ preventScroll: true });
      return true;
    }
  };
}
