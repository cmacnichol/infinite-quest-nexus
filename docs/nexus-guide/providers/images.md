# Configure an image provider

1. Open **Settings → Providers**, select **New provider profile**, and choose the **Illustrations** role. Enter its own base URL and API key.
2. Select **Refresh models** and choose an image-capable model, or enter its ID.
3. Under **Picture settings**, choose the image size, quality and file format that campaigns start with.
4. Select **Save provider**.
5. Open **Campaigns**, then the campaign, then **Illustrations**.
6. Under **Automatic pictures**, choose when new pictures are made, the provider and the model.
7. Open **Size, quality and prompt** to change the size, quality, file format or number of attempts for this campaign.
8. Select **Save picture settings**.

**Image provider** at the top of the page has its own button, **Save image provider**. It makes the pictures that you ask for in the story. Under **Earlier turns**, **Add missing pictures** makes the pictures that earlier turns lack, and **Make all pictures again** makes all of them again. Your provider may charge for each picture.

OpenRouter uses its dedicated image API; Sogni offers separate Creative Workflow and Supernet SDK asynchronous adapters; generic profiles use a compatible image-generation endpoint. Nexus validates PNG, JPEG, or WebP before storing it. Temporary Sogni artifact URLs are downloaded by the worker and are not retained as the generated asset; generic image URLs and SVG output are rejected.

OpenRouter image discovery uses its dedicated image-model inventory and removes entries that explicitly advertise a non-image output modality. When OpenRouter exposes endpoint pricing, the picker labels it as image pricing by its billing unit, such as image or megapixel. This is intentionally separate from text-model input and output token pricing.

