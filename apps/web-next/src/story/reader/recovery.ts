import {
  generationDiagnosticPresentation, generationFailurePresentation, generationProviderFailurePresentation, generationResponseFormatPresentation,
  generationReviewPresentation,
  type CampaignProjection
} from "@infinite-quest/client-core";
import { actionButton, make } from "../dom.js";
import { failureSettingLink, technicalDetails } from "../failure-parts.js";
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

function draw(document: Document, element: HTMLElement, generation: Generation, state: RecoveryState, detailsOpen: boolean): void {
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

  const { result } = generation;
  const unavailable = result.state === "unavailable";
  const failed = !unavailable && (result.state === "failed" || generation.origin === "hydrated_recovery");
  const failureDiagnostic = generation.snapshot?.failureDiagnostic ?? generation.hydratedGeneration?.failureDiagnostic;
  const format = generation.snapshot?.responseFormat ?? generation.hydratedGeneration?.responseFormat;
  const refusal = result.state === "failed" ? result.retryRefusal ?? null : null;
  const time = { parseTimestamp: (value: string) => Date.parse(value), formatTimestamp: (value: string) => new Date(value).toLocaleString() };
  const failure = failed && reviewView === null ? generationFailurePresentation({
    status: generation.snapshot?.status ?? generation.hydratedGeneration?.status ?? null,
    failureDiagnostic, diagnostic, responseFormat: format, retryRefusal: refusal?.statusCode ?? null
  }, Date.now(), time) : null;

  if (failure) {
    add(make(document, "h2", "", "This turn was not finished"), text(failure.cause, "story-failure-cause"), text(failure.nextStep));
    if (failure.setting) add(failureSettingLink(document, failure.setting, generation.campaignId));
  } else if (unavailable && reviewView === null) {
    add(make(document, "h2", "", "This turn is finished"), text("The page could not load it.", "story-failure-cause"), text("Load it again."));
  } else if (reviewView === null) {
    add(make(document, "h2", "", "Story generation in progress"), text("The accepted story remains unchanged until completion."));
  }

  const actions = make(document, "div", "story-generation-actions");
  if (generation.monitoring === "detached" && reviewView === null && !failed && !unavailable) actions.append(actionButton(document, "resume-generation", "Resume monitoring", "primary"));
  if (reviewView === null && (unavailable || failure?.retryable)) actions.append(actionButton(document, "retry-generation", unavailable ? "Load the turn" : "Try again", "primary"));
  if (result.state === "pending" && !failed) actions.append(actionButton(document, "cancel-generation", "Cancel generation"));
  if (failed) actions.append(actionButton(document, "discard-generation", failure?.discardLabel ?? "Discard this attempt", "danger"));
  if (actions.childElementCount) add(actions);

  const context = diagnostic ? generationDiagnosticPresentation(diagnostic).details : [];
  const provider = failed && failureDiagnostic ? generationProviderFailurePresentation(failureDiagnostic.providerFailure, Date.now(), time)?.details ?? [] : [];
  const savedFormat = generationResponseFormatPresentation(format);
  const httpStatus = failed ? failureDiagnostic?.providerFailure?.httpStatus ?? null : null;
  const correlationId = refusal?.correlationId ?? (unavailable ? result.correlationId : null);
  add(technicalDetails(document, [
    `Attempt ID: ${generation.jobId}`,
    ...(correlationId ? [`Correlation ID: ${correlationId}`] : []),
    ...(failed && failureDiagnostic ? [`Recorded failure: ${failureDiagnostic.code}.`] : []),
    ...(diagnostic ? [`Recorded context: ${diagnostic.code}.`] : []),
    ...(httpStatus === null ? [] : [`Answer of the text provider: HTTP ${httpStatus}.`]),
    ...provider,
    ...context,
    ...(savedFormat ? [`${savedFormat.heading}.`, ...savedFormat.details] : [])
  ], detailsOpen));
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
      const detailsOpen = element.querySelector<HTMLDetailsElement>("[data-technical-details]")?.open ?? false;
      element.replaceChildren();
      draw(document, element, generation, state, detailsOpen);
      if (focused) element.querySelector<HTMLElement>(`[data-action="${focused}"]`)?.focus({ preventScroll: true });
      return true;
    }
  };
}
