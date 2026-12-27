# Prompts

Open **Settings → Prompts** to manage the instructions Infinite Quest Nexus sends to text and image models. The list includes story writing, mechanics, validation, world authoring, imports, and illustration prompts.

Application defaults apply to future work everywhere. Runtime prompts can also have a campaign-specific override; it takes precedence only in that campaign. It is edited on the campaign's own **Prompts** page. World-authoring and import prompts intentionally remain application-wide.

Use **Find a prompt** to search by title, category or description. Each prompt is marked **Shipped default**, **Your default** or **Only this campaign**. Prompts of the Story Engine show an additional warning.

Edit the text under **Instructions**, then select **Save prompt**. **Discard edits** returns to the saved text.

Use **Preview sample request** to see the server-built system, structured-input, recovery, or image-prompt sections with safe sample data. The preview updates after edits, estimates token use, identifies unresolved variables, and never contacts a provider. Templates may use only their listed variables and must retain every required variable.

To undo your own version:

- **Restore shipped default** in Settings removes your default.
- **Use my default** on a campaign's **Prompts** page removes the version of that campaign.
- **Reset all campaigns to my default** in Settings removes the campaign versions of the open prompt.

Nexus asks before it discards unsaved edits. Saving a prompt does not alter an already queued, running, or retried generation: those jobs retain the effective prompt captured when they were created. Existing output validation and fiction-only safeguards remain active even when you customize a template.

## End Scene boundaries

The shipped **Story writer** prompt recognizes **End Scene** in turn instructions as a boundary the narration must not pass. For example: `Continue their conversation at the locked door. End Scene: the door remains closed; nobody enters or discovers what is inside.` You can also place `End Scene` after the last requested beat.

A turn may stop before that boundary and leave the larger scene unresolved. Repeat the boundary in each subsequent turn until you want to advance. This is model guidance, not a deterministic stop or an additional validation check.

Existing application or campaign Story writer overrides take precedence over the shipped prompt; add the scene-boundary paragraph to those overrides if needed. Newly queued jobs capture the updated prompt and its content hash, which changes the provider-chain identity. Previously queued jobs retain their frozen prompt. No output-schema or wire-protocol change is required.
