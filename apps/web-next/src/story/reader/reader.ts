import { actionButton, make, setText, statusLine } from "../dom.js";
import { mountStartFailure, type StartFailure } from "../failure-parts.js";
import { drawOpening, type OpeningState } from "./opening.js";
import { mountRecovery, type RecoveryState } from "./recovery.js";
import { mountScene, type Scene, type SceneActions, type SceneState } from "./scene.js";
import { mountStreamPreview, showsPreview, type StreamPreviewState } from "./stream-preview.js";
import { mountTurnBar, type TurnBarState } from "./turn-bar.js";
import "./reader.css";

export interface ReaderNotice {
  readonly text: string;
  readonly action?: Readonly<{ action: string; label: string; turnNumber?: number }>;
}

/** The buttons above and below a group of scenes. */
export interface SceneGroupState {
  readonly older: boolean;
  readonly newer: boolean;
  readonly loading: "older" | "newer" | null;
  readonly failed: Readonly<{ direction: "older" | "newer"; text: string }> | null;
}

export interface ReaderState {
  /** Null while no campaign is open. */
  readonly bar: TurnBarState | null;
  readonly opening: OpeningState | null;
  /** Why the opening of the story was not sent. */
  readonly openingFailure?: StartFailure | null;
  readonly scenes: readonly SceneState[];
  /** Keeps a column for pictures beside the text, also on a turn without any, so the text stays in its place. */
  readonly pictureColumn: boolean;
  readonly group: SceneGroupState | null;
  readonly preview: StreamPreviewState;
  readonly recovery: RecoveryState;
  readonly notice: ReaderNotice | null;
  /** Null shows the composer. A number says where the story continues instead. */
  readonly earlierThan: number | null;
  readonly composerVisible: boolean;
}

export interface StoryReader {
  readonly composerRoot: HTMLElement;
  readonly preview: HTMLElement;
  readonly recovery: HTMLElement;
  update(state: ReaderState): void;
  scenes(): readonly HTMLElement[];
  /** Everything that is being read: the scenes, and the turn that is being written. */
  texts(): readonly HTMLElement[];
  /** Where a turn is on the page. While it is being written, that is its text so far. */
  scene(turnNumber: number): HTMLElement | null;
  inset(): number;
  flush(): void;
  /** The Web Awesome buttons have drawn themselves. Until then the bar and the scenes are not as high as they will be. */
  settled(): Promise<void>;
  dispose(): void;
}

function mountGroupEdge(document: Document, direction: "older" | "newer") {
  const element = make(document, "div", "story-scene-group");
  const load = actionButton(document, `load-${direction}-scenes`, `Load ${direction} scenes`);
  const status = statusLine(document, "story-scene-group-status");
  const retry = actionButton(document, "retry-scene-group", "Retry scene group");
  element.append(load, status);
  return {
    element,
    update(state: SceneGroupState | null) {
      const failed = state?.failed?.direction === direction ? state.failed : null;
      const loading = state?.loading === direction;
      element.hidden = !state || !(state[direction] || loading || failed);
      if (element.hidden) return;
      load.disabled = state!.loading !== null || state!.failed !== null;
      setText(status, loading ? "Loading scene group…" : failed?.text ?? "");
      status.hidden = !status.textContent;
      if (failed && !retry.parentElement) element.append(retry); else if (!failed) retry.remove();
    }
  };
}

