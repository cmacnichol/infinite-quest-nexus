import "../../apps/web-next/src/styles.css";
import "../../apps/web-next/src/story-player.css";
import { applyReadingSettings } from "../../apps/web-next/src/story/reading-settings.js";
import { mountStoryReader } from "../../apps/web-next/src/story/reader/reader.js";
import { mountComposer } from "../../apps/web-next/src/story/ui/composer.js";
import { applyTheme } from "../../apps/web-next/src/theme.js";
import { createButton } from "../../apps/web-next/src/ui/controls.js";
import type { StoryWidth } from "../../packages/client-web/src/index.js";
import { DEFAULT_READER_PREFERENCES, type IllustrationConfigResponse, type ReaderPreferences } from "../../packages/contracts/src/index.js";
import { storyPassage, storyTurn } from "../helpers/story-turns.js";
import "./catalogue.css";

interface CataloguePanel {
  readonly id: string;
  readonly label: string;
  readonly width: StoryWidth;
  readonly pictures?: boolean;
  readonly preferences?: Partial<ReaderPreferences>;
  readonly draft?: string;
  readonly style: "action_only" | "flexible_action" | "flexible_scene";
  /** The next turn is being written. */
  readonly writing?: boolean;
}

const panels: readonly CataloguePanel[] = [
  { id: "automatic", label: "Profile width, with a picture", width: "auto", pictures: true, style: "flexible_action" },
  { id: "comfortable", label: "Comfortable, with a draft", width: "comfortable", draft: "A tall draft\nthat shows how the field grows.", style: "flexible_action" },
  { id: "wide", label: "Wide, sepia", width: "wide", preferences: { theme: "sepia", fontFamily: "serif" }, style: "flexible_scene" },
  { id: "full", label: "Full width, a turn being written", width: "full", style: "action_only", writing: true }
];

const passages = [
  "A thin bell sounds somewhere beyond the empty platform, then falls silent before its echo can find the roof.",
  "At the far end, the weathered door waits beneath a painted number that has faded to a pale crescent. Three chalk marks point toward it, each laid down by a different hand.",
  "The air carries rain and old iron. Nothing moves on the tracks, but the station clock has begun to tick backward."
];

const ignore = () => undefined;

function mountPanel(host: HTMLElement, panel: CataloguePanel): { dispose(): void } {
  const document = host.ownerDocument;
  const narration = passages.join("\n\n");
  const turn = storyTurn(1, { action: "Survey the empty platform.", narration, choices: ["Cross the threshold", "Read the chalk marks", "Wait for a signal"] });
  const passage = storyPassage(turn, 0, narration, 1);
  const segments = panel.pictures ? [{ ...passage, variants: passage.variants.map((variant) => ({ ...variant, url: "/ui-test/quiet-leaf-door.png" })) }] : [];
  const generation = panel.writing ? {
    jobId: "fixture", origin: "submitted", operation: { operationKind: "append", replacementTurnId: null }, narration: passages[0], snapshot: null, hydratedGeneration: null,
    review: null, unsupportedReviewVersion: null, monitoring: "attached", transport: { state: "healthy" }, result: { state: "pending" }
  } as never : null;

  const reader = mountStoryReader(host, { picture: ignore, pictures: ignore }, ignore);
  reader.update({
    bar: { title: "Fixture Story", turnNumber: 1, latestTurnNumber: 1, openingTurnNumber: null }, opening: null, group: null, notice: null, earlierThan: null,
    scenes: [{
      turn, latest: true, titled: false, locked: panel.writing === true, rewriting: false, picturesVisible: true,
      illustrations: {
        status: "ready", campaignId: "fixture", segments, shown: {}, pending: null, message: null, messageTurnId: null,
        config: { enabled: true, sourcePolicy: "library_only", aspectRatio: "2:3" } as IllustrationConfigResponse
      }
    }],
    pictureColumn: segments.length > 0,
    preview: { generation, turnNumber: 2, following: true },
    recovery: { generation, decisionInFlight: false, decisionError: null },
    composerVisible: generation === null
  });
  applyReadingSettings(host, panel.width, { ...DEFAULT_READER_PREFERENCES, ...panel.preferences }, segments.length > 0);

  const composer = mountComposer(document, {
    draft: ignore, clearDraft: ignore, mode: ignore, choose: ignore, length: ignore, continueStory: ignore, retryTurn: ignore, resolveDraft: ignore
  });
  reader.composerRoot.append(composer.element);
  composer.update({
    draft: { ownerKey: panel.id, value: panel.draft ?? "", disabled: false },
    input: { style: panel.style, value: panel.style === "flexible_scene" ? "scene" : "action", disabled: false },
    choices: { choices: turn.choices, selected: [], disabled: false, sendsAtOnce: false },
    length: { campaignDefault: "standard", override: null, disabled: false },
    canContinue: true, canRetry: true, status: null
  });
  return { dispose() { composer.dispose(); reader.dispose(); } };
}

/** The Story page's reader and composer in a few states, for a look at both themes. */
export function mountCatalogue(root: HTMLElement, panelId: string | null = null): { dispose(): void } {
  const document = root.ownerDocument;
  root.dataset.catalogue = "story";
  const themes = document.createElement("div");
  themes.className = "story-catalogue__themes";
  for (const theme of ["light", "dark"] as const) {
    themes.append(createButton(document, `Use ${theme} theme`, { onClick: () => applyTheme(document.documentElement, theme) }));
  }
  root.replaceChildren(themes);

  const chosen = panels.filter((panel) => panel.id === panelId);
  const mounted = (chosen.length ? chosen : panels).map((panel) => {
    const section = document.createElement("section");
    section.className = "story-catalogue__panel";
    const heading = document.createElement("h2");
    heading.textContent = panel.label;
    const host = document.createElement("div");
    host.className = "story-reader";
    section.append(heading, host);
    root.append(section);
    return mountPanel(host, panel);
  });

  return {
    dispose() {
      for (const panel of mounted) panel.dispose();
      root.replaceChildren();
      delete root.dataset.catalogue;
    }
  };
}
