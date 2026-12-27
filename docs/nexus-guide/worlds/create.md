# Create a world

1. Open **Worlds** and select **Create world**.
2. Under **Creation method**, choose how to begin:
   - **Manual** starts with an empty world. Select **Continue manually**.
   - **AI-assisted** writes a draft from your description. Enter a **World concept** and select **Generate world draft**.
   - **From story or chapter** takes the facts of the world from a text. It needs durable AI authoring on this installation. See [Create a world from a story or chapter](./create-from-story.md).
3. Go through the steps with **Continue**:
   - **Foundation:** title, genre, tone, premise, background story, first action, and rules
   - **Canon:** entities and their relationships
   - **Mechanics:** stats, default trackers, event triggers, and world defaults
   - **Cover:** **No cover**, **Use a picture from the image library**, or **Generate a cover**
   - **Characters:** **Add character** opens the character workspace. This step is optional, but a campaign needs a character
   - **Review:** a summary of the draft
4. Select **Create world**.

Nexus creates one editable draft owned by the current server-resolved user. The draft remains unpublished until you explicitly [create a version](./publish.md). To change it later, see [Edit a world draft](./edit-drafts.md) and [Author world characters](./characters.md).

A cover is made after the world is created. If that fails, the world is still there: select **Retry cover**, or generate one later in the world's **Assets** section.

## AI-assisted proposals

When durable AI authoring is enabled for the instance, a proposal can resume after a refresh or worker restart. Under **Resume AI Assist**, select **Show saved proposals** to open one again. Review generated content before applying it to a draft; applying remains revision-checked and never publishes a world or changes a campaign. You can retry a recoverable proposal while it is retained. A proposal that stopped says why, and what can help: a retry, a change in Settings, or a new proposal.

A concept that is too long for the text model stops the proposal at once. Start a new one with a shorter concept, or with a text model that has a larger context window. If the generated world is too long for the model to write its characters, the world stays in the proposal: select **Review available results** to go on with what is finished.

Proposals expire after seven days of inactivity. Opening or listing a proposal does not extend that deadline. If the capability is disabled, Nexus writes the draft while the page stays open; existing unexpired durable proposals are retained only for their original deadline. See [Durable AI authoring operations](../../runbooks/ai-authoring.md).

**From story or chapter** extracts only through your selected paragraph boundary, requires fact review before synthesis, and keeps publication and campaign creation explicit.

## Generate with the text provider

When you generate a world draft, the first text-provider call creates the world fields and compact playable-character seeds. Nexus then generates and, if needed, recovers each complete character profile independently. If a profile comes back with empty fields, Nexus asks the model once more for them. Every call uses the configured maximum output tokens on the selected text-provider profile, which keeps an individual profile from consuming the world call's output budget. The draft is returned only after every profile passes validation; if any profile fails, Nexus does not create or save a partial world. Your concept and draft fields remain available to review and retry; validated failures identify the affected stage or field and include a correlation ID. If the text provider is unavailable, select **Provider settings** in the message, correct the profile, then try again.
