import { bootstrapStoryPlayer, createStoryPlayerComposition } from "./composition.js";
import { keepLinksInOldInterface } from "./old-address.js";
import { startStoryPlayer } from "./story.js";

export { resolveResumeCampaign } from "@infinite-quest/client-core";
export type { ResumeCampaign } from "@infinite-quest/client-core";

keepLinksInOldInterface();
bootstrapStoryPlayer(createStoryPlayerComposition, startStoryPlayer);
