# ADR 0058: Portraits go with a picture request as reference photos

## Status

Accepted on 23 December 2026.

## Context

Since [ADR 0057](./0057-illustration-cast-list.md), an illustration prompt describes the people of its passage. Words are not enough to keep a face: the same description gives a different person in every picture. Campaign characters can have a portrait, and some image models take pictures along with the prompt.

Not every model does. A model that ignores the pictures would get a prompt about "the person in image 1" that it never saw. A portrait can be a photo of a real person, and the image provider can be an outside company.

## Decision

**The campaign decides, and the setting starts off.** `campaign_illustration_configs.reference_photos` is false until the owner switches on **Send portraits with the picture request**. It is read when a job is queued and again before its request is sent. A save that leaves the setting out keeps it.

**The job stores whose portraits go with it.** `image_jobs.reference_photos` holds up to four people with their name, look, character id and asset id. They are the visible people from the cast list of the passage, in its order, who have a portrait and of whom the finished prompt clearly speaks. A description that the player had written again brings its own list of visible people; see [ADR 0057](./0057-illustration-cast-list.md#consequences). The other visible people are stored with their name and look, so that a retry does not take their words for someone else. The portrait must belong to the same campaign and owner. A retry sends the same portraits, also when a character got a new one since. `prompt` stays the prompt without portraits.

**Each photo is made small and loses its metadata.** The worker reads the original from the asset storage, turns it upright, reduces it to at most 1,024 pixels on a side and encodes it again as JPEG. Nothing is stored.

**The prompt says who is who, and what to take from the photos.** The look of a person becomes "the person in image 1, a lean woman". A recorded list keeps the word in front of it: "the boy in image 1 (hair: black)". A closing text asks for the face, hair, skin tone and build of the images, and for clothing, pose, expression, light and background from the description. Everything is drawn in the art style of the prompt. This wording is added when the request is sent, on top of the limit of 3,400 characters.

**Support is known, listed, or found by trying.**

| Provider | Request | How many photos |
| --- | --- | --- |
| OpenAI | `POST /images/edits` as a form | 16 for GPT Image, none for other models |
| OpenRouter | `input_references` in `POST /images` | `supported_parameters.input_references.max` in its list of image models; none when it is missing |
| Another compatible server | `POST /images/edits` as a form | Unknown until an attempt |
| Sogni, LM Studio, Manifest | As before | None |

A model that takes no photos gets the request that it would get with the setting off.

**A refusal costs one more request, once.** When the provider answers 400, 404, 405, 413, 415, 422 or 501, the same attempt sends the request again without photos. A server whose support is unknown can also answer 500. Any other error, such as a limit or an outage, is retried later with the photos. The job keeps the outcome: `planned`, `sent`, `refused`, `unsupported` or `unavailable`. After a refusal by a server whose support is unknown, later jobs with the same campaign, provider and model go without photos until the picture settings are saved.

**The user sees it.** The picture settings and the latest turn say when a picture was made without portraits, and why.

## Consequences

- Portraits leave the installation only for campaigns that switched the setting on. They go to the provider that makes the pictures.
- A picture with photos can cost more. OpenAI and some OpenRouter models bill input images.
- A provider can refuse one prompt for its content and not for its photos. Nexus cannot tell the two apart. It then sends the request without photos, and says that they were refused.
- A character without a portrait is described in words, as before.
- A portrait goes along only when it is clear whom the prompt means. A look that two visible people share, or that the prompt has twice, does not show that. Then the name decides, if the prompt has it, as prompts without a text model do. Otherwise the person gets no portrait, because the model could give that face to somebody else.
- A branch and a campaign moved to another world version keep the setting. A System Archive carries it when it is on. A Campaign Archive leaves it out, so an imported campaign starts with the setting off.
- Sogni takes context images only through its SDK and reports failures later, when the job has a remote id. It needs its own way to try again without photos and is left for later.
- Whole-turn pictures, world covers and character portraits send no reference photos.
