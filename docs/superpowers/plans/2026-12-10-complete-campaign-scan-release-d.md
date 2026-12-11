# Complete Campaign Scan, Release D: Campaign Screen Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A user starts, watches, pauses and resumes a scan of the whole story from the campaign's settings, and can clear tracking data and start over, in Nexus and in Web-Next, with the same words and the same rules.

**Architecture:**
- Wording, button availability and number formatting live in one pure module in `packages/client-core/src/characters`. Both hosts and their tests read it.
- One shared DOM view, `mountTrackingScanSection`, lives beside `mountCharacterSettings` in `apps/web/src/character-editor` and is mounted by both hosts under the Characters settings, the way the tracking provider picker from Release A is.
- The view polls scan progress while a scan is not final. It holds no state the server does not hold: a reload shows the same screen.
- The legacy panel `renderLegacyCastScan` (`apps/web/src/campaign-cast-scan-panel.ts`) is replaced by a link to the new section, and its single-turn recovery helpers move to the new view.

**Tech Stack:** TypeScript ESM, Web Awesome controls with the Dusk theme in Web-Next, plain DOM in Nexus, Vitest with jsdom.

**Parent plan:** [Complete Campaign Scan](2026-12-10-complete-campaign-scan.md), Release D. **Needs:** Releases [A](2026-12-10-complete-campaign-scan-release-a.md), [B](2026-12-10-complete-campaign-scan-release-b.md) and [C](2026-12-10-complete-campaign-scan-release-c.md) merged.

## Rulings made while planning

1. **The section sits in the campaign's Characters settings**, below the tracking provider. It is the place a user already goes to change how tracking works.
2. **The section is shown whenever cast editing is on.** With the scan gate off, the scan controls are replaced by one sentence and **Clear tracking data** stays available.
3. **The scan dialog's provider defaults to the campaign's tracking provider**, then the story provider. Choosing another one applies to this scan only.
4. **Request budget is optional and empty by default.** The dialog shows the preview's estimate beside it.
5. **Follow is a tick box, on by default, shown only when the scan covers the story to its current turn.**
6. **Clear needs the campaign's name typed in**, compared after trimming and without case. It also needs the tick box "I downloaded a backup or do not need one".
7. **"Clear and scan whole story" is two requests made one after the other.** If the scan cannot start, the clear has still happened; the screen says so and leaves the scan dialog open.
8. **Polling:** every 5 seconds while a scan is `queued` or `running`, every 30 seconds while `paused`, and at `resumeAt` for a provider wait. Polling stops when the section is not visible (`document.hidden` or the settings view is closed).
9. **A notice is shown once per scan outcome per browser**, remembered in `localStorage` under the scan id. No server-side notification record.
10. **Words.** The user reads "Character tracking", "Scan whole story", "Clear tracking data", "Needs attention". Never "cast", "discovery", "backfill" or "job".

## Global Constraints

- **Same behaviour in both hosts.** Every rule is tested once in client-core and once per host as a mounting test.
- **No optimistic state.** After every action the view rereads progress.
- **Every write carries** `expectedCastRevision`, `expectedBoundary` and a fresh idempotency key; a `cast_revision_conflict` rereads and tells the user to try again.
- **Accessibility:** progress is a `role="progressbar"` with a text equivalent; status changes are announced in an `aria-live="polite"` region; dialogs trap focus and return it; destructive buttons are not the default action.
- **Style:** Dusk tokens and Web Awesome controls in Web-Next; existing Nexus classes in Nexus. Muted, story-first, no new accent colours.
- **Numbers** use the user's locale. Costs are shown only when the provider reported one, with the provider's own figure and no currency guess beyond what `reportedCost` carries today.
- **Commands:** as in the Release A plan, plus `pnpm --dir apps/web-next build` if that package has its own build.

## Review Focus

1. **Reload in every state:** no scan, queued, running, paused by the user, waiting for the provider, budget reached, tracking off, failed turns, complete, cancelled.
2. **A scan started in another tab** appears without a reload within one poll.
3. **Double click on Start, Resume, Retry and Clear** makes one request.
4. **The typed name** with different case and surrounding spaces is accepted; a different name keeps the button disabled.
5. **Clear succeeded, scan start failed.** The message says exactly that.
6. **A scan of 3,000 turns with 200 failed turns:** the list shows 50 and says how many more there are.
7. **Keyboard only**, and a screen reader's announcements for progress and for the end of a scan.
8. **Gate off:** no request to the scan endpoints is made.

