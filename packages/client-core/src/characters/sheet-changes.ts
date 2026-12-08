import { CAST_POV_SITUATION_FIELDS, POINT_OF_VIEW_SITUATION_VALUE_MAX_LENGTH, castEvidenceOrder, castPointOfViewEligible, castFieldSchema, castTrackedFieldSchema, editStartingProfileSchema, isCastFeatureList, joinCastFeatures, observationDecisionRequestSchema, stateEditReplacement,
  type CampaignCharacterProfile, type CampaignCharacterProfileUpdate, type CastBoundary, type CastDetail, type CastTrackedField,
  type EditAuthoredCastProfile, type EditCastCharacter, type EditStartingProfile, type ObservationDecisionRequest } from "@infinite-quest/contracts";
import { changeCastEditor, createCastEditor, prepareCastSubmission, setCastEditorField } from "../campaign-cast-editor.js";
import { buildPresetRequest, changePresetField, createPresetDraft, presetField } from "./preset-editor.js";
import { CHARACTER_FIELD_DESCRIPTORS, buildProfileUpdate, createProfileDraft, seededCharacterFieldPolicy, setProfileDraftField } from "./profile-fields.js";
import { activeRetractedIds, type CharacterField } from "./sheet.js";
import { actionPolicy } from "./action-policy.js";
import { POINT_OF_VIEW_PATH, fieldPolicy, type CharacterPolicyContext, type FieldWriteTarget } from "./field-policy.js";
import { campaignOrigin, campaignSubject, startingSubject, type CampaignSubject } from "./subject.js";

/** `restore` returns a Starting Cast Character's authored value: `name` resets name and aliases to the world roster (resetIdentity), `story.goals` restores the authored goals. */
/** `pointOfViewEligible` is *Available as point of view*, a cast-edit field of Identity; pin and ignore are header actions. */
export type SheetToggleKey = "pinned" | "ignored" | "pointOfViewEligible";
export type SheetChange = { kind: "field"; path: string; value: string | string[] | null } | { kind: "toggle"; key: SheetToggleKey; value: boolean } | { kind: "restore"; path: "name" | "story.goals" };
export type SheetRequest = { endpoint: "edit"; body: EditCastCharacter } | { endpoint: "editAuthoredProfile"; body: EditAuthoredCastProfile } | { endpoint: "profile"; body: CampaignCharacterProfileUpdate }
  /** The Starting Character's profile and State Edits, saved together. */
  | { endpoint: "startingProfile"; body: EditStartingProfile };
/** A Starting Character target may carry its cast record: its situation and status are State Edits there, the rest stays on the profile. */
export type SheetTarget = { kind: "cast"; detail: CastDetail } | { kind: "main"; profile: CampaignCharacterProfile & { revision: number }; detail?: CastDetail | null };
export type SheetWriteFence = { kind: "cast"; revision: number; characterRevision: number; boundary: CastBoundary } | { kind: "main"; revision: number };
export type SheetUndo = { kind: "restoreValue"; path: string; value: string | string[] } | { kind: "restoreOverride"; path: CastTrackedField; value: string | null } | { kind: "restoreAuthored"; path: string; value: string | string[] | null } | { kind: "toggle"; key: SheetToggleKey; value: boolean };