Accepted-turn image jobs receive a fiction-only prompt after acceptance. Provisional streaming jobs can begin earlier; see the [illustration lifecycle and open validation-boundary conflict](../../concepts/illustration-pipeline.md#provisional-streaming-path-and-open-contract-conflict). Image failure never reruns or rejects the story turn.

### How a picture prompt is written

**Picture prompt** in the campaign's picture settings has two choices:

- **Written by AI** is preselected for a campaign that has no saved picture settings. Your [Auxiliary model](./auxiliary.md) or, without one, the campaign's story model picks one moment of the segment and describes it. This is one text request for each segment. If the Auxiliary model fails, the story model is asked once. If that fails too, or no text provider is available, Nexus uses the segment itself. To keep the text of a campaign away from the Auxiliary model, [choose **Story model**](./auxiliary.md#choose-for-one-campaign) in its settings.
- **The text of the segment** sends the segment to the image model, shortened to about 1,500 characters.

Campaigns that already saved their picture settings keep their choice.

Both ways describe the people in the segment. Nexus takes them from the campaign's characters: the character who leads the turn and everyone the segment names. The description uses the recorded appearance, and what the character wears now goes before the usual clothing. A character without a recorded appearance is described only by what the segment says. For better pictures, fill in **Appearance** for the characters who appear often.

The text model gets the segment, up to eight people, and a short context: world premise, genre and tone, the art style, the end of the previous turn, and the end of the preceding segment. Mechanics, private reasoning and unsafe scratchpad content are left out.

You can edit both instructions on the campaign's **Prompts** page:

- **Illustration refinement** writes the prompt. An instruction must ask for `"characters"` to learn who is in the picture. One that you wrote earlier and that asks only for `image_prompt` still works. Nexus then describes the leader and the people that the answer names.
- **Direct illustration prompt** wraps the segment. `{{segment}}` is required. `{{characters}}` is optional and marks the place for the people. Without it, they follow the text.

An instruction that you never edited changes to the new default with the update. To use the new default in place of your own, select **Use my default** or **Restore shipped default** there.

#### Change one picture

In the story, open **Change picture** on a picture of the latest turn and select **Describe it differently**. The box has the description that the picture was made from. Edit it, or select **Write the description again** to get a new one from the current instruction, art style and character details. Use it after you changed a character or the instruction.

The new description replaces the text in the box, and no picture is made yet. Read it, change what you want, and select **Make this picture again**. **Back to the earlier text** returns your own words. With **Written by AI**, each new description is one text request, and a second one if the Auxiliary model fails. With **The text of the segment**, it needs none.

### Send portraits with the picture request

A description gives a slightly different person in every picture. To keep the same face, let Nexus send the portraits of the characters:

1. Open **Characters** in the story and see whether the characters who appear often have a portrait you like. Nexus makes one for each new character, unless [**Auto photo**](../../player-guide/characters-and-stats.md#auto-photo) is off.
2. Open **Campaigns**, then the campaign, then **Illustrations**.
3. Under **Automatic pictures**, tick **Send portraits with the picture request**.
4. Select **Save picture settings**.

The setting is off for every campaign until you switch it on. **The portraits then go to your image provider.** If a portrait shows a real person, think about whether that provider may have it. Nexus sends a copy of at most 1,024 pixels on a side, without the metadata of the file, such as the place where a photo was taken.

Nexus sends the portraits of at most four people who can be seen in the segment and whom the prompt clearly describes. When two of them have the same description and the prompt does not name them, neither portrait is sent, so that nobody gets the wrong face. The face, hair, skin tone and build come from the portrait. Clothing, pose, expression, light and background come from the description, and the art style stays the one of the campaign.

| Provider | Works with |
| --- | --- |
| OpenAI | GPT Image models |
| OpenRouter | Image models that list input pictures, up to the number they allow |
| Your own compatible server | Models that can edit pictures, through `/v1/images/edits`. This includes stable-diffusion.cpp and mlx-serve, directly or behind llama-swap |
| Sogni, LM Studio, Manifest | Not supported. Pictures are made as before |

- **A picture can cost more.** Some providers charge for the pictures they receive.
- **If a provider refuses the portraits,** Nexus asks once more without them. The picture settings and the latest turn then say that the picture was made without portraits. For your own server, Nexus stops trying until you change and save the picture settings, for example after you load another model.
- **A picture without portraits** can also mean that the provider refused the text. Nexus cannot tell the two apart.
- **The setting stays with the campaign** when you branch it, move it to another world version, or include it in a System Archive. A campaign imported from a Campaign Archive starts with the setting off.

Covers, character portraits and a picture of a whole turn send no portraits.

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

Both fields are on the campaign's **Illustrations** page, under **Automatic pictures**.

- **Art style** is the first line of every generated image prompt: `Art style: …`. Use it to keep one medium and palette across the campaign, for example "ink and watercolor storybook, muted palette". When it is set, the text model does not choose its own style. Leave it empty to let each prompt choose. When you make one picture again, you can change this line for that picture.
- **Keep out of pictures** lists things images should not contain. New campaigns start with text, captions, watermarks, logos, interface elements, speech bubbles, and borders excluded.

Where the exclusions go depends on the model, because many image models draw what a prompt names, even after "do not":

| Model | Exclusions |
| --- | --- |
| Sogni | Its own negative prompt |
| GPT Image, DALL·E and anything at `api.openai.com` | A closing "Avoid: …" sentence |
| Any other model on a compatible server, such as mlx-serve | The field `negative_prompt` |
| Any other model on OpenRouter | Not sent, because OpenRouter has no field for them |

Composed prompts are limited to 3,400 characters. When a scene is longer, Nexus shortens the scene and keeps the art style. The words that connect portraits to people come on top of this limit.

Image provider defaults and campaign settings have different scopes. Campaigns own the selected profile, model, requested size, aspect ratio, quality, format, and attempt count. Sogni profiles additionally own image count, polling intervals, and the remote generation deadline. Only the Supernet SDK adapter exposes a content-filter override; Creative Workflow uses provider-default filtering.

Until a campaign saves its picture settings, it uses the size, quality and file format of its image provider, both in the form and for a picture that you ask for in the story. Later profile edits do not silently rewrite saved campaign settings. To move such a campaign to the new size, choose the entry marked **(provider)** in its size list. World covers are always requested in portrait format and character portraits as a square, whatever the profile says. Compatible endpoints get no aspect ratio, so the campaign form hides that field for them.

For Sogni-specific profile defaults and troubleshooting, see [Configure Sogni](./sogni.md).

## Generate a world cover

Set an enabled image profile as the default image provider and give it a default model. When you create a world, choose **Generate a cover** in the **Cover** step. For an existing world, open **Worlds**, then the world, then **Assets**, and select **Generate a cover** under **World cover**. Leave **What the cover shows (optional)** blank to build a fiction-only cover prompt from the world's genre, tone, and premise, or provide a custom fiction-only prompt. The title stays out, because an image model would try to write it on the picture.

World covers are durable image jobs, so slow and asynchronous providers remain supported. A cover is stored as a Nexus asset and does not block saving, publishing, or campaign creation. Cover charges are retained on the image job but are not added to any campaign cost total because no campaign caused the request.