## File structure

| File | Responsibility |
| --- | --- |
| Create `packages/client-core/src/characters/tracking-scan.ts` | Pure view model: labels, status text, available actions, estimates |
| Create `apps/web/src/character-editor/tracking-scan-view.ts` | Shared DOM view: progress, actions, scan dialog |
| Create `apps/web/src/character-editor/tracking-clear-dialog.ts` | Shared Clear dialog |
| Modify `apps/web/src/character-editor/character-settings-view.ts` | Slot for the section |
| Modify `apps/web/src/nexus.js`, `apps/web-next/src/settings/campaign-editor.ts` | Mount with each host's API and styles |
| Modify `apps/web/src/campaign-cast-scan-panel.ts`, `campaign-cast-panel.ts` | Replace the legacy panel with a link |
| Modify `apps/web-next/src/campaign-characters.ts`, Nexus campaign card | Status line |
| Modify `docs/player-guide/characters-and-stats.md`, `docs/runbooks/campaign-cast.md`, `CONTEXT.md` | Documentation and terms |

---

### Task 1: View model

**Files:**
- Create: `packages/client-core/src/characters/tracking-scan.ts`
- Test: create `tests/unit/tracking-scan-model.test.ts`

**Interfaces:**

```ts
import type { CastBackfillProgress, CastBackfillPreview } from "@infinite-quest/contracts";
export type TrackingScanAction = "start" | "pause" | "resume" | "raise_budget" | "retry_failed" | "cancel" | "clear";
export type TrackingScanView = Readonly<{
  heading: string;                 // "Scan whole story"
  status: string;                  // one sentence
  detail: string | null;           // second sentence: what the user can do
  percent: number | null;          // 0 to 100, null when there is no scan
  counts: string | null;           // "412 of 1,980 turns · 3 failed · 12 need attention"
  usage: string | null;            // "1,204 requests · 3.1M tokens"
  actions: readonly TrackingScanAction[];
  primary: TrackingScanAction | null;
  failedTurns: readonly { turnNumber: number; reason: string }[];
  moreFailedTurns: number;
  nextPollMs: number | null;
}>;
export function trackingScanView(input: { progress: CastBackfillProgress | null; scanEnabled: boolean; trackingLevel: "off" | "track" | "track_and_use";
  now: number; locale?: string }): TrackingScanView;
export function scanEstimateText(preview: CastBackfillPreview, locale?: string): string;
export function clearNameMatches(typed: string, campaignName: string): boolean;
export function scanOutcomeNotice(progress: CastBackfillProgress): { key: string; text: string; tone: "success" | "warning" } | null;
export function failedTurnReason(diagnosticCode: string | null): string;
```

**Status sentences** (exact text; tests assert them):

| State | `status` | `detail` |
| --- | --- | --- |
| No scan, tracking off | Character tracking is off for this campaign. | Turn it on above to scan the story. |
| No scan | The story has not been scanned. | A scan reads every turn and can take hours or days. You can keep playing. |
| `queued` | Waiting to start. | |
| `running` | Scanning turn {n} of {total}. | |
| `running`, following, caught up to within 3 turns | Keeping up with new turns. | |
| `paused` / `user` | Paused. | {k} new turns are waiting. *(only when following and k > 0)* |
| `paused` / `provider_wait` | The provider is not answering. Trying again at {time}. | Nothing is lost. You can try now. |
| `paused` / `budget` | Stopped at its limit of {n} requests. | Raise the limit to continue. |
| `paused` / `tracking_off` | Paused because Character tracking is off. | |
| `failed` | Finished, but {k} turns could not be read. | Retry them, or cancel to leave them out. |
| `complete` | The whole story has been scanned. | {k} items need attention. *(when k > 0)* |
| `cancelled` | The last scan was cancelled. | |

**Actions:** none → `start`, `clear`; `queued`/`running` → `pause`, `cancel`; `paused/user` and `paused/tracking_off` → `resume`, `cancel`; `provider_wait` → `resume` (labelled **Try now**), `pause`, `cancel`; `budget` → `raise_budget`, `cancel`; `failed` → `retry_failed`, `cancel`; `complete`/`cancelled` → `start`, `clear`. With `scanEnabled` false: only `clear`. `clear` is never offered while a scan is not final.