const INVALID_CHANGE = "This change is not valid for this field.";
function identityValue(path: string, value: string | string[] | null): string | string[] {
  if (value === null || (path === "name" ? typeof value !== "string" : !Array.isArray(value))) throw new Error(INVALID_CHANGE);
  return value;
}
function readValue(profile: CampaignCharacterProfile, path: string): string | string[] {
  const [part, key] = path.split(".");
  const value = key ? (profile.profile as unknown as Record<string, Record<string, unknown>>)[part!]?.[key] : part === "name" ? profile.name : (profile.profile as unknown as Record<string, unknown>)[part!];
  if (typeof value !== "string" && !Array.isArray(value)) throw new Error(INVALID_CHANGE);
  return Array.isArray(value) ? [...value] : value;
}
const SPLIT_SECTION = "Save these fields separately: they are stored in different places.";
const TOGGLE_ACTIONS = { pinned: "pin", ignored: "ignore" } as const;
/** Toggles live on the cast record, so they take its route; fields take the route field policy names. */
function changeWriteTarget(subject: CampaignSubject, change: SheetChange, startingCharacterCastWrites: boolean): FieldWriteTarget {
  if (change.kind === "toggle" && change.key === POINT_OF_VIEW_PATH) return fieldPolicy(subject, POINT_OF_VIEW_PATH, { playMode: "storyteller", editing: true, generationActive: false, pointOfViewCharacterId: null, startingCharacterCastWrites }).writeTarget;
  if (change.kind === "toggle") return !subject.detail ? "none" : subject.detail.character.originProfile ? "authored-profile" : "cast-edit";
  if (change.kind === "restore") return subject.origin === "startingCast" ? "authored-profile" : "none";
  return fieldPolicy(subject, change.path, { playMode: "game", editing: true, generationActive: false, pointOfViewCharacterId: null, startingCharacterCastWrites }).writeTarget;
}
const sectionWriteTargets = (subject: CampaignSubject, changes: readonly SheetChange[], castWrites: boolean) =>
  new Set(changes.map(change => changeWriteTarget(subject, change, castWrites)));
function profileRequest(subject: CampaignSubject, changes: readonly SheetChange[]): SheetRequest {
  if (subject.origin !== "starting") throw new Error(INVALID_CHANGE);
  const { revision, name, profile } = subject.profile;
  let draft = createProfileDraft({ name, profile });
  for (const change of changes) {
    if (change.kind !== "field" || change.value === null) throw new Error(INVALID_CHANGE);
    draft = setProfileDraftField(draft, change.path, change.value);
  }
  return { endpoint: "profile", body: buildProfileUpdate(draft, revision) };
}
function authoredProfileRequest(detail: CastDetail, changes: readonly SheetChange[], idempotencyKey: string): SheetRequest {
  const draft = createPresetDraft(detail);
  for (const change of changes) {
    if (change.kind === "toggle") { if (change.key === POINT_OF_VIEW_PATH) throw new Error(INVALID_CHANGE); draft[change.key] = change.value; continue; }
    if (change.kind === "restore") {
      if (change.path === "story.goals") changePresetField(draft, change.path, presetField(detail, change.path).original, "restore");
      else for (const path of ["name", "identity.aliases"]) changePresetField(draft, path, presetField(detail, path).original, "reset");
      continue;
    }
    const policy = seededCharacterFieldPolicy(change.path);
    if (policy === "unknown") throw new Error(INVALID_CHANGE);
    if (policy === "identity") changePresetField(draft, change.path, identityValue(change.path, change.value));
    else if (change.value === null) changePresetField(draft, change.path, presetField(detail, change.path).effective, policy === "fixed" ? "reset" : "discover");
    else changePresetField(draft, change.path, change.value, policy === "observed" && change.value === "" ? "hide" : undefined);
  }
  return { endpoint: "editAuthoredProfile", body: buildPresetRequest(draft, idempotencyKey) };
}
function castEditRequest(detail: CastDetail, changes: readonly SheetChange[], idempotencyKey: string): SheetRequest {
  let draft = createCastEditor({ revision: detail.revision, boundary: detail.boundary }, detail);
  for (const change of changes) {
    if (change.kind === "toggle") draft = changeCastEditor(draft, { [change.key]: change.value });
    else if (change.kind === "restore") throw new Error(INVALID_CHANGE);
    else if (change.path === "name" || change.path === "identity.aliases") {
      const value = identityValue(change.path, change.value);
      draft = changeCastEditor(draft, change.path === "name" ? { name: value as string } : { aliases: value as string[] });
    } else {
      const field = castTrackedFieldSchema.parse(change.path);
      if (Array.isArray(change.value) && !isCastFeatureList(field)) throw new Error(INVALID_CHANGE);
      draft = setCastEditorField(draft, field, Array.isArray(change.value) ? joinCastFeatures(change.value) : change.value);
    }
  }
  return { endpoint: "edit", body: prepareCastSubmission(draft, idempotencyKey).submission as EditCastCharacter };
}
/** One save for the Starting Character. `situation` changes are the State Edits the cast record would take on its own. */
function startingProfileRequest(subject: CampaignSubject, changes: readonly SheetChange[], situation: readonly SheetChange[], idempotencyKey: string): SheetRequest {
  const { detail } = subject, profile = profileRequest(subject, changes);
  if (!detail || profile.endpoint !== "profile") throw new Error(INVALID_CHANGE);
  const cast = situation.length ? castEditRequest(detail, situation, idempotencyKey) : null, edits = cast?.endpoint === "edit" ? cast.body : null;
  const { expectedRevision, name, profile: next } = profile.body;
  return { endpoint: "startingProfile", body: editStartingProfileSchema.parse({ expectedCastRevision: detail.revision, expectedBoundary: detail.boundary, idempotencyKey,
    expectedProfileRevision: expectedRevision, name, profile: next, editSource: "manual",
    ...(edits ? { situation: [...Object.entries(edits.setOverrides ?? {}).map(([field, value]) => ({ action: "set", field, value })), ...(edits.clearOverrides ?? []).map(field => ({ action: "clear", field }))] } : {}) }) };
}
/** Groups and builds only; locks and editability are `sectionRequest`'s job. */
function buildSectionRequest(subject: CampaignSubject, changes: readonly SheetChange[], idempotencyKey: string, startingCharacterCastWrites = false): SheetRequest {
  const targets = sectionWriteTargets(subject, changes, startingCharacterCastWrites);
  if (targets.size !== 1) throw new Error(SPLIT_SECTION);
  const [target] = targets;
  if (target === "profile") return profileRequest(subject, changes);
  if (!subject.detail || (target !== "authored-profile" && target !== "cast-edit")) throw new Error(INVALID_CHANGE);
  return target === "authored-profile" ? authoredProfileRequest(subject.detail, changes, idempotencyKey) : castEditRequest(subject.detail, changes, idempotencyKey);
}

