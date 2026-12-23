import { confirmAction, type Confirmation } from "../ui/confirm-dialog.js";

const QUESTIONS = {
  "undo-latest": (turn: number) => ({ title: `Undo Turn ${turn}?`, message: "The latest turn is removed from the story. You continue from the turn before it.", confirm: "Undo turn", kind: "danger" }),
  "correct-narration": (turn: number) => ({ title: `Save the correction of Turn ${turn}?`, message: "The new text replaces the old one in the story and in what the Chronicle remembers. The original text is kept.", confirm: "Save correction" }),
  branch: (turn: number) => ({ title: `Branch from Turn ${turn}?`, message: "A new campaign continues after this turn. This campaign stays as it is.", confirm: "Create branch" }),
  rewind: (turn: number) => ({ title: `Rewind to Turn ${turn}?`, message: "Every later turn is removed from this campaign.", details: ["Branch instead if you want to keep them."], confirm: "Rewind campaign", kind: "danger" })
} satisfies Record<string, (turn: number) => Confirmation>;

/** Asks before accepted turns are changed or removed. */
export const confirmTurnChange = (document: Document, change: keyof typeof QUESTIONS, turnNumber: number, opener?: HTMLElement | null): Promise<boolean> =>
  confirmAction(document, QUESTIONS[change](turnNumber), opener);