- [ ] **Step 1: Write the failing tests:** one `it.each` row per state above for `status`, `detail`, `actions` and `primary`; `percent` counts complete and failed turns over the total; `counts` and `usage` formatting in `en-US`; `nextPollMs` per ruling 8, with `resumeAt - now` clamped to 1 s–60 s for a provider wait; 60 failed turns give 50 rows and `moreFailedTurns: 10`; `clearNameMatches(" the long road ", "The Long Road")` is true and `"The Long"` is false; `scanOutcomeNotice` is non-null only for `complete` and `failed` and its key contains the scan id and status; `failedTurnReason` maps `provider_timeout`, `provider_failed`, `invalid_output`, `output_limit`, `source_requires_manual_scan` and an unknown code to plain sentences.
- [ ] **Step 2: Run.** Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Export every label as a constant (`TRACKING_SCAN_LABELS`).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(client-core): view model for the whole-story scan`

---

### Task 2: Progress and actions view

**Files:**
- Create: `apps/web/src/character-editor/tracking-scan-view.ts`
- Modify: `apps/web/src/character-editor/character-settings-view.ts`
- Test: create `tests/unit/tracking-scan-view.test.ts`

**Interfaces:**

```ts
export type TrackingScanPorts = Readonly<{
  latest(): Promise<CastBackfillProgress | null>;
  preview(request: CastBackfillRequest): Promise<CastBackfillPreview>;
  start(request: CastBackfillRequest & CastWriteBase): Promise<CastBackfillProgress>;
  control(scanId: string, action: "pause" | "resume" | "cancel", body?: { requestBudget: number | null }): Promise<CastBackfillProgress>;
  retryFailed(scanId: string, write: CastWriteBase): Promise<CastBackfillProgress>;
  writeBase(): Promise<{ expectedCastRevision: number; expectedBoundary: CastBoundary }>;
  providers(): Promise<readonly { id: string; name: string; type: string; enabled: boolean }[]>;
  campaign(): { id: string; name: string; trackingLevel: "off" | "track" | "track_and_use"; trackingProviderProfileId: string | null; activeTurnNumber: number };
  exportUrl(): string;                         // GET /api/v1/campaigns/:id/export
  openNeedsAttention(): void;
  notify(text: string, tone: "success" | "warning"): void;
  scanEnabled: boolean;
}>;
export function mountTrackingScanSection(container: HTMLElement, ports: TrackingScanPorts, clear: TrackingClearPorts): { refresh(): Promise<void>; destroy(): void };
```

- [ ] **Step 1: Write the failing jsdom tests** with fake ports and fake timers:
  - Renders the sentence, bar and buttons for a running scan; the bar has `aria-valuenow`.
  - **Pause** calls `control(id, "pause")` once on a double click, disables the buttons until the reply, then rereads.
  - Polls after 5 s while running; stops after `destroy()`; does not poll while `document.hidden`.
  - A `cast_revision_conflict` shows "The campaign changed. Try again." and rereads.
  - The failed-turn list shows turn number and reason, and "and 10 more".
  - `complete` with pending review items shows a **Needs attention** link that calls `openNeedsAttention`.
  - `notify` is called once for a scan that completes while the view is open, and not again after a remount (the key is in `localStorage`).
  - With `scanEnabled: false`, `latest` is never called and the text is "Scanning the whole story is not turned on for this server."
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Reuse `castScanErrorMessage` and `castTrackingOffMessage` from the legacy panel; move them into this file and re-export from the old path.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(characters): progress and controls for the whole-story scan`

---

### Task 3: Scan dialog

**Files:**
- Modify: `apps/web/src/character-editor/tracking-scan-view.ts`
- Test: `tests/unit/tracking-scan-view.test.ts`

**Fields, in order:**
1. **Provider** — select; options from `trackingProviderView` (Release A); help: "This provider reads the story for this scan. New turns keep using the campaign's tracking provider."
2. **Turns** — "Whole story (turns 1 to {n})" by default; a disclosure **Only part of the story** with *From* and *To*.
3. **Keep up with new turns** — tick box, on; hidden for a partial range.
4. **Stop after** — optional number of requests, with help "Leave empty for no limit."
5. **Matching** — read-only line showing the campaign's setting; when it is not *Automatic when confident*: "Careful matching will send most of the story to Needs attention. You can change this above."
6. **Estimate** — from `preview`: turns, requests, the provider's deadline, and "This can take hours or days."

