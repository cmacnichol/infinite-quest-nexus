import type { PointOfViewSelection } from "@infinite-quest/contracts";
import { initialsOf } from "./character-cards.js";
import { STATUS_FIELD } from "./profile-fields.js";

/** `chosenId` is null while the player follows the server's default. `lostName` names a choice that is no longer offered. */
export type PointOfViewSelectorState = { read: PointOfViewSelection; chosenId: string | null; lostName: string | null };
/** `id` is empty only for the Starting Character of a campaign without cast rows. */
export type PointOfViewOption = { id: string; name: string; initials: string; photoAssetId: string | null; detail: string; current: boolean };
export type PointOfViewNotice = { kind: "fallback" | "thin" | "unavailable"; text: string; characterLinkId?: string };
/** `replacing` is true while the latest turn is replaced. A replacement keeps that turn's character, whoever is offered for new turns. */
export type PointOfViewViewInput = { hasAcceptedTurn: boolean; generating: boolean; latestTurnCharacterId: string | null; replacing?: boolean };
export type PointOfViewSelectorView = {
  visible: boolean; enabled: boolean; selected: PointOfViewOption; options: PointOfViewOption[]; notice: PointOfViewNotice | null;
  /** The latest turn's choices were written for the character who led it. */
  choicesVisible: boolean;
  placeholder: string;
};

const UNAVAILABLE_TEXT = {
  story_memory_off: "Turn on Story Memory to change the point of view.",
  tracking_off: "Set Character tracking to Track and use in story to change the point of view.",
  installation_context_off: "Character context is turned off for this installation."
} as const;

type Candidate = PointOfViewSelection["candidates"][number];

function selectedCandidate({ read, chosenId }: PointOfViewSelectorState): Candidate {
  const id = chosenId ?? read.selectedCharacterId;
  return read.candidates.find((person) => person.characterId === id) ?? read.candidates.find((person) => person.startingCharacter) ?? read.candidates[0]!;
}

function detailOf(person: Candidate, current: boolean): string {
  const status = person.status && person.status !== "alive" ? STATUS_FIELD.options.find((option) => option.value === person.status)?.label ?? person.status : null;
  const seen = person.lastKnownLocation;
  return [current ? "Current" : null, status, seen ? `Last seen: ${seen.value}${seen.turnNumber > 0 ? ` (turn ${seen.turnNumber})` : ""}` : null].filter(Boolean).join(" · ");
}

function noticeFor(state: PointOfViewSelectorState, selected: Candidate): PointOfViewNotice | null {
  const { read } = state;
  const unavailable = read.unavailableReason ? UNAVAILABLE_TEXT[read.unavailableReason] : null;
  const previousName = state.chosenId === null ? state.lostName ?? read.fallback?.previousName : undefined;
  if (previousName) {
    const text = `${previousName} is no longer available as point of view. The next turn follows ${selected.name}.`;
    return { kind: "fallback", text: unavailable ? `${text} ${unavailable}` : text };
  }
  if (unavailable) return { kind: "unavailable", text: unavailable };
  if (selected.thin && !selected.startingCharacter && selected.characterId) {
    return { kind: "thin", text: "Only a name so far.", characterLinkId: selected.characterId };
  }
  return null;
}

export function pointOfViewSelectorView(state: PointOfViewSelectorState, input: PointOfViewViewInput): PointOfViewSelectorView {
  const { read } = state;
  // A turn without an id was led by the Starting Character (ADR 0046).
  const latestId = input.latestTurnCharacterId ?? read.startingCharacterId;
  const offeredLeader = read.candidates.find((person) => person.characterId === latestId);
  // The list names a leader who is no longer offered only as the fallback's previous character.
  const formerLeader: Candidate | null = input.replacing && !offeredLeader && read.fallback
    ? { characterId: latestId, name: read.fallback.previousName, startingCharacter: false, status: null, thin: false, lastKnownLocation: null } : null;
  const replaced = input.replacing ? offeredLeader ?? formerLeader : null;
  const selected = replaced ?? selectedCandidate(state);
  const option = (person: Candidate): PointOfViewOption => {
    const current = person.characterId === latestId;
    return { id: person.characterId ?? "", name: person.name, initials: initialsOf(person.name), photoAssetId: person.photoAssetId ?? null, detail: detailOf(person, current), current };
  };
  const visible = read.playMode === "story_only" && input.hasAcceptedTurn;
  return {
    visible, enabled: visible && read.available && !input.generating && !input.replacing,
    selected: option(selected), options: [...read.candidates, ...(formerLeader ? [formerLeader] : [])].map(option),
    notice: visible && !replaced ? noticeFor(state, selected) : null,
    choicesVisible: !visible || selected.characterId === latestId,
    placeholder: `What does ${selected.name} do?`
  };
}

