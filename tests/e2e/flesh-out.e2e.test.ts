import { openStoryPage } from "./helpers/campaign-characters-fixture.js";
import { fleshOutJourneys } from "./helpers/flesh-out-journeys.js";

fleshOutJourneys({ name: "story", load: openStoryPage, characters: page => page.locator("#storyContainer").getByRole("button", { name: "Characters", exact: true }) });