**Rules:** the preview is requested when the dialog opens and again 400 ms after the provider or range changes; **Start scan** is disabled until a preview for the current fields has arrived and reports at least one turn; a preview error is shown in the dialog and keeps the button disabled; `start` sends `providerProfileId` only when it differs from what the server would choose.

- [ ] **Step 1: Write the failing tests:** default field values; preview debounce; start payload for the default case and for a partial range with a budget; the follow box disappears for a partial range; the Careful matching warning; an unusable provider error text; focus returns to **Scan whole story** on close.
- [ ] **Step 2 to 4: Run, implement, run.**
- [ ] **Step 5: Commit** `feat(characters): dialog to start a whole-story scan`

---

### Task 4: Clear dialog

**Files:**
- Create: `apps/web/src/character-editor/tracking-clear-dialog.ts`
- Test: create `tests/unit/tracking-clear-dialog.test.ts`

**Interfaces:**

```ts
export type TrackingClearPorts = Readonly<{
  preview(): Promise<CastTrackingClearPreview>;
  clear(request: CastTrackingClearRequest): Promise<CastTrackingClearResult>;
}>;
export function openTrackingClearDialog(host: HTMLElement, options: { campaignName: string; exportUrl: string; ports: TrackingClearPorts;
  onCleared(result: CastTrackingClearResult, thenScan: boolean): void }): { close(): void };
```

**Content, in order:**
- Heading **Clear tracking data**.
- "This removes what Character tracking learned from the story so it can be read again."
- Two lists from the preview. **Removed:** {n} tracked facts; {n} automatic matches; {n} items in Needs attention; the scan in progress *(when any)*. **Kept:** {n} characters with their names and aliases; your edits; {n} matches you confirmed; {n} items you dismissed; {n} Non-character rules; photos.
- "Until the story is scanned again, the story uses less character detail."
- "The saved provider answers are deleted. Scanning again is paid for again."
- When `copiedHistory`: "This campaign was copied or imported. Details you accepted before that are removed too."
- **Download a backup** — a link to `exportUrl` with `download`.
- Tick box: "I downloaded a backup or do not need one."
- Text field: "Type the campaign's name to confirm."
- Buttons: **Cancel** (default), **Clear**, **Clear and scan whole story**. The last two are enabled only with the box ticked and the name matching.

- [ ] **Step 1: Write the failing tests:** buttons disabled until both conditions hold; counts from the preview appear; the copied-history sentence only when flagged; one request on a double click; `cast_generation_active` shows "Wait for the current turn to finish, then try again."; `onCleared(result, true)` for the second button; Escape closes and returns focus.
- [ ] **Step 2 to 4: Run, implement, run.**
- [ ] **Step 5: Wire it in `mountTrackingScanSection`:** the `clear` action opens it; `onCleared(_, true)` opens the scan dialog with defaults and starts it; if that start fails, show "Tracking data was cleared. The scan did not start: {reason}" and leave the dialog open. Add a test for that path.
- [ ] **Step 6: Commit** `feat(characters): dialog to clear tracking data`

---

### Task 5: Hosts

**Files:**
- Modify: `apps/web/src/nexus.js` (`showCampaignCharacterSettings`), `apps/web-next/src/settings/campaign-editor.ts`, `apps/web-next/src/campaign-editor-api.ts`
- Modify: `apps/web/src/campaign-cast-panel.ts`, `apps/web/src/campaign-cast-scan-panel.ts`
- Modify: styles in `apps/web/src` and `apps/web-next/src/campaign-characters.css`
- Test: `tests/unit/management-ui.test.ts`, `tests/unit/web-next-campaign-editor.test.ts`, `tests/unit/campaign-cast-scan-recovery.test.ts`