export type SectionRequests = { ok: true; requests: SheetRequest[] } | { ok: false; reason: string };
/** The first reason a change can't be saved under this context, or null. */
function changeRefusal(subject: CampaignSubject, change: SheetChange, context: CharacterPolicyContext): string | null {
  if (change.kind === "toggle") {
    if (change.key === "pointOfViewEligible") {
      const policy = fieldPolicy(subject, POINT_OF_VIEW_PATH, context);
      return policy.editable ? null : policy.lockedReason ?? "This field can't be edited here.";
    }
    const action = actionPolicy(subject, TOGGLE_ACTIONS[change.key], context);
    return !action.visible || !action.enabled ? action.reason ?? "This action isn't available for this character." : null;
  }
  if (change.kind === "restore" && subject.origin !== "startingCast") return INVALID_CHANGE;
  const policy = fieldPolicy(subject, change.path, context);
  return policy.editable ? null : policy.lockedReason ?? "This field can't be edited here.";
}
/** The Starting Character's one save, or authored profile, then cast edit; each request holds only its own changes. Never throws. */
function planRequests(subject: CampaignSubject, changes: readonly SheetChange[], context: CharacterPolicyContext, idempotencyKey: string, derive: boolean): SectionRequests {
  if (!changes.length) return { ok: false, reason: "There are no changes to save." };
  for (const change of changes) {
    const refusal = changeRefusal(subject, change, context);
    if (refusal) return { ok: false, reason: refusal };
  }
  const castWrites = context.startingCharacterCastWrites === true;
  const groups = { profile: [] as SheetChange[], "authored-profile": [] as SheetChange[], "cast-edit": [] as SheetChange[] };
  for (const change of changes) {
    const target = changeWriteTarget(subject, change, castWrites);
    if (target !== "profile" && target !== "authored-profile" && target !== "cast-edit") return { ok: false, reason: INVALID_CHANGE };
    groups[target].push(change);
  }
  // A cast write needs the cast record, which loads after the profile.
  if ((groups["authored-profile"].length || groups["cast-edit"].length) && !subject.detail) return { ok: false, reason: "This character is still loading." };
  try {
    // With its cast record, the Starting Character saves in one step. Without it (cast editing is off), only its profile can be saved.
    if (subject.origin === "starting" && subject.detail && castWrites && groups.profile.length)
      return { ok: true, requests: [startingProfileRequest(subject, groups.profile, groups["cast-edit"], idempotencyKey)] };
    const requests: SheetRequest[] = [];
    if (groups.profile.length) requests.push(profileRequest(subject, groups.profile));
    for (const [target, suffix] of [["authored-profile", "authored-profile"], ["cast-edit", "cast"]] as const) {
      const part = groups[target];
      if (part.length) requests.push(buildSectionRequest(subject, part, derive ? `${idempotencyKey}:${suffix}` : idempotencyKey, castWrites));
    }
    return { ok: true, requests };
  } catch {
    return { ok: false, reason: INVALID_CHANGE };
  }
}
/** One request, or the ordered requests of a Starting Cast Character's section, each with its own derived key. */
export function sectionRequests(subject: CampaignSubject, changes: readonly SheetChange[], context: CharacterPolicyContext, idempotencyKey: string): SectionRequests {
  return planRequests(subject, changes, context, idempotencyKey, true);
}
export type SectionRequest = { ok: true; request: SheetRequest } | { ok: false; reason: string };
/** One request for callers that need exactly one, with the key unchanged; a section that spans write targets is refused. */
export function sectionRequest(subject: CampaignSubject, changes: readonly SheetChange[], context: CharacterPolicyContext, idempotencyKey: string): SectionRequest {
  const result = planRequests(subject, changes, context, idempotencyKey, true);
  if (!result.ok) return result;
  if (result.requests.length !== 1) return { ok: false, reason: SPLIT_SECTION };
  const single = planRequests(subject, changes, context, idempotencyKey, false);
  return single.ok && single.requests.length === 1 ? { ok: true, request: single.requests[0]! } : { ok: false, reason: INVALID_CHANGE };
}
const SITUATION_PATHS: readonly string[] = CAST_POV_SITUATION_FIELDS;
/** A Starting Character target that holds its cast record sends its situation and status there; everything else keeps the profile route. */
function routedTarget(target: SheetTarget, change: SheetChange): SheetTarget {
  if (target.kind !== "main" || !target.detail || change.kind !== "field" || !SITUATION_PATHS.includes(change.path)) return target;
  return { kind: "cast", detail: target.detail };
}
/** Where a change's prior value lives, by the route the policy gives its write. */
function undoTarget(subject: CampaignSubject, change: SheetChange, context: CharacterPolicyContext): SheetTarget {
  if (subject.origin !== "starting") return { kind: "cast", detail: subject.detail };
  if (change.kind === "toggle") {
    if (!subject.detail) throw new Error(INVALID_CHANGE);
    return { kind: "cast", detail: subject.detail };
  }
  const castRoute = subject.detail && changeWriteTarget(subject, change, context.startingCharacterCastWrites === true) === "cast-edit";
  return castRoute ? { kind: "cast", detail: subject.detail! } : { kind: "main", profile: subject.profile };
}
/** A restore is undone like the field writes it replaces: identity as name and aliases, goals as the goals field. */
const restoredFields = (change: SheetChange): SheetChange[] => change.kind !== "restore" ? [change]
  : change.path === "name" ? [{ kind: "field", path: "name", value: null }, { kind: "field", path: "identity.aliases", value: null }] : [{ kind: "field", path: change.path, value: null }];
