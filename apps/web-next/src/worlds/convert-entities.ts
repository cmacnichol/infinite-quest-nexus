import { previewEntityConversions } from "@infinite-quest/client-core";
import { MAX_PLAYABLE_CHARACTERS, type PlayableCharacter } from "@infinite-quest/contracts";
import type { EditableWorldDraft } from "../world-editor-model.js";
import { createButton, createCheckbox, createField, setFieldError, type CheckControl, type FieldControl } from "../ui/controls.js";
import { mountDialog } from "../ui/dialog.js";
import { nameKey } from "./suggest-cast.js";
import "./world-cast.css";

type Preview = ReturnType<typeof previewEntityConversions>[number];
type Row = { preview: Preview; use: CheckControl; name: FieldControl; keep: CheckControl; shared: HTMLElement; terms: string[] };

const PAGE = 50, MAX_ALIASES = 20;
const idOf = (entity: unknown) => { const { id, key } = (entity ?? {}) as { id?: unknown; key?: unknown }; return id || key; };

export const convertibleEntities = (draft: EditableWorldDraft): Preview[] => previewEntityConversions(draft.entities);

/** Makes supporting characters of the people among a world's entities. The entities stay and point to their character. */
export function openEntityConversion(document: Document, draft: EditableWorldDraft, convert: (next: EditableWorldDraft, count: number) => void, opener?: HTMLElement | null): void {
  const previews = convertibleEntities(draft), roster = draft.playableCharacters as PlayableCharacter[], rows: Row[] = [];
  const dialog = mountDialog(document, { label: "Make characters of entities", onClose: () => dialog.dispose() });
  dialog.element.classList.add("convert-entities");
  const paragraph = (text: string, className = "") => { const node = document.createElement("p"); node.className = className; node.textContent = text; return node; };
  const list = document.createElement("div"), status = paragraph("", "convert-entities-status");
  list.className = "convert-entities-list";
  status.setAttribute("role", "status");
  const more = createButton(document, "Show more", { onClick: showPage });

  // How many characters or entities use a name or alias. The story cannot tell apart what shares one.
  const used = new Map<string, number>();
  const countTerms = (terms: string[], change: number) => { for (const term of new Set(terms.map(nameKey).filter(Boolean))) used.set(term, (used.get(term) ?? 0) + change); };
  const termsOf = (name: string, aliases: readonly string[]) => [name, ...aliases];
  for (const character of roster) countTerms(termsOf(character.name ?? "", character.profile?.identity.aliases ?? []), 1);
  for (const preview of previews) countTerms(termsOf(preview.name, preview.profile.identity.aliases), 1);
  const renamed = (row: Row) => nameKey(row.name.value) !== nameKey(row.preview.name);

  function describeShared(): void {
    for (const row of rows) {
      const shared = row.terms.filter((term) => (used.get(nameKey(term)) ?? 0) > 1);
      row.shared.textContent = shared.length ? `Also used by another character or entity: ${shared.join(", ")}.` : "";
    }
  }

  function addRow(preview: Preview): void {
    const element = document.createElement("section"), { identity, story, unclassifiedNotes } = preview.profile;
    element.className = "convert-entities-row";
    const row: Row = {
      preview, use: createCheckbox(document, preview.name), name: createField(document, "Character name", { value: preview.name, maxLength: 200 }),
      keep: createCheckbox(document, `Keep “${preview.name}” as another name`), shared: paragraph("", "convert-entities-shared"), terms: termsOf(preview.name, identity.aliases)
    };
    const refresh = () => {
      row.name.hidden = !row.use.checked;
      row.keep.hidden = !row.use.checked || !renamed(row);
      countTerms(row.terms, -1);
      row.terms = row.use.checked ? termsOf(row.name.value, [...identity.aliases, ...(row.keep.checked ? [preview.name] : [])]) : termsOf(preview.name, identity.aliases);
      countTerms(row.terms, 1);
      describeShared();
    };
    row.use.addEventListener("change", refresh);
    row.keep.addEventListener("change", refresh);
    row.name.addEventListener("input", () => { setFieldError(row.name, ""); refresh(); });
    const taken = [identity.aliases.length ? `Other names: ${identity.aliases.join(", ")}` : "", story.role ? `Role: ${story.role}` : "", story.background ? `Background: ${story.background}` : "", unclassifiedNotes ? `Notes: ${unclassifiedNotes}` : ""].filter(Boolean);
    element.append(row.use, row.name, row.keep, paragraph(taken.join("\n") || "Nothing but the name can be taken over. You can describe the character later.", "convert-entities-taken"));
    const left = Object.keys(preview.unconverted);
    if (left.length) element.append(paragraph(`Stays only on the entity: ${left.join(", ")}.`));
    element.append(row.shared);
    row.name.hidden = row.keep.hidden = true;
    rows.push(row);
    list.append(element);
  }
  function showPage(): void {
    const first = rows.length;
    previews.slice(first, first + PAGE).forEach(addRow);
    more.hidden = rows.length >= previews.length;
    describeShared();
    if (first) rows[first]?.use.focus();
  }

  function submit(): void {
    const chosen = rows.filter((row) => row.use.checked);
    if (!chosen.length) { status.textContent = "Select at least one entity."; return; }
    if (roster.length + chosen.length > MAX_PLAYABLE_CHARACTERS) { status.textContent = `A world can have up to ${MAX_PLAYABLE_CHARACTERS} characters. Select fewer.`; return; }
    const ids = draft.entities.map(idOf), double = chosen.find((row) => ids.filter((id) => id === row.preview.entityId).length !== 1);
    if (double) { status.textContent = `Two entities have the ID “${double.preview.entityId}”. Give one of them another ID first.`; return; }
    const names = new Set(roster.map((character) => nameKey(character.name ?? "")));
    for (const row of chosen) {
      const key = nameKey(row.name.value);
      if (!key || names.has(key)) { setFieldError(row.name, key ? "Another character already has this name." : "Give the character a name."); row.name.focus(); return; }
      names.add(key);
    }
    const links = new Map<unknown, string>(), added: PlayableCharacter[] = [];
    for (const row of chosen) {
      const profile = structuredClone(row.preview.profile), { aliases } = profile.identity;
      if (row.keep.checked && renamed(row) && !aliases.some((alias) => nameKey(alias) === nameKey(row.preview.name))) {
        if (aliases.length >= MAX_ALIASES) { status.textContent = `${row.name.value.trim()} already has ${MAX_ALIASES} other names, so “${row.preview.name}” cannot be kept.`; row.keep.focus(); return; }
        aliases.push(row.preview.name);
      }
      const id = crypto.randomUUID();
      links.set(row.preview.entityId, id);
      added.push({ id, name: row.name.value.trim(), profile, characterText: "", campaignUse: "supporting", startingCastDefault: false, alwaysInContext: false, rpgStats: [], defaultTriggers: [], source: { type: "world-entity", entityId: row.preview.entityId } });
    }
    dialog.close();
    convert({
      ...draft, playableCharacters: [...draft.playableCharacters, ...added],
      entities: draft.entities.map((entity) => links.has(idOf(entity)) ? { ...entity as object, linkedCharacterId: links.get(idOf(entity)) } : entity)
    }, added.length);
  }

  showPage();
  dialog.body.append(paragraph("Choose the people who should become supporting characters. Their entities and relationships stay in the world."), list, more, status);
  dialog.footer.append(createButton(document, "Cancel", { onClick: () => dialog.close() }), createButton(document, "Make characters", { kind: "primary", onClick: submit }));
  document.body.append(dialog.element);
  dialog.open(opener);
  rows[0]?.use.focus();
}
