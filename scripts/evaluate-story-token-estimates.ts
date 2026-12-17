import { readFile } from "node:fs/promises";
import { summarizeStoryTokenEstimates } from "./lib/story-token-estimates.js";

// This runner only accepts content-free observations. It never dispatches a request.
const source = process.argv[2] ?? new URL("../tests/fixtures/history-coverage/story-token-observations.json", import.meta.url);
const records: unknown = JSON.parse(await readFile(source, "utf8"));
process.stdout.write(JSON.stringify(summarizeStoryTokenEstimates(records), null, 2) + "\n");
