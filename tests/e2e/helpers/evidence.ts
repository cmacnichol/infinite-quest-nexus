import type { Locator, Page } from "@playwright/test";

const directoryVariables = [
  "CAST_SCREENSHOT_ROOT",
  "EDITOR_FINAL_EVIDENCE",
  "EDITOR_PHASE2_EVIDENCE",
  "LEGACY_UI_T24_EVIDENCE_DIR",
  "PLAYWRIGHT_EVIDENCE_DIRECTORY",
  "PLAYWRIGHT_LEGACY_PROVIDER_PRESET_SCREENSHOT_DIR",
  "READER_EVIDENCE_DIR",
  "SNAPSHOT_RECOVERY_SCREENSHOTS"
];

/** Screenshots are review evidence, not assertions, so tests take them only on request. */
export const evidenceEnabled = process.env.E2E_EVIDENCE === "1" || directoryVariables.some((name) => Boolean(process.env[name]));

/** Saves a screenshot when evidence is requested. Returns whether it saved one. */
export async function captureEvidence(
  target: Page | Locator,
  options: { path: string; fullPage?: boolean; animations?: "disabled" | "allow" }
): Promise<boolean> {
  if (!evidenceEnabled) return false;
  await target.screenshot(options);
  return true;
}