- [ ] **Step 1: Write the failing mounting tests** for each host: the section appears under the tracking provider when cast editing is on; it is absent when editing is off; the ports call the right client methods (`scans.latest`, `scans.preview`, `scans.start`, `scans.control`, `scans.retryFailed`, `tracking.clearPreview`, `tracking.clear`); `scanEnabled` comes from the capability the cast list already returns (`capabilities.backfill`; confirm the name in `campaign-cast-routes.ts`).
- [ ] **Step 2: Implement the Nexus host**, then the Web-Next host with Web Awesome `wa-dialog`, `wa-progress-bar`, `wa-button`, `wa-select`, `wa-checkbox`, `wa-input`. Keep the view's DOM host-neutral: it asks a small `controls` factory for each element, as the existing shared character views do. Confirm how `character-settings-view.ts` gets host controls and follow it.
- [ ] **Step 3: Replace the legacy panel.** `renderLegacyCastScan` becomes one line with a link, "Scan the whole story from the campaign's Characters settings", and keeps its single-turn **Retry turn** for a failed scan until the new section is confirmed in use; then delete it. Update `campaign-cast-scan-recovery.test.ts`.
- [ ] **Step 4: Run** the three test files, `pnpm check`, and build both web apps.
- [ ] **Step 5: Look at it.** Start the dev server with a seeded campaign, open the section in Nexus and Web-Next, in light and dark, at 375 px and at desktop width, and step through every state in *Review Focus* item 1 with a fake provider. Fix what reads badly.
- [ ] **Step 6: Commit** `feat(web): whole-story scan and clear in campaign settings`

---

### Task 6: Status line and notices

**Files:**
- Modify: `apps/web-next/src/campaign-characters.ts`, the Nexus campaign card (`nexus.js`, near `campaign-card`), `packages/client-core/src/characters/tracking-scan.ts`
- Test: `tests/unit/web-next-campaign-characters.test.ts`, `tests/unit/management-ui.test.ts`, `tests/unit/tracking-scan-model.test.ts`

**Rules:**
- The Characters screen shows one line above the list while a scan is not final or ended `failed`: `trackingScanView(...).status`, with a link **Open scan** to the settings section. It uses the discovery status the screen already reads if that carries the scan; otherwise one `scans.latest` call on load. No polling on this screen beyond what it already does.
- The campaign card shows a short form: "Scanning · 41%", "Scan paused", "Scan needs attention". Only when the campaign list response can carry it without one request per campaign. If it cannot, add `scan: { status, percent } | null` to the campaign summary in one query in `world-repository.ts`, or leave the card out and say so in the plan's gaps.
- The outcome notice from Task 2 is also raised from the Characters screen, with the same `localStorage` key, so it shows once wherever the user is.

- [ ] **Step 1 to 4: Failing tests, run, implement, run.**
- [ ] **Step 5: Commit** `feat(web): show a running scan on the Characters screen`

---

### Task 7: Documentation and rehearsal

**Files:**
- Modify: `docs/player-guide/characters-and-stats.md`, `docs/nexus-guide` page for campaign settings, `docs/runbooks/campaign-cast.md`, `docs/runbooks/deployment.md`, `CONTEXT.md`

- [ ] **Step 1: Player guide.** *Scan the whole story*: when to use it, choosing a provider, what it costs, playing meanwhile, each pause and what to do, failed turns, Needs attention afterwards. *Clear tracking data*: what goes, what stays, backup first.
- [ ] **Step 2: `CONTEXT.md`.** Add **Whole-story scan** and **Clear tracking data** with their forbidden synonyms; note that "history scan" and "backfill" are internal names for the same record.
- [ ] **Step 3: Runbook.** Replace the legacy panel text. Add the enabling checklist for `CAST_BACKFILL_ENABLED`.
- [ ] **Step 4: Rehearsal, before the gate is turned on anywhere.** On the non-production deployment, with a copy of a long campaign and a real slow provider profile:
  1. Set the tracking provider. Start a whole-story scan with a budget below what it needs.
  2. Let it reach the budget; raise it.
  3. Disable the provider for 15 minutes; confirm the wait and the automatic resume.
  4. Restart the worker and the API during a request.
  5. Play five turns; rewind two; correct one scanned turn.
  6. Let it finish; work through Needs attention.
  7. Download a backup; **Clear and scan whole story**; compare characters before and after.
  Record requests, tokens, duration and every surprise in the runbook.
- [ ] **Step 5: Run** `pnpm --dir docs build`.
- [ ] **Step 6: Commit** `docs: whole-story scan and clearing tracking data`

---

## Verification before merge

- [ ] `pnpm check`, `pnpm test`, the integration suite and both web builds pass.
- [ ] Every state in *Review Focus* item 1 was looked at in both hosts.
- [ ] The rehearsal in Task 7 was run, or the report says plainly that it was not and the gate stays off.

## Known gaps

- **No email or push notice** when a scan ends; only the in-app notice.
- **No per-scan automation switch** (Flesh out and photos stay off during a scan).
- **No cost estimate in money** before a scan; only requests.
- **The campaign card status** depends on Task 6's finding.
