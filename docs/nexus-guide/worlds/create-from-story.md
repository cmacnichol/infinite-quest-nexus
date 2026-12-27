# Create a world from a story or chapter

Create a reviewed draft from one pasted chapter or one UTF-8 `.txt` or Markdown file. This workflow is for a bounded source, not PDF, DOCX, OCR, URLs, or a collection of documents.

1. Open **Worlds**, select **Create world**, and choose **From story or chapter**.
2. Paste the **Story text**, or choose a **Source file (TXT or Markdown)**.
3. Under **How to read the text**, keep **Faithful** or choose **Allow clearly marked expansion candidates**.
4. Under **Include through paragraph**, choose the last paragraph that belongs to the starting world.
5. Select **Extract source facts** and wait.
6. Accept or reject each fact, or leave it as uncertain. Only accepted facts are used. The **Show** button under a fact opens its passage in the text.
7. Group the facts about the same person. Every accepted character fact belongs to exactly one group. Tick **Playable representative** for the characters that the player can choose.
8. Select **Save fact selections**, then **Generate world draft**.
9. When the draft is ready, select **Review available results**, go through the steps, and select **Create world**.

You can add what the text leaves out under **Add a manual fact**.

The source may contain at most 1 MiB of UTF-8 text and 200,000 Unicode code points. Nexus rejects malformed, binary, empty, NUL-containing, or oversized input. It removes one UTF-8 BOM and normalizes line endings once; all paragraph labels, code-point coordinates, and the retained SHA-256 hash refer to that normalized text. Nexus never clips a chapter to make it fit. If the chosen provider budget would need more than 200 extraction chunks, the proposal stops with a larger-context requirement instead of processing only an initial portion.

Each request is checked before it is sent to the text model. When it cannot fit, the proposal stops at once and says why:

- **The story needs too many parts.** Start a new proposal with a shorter text, or with a text model that has a larger context window.
- **The text model has no room for a story import.** Its context window must hold the instructions, a part of the story and the answer. Choose a model with a larger context window, or lower **Maximum output** in the provider profile, then start a new proposal.
- **The accepted facts are too long for the world draft.** The extracted facts stay in the proposal. Accept fewer facts, select **Save fact selections**, then **Generate world draft** again.

A proposal keeps the limits of the model that it started with, so a later change to the profile needs a new proposal.

Choose the final paragraph that may contribute to the starting world. The visible default is the end of the supplied text. Text after the selected boundary is retained only while the un-applied proposal is retained; it is never sent to source extraction or synthesis and cannot become starting canon through this workflow.

Faithful extraction is the default. Each stated or inferred candidate has an exact passage and paragraph reference for you to inspect. A matching quotation shows textual support, not that the model's interpretation is correct. Review every fact, uncertainty, conflict, and optional expansion before continuing. Inferred and invented candidates are separate and are not accepted by default. Select zero to twenty playable-character facts; a zero-character draft is valid, although it cannot start a campaign until a playable character is added.

Extraction, review, and synthesis are durable proposal stages. You can refresh, resume a retained proposal with **Show saved proposals**, retry a recoverable stage, or select **Cancel proposal**. Saving a fact review and applying an already reviewed proposal are provider-free actions. A source capability pause blocks new source intake, source retries, and synthesis, but keeps an owned retained proposal available for inspection, fact review, explicit apply, cancel, and discard. It does not alter published versions or existing campaigns.

Applying creates one new editable draft after normal revision and source-review checks. Story or chapter intake cannot target or update an existing draft. It never publishes a version or starts a campaign. The accepted source prefix, its evidence, provenance, selected boundary, and roster evidence become a `sourceMaterial` appendix in the saved world content. Rejected candidates, raw provider responses, prompts, credentials, and operational job state do not.

Unapplied proposals expire after seven days without an execution or user mutation; opening or listing one does not extend that deadline. Discard and expiry clear the source input, plan, review, stage outputs, and failures. Applied jobs retain their idempotency receipt for 30 days, while the accepted appendix remains with the draft or published version.

See [Create a world](./create.md), [import and export worlds](./import-export.md), and [Durable AI authoring operations](../../runbooks/ai-authoring.md).
