# Set up an Auxiliary model

The **Auxiliary model** does supporting work, so that your story model only has to write the story. It is optional. A smaller, faster or cheaper model is usually enough.

It does this work now:

- **Flesh out** for story characters, when you ask for it and when it runs by itself for a new character
- **Suggest characters** for a scene
- **Picture prompts:** with [**Written by AI**](./images.md#how-a-picture-prompt-is-written), the text for each picture, and **Write the description again**
- **One character of a world:** **Generate character**, **Refine with AI** and [**Generate complete character**](../worlds/characters.md#complete-an-imported-character) for an imported one
- **Organize notes with AI…** for a world character and **Organize with AI** for the Starting Character of a campaign
- **Suggest a cast** for a world
- **Character tracking** in new turns and in scans of earlier turns, unless the campaign [chooses otherwise](#character-tracking)
- **The choices and the picture prompt of a Storyteller turn,** [after your story model wrote the story](#storyteller-turns). It also writes new choices when you select Retry for a turn whose choices were not valid

Your story model still writes the story, and the notes that later turns are based on. It also writes whole worlds with their characters, and reads the stories you import. In a Game turn, it assesses the action, and checks the events and the scene as well. In tests, a small model overlooked events and gaps in the text that the story model found, and nothing would have shown you these mistakes.

## Create the profile

1. Open **Settings → Providers** and select **New provider profile**.
2. Choose a provider type. Every type that can write text works: LM Studio native, OpenRouter, Anthropic (experimental, not implemented yet), OpenAI, Manifest, or OpenAI-compatible.
3. Select the **Auxiliary model** role.
4. Fill in the rest as for a [story text provider](./text.md). The settings and their defaults are the same.
5. Select **Save provider**.

The profile has its own Base URL and API key. Nexus does not take them from your story provider, also when both use the same server.

## Which model does the work

- **The default Auxiliary model works for all campaigns,** also for those with a story model of their own, unless [the campaign chooses otherwise](#choose-for-one-campaign). If you have only one enabled profile, it is the default.
- **Without an enabled Auxiliary model, the story model does everything,** as before. Nothing is missing, and Nexus does not ask you to set one up.
- **The story model takes over when the Auxiliary model cannot do a task:** the request is too large for its context window, the request fails, or the answer cannot be used. Nexus asks the story model once.
- **An unfinished answer does not count.** If the Auxiliary model leaves fields of a character empty, finds nothing to organize or suggests nobody new, the story model does the task. Nexus shows what the story model answers, also if something is still empty.
- **Work that waits keeps its models.** A picture prompt keeps the models it was queued with, and a character proposal in the background those it started with. A profile that you choose later counts from the next one on. If you turn off or delete the Auxiliary profile in the meantime, the story model does the work.
- **Each model gets one try at a picture prompt.** If both fail, Nexus uses the segment of the story itself, and the picture is still made.
- **Automatic Flesh out sends one request only.** If the Auxiliary model received it and failed, the run fails. You can still use **Flesh out** on the character's page.
- **A Storyteller turn keeps the model it was queued with,** also through a retry. A new choice or a new default counts from the next turn. If you change the address or the key of the profile, or turn it off, the story model does this work for turns that already started.

The answers of both models pass the same checks. The campaign's costs record the model that did the work. The [Story context preview](../chronicle/context-preview.md) names the model that repaired the choices of a turn.

## Choose for one campaign

Open **Campaigns**, then the campaign, then **Story**. Choose under **Auxiliary model** and select **Save story behavior**:

| Choice | Who does the supporting work of this campaign |
| --- | --- |
| **Default** | Your default Auxiliary model. The list names the profile, and the text below it the model. Without a default, the story model |
| **Story model** | The campaign's story model. No Auxiliary model gets text from this campaign |
| One of your enabled Auxiliary profiles | That profile, also when you change your default later |

Every campaign starts on **Default**. Choose **Story model** if the campaign uses a local story model and its text must not go to a remote Auxiliary model.

- **The choice covers all supporting work of the campaign,** from the next job on. A job that is already queued keeps the choice it was queued with.
- **Character tracking has a setting of its own** that comes first. See [Character tracking](#character-tracking).
- **Your default never replaces a profile that a campaign named.** If the profile is turned off or fails, the campaign's story model does the work. The list shows a profile that is turned off as **unavailable**.
- **If you delete the profile, its campaigns change to Story model** and not to **Default**, so their text does not start going to another provider.
- **Work on a world always uses the default Auxiliary model.** A world belongs to no campaign.

## Storyteller turns

In a Storyteller campaign, your story model writes the story and its notes. Then the Auxiliary model writes the four choices, the custom suggestion and the picture prompt. You can read the story in the meantime. In our tests, a whole turn was about 7% faster when the Auxiliary model wrote clearly faster than the story model: 7 seconds on a slow server and 2 seconds on a fast one. When both write about equally fast, you gain nothing. A long story gains less.

**Each new turn sends text to the Auxiliary model:** the new story text and the scene before it, the continuity summary, the open threads, the looks of the characters in the scene, the name of the point-of-view character, the rules of the world and, if you changed it, the story prompt. Choose [**Story model**](#choose-for-one-campaign) in a campaign to prevent this.

If the Auxiliary model cannot do it, the story model writes the missing parts in a small request. The story is not written again. If there are still no valid choices, the turn waits until you select Retry.

**Structured output** decides whether a turn is split. You find it in both profiles, under **Advanced model and provider settings**:

| Structured output of the story profile | Is the turn split? |
| --- | --- |
| **Legacy JSON** | Yes |
| **Use schema when verified** | Yes, unless your model is verified for story or choices |
| **Require verified schema** | No |
| Never saved, as in some old profiles | Yes, but not with native text execution |

With native text execution, the Auxiliary profile also needs **Legacy JSON** or **Use schema when verified**. Without native text execution, its setting does not matter here, but an OpenRouter preset cannot do this work.

New profiles of every type start with **Legacy JSON**, so your turns are split, with and without native text execution. Older LM Studio, OpenRouter, OpenAI and Anthropic profiles can still have **Require verified schema**, because that was their first setting. With such a story profile, your turns are not split. With native text execution, the same is true for such an Auxiliary profile.

In a turn that is not split, the story model writes everything in one request, and the Auxiliary model only repairs choices.

If one server runs both models, it should keep both loaded. Otherwise it loads the story model again for each turn, and your turns get slower.

## Character tracking

Tracking reads each turn once, so it is often the largest part of the supporting work. **Tracking provider** on the campaign's **Characters** page, under **Campaigns**, decides who does it:

| Choice | Who tracks characters |
| --- | --- |
| **Default** | The Auxiliary model of the campaign, as chosen above. The list names it, and the text below it says why when the story model tracks instead |
| **Story provider** | The campaign's story model, always |
| One of your text profiles | [That profile](./text.md#character-tracking-on-its-own-provider), and never another one |

- **The model has to pass a check first.** Nexus sends it a short made-up text, once for each model and its settings. Only OpenAI, OpenAI-compatible and OpenRouter profiles can track characters. Until the check has passed, the story model tracks as before.
- **Your model server has to enforce the answer format** (`response_format` with a JSON schema). Some servers accept the format and only add it to the prompt. A small model then often leaves out required parts, the story model reads the turn again, and tracking takes longer than without an Auxiliary model. oMLX, for example, enforces the format only with its optional `grammar` package. Without it, oMLX says so in its answer, and the check fails with that reason. Nexus cannot see it for a server that says nothing.
- **Characters in the story warns** when the model often [does not stop writing](./text.md#a-model-that-does-not-stop-writing). The story model reads those turns, so nothing is lost, but each one takes longer.
- **To find out,** look for `auxiliary_model_fallback` with `invalid_output` in the Nexus log. If it is there for most turns, choose **Story provider** as the tracking provider.
- **If the model fails the check,** the campaign's **Characters** page says why below **Tracking provider**. Change the profile, then select **Check again**.
- **When it cannot read a turn, the story model reads that turn.** Each of them gets one try for each part of the turn. A scan of earlier turns changes to the story model for good when this happens in three turns in a row.
- **A turn or a scan that is already queued keeps its models.** An Auxiliary model that you add later starts with the next turn.
- **A small model overlooks more.** In our test, a small local model read a turn in 12 seconds instead of 42, but it lost a character in about every fourth turn. The story model lost one in about every twelfth. If the character list matters more to you than speed, choose **Story provider**.
- **Character tracking requests at once** is also a setting of an Auxiliary profile. Set 1 for a local server that handles one request at a time.

## Tips

- Give the model enough context. Flesh out sends the character, the world and a part of the story. With a small **Context window**, or a large **Maximum output** that leaves little of it, the task goes to the story model.
- If your server uses native text execution and the profile has **Require verified schema**, [verify the model](../../installation/provider-configuration.md#smoke-tests-for-lm-studio-and-openai-compatible-servers) for the operations `cast_draft`, `cast_suggestion`, `illustration_prompt_refinement`, `standalone_character`, `supporting_character`, `character_organizer` and `choices`. Without a verification the task goes to the story model each time, and the Nexus log has `auxiliary_model_fallback` with `schema_not_verified`. For picture prompts it is `auxiliary_model_unavailable` with the same reason. With **Legacy JSON** or **Use schema when verified** an unverified model works too.
- Keep a story text provider. A character proposal that Nexus writes in the background does not start without one, also when the Auxiliary model does the work.
- To stop using it, disable the profile or delete it. To stop using it in one campaign, choose **Story model** there.
