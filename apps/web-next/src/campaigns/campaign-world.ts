import type { CampaignTransferFinding, WorldSummary } from "@infinite-quest/contracts";
import { CampaignEditorApiError, campaignApi } from "../campaign-editor-api.js";
import { campaignEditorPath } from "../campaign-editor-model.js";
import { block, problemText } from "../ui/blocks.js";
import { confirmAction } from "../ui/confirm-dialog.js";
import { createButton, createCheckbox, createField, createSelect, fieldError, setFieldError, setSelectOptions } from "../ui/controls.js";
import { loadPart } from "../ui/load-part.js";
import { loadWorld } from "../world-editor-api.js";
import { versionOptions, type PublishedVersion } from "../worlds/world-api.js";
import { sectionHeading, type CampaignSectionContext, type CampaignSettingsContext } from "./section.js";

/** The other worlds that this campaign can continue in. */
export interface TransferTargets {
  readonly worlds: readonly Readonly<{ id: string; title: string }>[];
  versions(worldId: string): Promise<readonly PublishedVersion[]>;
}
type TransferPreview = Readonly<{
  allowed?: boolean; findings?: readonly CampaignTransferFinding[]; counts?: Readonly<{ turns?: number; summaries?: number; assets?: number }>;
  expectedActiveTurnNumber: number; expectedStateRevision: number; sourceFingerprint: string;
}>;

const count = (value: number | undefined, one: string, many: string) => value ? `${value.toLocaleString()} ${value === 1 ? one : many}` : "";

