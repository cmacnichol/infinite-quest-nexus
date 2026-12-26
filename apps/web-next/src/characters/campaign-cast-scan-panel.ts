import { watchCastScan, type CampaignCastApi } from "@infinite-quest/client-web";
import type { CastAutomaticScan, CastBoundary, CastDiscoveryStatus, CastBackfillRequest, CastBackfillRetry } from "@infinite-quest/contracts";
import { createButton, createField, holdControls, type ButtonKind } from "../ui/controls.js";
import { storyReading } from "./cast-story-reading.js";

export function castScanRecovery(discovery: CastDiscoveryStatus | null, boundary: number) {
  const messages: Record<NonNullable<NonNullable<CastDiscoveryStatus["firstGap"]>["diagnosticCode"]>, string> = {
    admission_unavailable: "The text provider could not be prepared.",
    provider_timeout: "The text provider timed out.",
    provider_failed: "The text provider failed.",
    invalid_output: "The text provider returned an invalid response.",
    output_limit: "The text provider reached its output limit before finishing. Set Maximum Output to 4,096 tokens or more, or choose another model, then try again.",
    runaway_output: "The model kept writing until its output limit and gave no usable answer. Choose another model for tracking, then try again.",
    source_requires_manual_scan: "This turn exceeds the automatic scan limit and requires manual review.",
    publication_failed: "The discovered characters could not be saved."
  };
  const gap = discovery?.firstGap;
  const start = discovery?.coverageStartTurn;
  let fromTurn: number | null = null, throughTurn: number | null = null;
  if (boundary > 0) {
    if (!start) { fromTurn = 1; throughTurn = boundary; }
    else if (gap && gap.turnNumber <= boundary) { fromTurn = gap.turnNumber; throughTurn = boundary; }
    else if (start > 1) { fromTurn = 1; throughTurn = Math.min(start - 1, boundary); }
  }
  return { fromTurn, throughTurn, diagnostic: gap?.diagnosticCode ? messages[gap.diagnosticCode] : null };
}

