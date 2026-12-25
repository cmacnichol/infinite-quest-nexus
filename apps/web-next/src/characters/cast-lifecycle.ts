import type { CampaignCastApi } from "@infinite-quest/client-web";
import type { CastDetail, CastMergePreview, CastPromotionPreview, CastMergeRequest, CastPromote } from "@infinite-quest/contracts";
import { normalizeCastAlias } from "@infinite-quest/contracts";
import { castComparisonFieldLabel, PROMOTION_REFUSALS, promotionRefusalText } from "@infinite-quest/client-core";
import { createButton, createCheckbox, createField, createSelect, hideLabel, holdControls, type ButtonKind, type CheckControl } from "../ui/controls.js";

type Action = "remove" | "restore" | "merge" | "unmerge" | "promote";
function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "") {
  const element = document.createElement(tag); element.textContent = text; return element;
}
const fieldName = castComparisonFieldLabel;
const promotionSource = (path: string) => path.startsWith("authored.") ? "Authored profile"
  : path.startsWith("observed.") ? "Observed in story" : path.startsWith("current.") ? "Current campaign value" : path === "name" ? "Current name"
    : path === "identity.aliases" ? "Current aliases" : "Character detail";
const display = (value: string | string[] | null) => Array.isArray(value) ? value.join(", ") : value === null ? "Unknown" : value || "Intentionally blank";