/** Which world the campaign plays in: a newer version of the same world, or a copy that continues in another one. */
export function renderCampaignWorld(context: CampaignSectionContext, versions: readonly PublishedVersion[], targets: TransferTargets): DocumentFragment {
  const { document, campaign, message } = context, fragment = document.createDocumentFragment();

  const newer = versions.filter((version) => version.versionNumber > campaign.worldVersionNumber).sort((a, b) => b.versionNumber - a.versionNumber);
  const world = document.createElement("a");
  world.href = `/app/worlds/${encodeURIComponent(campaign.worldId)}`;
  world.textContent = "Open world";
  const current = block(document, "Current world", `${campaign.worldTitle} · Version ${campaign.worldVersionNumber}. ${newer.length ? `Version ${newer[0]!.versionNumber} is available.` : "This is the latest published version."}`, world);

  const update = document.createElement("form");
  update.className = "action-block campaign-world-form";
  update.dataset.campaignWorld = "migrate";
  const updateHeading = document.createElement("h3"), updateCopy = document.createElement("p");
  updateHeading.textContent = "Move to a newer version";
  updateCopy.textContent = "The accepted turns stay as they are. The next turn uses the newer world.";
  const version = createSelect(document, "World version", versionOptions(newer), newer[0]?.id ?? "");
  const note = createField(document, "Note (optional)", { rows: 2, maxLength: 10_000 });
  const migrate = createButton(document, "Move campaign", { kind: "primary", submit: true });
  update.append(updateHeading, updateCopy, version, note, migrate);
  update.addEventListener("submit", async (event) => {
    event.preventDefault();
    const target = newer.find((item) => item.id === version.value);
    if (!target || migrate.disabled) return;
    if (!await confirmAction(document, { title: `Move to version ${target.versionNumber}?`, message: `“${campaign.title}” will continue with version ${target.versionNumber} of ${campaign.worldTitle}. It cannot go back to version ${campaign.worldVersionNumber}.`, confirm: "Move campaign" }, migrate)) return;
    migrate.disabled = true;
    try {
      await campaignApi.post(campaign.id, "/migrate-world", { worldVersionId: target.id, note: note.value.trim() });
      context.go(campaignEditorPath(campaign.id, "world-transfer"));
    } catch (error) { migrate.disabled = false; message(problemText(error), true); }
  });

  const transfer = document.createElement("form");
  transfer.className = "action-block campaign-world-form";
  transfer.dataset.campaignWorld = "transfer";
  transfer.noValidate = true;
  const heading = document.createElement("h3"), copy = document.createElement("p");
  heading.textContent = "Continue in another world";
  copy.textContent = targets.worlds.length
    ? "Makes a copy of this campaign that continues in the other world, with the same character, state and turns. This campaign stays as it is."
    : "There is no other published world to continue in.";
  transfer.append(heading, copy);
  if (targets.worlds.length) {
    const target = createSelect(document, "Other world", [{ value: "", label: "Choose a world", disabled: true }, ...targets.worlds.map(({ id, title }) => ({ value: id, label: title }))], ""), targetVersion = createSelect(document, "Version of that world", [], "");
    const title = createField(document, "Title of the copy", { value: `${campaign.title} — transferred`.slice(0, 200), maxLength: 200, required: true });
    targetVersion.hidden = true;
    const report = document.createElement("div");
    report.className = "campaign-transfer-report";
    report.setAttribute("role", "status");
    const accept = createCheckbox(document, "I have read these notes and want to continue");
    accept.hidden = true;
    const check = createButton(document, "Check the other world", { onClick: () => void preview() });
    const commit = createButton(document, "Create the copy", { kind: "primary", submit: true, disabled: true });
    const actions = document.createElement("div");
    actions.className = "action-block-actions";
    actions.append(check, commit);
    transfer.append(target, targetVersion, title, report, accept, actions);

    let checked: TransferPreview | null = null, key = "", requests = 0;
    const body = () => ({ targetWorldVersionId: targetVersion.value ?? "", title: title.value.trim(), characterStrategy: "preserve_source", stateStrategy: "preserve", targetDefaultsPolicy: "retain_source" });
    const warnings = () => (checked?.findings ?? []).some((finding) => finding.severity === "warning");
    const refresh = () => { commit.disabled = !checked || checked.allowed === false || (warnings() && !accept.checked); };
    const say = (text: string, error = false) => { report.replaceChildren(Object.assign(document.createElement("p"), { textContent: text })); report.dataset.state = error ? "error" : "info"; };
    const forget = () => { requests += 1; checked = null; accept.checked = false; accept.hidden = true; report.replaceChildren(); refresh(); };

    async function preview(): Promise<void> {
      if (!target.value && !fieldError(target)) setFieldError(target, "Choose a world.");
      setFieldError(title, title.value.trim() ? "" : "Give the copy a title.");
      const wrong = [target, title].find((control) => control.hasAttribute("aria-invalid"));
      if (wrong) { wrong.focus(); return; }
      // The versions of the chosen world are still on their way.
      if (!targetVersion.value) return;
      forget();
      const request = requests;
      check.disabled = true;
      say("Checking…");
      try {
        const result = await campaignApi.post<TransferPreview>(campaign.id, "/transfer-world/preview", body());
        if (request !== requests) return;
        checked = result;
        key = crypto.randomUUID();
        const findings = result.findings ?? [], blocked = result.allowed === false || findings.some((finding) => finding.severity === "blocking");
        const parts = [count(result.counts?.turns, "accepted turn", "accepted turns"), count(result.counts?.summaries, "summary", "summaries"), count(result.counts?.assets, "image", "images")].filter(Boolean);
        say(blocked ? "This campaign cannot continue in that world yet." : `Ready to copy${parts.length ? ` ${parts.join(", ")}` : ""}.`, blocked);
        if (findings.length) {
          const list = document.createElement("ul");
          list.append(...findings.map((finding) => {
            const item = document.createElement("li");
            item.dataset.severity = finding.severity;
            item.textContent = finding.message;
            return item;
          }));
          report.append(list);
        }
        accept.hidden = blocked || !warnings();
      } catch (error) { if (request === requests) say(problemText(error), true); }
      finally { check.disabled = false; refresh(); }
    }

    target.addEventListener("change", async () => {
      const worldId = target.value!;
      setFieldError(target, "");
      setSelectOptions(targetVersion, [{ value: "", label: "Loading versions…", disabled: true }], "");
      targetVersion.hidden = false;
      check.disabled = true;
      forget();
      try {
        const options = versionOptions(await targets.versions(worldId));
        if (target.value === worldId) setSelectOptions(targetVersion, options, options[0]?.value ?? "");
      } catch (error) {
        if (target.value !== worldId) return;
        // The world can then be chosen again.
        target.value = null;
        targetVersion.hidden = true;
        setFieldError(target, `The versions of this world could not be loaded. ${problemText(error)}`);
      } finally { if (target.value === worldId || !target.value) check.disabled = false; }
    });
    targetVersion.addEventListener("change", forget);
    title.addEventListener("input", () => { if (title.value.trim()) setFieldError(title, ""); forget(); });
    accept.addEventListener("change", refresh);
    transfer.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!checked) { await preview(); return; }
      if (commit.disabled) return;
      commit.disabled = check.disabled = true;
      const { expectedActiveTurnNumber, expectedStateRevision, sourceFingerprint } = checked;
      try {
        const { targetCampaignId } = await campaignApi.post<{ targetCampaignId: string }>(campaign.id, "/transfer-world", {
          ...body(), idempotencyKey: key, expectedActiveTurnNumber, expectedStateRevision, sourceFingerprint, note: "Continued in another world from the campaign page."
        });
        context.go(campaignEditorPath(targetCampaignId));
      } catch (error) {
        const changed = error instanceof CampaignEditorApiError && error.status === 409;
        // The same key goes out again after a lost answer, so that no second copy is made.
        if (changed) forget();
        say(changed ? `${problemText(error)} Check the other world again.` : problemText(error), true);
        check.disabled = false;
        refresh();
      }
    });
  }

  fragment.append(sectionHeading(document, "World & transfer", "A campaign stays with one published version of its world until you move it."), current, ...(newer.length ? [update] : []), transfer);
  return fragment;
}

export function loadCampaignWorld(context: CampaignSettingsContext): HTMLElement {
  const { campaign, document, signal } = context;
  return loadPart(document, { name: "the world of this campaign", live: context.live, load: async () => {
    const [world, { worlds }] = await Promise.all([loadWorld(campaign.worldId, signal), campaignApi.general<{ worlds: readonly WorldSummary[] }>("/api/v1/worlds", signal)]);
    return renderCampaignWorld(context, world.versions as unknown as readonly PublishedVersion[], {
      worlds: worlds.filter((other) => other.id !== campaign.worldId && other.status !== "archived" && other.latestVersionId),
      versions: async (worldId) => (await loadWorld(worldId, signal)).versions as unknown as readonly PublishedVersion[]
    });
  } });
}
