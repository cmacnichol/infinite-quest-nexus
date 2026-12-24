import type { CharacterProfile, CharacterProfileOrganizationResult } from "@infinite-quest/contracts";
import { GENERATION_LOCK_REASON, WORLD_PROFILE_FIELDS } from "@infinite-quest/client-core";
import { createButton, createCheckbox, type ButtonControl, type CheckControl } from "../ui/controls.js";

/** The organizer's proposal with the profile and revision it was made against. */
export type OrganizeResult = CharacterProfileOrganizationResult & { name: string; current: CharacterProfile; revision: number };

type Value = string | string[] | undefined;
const valueAt = (profile: unknown, path: string) => path.split(".").reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], profile) as Value;
const hasValue = (value: Value) => Array.isArray(value) ? value.length > 0 : Boolean(String(value ?? "").trim());
const valueText = (value: Value) => Array.isArray(value) ? value.join("; ") : String(value ?? "") || "(empty)";
const lockMessage = () => GENERATION_LOCK_REASON;

/** Whether the organizer has anything to work from: a profile field with a value, or the character's legacy text. */
export function canOrganize(profile: CharacterProfile, legacyText = ""): boolean {
  return Boolean(legacyText.trim()) || WORLD_PROFILE_FIELDS.some(({ path }) => hasValue(valueAt(profile, path)));
}

/** The profile with the chosen paths replaced by the proposed values. */
function withProposals(current: CharacterProfile, candidate: CharacterProfile, paths: string[]): CharacterProfile {
  const next = structuredClone(current) as unknown as Record<string, unknown>;
  for (const path of paths) {
    const keys = path.split("."), last = keys.pop()!;
    let target = next;
    for (const key of keys) target = (target[key] ??= {}) as Record<string, unknown>;
    const value = valueAt(candidate, path);
    target[last] = Array.isArray(value) ? [...value] : value ?? "";
  }
  return next as unknown as CharacterProfile;
}

/**
 * "Organize with AI" for the Starting Character: asks for evidence-backed field assignments, shows them in `host`,
 * and applies only the ticked ones through `apply`. Nothing changes until Apply; `checkLock` resolves true while a generation is active.
 * `setLocked` shows a generation on the action. An open proposal stays, and Apply reads the lock again.
 */
export function organizeProfileAction(options: {
  organize(): Promise<OrganizeResult>;
  apply(profile: CharacterProfile, revision: number, result: OrganizeResult): Promise<void>;
  checkLock(): Promise<boolean>;
  host: HTMLElement;
}): { action: ButtonControl; setLocked(locked: boolean): void } {
  const { host } = options, doc = host.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "") => { const node = doc.createElement(tag); node.textContent = text; return node; };
  const action = createButton(doc, "Organize with AI");
  const status = el("p"); status.setAttribute("role", "status");
  const review = el("section"); review.className = "profile-organize-review"; review.hidden = true;
  const reason = el("p");
  host.replaceChildren(status, reason, review);
  let busy = false, locked = false;
  function showState() {
    action.disabled = busy || locked; action.title = locked ? lockMessage() : "";
    // The status may already give the reason, after a refused Organize or Apply.
    reason.textContent = locked && !status.textContent!.includes(lockMessage()) ? lockMessage() : "";
  }
  const report = (message: string) => { status.textContent = message; showState(); };
  const busyState = (value: boolean) => { busy = value; showState(); };
  const close = () => { review.replaceChildren(); review.hidden = true; };

  function show(result: OrganizeResult): boolean {
    const heading = el("h3", "Proposed changes"); heading.tabIndex = -1;
    review.replaceChildren(heading);
    for (const { path, label } of WORLD_PROFILE_FIELDS) {
      const proposed = valueAt(result.candidate, path), existing = valueAt(result.current, path);
      if (!hasValue(proposed) && !hasValue(existing)) continue;
      const check = createCheckbox(doc, "", hasValue(proposed)); check.setAttribute("data-profile-path", path);
      const sources = (result.evidence ?? []).filter(entry => entry.path === path).map(entry => `${entry.source}: “${entry.quote}”`).join(" · ");
      check.append(el("strong", label), el("code", `Existing: ${valueText(existing)}`), el("code", `Proposed: ${valueText(proposed)}`));
      if (sources) check.append(el("span", sources));
      review.append(check);
    }
    const boxes = [...review.querySelectorAll<CheckControl>("[data-profile-path]")];
    if (!boxes.length) { close(); report("Nothing to organize: the profile has no notes or story details to assign."); return false; }
    const notices = [...result.conflicts, ...result.warnings, ...result.unassignedText.map(text => `Unassigned: ${text}`)];
    if (notices.length) review.append(el("p", notices.join("\n")));
    const apply = createButton(doc, "Apply selected", { kind: "primary" }), cancel = createButton(doc, "Cancel");
    const sync = () => { apply.disabled = !boxes.some(box => box.checked); };
    for (const box of boxes) box.addEventListener("change", sync);
    sync();
    cancel.onclick = () => { if (!busy) { close(); report(""); } };
    apply.onclick = async () => {
      if (busy) return;
      busyState(true); apply.disabled = true;
      try {
        if (await options.checkLock()) { report(`Proposals are kept. ${lockMessage()}`); return; }
        const paths = boxes.filter(box => box.checked).map(box => box.getAttribute("data-profile-path")!);
        await options.apply(withProposals(result.current, result.candidate, paths), result.revision, result);
        close(); report("Applied the selected proposals.");
      } catch (error) { report(error instanceof Error ? error.message : "Could not apply the proposals."); }
      finally { busyState(false); sync(); }
    };
    review.append(apply, cancel); review.hidden = false;
    return true;
  }

  action.addEventListener("click", async () => {
    if (busy) return;
    busyState(true); close(); report("");
    try {
      if (await options.checkLock()) { report(lockMessage()); return; }
      report("Organizing supplied facts into targeted profile fields…");
      const result = await options.organize();
      if (show(result)) {
        report("Review the evidence-backed proposals before applying them.");
        // The review opens under the page header; focus moves to it so a narrow screen shows it.
        review.querySelector<HTMLElement>("h3")?.focus();
      }
    } catch (error) { report(error instanceof Error ? error.message : "Could not organize this character."); }
    finally { busyState(false); }
  });
  return { action, setLocked(value) {
    locked = value;
    if (!locked && status.textContent!.includes(lockMessage())) status.textContent = "";
    showState();
  } };
}
