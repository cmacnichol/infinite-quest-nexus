# Story response length

Each campaign stores a **Response length** independently from the provider's maximum output limit. It is the default for new narration, not a permanent limit on every turn.

| Preference | Intended narration size |
| --- | --- |
| Brief | 250–450 words |
| Standard | 450–900 words |
| Long | 800–1,200 words |
| Extended | 1,200–2,000 words |

To change the campaign default, open the campaign's **Story** page (in a story: **Campaign Tools → Campaign settings**), choose a **Response length** and select **Save story behavior**.

**Turn length** below the text box in the story sets the length of the next turn only. It starts at **Campaign default — &lt;Profile&gt;**. You may instead select **Brief**, **Standard**, **Long**, or **Extended**.

- The selected length is captured with the submitted action and applies to that turn only. Once the server has accepted the turn for writing, the control resets to the campaign default; it does not wait for the narration to finish.
- If the turn cannot be started, the selected length remains so you can retry without selecting it again. A later generation failure occurs after the control has reset.
- **Retry Turn** opens a dialog with its own **Turn length** for the replacement of the latest turn.
- **Begin Story** uses the campaign default.
- The selected length also applies to a suggestion that you select.

The ranges are soft pacing goals, not guaranteed exact output word counts. Provider limits, recovery, and scene needs still apply. The text profile's **Maximum output** remains a hard provider request ceiling and should be large enough for the selected effective profile plus structured response data.
