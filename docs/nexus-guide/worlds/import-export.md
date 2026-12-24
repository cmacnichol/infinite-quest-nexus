# Import or export worlds

## Choose the portable format

Infinite Quest uses separate portable formats for different jobs:

| Format | Contains | Does not contain |
| --- | --- | --- |
| **World JSON** | One explicit immutable world-version snapshot and its portability provenance. | Campaigns, campaign history, Chronicle records, or campaign images. |
| **Campaign Archive** | One campaign, its exact pinned world version, accepted turns, state, portable Chronicle content, and associated original images. | Other campaigns, other world versions, provider profiles and credentials, jobs, thumbnails, and vectors. |
| **System Archive** *(enabled by default in direct runtime/Compose)* | One Current Owner's portable worlds, campaigns, settings, and every retained Original Asset. | Credentials, access authority, operational work, derived indexes/thumbnails, and deployment configuration. |

None of these files proves that the source user is authorized on the receiving installation. Imported content is owned by the receiving server's resolved user; source IDs are provenance only.

A world created from a reviewed story prefix stores its accepted `sourceMaterial` appendix inside world content. World JSON, Campaign Archive, and System Archive retain that appendix with the world authority. They do not retain un-applied source jobs, rejected candidates, raw provider output, or credentials. See [Create a world from a story or chapter](./create-from-story.md).

## Export a published world version

1. Select a world and explicit **Published version**.
2. Open **More actions**.
3. Select **Export version**.

World JSON is the right choice when you want to transfer or reuse one immutable world snapshot. It contains world canon only; it does not include a campaign or its progress. Use a Campaign Archive from Campaign Management when the campaign and its pinned world version must travel together.

## Import content

Open **Import a world or campaign**. Choose a file or **Paste copied content**, then preview and validate before selecting **Import validated content**.

Supported workflows include:

- Infinite Quest `.story` or portable campaign content
- Portable world exports
- Infinite Worlds CYOA Writing.com JSON
- Infinite Worlds raw world JSON
- Infinite Worlds world-editor TXT converted with a selected text model
- Matching story TXT attached to a selected published version

World JSON imports one world snapshot only. Matching story TXT is a separate campaign/history attachment workflow. Legacy `.story` content can contain both its world and accepted history. Campaign Archive ZIPs have their own preview and destination choice: they can create or reuse their attached world snapshot, or attach a new campaign to a compatible existing world version.

Optional import controls can select a character, generate missing final-turn choices, or queue an illustration for the latest imported turn. Text conversion and image work remain independent provider operations.

Importing the same story TXT again, with the same file name, character, and world version, selects the campaign that already exists. A different file name, character, or version creates a new campaign. So does an import that generates final-turn choices, because the provider writes a new answer each time.

Imports are content-addressed or idempotent where the format supports it. Importing the same World JSON again selects the existing world. If you deleted that world, or the version that the import created, the import creates a new world. Provider credentials are removed, and the imported records belong to the receiving server's current user. Treat every imported file and pasted value as untrusted input.

## Infinite Worlds world JSON

The import uses no AI. It places the text of the file, and it never invents or rewrites anything.

**Characters.** Each entry in the file becomes a playable character. The description becomes the character's background. Portrait details such as age, eyes, hair, and clothing fill the appearance fields. A name such as *Tobin Reed (Ferryman)* also gives both names as aliases.

The preview and the world editors rate each character on four sections: background, personality, motivation, and appearance.

| Mark | Meaning |
| --- | --- |
| No mark | All four sections have text. |
| **Needs expansion** | At least one section is empty. The mark names it. |
| **Only a name so far** | The file gave nothing but the name. |

A mark never blocks publishing or a campaign. It disappears when you fill in the section. To fill in everything at once, see [Complete an imported character](characters.md#complete-an-imported-character).

**The original file.** Parts that stories do not use, such as design notes, art style, and picture addresses, stay with the world. So do fields that Infinite Quest does not recognise. Read them in the world editor under **From the original file**. In Nexus this section is on the **Lore** step.

- No AI request contains this text, so design notes cannot spoil a story.
- World JSON, Campaign Archive, and System Archive all carry it. **Anyone who receives the exported world can read the design notes.**
- Values that look like passwords or access keys are removed, and links keep only their plain address.
- Pictures are not downloaded.
- A very large file is kept only in part, or not at all. The preview says so.

**Warnings.** The preview says when text was shortened to fit. It also warns when the rules ask for first-person or third-person narration, because Infinite Quest tells the story to "you". The rules stay as written. Edit them in the world editor if they conflict.

**Worlds you imported before.** An import never changes an existing world. To fill in the characters of an older import, import the file again. This makes a new world.

## System Archive is separate and release-gated

**System Archive** is a released owner-wide portability format, enabled by default in the direct runtime and single-node Compose deployment. The base replicated Swarm stack disables it because its node-local mounts are not shared archive storage. Its server-owned workflow requires an empty initialized destination, preserves portable non-user UUIDs, remaps ownership to that destination's initial owner, and never merges a world into populated data.

See [System data transfer](../operations/system-data-transfer.md) for exact operation and current release blockers. Do not use World JSON or Campaign Archive as an owner-wide migration substitute. Do not use System Archive as a disaster-recovery substitute: none of these portable formats restores credentials, encryption material, deployment configuration, or exact operational state.