/** Copy for a request refused because the campaign's Character tracking is Off; null for any other failure. */
/** How long the scan's provider may take for one request; null when an older server did not say. */
export function castScanDeadlineText(requestTimeoutMs: number | undefined): string | null {
  if (!requestTimeoutMs) return null;
  const minutes = Math.round(requestTimeoutMs / 6000) / 10;
  return `Each request may run for up to ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}
export function castTrackingOffMessage(error: unknown): string | null {
  return (error as { domainCode?: string | null } | null)?.domainCode === "campaign_tracking_off" ? "Character tracking is Off for this campaign." : null;
}

/** Scan failure copy. An Off campaign is named plainly; only a real revision conflict asks for a refresh. */
export function castScanErrorMessage(error: unknown, action: "admission" | "update" = "update"): { text: string; conflict: boolean; discardPreview?: boolean } {
  const failure = error as { statusCode?: number; domainCode?: string | null };
  const trackingOff = castTrackingOffMessage(error);
  if (trackingOff) return { text: trackingOff, conflict: false, ...(action === "admission" ? { discardPreview: true } : {}) };
  if (action === "admission" && failure?.domainCode === "cast_discovery_disabled") return {
    text: "New history scans are disabled. Saved progress remains available.", conflict: false, discardPreview: true
  };
  if (action === "admission" && failure?.domainCode === "cast_discovery_unavailable") return {
    discardPreview: true,
    // The server says which provider setting stands in the way.
    text: `The scan cannot start. ${error instanceof Error ? error.message : "Check the text provider."}`, conflict: false
  };
  if (failure?.statusCode === 409) return { text: "The story or cast changed. Refresh scan before trying again.", conflict: true };
  return { text: `Could not update the scan. ${error instanceof Error ? error.message : "Please try again."}`, conflict: false };
}

export function renderCastScan(container: HTMLElement, options: {
  api: CampaignCastApi["scans"]; campaignId: string; authority: { revision: number; boundary: CastBoundary };
  data: Awaited<ReturnType<CampaignCastApi["scans"]["latest"]>>; discovery: CastDiscoveryStatus | null;
  readDiscovery(): Promise<CastDiscoveryStatus>; current(): boolean; generationActive(): boolean; refresh(scanId?: string): Promise<void>;
  dismissFailed?(): Promise<unknown>;
}) {
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "") => {
    const value = document.createElement(tag); value.textContent = text; return value;
  };
  const root = node("section"), feedback = node("p"); feedback.setAttribute("role", "status");
  const button = (label: string, action: () => void, disabled = false, kind: ButtonKind = "secondary") => createButton(document, label, { onClick: action, disabled, kind });
  let busy = false;
  async function run(action: () => Promise<unknown>, preview?: HTMLElement) {
    if (busy || !options.current()) return;
    busy = true;
    const release = holdControls(root); feedback.textContent = "Working…";
    let conflict = false;
    try {
      await action();
      if (options.current()) { feedback.textContent = ""; if (!preview) await options.refresh(); }
    } catch (error) {
      if (!options.current()) return;
      const message = castScanErrorMessage(error, preview ? "admission" : "update");
      // A dropped response can follow a successful Start. Keep its idempotency key for the retry.
      if (message.discardPreview) preview?.replaceChildren();
      conflict = message.conflict;
      feedback.textContent = message.text;
    } finally {
      busy = false;
      if (options.current() && !conflict) release();
    }
  }
  const scan = options.data.scan, enabled = options.data.capabilities.castBackfill;
  root.append(node("p", "Nexus reads your accepted turns and adds the characters it finds. Your own edits stay, and so do the characters already found if you cancel."));
  const reading = node("p"), readingAction = node("div"); readingAction.className = "cast-toolbar"; readingAction.hidden = true;
  reading.className = "cast-reading"; reading.setAttribute("aria-live", "polite");
  let shownReading = "";
  function showReading(state: CastAutomaticScan | undefined) {
    const view = storyReading(state, scan), key = JSON.stringify(view);
    if (key === shownReading) return;
    shownReading = key; reading.textContent = view?.text ?? ""; reading.hidden = !view;
    readingAction.hidden = !view?.action;
    readingAction.replaceChildren(...(view?.action ? [button(view.action, () => { void run(() => options.api.readEarlier(options.campaignId)); }, false, "primary")] : []));
  }
  showReading(options.data.automatic);
  root.append(reading, readingAction);
  // Turn ranges and tracking details are for a closer look. They are open where nothing starts by itself.
  const more = node("details"); more.className = "cast-scan-details"; more.open = Boolean(reading.hidden);
  more.append(node("summary", "Details, or choose turns yourself"));
  const automatic = node("p");
  automatic.setAttribute("aria-live", "polite");
  function showAutomatic(tracking: CastDiscoveryStatus | null) {
    const jobs = tracking?.automaticJobs;
    const text = jobs
      ? `Automatic character tracking: ${jobs.runningTurn === null ? "no turn running" : `processing turn ${jobs.runningTurn}`}. ${jobs.queued} queued · ${jobs.retryWait} waiting to retry · ${jobs.failed} failed · ${jobs.complete} complete.`
      : "Automatic character tracking status unavailable.";
    if (automatic.textContent !== text) automatic.textContent = text;
  }
  showAutomatic(options.discovery);
  more.append(automatic);
  const recovery = castScanRecovery(options.discovery, options.authority.boundary.turnNumber);
  if (options.discovery) {
    const { coverageStartTurn, trackedThroughTurn, firstGap } = options.discovery;
    if (coverageStartTurn === null) more.append(node("p", "Character tracking has not started."));
    else if (trackedThroughTurn !== null && trackedThroughTurn >= coverageStartTurn) more.append(node("p", `Tracked turns ${coverageStartTurn}–${trackedThroughTurn}.`));
    else more.append(node("p", `Tracking starts at turn ${coverageStartTurn}; no turns are complete yet.`));
    if (firstGap) more.append(node("p", `First tracking gap: turn ${firstGap.turnNumber} (${firstGap.status.replaceAll("_", " ")}).${recovery.diagnostic ? ` ${recovery.diagnostic}` : ""}`));
  }
  const dismissFailed = options.dismissFailed;
  if (dismissFailed && (options.discovery?.automaticJobs?.failed || options.discovery?.firstGap?.status === "failed")) {
    more.append(node("p", "Clearing failed turns removes them from this report. Their characters are not scanned, and no character is changed."),
      button("Clear failed turns", () => { void run(dismissFailed); }));
  }
  if (!enabled) root.append(node("p", "New history scans are disabled. Saved progress remains available."));
  if (scan) {
    const total = scan.throughTurn - scan.fromTurn + 1;
    root.append(node("h3", `Scan ${scan.status}`), node("p", `Turns ${scan.fromTurn}–${scan.throughTurn}: ${scan.completeTurns} of ${total} turns complete.`));
    if (scan.failedTurns) root.append(node("p", `${scan.failedTurns} failed turn${scan.failedTurns === 1 ? "" : "s"}.`));
    if (scan.pendingReviewCount) root.append(node("p", `${scan.pendingReviewCount} character matches need review. These are separate from scan failures.`));
    const actions = node("div"); actions.className = "cast-toolbar";
    const control = (action: "pause" | "resume" | "cancel") => { void run(() => options.api.control(options.campaignId, scan.id, action)); };
    if (["queued", "running"].includes(scan.status)) actions.append(button("Pause scan", () => control("pause")));
    if (scan.status === "paused") actions.append(button("Resume scan", () => control("resume"), !enabled));
    if (!["complete", "cancelled"].includes(scan.status)) actions.append(button("Cancel scan", () => control("cancel")));
    if (scan.firstFailedTurn && !(options.discovery?.firstGap?.turnNumber === scan.firstFailedTurn && options.discovery.firstGap.diagnosticCode === "source_requires_manual_scan")) {
      const retry: CastBackfillRetry = { turnNumber: scan.firstFailedTurn, expectedCastRevision: options.authority.revision,
        expectedBoundary: options.authority.boundary, idempotencyKey: crypto.randomUUID() };
      actions.append(button(`Retry turn ${scan.firstFailedTurn}`, () => {
        if (options.generationActive()) return;
        void run(() => options.api.retry(options.campaignId, scan.id, retry));
      }, !enabled || options.generationActive() || scan.status === "cancelled"));
    }
    root.append(actions);
  }
  if (enabled && (!scan || ["complete", "cancelled"].includes(scan.status)) && options.authority.boundary.turnNumber > 0) {
    more.append(node("p", "Choose one continuous range that touches existing tracking. Earlier turns outside the selected range will remain untracked."));
    const form = node("form"); form.className = "cast-toolbar";
    const from = createField(document, "From turn", { type: "number", required: true, value: String(recovery.fromTurn ?? 1) });
    const through = createField(document, "Through turn", { type: "number", required: true, value: String(recovery.throughTurn ?? options.authority.boundary.turnNumber) });
    from.id = "cast-scan-from"; through.id = "cast-scan-through";
    for (const input of [from, through]) { input.setAttribute("min", "1"); input.setAttribute("max", String(options.authority.boundary.turnNumber)); input.setAttribute("step", "1"); }
    if (recovery.fromTurn !== null) more.append(node("p", `Recommended range: turns ${recovery.fromTurn}–${recovery.throughTurn}. Preview checks saved progress before you start.`));
    else more.append(node("p", "All turns are tracked. You can still preview a selected range."));
    const preview = node("section"); preview.setAttribute("aria-label", "Scan preview");
    let request: CastBackfillRequest | null = null;
    for (const input of [from, through]) input.addEventListener("input", () => { request = null; preview.replaceChildren(); });
    form.append(from, through, createButton(document, "Preview scan", { submit: true }));
    form.addEventListener("submit", event => {
      event.preventDefault();
      request ??= { fromTurn: Number(from.value), throughTurn: Number(through.value), expectedBoundary: options.authority.boundary, idempotencyKey: crypto.randomUUID() };
      const submitted = request;
      void run(async () => {
        const result = await options.api.preview(options.campaignId, submitted);
        if (!options.current() || request !== submitted) return;
        preview.replaceChildren(node("h3", "Ready to scan"), node("p", `${result.turnCount} turn${result.turnCount === 1 ? "" : "s"}; ${result.estimatedChunkRequests} estimated request${result.estimatedChunkRequests === 1 ? "" : "s"}; ${result.completedTurns} turns already scanned.`),
          node("p", result.selection.kind === "model" ? `Text model: ${result.selection.modelId}.` : `Text preset: ${result.selection.slug}.`),
          node("p", "Provider usage may incur costs. This estimate excludes retries and is not a price quote."));
        if (result.factPolicy) preview.append(node("p", result.factPolicy === "outfit_v3"
          ? "Character tracking uses V3 and can include status observations and changes of clothes."
          : result.factPolicy === "sentence_v2"
          ? "Character tracking uses V2 and can include status observations."
          : "Character tracking uses strict V1. Status observations are unavailable."));
        const deadline = castScanDeadlineText(result.requestTimeoutMs);
        if (deadline) preview.append(node("p", deadline));
        if (result.manualScanTurns.length) preview.append(node("p", `Turns ${result.manualScanTurns.join(", ")} exceed the automatic scan limit. Review these characters manually.`));
        preview.append(button("Start scan", () => {
          if (!request || options.generationActive()) return;
          const startRequest = request;
          void run(async () => {
            const started = await options.api.start(options.campaignId, startRequest);
            if (options.current()) await options.refresh(started.id);
          }, preview);
        }, options.generationActive(), "primary"));
      }, preview);
    });
    more.append(form, preview);
  }
  root.append(more);
  if (options.generationActive()) root.append(node("p", "Finish or resolve the current generation before starting or retrying a scan."));
  root.append(feedback);
  const connection = node("p");
  connection.setAttribute("role", "status");
  root.append(connection);
  watchCastScan({
    scan, current: () => root.isConnected && options.current(), suspended: () => busy || document.hidden,
    readDiscovery: options.readDiscovery, readScan: id => options.api.get(options.campaignId, id),
    showAutomatic, showConnection: unavailable => {
      connection.textContent = unavailable ? "Live progress is temporarily unavailable. Retrying…" : "";
    },
    refresh: options.refresh,
    ...(options.data.automatic ? { reading: { read: () => options.api.latest(options.campaignId), show: showReading } } : {})
  });
  container.append(root, button("Refresh scan", () => { if (!busy) void options.refresh(); }));
}
