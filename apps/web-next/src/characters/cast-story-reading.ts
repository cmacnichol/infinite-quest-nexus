import { CAST_TRACKING_PROBLEM_COPY, type CastAutomaticScan, type CastBackfillProgress } from "@infinite-quest/contracts";

export type StoryReading = Readonly<{
  text: string;
  /** Label of the button that starts the reading now; null when there is nothing for the player to start. */
  action: string | null;
  /** The state changes by itself, so it is worth asking the server again. */
  moving: boolean;
}>;

const turns = (count: number) => `${count} earlier turn${count === 1 ? "" : "s"}`;
const READ = "Read the earlier story";

/** One sentence on how far the story has been read for characters. Null when reading is off or an older server does not say. */
export function storyReading(automatic: CastAutomaticScan | undefined, scan: CastBackfillProgress | null): StoryReading | null {
  if (!automatic || automatic.state === "off") return null;
  const waiting = `${turns(automatic.untrackedTurns)} ${automatic.untrackedTurns === 1 ? "has" : "have"} not been read for characters yet.`;
  switch (automatic.state) {
    case "scanning": {
      if (!scan) return { text: "The earlier story is being read for characters.", action: null, moving: true };
      const progress = `${scan.completeTurns} of ${scan.throughTurn - scan.fromTurn + 1} turns read.`;
      if (scan.status !== "paused") return { text: `Reading the story for characters: ${progress}`, action: null, moving: true };
      return scan.pauseReason === "provider_wait"
        ? { text: `The provider did not answer. Reading continues by itself: ${progress}`, action: null, moving: true }
        : { text: `Reading is paused: ${progress}`, action: null, moving: false };
    }
    case "up_to_date": return scan?.status === "failed"
      ? { text: `${scan.failedTurns} turn${scan.failedTurns === 1 ? "" : "s"} could not be read for characters.`, action: null, moving: false }
      : { text: "The whole story has been read for characters.", action: null, moving: false };
    case "waiting": return { text: `${waiting} This starts by itself in a moment.`, action: null, moving: true };
    case "checking": return { text: `${waiting} First, a short test request checks the text model. This can take a few minutes.`, action: null, moving: true };
    case "blocked": return { text: `${waiting} ${CAST_TRACKING_PROBLEM_COPY[automatic.problem ?? "unexpected"]} Nexus tries again by itself.`, action: "Try again now", moving: true };
    case "stopped": return { text: `${waiting} You cancelled this, so it does not start by itself.`, action: READ, moving: false };
    case "idle": return { text: waiting, action: READ, moving: false };
  }
}
