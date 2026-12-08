import { castEvidenceOrder, isCastFeatureList, isCastStateField, splitCastFeatures, stateEditReplacement, type CampaignCharacterProfile, type CastDetail, type CastEvidence, type CastObservation, type CastOverride } from "@infinite-quest/contracts";
import { STATUS_FIELD, seededCharacterFieldPolicy, type CharacterSectionName } from "./profile-fields.js";
import { presetField, presetFields } from "./preset-editor.js";
import { OLDER_APPEARANCE_PATH, subjectFields } from "./field-policy.js";
import { campaignOrigin, campaignSubject, startingSubject, type CampaignCharacterOrigin, type CampaignSubject, type StartingProfile } from "./subject.js";

export type CharacterRecord = { kind: "protagonist"; profile: CampaignCharacterProfile; revision: number; detail?: CastDetail | null } | { kind: "supporting"; detail: CastDetail };
export type CharacterField = { path: string; label: string; value: string | string[] | null; origin: "unknown" | "observed" | "claim" | "user" | "conflicted"; observations: CastObservation[]; override?: CastOverride;
  editTurn: number | null; observedTurn: number | null; replacedEditTurn: number | null; storyDiffers: { value: string; turn: number } | null; retractable: CastObservation | null; retractableObservationIds: string[];
  /** The story's words for a status that the story set. */
  quote?: string };
/** `locks` lists field paths held by a manual correction; automatic evidence cannot replace them. */
export type CharacterSheet = { name: string; kind: CharacterRecord["kind"]; origin?: CampaignCharacterOrigin; sections: { name: CharacterSectionName; fields: CharacterField[] }[]; sources: CastEvidence[]; locks: string[]; attention: string[] };
type FieldState = Omit<CharacterField, "path" | "label">;
type Evidence = { history: CastObservation[]; retracted: ReadonlySet<string>; superseded: ReadonlySet<string>; eligible: ReadonlySet<string> };
export function activeRetractedIds(detail: CastDetail): ReadonlySet<string> {
  return new Set((detail.observationDecisionStatus ?? []).filter(item => item.state === "retracted").map(item => item.observationId));
}
const valid = (item: CastObservation) => !(item.evidence.kind === "turn" && item.evidence.invalidated);
const compare = (a: CastObservation, b: CastObservation) => {
  const x = castEvidenceOrder(a.evidence), y = castEvidenceOrder(b.evidence);
  return x[0] - y[0] || x[1] - y[1];
};
const PRESET_LABELS = new Map(presetFields.map(field => [field.path, field.label]));
const unknown = (observations: CastObservation[] = []): FieldState => ({ value: null, origin: "unknown", observations, editTurn: null, observedTurn: null, replacedEditTurn: null, storyDiffers: null, retractable: null, retractableObservationIds: [] });

function evidenceOf(detail: CastDetail): Evidence {
  const history = [...new Map([...detail.observations, ...(detail.retractedObservationHistory ?? [])].filter(valid).map(item => [item.id, item])).values()];
  return { history, retracted: activeRetractedIds(detail),
    superseded: new Set(history.map(item => item.supersedesObservationId).filter((id): id is string => id !== null)),
    eligible: new Set((detail.observationDecisionStatus ?? []).filter(item => item.state === "eligible").map(item => item.observationId)) };
}

/** The Starting Character's authored profile carries no provenance. */
function profileField(profile: CampaignCharacterProfile, path: string): FieldState {
  const field = unknown(), [part, key] = path.split(".");
  const raw = key ? (profile.profile as unknown as Record<string, Record<string, unknown>>)[part!]?.[key] : part === "name" ? profile.name : (profile.profile as unknown as Record<string, unknown>)[part!];
  if (typeof raw === "string" || Array.isArray(raw)) { field.value = raw as string | string[]; if (raw.length) field.origin = "user"; }
  return field;
}