export function mountStoryReader(root: HTMLElement, actions: SceneActions, onText: () => void): StoryReader {
  const document = root.ownerDocument;
  root.dataset.storyReader = "";
  const bar = mountTurnBar(document);
  const page = make(document, "div", "story-page");
  const notice = make(document, "div", "story-notice");
  notice.dataset.storyNotice = "";
  const noticeText = statusLine(document, "story-notice-text");
  notice.append(noticeText);
  const opening = make(document, "div", "story-opening");
  const openingFailure = mountStartFailure(document);
  const older = mountGroupEdge(document, "older"), newer = mountGroupEdge(document, "newer");
  const scenes = make(document, "div", "story-scenes");
  const preview = mountStreamPreview(document, onText);
  const recovery = mountRecovery(document);
  const composerRoot = make(document, "section", "story-composer-root");
  composerRoot.dataset.composerRoot = "";
  composerRoot.setAttribute("aria-label", "Story controls");
  const earlier = make(document, "div", "story-earlier");
  earlier.dataset.storyEarlier = "";
  const earlierText = make(document, "p");
  const goLatest = actionButton(document, "jump-to-latest", "Go to the latest turn");
  earlier.append(earlierText, goLatest);
  page.append(notice, opening, openingFailure.element, older.element, scenes, newer.element, preview.element, recovery.element, earlier, composerRoot);
  root.replaceChildren(page);

  const shown = new Map<string, Scene>();
  let order: readonly string[] = [];
  let writtenTurnNumber = 0;
  let openingSignature = "", noticeSignature = "";

  // These parts are drawn anew when they change. A button that is replaced between press and release never gets its click.
  let pressed = false;
  let held: ReaderState | null = null;
  const onPress = (event: Event) => {
    const button = (event.target as Element | null)?.closest?.("wa-button");
    if (button && [notice, opening, recovery.element].some((part) => part.contains(button))) pressed = true;
  };
  const release = () => {
    pressed = false;
    const state = held;
    held = null;
    if (state) updatePanels(state);
  };
  // The click comes right after the release. It runs before the button's own handler, which may draw again.
  const onClick = () => { pressed = false; };
  const onRelease = () => { if (pressed || held) setTimeout(release, 0); };
  root.addEventListener("pointerdown", onPress, true);
  root.addEventListener("click", onClick, true);
  document.addEventListener("pointerup", onRelease);
  document.addEventListener("pointercancel", onRelease);

  const updateScenes = (states: readonly SceneState[]) => {
    const ids = states.map((state) => state.turn.id);
    for (const [id, scene] of shown) if (!ids.includes(id)) { scene.dispose(); scene.element.remove(); shown.delete(id); }
    for (const state of states) {
      let scene = shown.get(state.turn.id);
      if (!scene) shown.set(state.turn.id, scene = mountScene(document, actions));
      scene.update(state);
    }
    // Moving an element that is in place would take its focus away.
    if (ids.length !== order.length || ids.some((id, index) => id !== order[index])) {
      ids.forEach((id, index) => {
        const { element } = shown.get(id)!;
        if (scenes.children[index] !== element) scenes.insertBefore(element, scenes.children[index] ?? null);
      });
    }
    order = ids;
    scenes.hidden = !ids.length;
  };

  const updatePanels = (state: ReaderState) => {
    if (pressed) { held = state; return; }
    held = null;
    const nextOpening = JSON.stringify(state.opening);
    if (nextOpening !== openingSignature) {
      openingSignature = nextOpening;
      opening.replaceChildren(...(state.opening ? drawOpening(document, state.opening) : []));
      opening.hidden = !state.opening;
    }
    openingFailure.update(state.openingFailure ?? null);

    const nextNotice = JSON.stringify(state.notice);
    if (nextNotice !== noticeSignature) {
      noticeSignature = nextNotice;
      setText(noticeText, state.notice?.text ?? "");
      notice.replaceChildren(noticeText);
      const offered = state.notice?.action;
      if (offered) {
        const button = actionButton(document, offered.action, offered.label);
        if (offered.turnNumber !== undefined) button.dataset.turnNumber = String(offered.turnNumber);
        notice.append(button);
      }
      notice.hidden = !state.notice;
    }

    recovery.element.hidden = !recovery.update(state.recovery);
  };

  const visibleScenes = () => order.map((id) => shown.get(id)!.element).filter((element) => !element.hidden);

  return {
    composerRoot,
    preview: preview.element,
    recovery: recovery.element,
    update(state) {
      if (state.bar) {
        bar.update(state.bar);
        if (!bar.element.parentElement) root.prepend(bar.element);
      } else bar.element.remove();

      updatePanels(state);
      page.dataset.pictures = state.pictureColumn ? "beside" : "none";
      older.update(state.group);
      updateScenes(state.scenes);
      newer.update(state.group);
      preview.update(state.preview);
      preview.element.hidden = !showsPreview(state.preview.generation);
      writtenTurnNumber = state.preview.turnNumber;
      if (state.earlierThan !== null) setText(earlierText, `You are reading an earlier turn. The story continues after Turn ${state.earlierThan}.`);
      earlier.hidden = state.earlierThan === null;
      composerRoot.hidden = !state.composerVisible;
    },
    scenes: visibleScenes,
    texts: () => preview.element.hidden ? visibleScenes() : [...visibleScenes(), preview.element],
    scene(turnNumber) {
      const found = [...shown.values()].find(({ element }) => element.dataset.turnNumber === String(turnNumber))?.element;
      if (found && !found.hidden) return found;
      return found || (turnNumber === writtenTurnNumber && !preview.element.hidden) ? preview.element : null;
    },
    inset: () => bar.element.parentElement ? bar.inset() : 0,
    flush: preview.flush,
    async settled() {
      const buttons = [...root.querySelectorAll<HTMLElement & { updateComplete?: Promise<unknown> }>("wa-button, wa-dropdown")];
      await Promise.all(buttons.map((button) => button.updateComplete));
    },
    dispose() {
      held = null;
      root.removeEventListener("pointerdown", onPress, true);
      root.removeEventListener("click", onClick, true);
      document.removeEventListener("pointerup", onRelease);
      document.removeEventListener("pointercancel", onRelease);
      for (const scene of shown.values()) scene.dispose();
      preview.dispose();
    }
  };
}
