// Runs inside the restored server container (see restore-drill.mjs) and prints one JSON line.
// It reports numbers only: no titles, no story text, no file names and no keys.
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { decryptCredential } from "/app/dist/packages/story-engine/src/credentials.js";

const PICTURES_TO_LOAD = 5;
const sha256 = (content) => createHash("sha256").update(content).digest("hex");
const database = new pg.Client({ connectionString: process.env.DATABASE_URL });
await database.connect();
const rows = async (sql, values) => (await database.query(sql, values)).rows;
const read = (path) => fetch(`http://127.0.0.1:8080/api/v1${path}`, { signal: AbortSignal.timeout(60_000) });
const json = async (path) => {
  const response = await read(path);
  if (!response.ok) throw new Error(`The server answered ${response.status}.`);
  return response.json();
};

// The campaign with the longest accepted story.
const [campaign] = await rows(`
  SELECT c.id, c.active_turn_number AS turns FROM campaigns c
  WHERE c.active_turn_number > 0 AND EXISTS (SELECT 1 FROM turns t WHERE t.campaign_id = c.id)
  ORDER BY c.active_turn_number DESC, c.id LIMIT 1`);

async function checkStory() {
  if (!campaign) return { result: "not checked", detail: "The backup has no campaign with an accepted turn." };
  const listed = await json(`/campaigns/${campaign.id}/turns?limit=50`);
  const newest = Math.max(0, ...listed.turns.map((turn) => turn.turnNumber));
  if (newest !== campaign.turns) throw new Error(`The campaign should end at turn ${campaign.turns}, but the server shows turn ${newest}.`);
  if (listed.turns.some((turn) => !turn.narration?.trim())) throw new Error("A turn has no text.");
  return { result: "passed", detail: `The longest campaign opens and ends at turn ${newest}.` };
}

async function checkPictures() {
  const pictures = await rows("SELECT id, storage_path, byte_length::float8 AS bytes, content_hash FROM assets WHERE storage_driver = 'filesystem' ORDER BY created_at, id");
  if (pictures.length === 0) return { result: "not checked", detail: "The backup has no stored picture." };
  let missing = 0;
  let wrongSize = 0;
  for (const picture of pictures) {
    const file = await stat(join(process.env.ASSET_STORAGE_ROOT, picture.storage_path)).catch(() => null);
    if (!file) missing += 1;
    else if (file.size !== picture.bytes) wrongSize += 1;
  }
  if (missing || wrongSize) throw new Error(`Of ${pictures.length} pictures, ${missing} files are missing and ${wrongSize} have the wrong size. assets.tar does not fit this database.`);
  const step = Math.max(1, Math.floor(pictures.length / PICTURES_TO_LOAD));
  const sample = pictures.filter((_, index) => index % step === 0).slice(0, PICTURES_TO_LOAD);
  for (const picture of sample) {
    const response = await read(`/assets/${picture.id}`);
    if (!response.ok) throw new Error(`The server answered ${response.status} for a stored picture.`);
    const content = Buffer.from(await response.arrayBuffer().catch(() => { throw new Error("The server stopped sending a stored picture. Its file is probably damaged."); }));
    // Older versions saved the hash of the Base64 text instead of the hash of the file.
    if (![sha256(content), sha256(content.toString("base64"))].includes(picture.content_hash.replace(/^sha256:/u, ""))) throw new Error("A picture has other content than the database says.");
  }
  return { result: "passed", detail: `All ${pictures.length} picture files are there. ${sample.length} of them were loaded and are unchanged.` };
}

async function checkChronicle() {
  if (!campaign) return { result: "not checked", detail: "The backup has no campaign with an accepted turn." };
  // Facts come first in the limited space of the answer. In a long campaign, the text of one turn can be left out although the search works.
  const [entry] = await rows(`SELECT content FROM chronicle_memories WHERE campaign_id = $1
    ORDER BY (memory_kind = 'canonical_fact') DESC, ordinal DESC, id LIMIT 1`, [campaign.id]);
  if (!entry) throw new Error("The longest campaign has no Chronicle entry.");
  const words = [...new Set(entry.content.toLowerCase().match(/\p{L}{5,}/gu) ?? [])].slice(0, 12);
  if (words.length === 0) return { result: "not checked", detail: "The chosen Chronicle entry has no word to search for." };
  const answer = await json(`/campaigns/${campaign.id}/memory/context-preview?query=${encodeURIComponent(words.join(" "))}`);
  const found = (answer.scopes?.chronicle ?? []).filter(({ content, lexicalRelevance }) => lexicalRelevance > 0 && words.some((word) => content.toLowerCase().includes(word)));
  if (found.length === 0) throw new Error("The search for words of a Chronicle entry found nothing.");
  return { result: "passed", detail: "The search for words of a Chronicle entry finds matching entries." };
}

async function checkKeys() {
  const saved = await rows(`SELECT encrypted_api_key AS ciphertext, credential_nonce AS nonce, credential_auth_tag AS "authTag", credential_key_version AS "keyVersion"
    FROM provider_profiles WHERE encrypted_api_key IS NOT NULL`);
  if (saved.length === 0) return { result: "not checked", detail: "The backup has no saved provider key, so the encryption key could not be checked." };
  let unreadable = 0;
  for (const credential of saved) {
    try { if (!decryptCredential(credential, process.env.CREDENTIAL_ENCRYPTION_KEY)) unreadable += 1; } catch { unreadable += 1; }
  }
  if (unreadable) throw new Error(`${unreadable} of ${saved.length} saved provider keys cannot be read. The encryption key does not belong to this backup.`);
  return { result: "passed", detail: `All ${saved.length} saved provider keys can be read.` };
}

const checks = {};
for (const [name, check] of Object.entries({ story: checkStory, pictures: checkPictures, chronicle: checkChronicle, providerKeys: checkKeys })) {
  checks[name] = await check().catch((error) => ({ result: "failed", detail: error.message }));
}
const [counts] = await rows(`SELECT (SELECT count(*)::int FROM worlds) AS worlds, (SELECT count(*)::int FROM campaigns) AS campaigns,
  (SELECT count(*)::int FROM turns) AS turns, (SELECT count(*)::int FROM assets) AS pictures`);
await database.end();
process.stdout.write(`${JSON.stringify({ checks, counts })}\n`);