/** One Undo per change the context lets the section save; a locked or unreadable change has nothing to undo. Never throws. */
export function sectionUndoOperations(before: CampaignSubject, changes: readonly SheetChange[], context: CharacterPolicyContext): SheetUndo[] {
  return changes.flatMap(restoredFields).flatMap(change => {
    if (changeRefusal(before, change, context)) return [];
    try { return [sheetUndoOperation(undoTarget(before, change, context), change)]; } catch { return []; }
  });
}
/** Today's single-field callers keep their routing and acceptance; the apps still apply their own lock checks. */
export function sheetRequest(target: SheetTarget, change: SheetChange, idempotencyKey: string): SheetRequest {
  target = routedTarget(target, change);
  if (target.kind === "main") return buildSectionRequest(startingSubject(target.profile), [change], idempotencyKey);
  const { detail } = target;
  // A Starting Character cast record opened without its profile keeps the cast route it has always used.
  const subject: CampaignSubject = campaignOrigin(detail.character) === "starting"
    ? { host: "campaign", origin: detail.character.originProfile ? "startingCast" : "discovered", detail } : campaignSubject(detail);
  return buildSectionRequest(subject, [change], idempotencyKey);
}
export function sheetUndoOperation(before: SheetTarget, change: SheetChange): SheetUndo {
  if (change.kind === "restore") throw new Error(INVALID_CHANGE);
  before = routedTarget(before, change);
  if (change.kind === "toggle") {
    if (before.kind !== "cast") throw new Error(INVALID_CHANGE);
    return { kind: "toggle", key: change.key, value: change.key === POINT_OF_VIEW_PATH ? castPointOfViewEligible(before.detail.character) : before.detail.character[change.key] };
  }
  if (before.kind === "main") return { kind: "restoreValue", path: change.path, value: readValue(before.profile, change.path) };
  const d = before.detail;
  if (change.path === "name" || change.path === "identity.aliases") return { kind: "restoreValue", path: change.path, value: change.path === "name" ? d.character.name : [...d.character.aliases] };
  if (d.character.originProfile && seededCharacterFieldPolicy(change.path) === "fixed") {
    const source = d.character.fieldSources?.[change.path as keyof NonNullable<typeof d.character.fieldSources>];
    let value: string | string[] | null;
    if (source !== undefined) value = source === "campaign_edit" ? presetField(d, change.path).effective : null;
    else {
      if (!d.authoredHistory) throw new Error("The prior authored field source is unavailable.");
      const event = [...d.authoredHistory].reverse().find(item => item.seedEventId === d.character.originProfile!.seedEventId &&
        (Object.hasOwn(item.set, change.path) || item.reset.some(path => path === change.path)));
      value = event ? (event.set as Record<string, string | string[]>)[change.path] ?? null : null;
    }
    return { kind: "restoreAuthored", path: change.path, value: Array.isArray(value) ? [...value] : value };
  }
  const path = castTrackedFieldSchema.parse(change.path), edit = d.overrides.find(item => item.field === path);
  const history = [...d.observations, ...(d.retractedObservationHistory ?? [])];
  return { kind: "restoreOverride", path, value: edit && !stateEditReplacement(edit, history, activeRetractedIds(d)) ? edit.value : null };
}
export function sheetMatchesFence(target: SheetTarget, fence: SheetWriteFence): boolean {
  if (target.kind === "main" && fence.kind === "main") return target.profile.revision === fence.revision;
  const cast = target.kind === "cast" ? target : target.detail ? { detail: target.detail } : null;
  if (!cast || fence.kind !== "cast") return false;
  target = { kind: "cast", detail: cast.detail };
  return target.detail.revision === fence.revision && target.detail.character.revision === fence.characterRevision && target.detail.boundary.turnNumber === fence.boundary.turnNumber && target.detail.boundary.timelineRevision === fence.boundary.timelineRevision;
}
export function sheetUndoRequest(target: SheetTarget, undo: SheetUndo, fence: SheetWriteFence, idempotencyKey: string): SheetRequest {
  if (!sheetMatchesFence(target, fence)) throw new Error("The character changed since this write.");
  return sheetRequest(target, undo.kind === "toggle" ? undo : { kind: "field", path: undo.path, value: undo.value }, idempotencyKey);
}
export type ConflictChoice = { value: string; observationIds: string[]; latestTurn: number | null; quote: string | null; retractableObservationId: string | null };
export function conflictChoices(field: CharacterField): ConflictChoice[] {
  const facts = field.observations.filter(item => item.mode === "fact" && !(item.evidence.kind === "turn" && item.evidence.invalidated));
  const superseded = new Set(field.observations.map(item => item.supersedesObservationId).filter(Boolean));
  const groups = new Map<string, typeof facts>();
  for (const fact of facts) if (!superseded.has(fact.id)) groups.set(fact.value, [...(groups.get(fact.value) ?? []), fact]);
  return [...groups.entries()].map(([value, items]) => {
    const ordered = [...items].sort((a, b) => { const x = castEvidenceOrder(a.evidence), y = castEvidenceOrder(b.evidence); return y[0] - x[0] || y[1] - x[1]; });
    const latest = ordered[0]!;
    return { value, observationIds: items.map(item => item.id), latestTurn: latest.evidence.kind === "turn" ? latest.evidence.turnNumber : null, quote: latest.evidence.kind === "turn" ? latest.evidence.quote : null, retractableObservationId: ordered.find(item => field.retractableObservationIds.includes(item.id))?.id ?? null };
  }).sort((a, b) => (b.latestTurn ?? 0) - (a.latestTurn ?? 0));
}
export function retractionRequest(detail: CastDetail, observationId: string, idempotencyKey: string): ObservationDecisionRequest {
  void observationId; // The observation ID identifies the endpoint, not the request body.
  return observationDecisionRequestSchema.parse({ action: "retract", expectedCastRevision: detail.revision, expectedCharacterRevision: detail.character.revision, expectedBoundary: detail.boundary, idempotencyKey });
}
export function clearEditLabel(field: CharacterField, kind: "plain" | "startingCast"): "Use story value" | "Use discovered value" | "Reset to world" | "Clear my edit" {
  if (kind === "startingCast" && seededCharacterFieldPolicy(field.path) === "fixed") return "Reset to world";
  // Without a fact to fall back to, clearing only empties the field; say so.
  if (!field.observations.some(item => item.mode === "fact")) return "Clear my edit";
  return seededCharacterFieldPolicy(field.path) === "updating" ? "Use story value" : "Use discovered value";
}
/** Feedback for a saved field or toggle. Toggles read as their new state, not their storage key. */
export function sheetSavedMessage(change: SheetChange, fieldLabel: string): string {
  if (change.kind !== "toggle") return `Saved ${fieldLabel}.`;
  if (change.key === "pinned") return change.value ? "Pinned." : "Unpinned.";
  if (change.key === POINT_OF_VIEW_PATH) return `Saved ${fieldLabel}.`;
  return change.value ? "Ignored." : "No longer ignored.";
}
/** Character limit the server accepts for a campaign edit (override) of a cast field. */
export function castOverrideLimit(path: string): number {
  const descriptor = CHARACTER_FIELD_DESCRIPTORS.find(item => item.path === path);
  return path === "story.goals" ? descriptor?.maxLength ?? 20_000 : Math.min(descriptor?.maxLength ?? 2_000, 2_000);
}
/** Limits for a sheet field on its write path. List limits apply per entry. */
export function sheetFieldLimit(target: SheetTarget | null, path: string): { maxLength: number; maxItems?: number } {
  const descriptor = CHARACTER_FIELD_DESCRIPTORS.find(item => item.path === path);
  const base = { maxLength: descriptor?.maxLength ?? 2_000, ...(descriptor?.maxItems ? { maxItems: descriptor.maxItems } : {}) };
  if (target) target = routedTarget(target, { kind: "field", path, value: null });
  if (!target || target.kind === "main" || path === "name" || path === "identity.aliases") return base;
  // The Starting Character's goals State Edit reaches the story only through the Point-of-View block, which sends 600 characters.
  if (path === "story.goals" && target.detail.character.origin.kind === "protagonist") return { ...base, maxLength: POINT_OF_VIEW_SITUATION_VALUE_MAX_LENGTH };
  if (target.detail.character.originProfile && seededCharacterFieldPolicy(path) === "fixed") return base;
  return { ...base, maxLength: castOverrideLimit(path) };
}