export function showLifecycle(action: Action, options: {
  api: NonNullable<CampaignCastApi["lifecycle"]>; list: CampaignCastApi["list"]; campaign: string; detail: CastDetail;
  lock(): Promise<boolean>; finished(id: string, message: string): void; mergeEventId?: string;
}) {
  const { api, campaign, detail } = options, person = detail.character;
  if (person.origin.kind === "protagonist" || person.mergedIntoCharacterId) return;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dialog = el("dialog"), heading = el("h2"), body = el("div"), status = el("p"), footer = el("div");
  dialog.className = "cast-dialog cast-lifecycle"; heading.id = "cast-lifecycle-title";
  dialog.setAttribute("aria-labelledby", heading.id); status.setAttribute("role", "status");
  let epoch = 0, saving = false;
  const keys = new Map<string, string>();
  function key(payload: unknown) { const signature = JSON.stringify(payload); if (!keys.has(signature)) keys.set(signature, crypto.randomUUID()); return keys.get(signature)!; }
  const button = (label: string, action: () => void, kind: ButtonKind = "secondary") => createButton(document, label, { onClick: action, kind });
  const cancel = button("Cancel", () => { if (!saving) dialog.close(); });
  dialog.append(heading, body, status, footer); document.body.append(dialog);
  // Story installs a document-level Escape handler for managed dialogs. This
  // transient dialog owns its own cancellation and has no managed baseline.
  dialog.addEventListener("keydown", event => { if (event.key === "Escape") event.stopPropagation(); });
  dialog.oncancel = event => { if (saving) event.preventDefault(); };
  dialog.onclose = () => { epoch++; dialog.remove(); if (opener?.isConnected) opener.focus({ preventScroll: true }); };
  function screen(title: string) { heading.textContent = title; body.replaceChildren(); footer.replaceChildren(cancel); status.textContent = ""; }
  function fail(error: unknown) { status.textContent = (action === "promote" ? promotionRefusalText(error) : null) ?? (error instanceof Error ? error.message.replaceAll("_", " ") : "Request failed. Please try again."); }
  async function write(run: () => Promise<{id: string; message: string}>, refresh: () => void) {
    if (saving) return;
    saving = true; const release = holdControls(dialog);
    try {
      if (!await options.lock()) throw new Error("Finish or resolve generation before changing the cast.");
      const result = await run(); dialog.close(); options.finished(result.id, result.message);
    } catch (error) {
      fail(error); release();
      if ((error as {statusCode?: number}).statusCode === 409) {
        status.textContent = "The campaign or world draft changed. Review fresh values before confirming.";
        footer.replaceChildren(button("Refresh preview", refresh), cancel);
      }
    } finally { saving = false; }
  }
  const fence = { expectedBoundary: detail.boundary, expectedCastRevision: detail.revision, expectedCharacterRevision: person.revision };
  function removal() {
    screen((action === "remove" ? "Remove " : "Restore ") + person.name);
    body.append(el("p", action === "remove" ? "This character will leave the roster, narrator context and Chronicle catalog. You can restore them from the Removed filter." : "Restore this character, their history, and their valid pending review items to the cast?"));
    footer.prepend(button(action === "remove" ? "Confirm remove" : "Restore character", () => void write(async () => {
      const result = await api.changeRemoval(campaign, person.id, action === "remove" ? "remove" : "restore", { ...fence, idempotencyKey: key(fence) });
      return { id: action === "remove" ? "" : result.character.id, message: person.name + (action === "remove" ? " removed. Use the Removed filter to restore them." : " restored.") };
    }, () => { dialog.close(); options.finished(person.id, "Review the latest character before continuing."); }), action === "remove" ? "danger" : "primary"));
  }
  async function chooseMergeCharacter() {
    screen("Merge with another character"); const token = ++epoch;
    const keep = createSelect(document, "Character to keep", [{ value: "current", label: person.name + " (current character)" }, { value: "selected", label: "The character I select below" }],
      person.origin.kind === "discovered" ? "selected" : "current");
    const search = createField(document, "Find a character", { type: "search" }), list = el("div"); list.className = "cast-merge-matches"; body.append(keep, search, list);
    try {
      const people = []; let cursor: string | undefined;
      do {
        const page = await options.list(campaign, { limit: 50, ...(cursor ? { cursor } : {}) });
        if (!dialog.open || epoch !== token) return;
        people.push(...page.characters); cursor = page.nextCursor ?? undefined;
      } while (cursor);
      const eligible = people.filter(row => row.id !== person.id && row.origin.kind !== "protagonist" && !row.removed && !row.mergedIntoCharacterId);
      const names = new Set<string>(), duplicateNames = new Set<string>();
      for (const row of [person, ...eligible]) {
        if (names.has(row.name)) duplicateNames.add(row.name);
        names.add(row.name);
      }
      function render() {
        const q = search.value.trim().toLowerCase();
        const matches = eligible.filter(row => [row.name, ...row.aliases].some(term => term.toLowerCase().includes(q)));
        list.replaceChildren(...matches.map(row => {
          const label = duplicateNames.has(row.name) ? [row.name, row.profile["story.role"], row.id].filter(Boolean).join(" · ") : row.name;
          return button(label, () => {
            if (keep.value === "selected") void merge(row.id, person.id);
            else void merge(person.id, row.id);
          });
        }));
        if (!list.childElementCount) list.append(el("p","No matching supporting characters."));
      }
      search.oninput = render; render(); search.focus();
    } catch (error) { if (epoch === token) fail(error); }
  }
  async function merge(targetId: string, sourceId: string) {
    const token = ++epoch; screen("Review merge"); status.textContent = "Loading both characters…";
    try {
      const preview = await api.mergePreview(campaign, targetId, sourceId);
      if (token !== epoch || !dialog.open) return;
      renderMerge(preview);
    } catch (error) { if (token === epoch) { fail(error); footer.prepend(button("Choose another character", () => void chooseMergeCharacter())); } }
  }
  function renderMerge(p: CastMergePreview) {
    const source = p.source.character, target = p.target.character;
    const sameName = source.name === target.name;
    const from = sameName ? `${source.name} (${source.id})` : source.name;
    const into = sameName ? `${target.name} (${target.id})` : target.name;
    screen("Review merge"); body.append(el("p", `Merge ${from} into ${into}. The target keeps its name, origin, pin and ignore settings.`));
    const group = el("fieldset"); group.append(el("legend", "Aliases to keep (up to 20)"));
    const aliases = p.aliasCandidates.map(alias => {
      const input = createCheckbox(document, alias, true); group.append(input); return { alias, input };
    });
    const choices: CastMergeRequest["choices"] = {};
    const emptyFields: string[] = [];
    const fields = p.fields.flatMap(field => {
      const name = fieldName(field.path);
      if (field.target === null && field.source === null && !field.automaticValue) {
        emptyFields.push(name);
        return [];
      }
      const row = el("fieldset"), comparison = el("div");
      row.className = "cast-merge-field";
      comparison.className = "cast-merge-comparison";
      for (const [character, value] of [[target, field.target], [source, field.source]] as const) {
        const column = el("div");
        column.append(el("strong", character.name), el("p", display(value)));
        comparison.append(column);
      }
      row.append(el("legend", name), comparison);
      body.append(row);
      if (!field.allowedChoices.length) {
        if (field.automaticValue !== undefined) {
          row.append(el("p", field.automaticValue === null ? "No goal after merge." : "Goal after merge: " + field.automaticValue));
        } else {
          const winner = field.defaultChoice === "source" ? source : target;
          row.append(el("p", "Keeps " + winner.name + "’s value."));
        }
        return [];
      }
      const select = createSelect(document, name + " after merge", [...(field.choiceRequired ? [{ value: "", label: "Choose a value" }] : []),
        ...field.allowedChoices.map(side => ({ value: side, label: "Keep " + (side === "source" ? source.name : target.name) + "’s value" }))], field.choiceRequired ? "" : field.defaultChoice ?? "");
      row.append(select);
      return [{ field, select }];
    });
    if (emptyFields.length) {
      const empty = el("details");
      empty.append(el("summary", "Fields with no value (" + emptyFields.length + ")"), el("p", emptyFields.join(", ")));
      body.append(empty);
    }
    body.append(group);
    footer.prepend(button("Confirm merge", () => {
      const reviewedAliases = aliases.filter(row => row.input.checked).map(row => row.alias);
      if (reviewedAliases.length > 20) { status.textContent = "Select at most 20 aliases."; return; }
      const choicesByPath: Partial<Record<string, "source" | "target">> = choices;
      for (const { field, select } of fields) {
        if (field.choiceRequired && !select.value) { status.textContent = "Choose a value for " + fieldName(field.path) + "."; select.focus(); return; }
        if (select.value) choicesByPath[field.path] = select.value as "source" | "target"; else delete choicesByPath[field.path];
      }
      const payload = { expectedBoundary: p.target.boundary, expectedCastRevision: p.target.revision, expectedCharacterRevision: target.revision,
        sourceCharacterId: source.id, expectedSourceCharacterRevision: source.revision, reviewedAliases, choices };
      void write(async () => { const result = await api.merge(campaign, target.id, { ...payload, idempotencyKey: key(payload) });
        return { id: result.character.id, message: source.name + " merged into " + target.name + "." }; }, () => void merge(target.id, source.id));
    }, "primary"));
  }
  async function undo() {
    screen("Review undo merge"); const token = ++epoch, event = options.mergeEventId!;
    try {
      const p = await api.unmergePreview(campaign, person.id, event); if (epoch !== token || !dialog.open) return;
      const reviewRequired = p.target.aliases.length > 20;
      const aliasInputs: { alias: string; input: CheckControl }[] = [];
      const confirm = button("Confirm undo merge", () => void write(async () => {
        const payload = { expectedBoundary: p.boundary, expectedCastRevision: p.revision, expectedCharacterRevision: p.expectedCharacterRevision,
          expectedSourceCharacterRevision: p.expectedSourceCharacterRevision, mergeEventId: event,
          ...(reviewRequired ? { reviewedAliases: aliasInputs.filter(row => row.input.checked).map(row => row.alias) } : {}) };
        const result = await api.unmerge(campaign, person.id, { ...payload, idempotencyKey: key(payload) });
        return { id: result.character.id, message: "Merge undone." };
      }, () => void undo()), "primary");
      for (const row of [p.target, p.source]) {
        body.append(el("h3", row.name));
        if (row === p.target && reviewRequired) {
          const group = el("fieldset"), count = el("p");
          group.append(el("legend", "Aliases to keep after undo"), el("p", "Restoring the original aliases would exceed the limit. Choose up to 20 to keep."), count);
          count.setAttribute("aria-live", "polite");
          function updateCount() {
            const total = aliasInputs.filter(item => item.input.checked).length;
            count.textContent = total + " selected (maximum 20)";
            confirm.disabled = total > 20;
          }
          const seen = new Set<string>();
          for (const alias of row.aliases) {
            const normalized = normalizeCastAlias(alias);
            if (seen.has(normalized)) continue;
            seen.add(normalized);
            const input = createCheckbox(document, alias, true); input.addEventListener("change", updateCount);
            group.append(input); aliasInputs.push({ alias, input });
          }
          updateCount(); body.append(group);
        } else body.append(el("p", "Aliases: " + (row.aliases.join(", ") || "None")));
        body.append(...Object.entries(row.profile).map(([path,value]) => el("p", fieldName(path) + ": " + display(value))));
      }
      footer.prepend(confirm);
    } catch (error) { if (epoch === token) fail(error); }
  }
  async function worlds() {
    screen("Add to world draft"); const token = ++epoch;
    try {
      const data = await api.worlds(campaign); if (epoch !== token || !dialog.open) return;
      const source = data.worlds.find(world => world.id === data.sourceWorldId) ?? data.worlds[0];
      const select = createSelect(document, "World draft", data.worlds.map(world => ({ value: world.id, label: world.title })), source?.id ?? "");
      body.append(select);
      if (data.worlds.length) footer.prepend(button("Review fields", () => { if (select.value) void promotion(select.value); }, "primary"));
      else status.textContent = "No active world drafts are available.";
    } catch (error) { if (epoch === token) fail(error); }
  }
  async function promotion(worldId: string) {
    screen("Review world draft fields"); const token = ++epoch;
    try {
      const p = await api.promotionPreview(campaign, person.id, worldId); if (epoch !== token || !dialog.open) return;
      renderPromotion(p);
    } catch (error) { if (epoch === token) fail(error); }
  }
  function renderPromotion(p: CastPromotionPreview) {
    const mode = createSelect(document, "Destination", [{ value: "", label: "Add as new" }, ...p.matches.map(match => ({ value: match.characterId, label: "Replace " + match.name }))], ""); body.append(mode);
    const rows = p.destinations.map(d => {
      const group = el("fieldset"), check = createCheckbox(document, fieldName(d.path)), selectable = d.candidates.filter(c => !c.unselectableReason);
      const select = createSelect(document, "Source for " + fieldName(d.path), [...(selectable.length > 1 ? [{ value: "", label: "Choose one source" }] : []),
        ...d.candidates.map(c => ({ value: c.sourcePath, label: promotionSource(c.sourcePath) + " · " + display(c.value) + (c.unselectableReason ? ` (${PROMOTION_REFUSALS[c.unselectableReason].source})` : ""), disabled: Boolean(c.unselectableReason) }))],
        selectable.length > 1 ? "" : selectable[0]?.sourcePath ?? d.candidates[0]?.sourcePath ?? "");
      group.append(check, hideLabel(select)); body.append(group);
      if (!selectable.length) { check.disabled = true; select.disabled = true; group.append(el("small",PROMOTION_REFUSALS[d.candidates[0]?.unselectableReason ?? "mechanics_language"].field)); }
      return { d, check, select, blocked: !selectable.length };
    });
    function defaults() { for (const row of rows) { const required = !mode.value && row.d.requiredOnAdd; row.check.checked = !row.blocked && (required || row.d.tickedByDefault && !(mode.value && row.d.path === "name")); row.check.disabled = required || row.blocked; } }
    mode.addEventListener("change", defaults); defaults();
    footer.prepend(button("Confirm draft change", () => {
      if (!mode.value && rows.some(row => row.blocked && row.d.requiredOnAdd)) { status.textContent = "A new world character needs a name, and this name cannot be copied. Rename the character first."; return; }
      const selections = [];
      for (const row of rows.filter(row => row.check.checked)) {
        if (!row.select.value) { status.textContent = "Choose one source for " + fieldName(row.d.path) + "."; row.select.focus(); return; }
        selections.push({ destinationPath: row.d.path, sourcePath: row.select.value });
      }
      if (!selections.length) { status.textContent = "Select at least one field."; return; }
      const payload: Omit<CastPromote,"idempotencyKey"> = { worldId:p.worldId, expectedDraftRevision:p.draftRevision, expectedBoundary:p.boundary,
        expectedCastRevision:p.castRevision, expectedCharacterRevision:p.characterRevision, mode:mode.value ? "replace" : "add", ...(mode.value ? {targetCharacterId:mode.value}:{}), selections };
      void write(async () => { await api.promote(campaign,person.id,{...payload,idempotencyKey:key(payload)});
        return {id:person.id,message:"Saved to the world draft. Publish the draft to use this change in future campaigns."}; }, () => void promotion(p.worldId));
    }, "primary"));
  }
  dialog.showModal();
  if (action === "merge") void chooseMergeCharacter(); else if (action === "unmerge") void undo(); else if (action === "promote") void worlds(); else removal();
}
