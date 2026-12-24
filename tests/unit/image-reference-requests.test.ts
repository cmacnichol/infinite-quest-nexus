import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseProviderAllowlist } from "../../packages/database/src/config.js";
import { createProviderNetworkPolicy } from "../../packages/security/src/provider-network-policy.js";
import {
  callImageProvider,
  createProviderTransport,
  imageReferenceLimit,
  submitImageProvider,
  type ImageProviderRequest,
  type ProviderTransport,
  type TextProviderProfile
} from "../../packages/story-engine/src/providers.js";

type Sent = { path: string; headers: IncomingHttpHeaders; body: Buffer };
const picture = (name: string) => ({ b64_json: Buffer.from(name).toString("base64") });
const photos = [{ bytes: Buffer.from("first portrait"), mimeType: "image/jpeg" }, { bytes: Buffer.from("second portrait"), mimeType: "image/jpeg" }] as const;
const request: ImageProviderRequest = { prompt: "Two people in a boat.", size: "1024x1024", aspectRatio: "1:1", quality: "medium", outputFormat: "webp", negativePrompt: "text, watermark" };

/** The real transport in front of a real server, because only the sending gives a form its boundary. */
describe("an image request with portraits", () => {
  let sent: Sent[] = [], answers: { status?: number; body: unknown }[] = [], origin = "", transport: ProviderTransport;
  const server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
      sent.push({ path: incoming.url!, headers: incoming.headers, body: Buffer.concat(chunks) });
      const { status = 200, body } = answers.shift() ?? { body: { data: [picture(`picture ${sent.length}`)] } };
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    transport = createProviderTransport({ policy: createProviderNetworkPolicy({ allowlist: parseProviderAllowlist("127.0.0.1/32") }) });
  });
  beforeEach(() => { sent = []; answers = []; });
  afterAll(async () => { await transport.close(); server.close(); });

  const profile = (model: string, change: Partial<TextProviderProfile> = {}): TextProviderProfile => ({
    providerType: "openai_compatible", baseUrl: `${origin}/v1`, model, apiKey: "synthetic-key", contextWindowTokens: 32768, maxOutputTokens: 4096, temperature: 0, ...change });
  const form = async ({ headers, body }: Sent) => {
    const data = await new Response(new Uint8Array(body), { headers: { "content-type": headers["content-type"]! } }).formData();
    const files = data.getAll("image[]") as File[];
    data.delete("image[]");
    // A form carries line breaks as CRLF.
    return { fields: Object.fromEntries([...data].map(([name, value]) => [name, String(value).replaceAll("\r\n", "\n")])), files: await Promise.all(files.map(async (file) => [file.name, file.type, await file.text()])) };
  };

  it("goes to the edits endpoint of a compatible server as a form, one picture at a time", async () => {
    const result = await callImageProvider(profile("flux-edit-fixture"), { ...request, imageCount: 2, referencePhotos: photos }, transport);
    expect(result.artifacts).toHaveLength(2);
    expect(sent.map(({ path }) => path)).toEqual(["/v1/images/edits", "/v1/images/edits"]);
    expect(sent[0]!.headers).toMatchObject({ authorization: "Bearer synthetic-key", "content-type": expect.stringMatching(/^multipart\/form-data; boundary=/u) });
    const [first, second] = await Promise.all(sent.map(form));
    // Some servers refuse a number of pictures and a file format, so neither is sent.
    expect(first!.fields).toEqual({ model: "flux-edit-fixture", prompt: request.prompt, negative_prompt: "text, watermark", size: "1024x1024", quality: "medium", response_format: "b64_json", seed: expect.stringMatching(/^\d+$/u) });
    expect(second!.fields.seed).not.toBe(first!.fields.seed);
    expect(first!.files).toEqual([["image-1.jpg", "image/jpeg", "first portrait"], ["image-2.jpg", "image/jpeg", "second portrait"]]);
  });

  it("leaves the size out of the form when the provider chooses it", async () => {
    await callImageProvider(profile("flux-edit-fixture"), { ...request, size: "auto", referencePhotos: photos }, transport);
    expect((await form(sent[0]!)).fields).not.toHaveProperty("size");
  });

  it("keeps the options of GPT Image, which makes several pictures at once", async () => {
    answers.push({ body: { data: [picture("one"), picture("two")] } });
    await callImageProvider(profile("gpt-image-1"), { ...request, imageCount: 2, referencePhotos: photos }, transport);
    expect(sent).toHaveLength(1);
    expect((await form(sent[0]!)).fields).toEqual({ model: "gpt-image-1", prompt: `${request.prompt}\n\nAvoid: text, watermark.`, n: "2", size: "1024x1024", quality: "medium", output_format: "webp" });
  });

  it("goes to OpenRouter in the field for input pictures", async () => {
    await callImageProvider(profile("vendor/edit-fixture", { providerType: "openrouter", baseUrl: `${origin}/api/v1` }), { ...request, referencePhotos: photos }, transport);
    expect(sent[0]!.path).toBe("/api/v1/images");
    expect(JSON.parse(String(sent[0]!.body))).toEqual({
      model: "vendor/edit-fixture", prompt: request.prompt, n: 1, size: "1024x1024", quality: "medium", output_format: "webp", aspect_ratio: "1:1",
      input_references: photos.map(({ bytes }) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${bytes.toString("base64")}` } }))
    });
  });

  it.each([
    ["openai_compatible", "/v1", "flux-edit-fixture", "/v1/images/generations", { negative_prompt: "text, watermark", response_format: "b64_json", seed: expect.any(Number) }],
    ["openai_compatible", "/v1", "gpt-image-1", "/v1/images/generations", { prompt: `${request.prompt}\n\nAvoid: text, watermark.` }],
    ["openrouter", "/api/v1", "vendor/edit-fixture", "/api/v1/images", { aspect_ratio: "1:1" }]
  ] as const)("is the same as before without portraits (%s %s %s)", async (providerType, base, model, path, more) => {
    for (const referencePhotos of [undefined, []]) await callImageProvider(profile(model, { providerType, baseUrl: `${origin}${base}` }), { ...request, ...(referencePhotos ? { referencePhotos } : {}) }, transport);
    for (const { headers, body, path: to } of sent) {
      expect([to, headers["content-type"]]).toEqual([path, "application/json"]);
      expect(JSON.parse(String(body))).toEqual({ model, prompt: request.prompt, n: 1, size: "1024x1024", quality: "medium", output_format: "webp", ...more });
    }
    expect(sent).toHaveLength(2);
  });

  it("keeps the status of a refusal, which decides what happens next", async () => {
    answers.push({ status: 400, body: { error: { message: "This model does not support this media modality." } } });
    await expect(callImageProvider(profile("flux-fixture"), { ...request, referencePhotos: photos }, transport)).rejects.toMatchObject({ name: "ProviderHttpError", statusCode: 400 });
    expect(sent).toHaveLength(1);
  });

  it("is not sent to a provider that would lose the portraits", async () => {
    for (const providerType of ["lmstudio", "manifest", "sogni", "sogni_sdk"] as const) {
      await expect(submitImageProvider(profile("image-fixture", { providerType }), { ...request, referencePhotos: photos }, transport)).rejects.toThrow("takes no reference photos");
      await expect(imageReferenceLimit(profile("image-fixture", { providerType }), transport)).resolves.toBe(0);
    }
    expect(sent).toEqual([]);
  });

  describe("how many a model takes", () => {
    it("is known for OpenAI, and shown by an attempt for any other compatible server", async () => {
      const openAi = { baseUrl: "https://api.openai.com/v1" };
      await expect(imageReferenceLimit(profile("gpt-image-1", openAi), transport)).resolves.toBe(16);
      await expect(imageReferenceLimit(profile("dall-e-3", openAi), transport)).resolves.toBe(0);
      await expect(imageReferenceLimit(profile("gpt-image-1"), transport)).resolves.toBeNull();
      expect(sent).toEqual([]);
    });

    it("comes from the models list of OpenRouter, in one request", async () => {
      const row = (id: string, supported_parameters?: object) => ({ id, ...(supported_parameters ? { supported_parameters } : {}) });
      const body = { data: [row("vendor/two", { input_references: { type: "range", min: 0, max: 2 } }), row("vendor/none", { seed: { type: "boolean" } }), row("vendor/silent")] };
      for (const [model, limit] of [["vendor/two", 2], ["vendor/none", 0], ["vendor/silent", 0], ["vendor/unlisted", 0]] as const) {
        answers.push({ body });
        await expect(imageReferenceLimit(profile(model, { providerType: "openrouter", baseUrl: `${origin}/api/v1` }), transport), model).resolves.toBe(limit);
      }
      expect(sent.map(({ path }) => path)).toEqual(Array(4).fill("/api/v1/images/models"));
      answers.push({ status: 503, body: {} });
      await expect(imageReferenceLimit(profile("vendor/two", { providerType: "openrouter", baseUrl: `${origin}/api/v1` }), transport)).rejects.toMatchObject({ statusCode: 503 });
    });
  });
});