function castField(d: CastDetail, path: string, seeded: boolean, { history, retracted, superseded, eligible }: Evidence): FieldState {
  const relevant = history.filter(item => item.field === path && !retracted.has(item.id) && !superseded.has(item.id));
  const facts = relevant.filter(item => item.mode === "fact").sort(compare);
  const field = unknown(relevant);
  const override = d.overrides.find(item => item.field === path);
  if (override) field.override = override;
  const replacement = override ? stateEditReplacement(override, history, retracted) : null;
  const editInForce = Boolean(override && !replacement);
  const preset = seeded ? presetField(d, path) : null;
  const projected = d.character.profile[path as keyof typeof d.character.profile];
  const source = d.character.fieldSources?.[path as keyof typeof d.character.fieldSources];
  if (!seeded && (path === "name" || path === "identity.aliases")) { field.value = path === "name" ? d.character.name : d.character.aliases; field.origin = "user"; }
  else if (editInForce) { field.value = override!.value; field.origin = "user"; field.editTurn = override!.evidence.kind === "user" ? override!.evidence.effectiveTurnNumber : null; }
  else if (preset) {
    field.value = preset.effective;
    if (source === "campaign_edit" || preset.policy === "identity" && preset.badge === "Edited for this campaign") {
      field.origin = "user";
      field.editTurn = preset.policy === "identity" ? Math.max(-1, ...d.identityEvents.map(event => event.effectiveTurnNumber)) === -1 ? null : Math.max(...d.identityEvents.map(event => event.effectiveTurnNumber)) : (d.authoredHistory ?? []).filter(event => path in event.set || event.reset.includes(path as never)).at(-1)?.effectiveTurnNumber ?? null;
    } else if (source === "observation") field.origin = "observed";
    else if (field.value?.length) field.origin = "user";
    else if (new Set(facts.map(item => item.value)).size > 1) field.origin = "conflicted";
    else if (relevant.some(item => item.mode === "claim")) field.origin = "claim";
  } else if (projected !== undefined) { field.value = projected; field.origin = "observed"; }
  else if (new Set(facts.map(item => item.value)).size > 1) field.origin = "conflicted";
  else if (relevant.some(item => item.mode === "claim")) field.origin = "claim";
  if (replacement && override?.evidence.kind === "user") field.replacedEditTurn = override.evidence.effectiveTurnNumber;
  // A recorded death holds also after a later fact replaced it, so its source is the death. Features are one list from several facts.
  const holding = path !== STATUS_FIELD.path ? facts : history.filter(item => item.field === path && item.mode === "fact" && !retracted.has(item.id) && (!superseded.has(item.id) || item.value === "dead")).sort(compare);
  const supplying = field.origin === "observed" ? holding.filter(item => item.value === field.value || isCastFeatureList(path)).at(-1) : undefined;
  field.observedTurn = supplying?.evidence.kind === "turn" ? supplying.evidence.turnNumber : null;
  field.retractableObservationIds = facts.filter(item => eligible.has(item.id)).map(item => item.id);
  if (path === STATUS_FIELD.path && supplying?.evidence.kind === "turn") field.quote = supplying.evidence.quote;
  if (supplying && eligible.has(supplying.id)) field.retractable = supplying;
  const editTurn = field.editTurn;
  if (editInForce && override && !isCastStateField(path) && (!seeded || seededCharacterFieldPolicy(path) !== "fixed") && editTurn !== null) {
    const differing = facts.filter(item => item.value !== field.value && item.evidence.kind === "turn" && item.evidence.turnNumber > editTurn).at(-1);
    if (differing?.evidence.kind === "turn") field.storyDiffers = { value: differing.value, turn: differing.evidence.turnNumber };
  }
  if (isCastFeatureList(path) && typeof field.value === "string") field.value = splitCastFeatures(field.value);
  return field;
}

/** Starting Character: authored fields stay with the profile; its cast record supplies the situation and any goals State Edit. */
function startingField(profile: StartingProfile, detail: CastDetail | null, path: string, evidence: Evidence | null): FieldState {
  if (!detail || !evidence || !(isCastStateField(path) || path === STATUS_FIELD.path)) return profileField(profile, path);
  const tracked = castField(detail, path, false, evidence);
  // Authored goals carry no turn, so any tracked fact or State Edit is newer; a claim alone does not replace them.
  const applies = tracked.override || tracked.origin === "observed" || tracked.origin === "conflicted";
  if (path.startsWith("state.")) return tracked;
  if (!applies) return profileField(profile, path);
  // Conflicting goals facts project no cast value, so the story still reads the profile goals: show those, keeping the conflict.
  return !tracked.override && tracked.origin === "conflicted" ? { ...tracked, value: profileField(profile, path).value } : tracked;
}

type OriginSheet = CharacterSheet & { origin: CampaignCharacterOrigin };
export function buildSubjectSheet(subject: CampaignSubject): OriginSheet {
  return sheetFor(subject, subject.origin);
}

/** `subject` picks the fields; `origin` is what the sheet reports, which differs only for the Starting Character's profile-less cast record. */
function sheetFor(subject: CampaignSubject, reportedOrigin: CampaignCharacterOrigin): OriginSheet {
  const detail = subject.detail, evidence = detail ? evidenceOf(detail) : null;
  const seeded = subject.origin === "startingCast";
  const sections: CharacterSheet["sections"] = [];
  for (const descriptor of subjectFields(subject)) {
    const state = subject.origin === "starting" ? startingField(subject.profile, detail, descriptor.path, evidence) : castField(subject.detail, descriptor.path, seeded, evidence!);
    const label = seeded && descriptor.path !== OLDER_APPEARANCE_PATH ? PRESET_LABELS.get(descriptor.path) ?? descriptor.label : descriptor.label;
    let section = sections.find(item => item.name === descriptor.section);
    if (!section) { section = { name: descriptor.section, fields: [] }; sections.push(section); }
    const { value, origin, observations, override, ...rest } = state;
    section.fields.push({ path: descriptor.path, label, value, origin, observations, ...(override ? { override } : {}), ...rest });
  }
  return { name: subject.origin === "starting" ? subject.profile.name : subject.detail.character.name, kind: subject.origin === "starting" ? "protagonist" : "supporting", origin: reportedOrigin, sections,
    sources: (detail?.observations ?? []).map(item => item.evidence),
    locks: detail ? sections.flatMap(section => section.fields.filter(item => item.override && item.origin === "user").map(item => item.path)) : [], attention: detail?.unresolvedCandidateIds ?? [] };
}

/** Today's callers; a Starting Character cast record opened before its profile loads keeps the cast-only fields it has always had. */
export function buildCharacterSheet(record: CharacterRecord): OriginSheet {
  if (record.kind === "protagonist") return buildSubjectSheet(startingSubject({ ...record.profile, revision: record.revision }, record.detail ?? null));
  const { detail } = record;
  if (campaignOrigin(detail.character) !== "starting") return buildSubjectSheet(campaignSubject(detail));
  return sheetFor({ host: "campaign", origin: detail.character.originProfile ? "startingCast" : "discovered", detail }, "starting");
}
