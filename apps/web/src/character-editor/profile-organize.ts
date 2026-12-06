import type { CharacterProfile, CharacterProfileOrganizationResult } from "@infinite-quest/contracts";
import { generationLockReason, type CharacterPolicyContext } from "../../../../packages/client-core/src/characters/field-policy.js";
import { WORLD_PROFILE_FIELDS } from "../../../../packages/client-core/src/characters/profile-fields.js";

/** The organizer's proposal with the profile and revision it was made against. */
export type OrganizeResult = CharacterProfileOrganizationResult & { name: string; current: CharacterProfile; revision: number };

type Value = string | string[] | undefined;
const valueAt = (profile: unknown, path: string) => path.split(".").reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], profile) as Value;
const hasValue = (value: Value) => Array.isArray(value) ? value.length > 0 : Boolean(String(value ?? "").trim());
const valueText = (value: Value) => Array.isArray(value) ? value.join("; ") : String(value ?? "") || "(empty)";
const lockMessage = () => generationLockReason({ generationActive: true } as CharacterPolicyContext)!;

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
 */
export function organizeProfileAction(options: {
  organize(): Promise<OrganizeResult>;
  apply(profile: CharacterProfile, revision: number, result: OrganizeResult): Promise<void>;
  checkLock(): Promise<boolean>;
  host: HTMLElement;
}): HTMLButtonElement {
  const { host } = options, doc = host.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "") => { const node = doc.createElement(tag); node.textContent = text; return node; };
  const action = el("button", "Organize with AI");
  action.type = "button";
  const status = el("p"); status.setAttribute("role", "status");
  const review = el("section"); review.className = "profile-organize-review"; review.hidden = true;
  host.replaceChildren(status, review);
  let busy = false;
  const report = (message: string) => { status.textContent = message; };
  const busyState = (value: boolean) => { busy = value; action.disabled = value; };
  const close = () => { review.replaceChildren(); review.hidden = true; };

  function show(result: OrganizeResult) {
    review.replaceChildren(el("h3", "Proposed changes"));
    for (const { path, label } of WORLD_PROFILE_FIELDS) {
      const proposed = valueAt(result.candidate, path), existing = valueAt(result.current, path);
      if (!hasValue(proposed) && !hasValue(existing)) continue;
      const row = el("div"), check = el("input"), caption = el("label");
      check.type = "checkbox"; check.checked = hasValue(proposed); check.setAttribute("data-profile-path", path);
      const sources = (result.evidence ?? []).filter(entry => entry.path === path).map(entry => `${entry.source}: “${entry.quote}”`).join(" · ");
      caption.append(el("strong", label), el("code", `Existing: ${valueText(existing)}`), el("code", `Proposed: ${valueText(proposed)}`));
      if (sources) caption.append(el("span", sources));
      row.append(check, caption); review.append(row);
    }
    const notices = [...result.conflicts, ...result.warnings, ...result.unassignedText.map(text => `Unassigned: ${text}`)];
    if (notices.length) review.append(el("p", notices.join("\n")));
    const apply = el("button", "Apply selected"), cancel = el("button", "Cancel");
    apply.type = cancel.type = "button";
    cancel.onclick = () => { if (!busy) { close(); report(""); } };
    apply.onclick = async () => {
      if (busy) return;
      busyState(true); apply.disabled = true;
      try {
        if (await options.checkLock()) { report(`Proposals are kept. ${lockMessage()}`); return; }
        const paths = [...review.querySelectorAll<HTMLInputElement>("input[data-profile-path]")].filter(box => box.checked).map(box => box.getAttribute("data-profile-path")!);
        await options.apply(withProposals(result.current, result.candidate, paths), result.revision, result);
        close(); report("Applied the selected proposals.");
      } catch (error) { report(error instanceof Error ? error.message : "Could not apply the proposals."); }
      finally { busyState(false); apply.disabled = false; }
    };
    review.append(apply, cancel); review.hidden = false;
  }

  action.addEventListener("click", async () => {
    if (busy) return;
    busyState(true); close(); report("");
    try {
      if (await options.checkLock()) { report(lockMessage()); return; }
      report("Organizing supplied facts into targeted profile fields…");
      const result = await options.organize();
      show(result); report("Review the evidence-backed proposals before applying them.");
    } catch (error) { report(error instanceof Error ? error.message : "Could not organize this character."); }
    finally { busyState(false); }
  });
  return action;
}
