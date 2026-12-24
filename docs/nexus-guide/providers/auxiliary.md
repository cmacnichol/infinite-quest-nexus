# Set up an Auxiliary model

The **Auxiliary model** does supporting work, so that your story model only has to write the story. It is optional. A smaller, faster or cheaper model is usually enough.

It does this work now:

- **Flesh out** for story characters, when you ask for it and when it runs by itself for a new character
- **Suggest characters** for a scene

## Create the profile

1. Open **Setup → Provider Setup** and select **New provider profile**.
2. Choose a provider type. Every type that can write text works: LM Studio native, OpenRouter, Anthropic, OpenAI, Manifest, or OpenAI-compatible.
3. Select the **Auxiliary model** role.
4. Fill in the rest as for a [story text provider](./text.md). The settings and their defaults are the same.
5. Select **Save provider**.

The profile has its own Base URL and API key. Nexus does not take them from your story provider, also when both use the same server.

## Which model does the work

- **The default Auxiliary model works for all campaigns,** also for those with a story model of their own, unless [the campaign chooses otherwise](#choose-for-one-campaign). If you have only one enabled profile, it is the default.
- **Without an enabled Auxiliary model, the story model does everything,** as before. Nothing is missing, and Nexus does not ask you to set one up.
- **The story model takes over when the Auxiliary model cannot do a task:** the request is too large for its context window, the request fails, or the answer cannot be used. Nexus asks the story model once.
- **Automatic Flesh out sends one request only.** If the Auxiliary model received it and failed, the run fails. You can still use **Flesh out** on the character's page.

The answers of both models pass the same checks. The campaign's costs record the model that did the work.

## Choose for one campaign

Open the campaign, select **Story**, and choose under **Auxiliary model**:

| Choice | Who does the supporting work of this campaign |
| --- | --- |
| **Default** | Your default Auxiliary model. The list names the profile, and the text below it the model. Without a default, the story model |
| **Story model** | The campaign's story model. No Auxiliary model gets text from this campaign |
| One of your enabled Auxiliary profiles | That profile, also when you change your default later |

Every campaign starts on **Default**. Choose **Story model** if the campaign uses a local story model and its text must not go to a remote Auxiliary model.

- **The choice covers all supporting work of the campaign,** from the next job on. A job that is already queued keeps the choice it was queued with.
- **Character tracking has a setting of its own.** If the campaign names a [Tracking provider](./text.md#character-tracking-on-its-own-provider), that profile tracks characters, whatever you choose here.
- **Your default never replaces a profile that a campaign named.** If the profile is turned off or fails, the campaign's story model does the work. The list shows a profile that is turned off as **unavailable**.
- **If you delete the profile, its campaigns change to Story model** and not to **Default**, so their text does not start going to another provider.
- Work on a world always uses the default Auxiliary model.

## Tips

- Give the model enough context. Flesh out sends the character, the world and a part of the story. With a small **Context window**, or a large **Maximum output** that leaves little of it, the task goes to the story model.
- If your server uses native text execution and the profile has **Require verified schema**, [verify the model](../../installation/provider-configuration.md#smoke-tests-for-lm-studio-and-openai-compatible-servers) for the operations `cast_draft` and `cast_suggestion`. Without a verification the task goes to the story model each time.
- To stop using it, disable the profile or delete it. To stop using it in one campaign, choose **Story model** there.
