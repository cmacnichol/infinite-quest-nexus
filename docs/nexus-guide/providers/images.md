# Configure an image provider

Create a separate provider profile with the **Illustrations** role.

1. Enter its independent base URL and API key.
2. Discover or enter an image-capable model.
3. Under **Picture settings**, choose the image size, quality and file format that campaigns start with.
4. Save and enable the profile.
5. Open the campaign and choose **Illustrations**.
6. Under **Automatic pictures**, choose when new pictures are made, the provider and the model.
7. Open **Size, quality and prompt** to change the size, quality, file format or number of attempts for this campaign.
8. Select **Save picture settings**.

OpenRouter uses its dedicated image API; Sogni offers separate Creative Workflow and Supernet SDK asynchronous adapters; generic profiles use a compatible image-generation endpoint. Nexus validates PNG, JPEG, or WebP before storing it. Temporary Sogni artifact URLs are downloaded by the worker and are not retained as the generated asset; generic image URLs and SVG output are rejected.

OpenRouter image discovery uses its dedicated image-model inventory and removes entries that explicitly advertise a non-image output modality. When OpenRouter exposes endpoint pricing, the picker labels it as image pricing by its billing unit, such as image or megapixel. This is intentionally separate from text-model input and output token pricing.

Accepted-turn image jobs receive a fiction-only prompt after acceptance. Provisional streaming jobs can begin earlier; see the [illustration lifecycle and open validation-boundary conflict](../../concepts/illustration-pipeline.md#provisional-streaming-path-and-open-contract-conflict). Image failure never reruns or rejects the story turn.

When a campaign uses **AI-refined visual prompt** mode, **Campaign illustrations** provides a modal editor containing the complete default visual-translation prompt. Each campaign starts with that default and may save its own prompt. **Restore default** replaces the editor contents with the application default.

For each refinement call, Nexus sends the selected fiction excerpt plus a compact fiction-only context: world premise, genre and tone, the campaign art style, the selected character description, the end of the previous turn, and the end of the preceding segment of the same turn. Segments refined while a turn is still streaming receive the same context. The context is capped and labeled as continuity reference so the model illustrates the selected excerpt rather than an earlier event. Mechanics, private reasoning, and unsafe scratchpad content remain excluded.

### GPT Image and compatible servers

Select **OpenAI-compatible** with the **Illustrations** role. Enter the image endpoint and its own credential. The native OpenAI Story profile handles text only.

For a recognized GPT Image model ID, Nexus calls `/v1/images/generations` with `output_format` and reads the base64 result. The [Images API](https://developers.openai.com/api/reference/resources/images/methods/generate) rejects the legacy `response_format` field on these models. Use the model ID advertised by the server. For other compatible model IDs, including custom aliases, Nexus retains `response_format: "b64_json"` for servers that require it.

- Choose PNG, JPEG or WebP and Automatic, Low, Medium or High quality.
- With the size **Automatic**, Nexus sends no size and the provider chooses one.
- Use `1024x1024`, `1536x1024` or `1024x1536` for GPT Image 1 variants and `chatgpt-image-latest`. Older IDs remain available for compatible servers that still offer them.
- GPT Image 2 and the Sunburst and Flare models also accept [custom dimensions](https://developers.openai.com/api/docs/guides/image-generation). Both edges must be multiples of 16 and at most 3,840 pixels. Keep the aspect ratio between 1:3 and 3:1 and the total between 655,360 and 8,294,400 pixels.

Nexus checks the size against a recognized GPT Image model when you save it, and again before sending the image request. The limits of other models are not known to Nexus. If a server rejects a generation, correct the illustration settings and regenerate the image. Retrying an image job leaves the accepted turn intact.

### mlx-serve and other local servers

Enter the address with the port, such as `http://192.0.2.10:8080/v1`. Nexus calls it from its own server, so `localhost` means the computer or container that runs Nexus. An address in a private network must be listed in [`PROVIDER_NETWORK_ALLOWLIST`](../../installation/environment-configuration.md). See [Why the model list is unavailable](./model-discovery.md#why-the-model-list-is-unavailable).

- The model list shows the models whose row names `image` as a capability or output. mlx-serve reports this for every image model, loaded or not.
- mlx-serve draws `1024x1024` when it gets no size, and uses the nearest size a model supports. A large size can need more memory than is free. Choose a smaller one if the picture fails.
- Some servers, mlx-serve among them, return PNG whatever file format was requested. Nexus reads the type from the picture itself.
- mlx-serve makes one picture for each request. When a campaign asks for two pictures per segment, Nexus sends a second request for the missing one, so the pictures take twice as long. A server that returns the same picture both times can only be used with one picture per segment.
- Nexus sends a random `seed` with each request, except to GPT Image models and OpenRouter. Without it, mlx-serve draws the same picture whenever the prompt is the same.

### llama-swap

llama-swap tells its clients what a model makes only when its configuration says so. Without that, Nexus lists the models whose ID or name contains a known image model family, such as `flux` or `krea`. To have any other image model listed, add this to the model in the llama-swap configuration, or enter its ID under **Custom model ID**:

```yaml
    capabilities:
      in: [text]
      out: [image]
```

If llama-swap requires an API key, enter it in the profile. Without it, the model list ends with HTTP 401.

### Style and exclusions

The **Style** group appears when the campaign generates images.

- **Art style** is added to every generated image prompt, after the scene and before the character reference. Use it to keep one medium and palette across the campaign, for example "ink and watercolor storybook, muted palette". When it is set, the refinement prompt does not choose its own style. Leave it empty to let each prompt choose.
- **Exclude from images** lists things images should not contain. Nexus sends it as a negative prompt to providers that accept one, such as Sogni. Other endpoints, including OpenAI-compatible and OpenRouter profiles, receive it as a closing "Avoid: …" sentence. New campaigns start with text, captions, watermarks, logos, interface elements, speech bubbles, and borders excluded.

Exclusions are kept out of the main prompt because diffusion models tend to draw what a prompt names, even after "do not". Composed prompts are limited to 3,400 characters. When a scene is longer, Nexus shortens the scene text and keeps the art style and character reference.

Image provider defaults and campaign settings have different scopes. Campaigns own the selected profile, model, requested size, aspect ratio, quality, format, and attempt count. Sogni profiles additionally own image count, polling intervals, and the remote generation deadline. Only the Supernet SDK adapter exposes a content-filter override; Creative Workflow uses provider-default filtering.

Until a campaign saves its picture settings, it uses the size, quality and file format of its image provider, both in the form and for a picture that you ask for in the story. Later profile edits do not silently rewrite saved campaign settings. To move such a campaign to the new size, choose the entry marked **(provider)** in its size list. World covers are always requested in portrait format and character portraits as a square, whatever the profile says. Compatible endpoints get no aspect ratio, so the campaign form hides that field for them.

For Sogni-specific profile defaults and troubleshooting, see [Configure Sogni](./sogni.md).

## Generate a world cover

Set an enabled image profile as the default image provider and give it a default model. In **World Management**, either select **Generate cover** when creating a world or select an existing world and use the **World cover** control on the Overview tab. Leave the prompt blank to build a fiction-only cover prompt from the world's title, genre, tone, and premise, or provide a custom fiction-only prompt.

World covers are durable image jobs, so slow and asynchronous providers remain supported. A cover is stored as a Nexus asset and does not block saving, publishing, or campaign creation. Cover charges are retained on the image job but are not added to any campaign cost total because no campaign caused the request.