/** The id to send with a new turn. A replacement sends none, because it keeps the turn's character. */
export function pointOfViewForSubmission(state: PointOfViewSelectorState): string | undefined {
  return state.read.playMode === "story_only" ? selectedCandidate(state).characterId ?? undefined : undefined;
}

/** Keeps the player's choice while it is offered. Once it is the server's default, the selector follows the server again. */
export function reconcilePointOfView(previous: PointOfViewSelectorState, next: PointOfViewSelection): PointOfViewSelectorState {
  const { chosenId } = previous;
  if (chosenId === null) return { read: next, chosenId, lostName: previous.lostName };
  if (chosenId === next.selectedCharacterId) return { read: next, chosenId: null, lostName: null };
  if (next.candidates.some((person) => person.characterId === chosenId)) return { read: next, chosenId, lostName: null };
  return { read: next, chosenId: null, lostName: previous.read.candidates.find((person) => person.characterId === chosenId)?.name ?? null };
}

/** The selector's character and who the next turn follows without them. A null id is the Starting Character. */
export type CurrentPointOfView = { characterId: string | null; fallbackName: string };

/** For the Characters workspace. Null in a Game campaign, where the Starting Character always leads. */
export function currentPointOfView(state: PointOfViewSelectorState): CurrentPointOfView | null {
  const { read, chosenId } = state;
  if (read.playMode !== "story_only") return null;
  const without = selectedCandidate(chosenId !== null && chosenId !== read.selectedCharacterId ? { ...state, chosenId: null } : { ...state, chosenId: read.startingCharacterId ?? "" });
  return { characterId: selectedCandidate(state).characterId, fallbackName: without.name };
}

export type PointOfViewSession = {
  /** Reads the campaign's list. `submittedId` is the character of a turn that was being written when the page was reloaded. */
  open(campaignId: string, submittedId?: string): Promise<void>;
  refresh(): Promise<void>;
  /** A turn was accepted: a notice about the choice before it is over. */
  accepted(): Promise<void>;
  choose(characterId: string): void;
  /** Null until the first answer. */
  view(input: PointOfViewViewInput): PointOfViewSelectorView | null;
  submissionId(hasAcceptedTurn: boolean): string | undefined;
  /** Null until the first answer. */
  current(): CurrentPointOfView | null;
};

/** Holds the selector's state for one Story page. A failed read keeps the last list and the choice. */
export function createPointOfViewSession(options: { load(campaignId: string): Promise<PointOfViewSelection>; onChange(): void }): PointOfViewSession {
  let campaign: string | null = null, reads = 0, state: PointOfViewSelectorState | null = null, submitted: string | null = null;
  const refresh = async () => {
    const read = ++reads, campaignId = campaign;
    if (campaignId === null) return;
    let next: PointOfViewSelection;
    try { next = await options.load(campaignId); } catch { return; }
    if (read !== reads) return;
    state = reconcilePointOfView(state ?? { read: next, chosenId: submitted, lostName: null }, next);
    submitted = null;
    options.onChange();
  };
  return {
    open(campaignId, submittedId) {
      if (campaignId !== campaign) { campaign = campaignId; state = null; submitted = submittedId ?? null; options.onChange(); }
      return refresh();
    },
    refresh,
    accepted() {
      if (state) state = { ...state, lostName: null };
      return refresh();
    },
    choose(characterId) {
      if (!state?.read.available || !state.read.candidates.some((person) => person.characterId === characterId)) return;
      state = { read: state.read, chosenId: characterId === state.read.selectedCharacterId ? null : characterId, lostName: null };
      options.onChange();
    },
    view: (input) => state && pointOfViewSelectorView(state, input),
    submissionId: (hasAcceptedTurn) => state && hasAcceptedTurn ? pointOfViewForSubmission(state) : undefined,
    current: () => state && currentPointOfView(state)
  };
}
