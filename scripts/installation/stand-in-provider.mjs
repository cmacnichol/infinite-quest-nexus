// Answers like an OpenAI-compatible server, always with the same invented text and the same small picture.
import { createServer } from "node:http";
import { deflateSync, crc32 } from "node:zlib";

const turn = {
  narration: "A lantern swings above the empty station as the next path opens.",
  choices: ["Follow the lantern.", "Inspect the platform.", "Call into the tunnel.", "Wait for the signal."],
  custom_action_suggestion: "Study the station map.",
  scratchpad: "",
  tracker_updates: [],
  image_prompt: "",
  continuity_summary: "The traveler has reached an empty station.",
  canonical_facts: ["A lantern marks the open path."],
  superseded_facts: [],
  canonical_fact_updates: [],
  open_threads: ["Learn who lit the lantern."]
};
const coverage = { covered: true, missing_required_beats: [], contradictions: [] };

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4);
  const check = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  check.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, check]);
}

function picture(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 90)]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(pixels)), pngChunk("IEND", Buffer.alloc(0))
  ]);
}

createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const send = (status, value) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
  if (request.url.endsWith("/models")) return send(200, { object: "list", data: [{ id: "stand-in", object: "model" }] });
  if (request.url.endsWith("/images/generations")) return send(200, { created: 1, data: [{ b64_json: picture(256, 384).toString("base64") }] });
  if (request.url.endsWith("/chat/completions")) {
    const answer = JSON.parse(body).response_format?.json_schema?.name === "scene_coverage" ? coverage : turn;
    return send(200, {
      id: "stand-in", model: "stand-in",
      choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(answer) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    });
  }
  return send(404, { error: { message: `The stand-in provider has no ${request.method} ${request.url}.` } });
}).listen(8081, "0.0.0.0");
