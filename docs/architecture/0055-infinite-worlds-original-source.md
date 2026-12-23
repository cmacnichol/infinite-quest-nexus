# ADR 0055: An imported Infinite Worlds world keeps its original file

## Status

Accepted on 22 December 2026.

## Context

[ADR 0027](./0027-generated-world-completion-contract.md) says that an Infinite Worlds import must not invent, discard or reshape authored material. The importer still dropped every field that has no place in a world: design notes, art style, picture addresses, and any field it did not know. It gave no warning.

A new field for this text would not reach a System Archive. That export copies a fixed list of world fields, and its schema refuses unknown keys. An older binary would refuse a newer archive.

`sourceMaterial` already travels in World JSON, Campaign Archives and System Archives. Until now it held only the reviewed text behind a world made from a story.

## Decision

An imported Infinite Worlds world stores its export as `sourceMaterial`:

- The document id is `infinite-worlds-json` and the text is JSON. The document name is fixed, because a file name can contain personal details.
- `acceptedFacts` and `fieldEvidence` are empty. This text is an original, not reviewed evidence for a field.
- Credential-shaped keys are removed at every depth before the text is made. A link keeps only its plain address, because a signed link is a credential. Later key filters cannot see inside the stored string.
- The text must fit the existing limit of 200,000 code points and 1 MiB. A larger export is stored without spaces, then with only the parts the world does not use, then not at all. The import never fails for this reason, and the preview says what was not kept.

**No model request contains this text.** Design notes often hold secrets of the plot. Prompt builders read named fields of a world and must not serialize a whole world. Tests check stories, world references, character tracking, the profile organizer, cast suggestions, character generation and illustration segments with a marker in the design notes.

The world editors show the text read-only. It is not canon, and editing the world does not change it.

This decision adds to ADR 0027. It does not change it.

## Consequences

- Nothing in an export is lost without a message, and later releases can use the stored picture addresses and art style.
- A person who receives an exported world also receives the original file, including the design notes.
- Two exports that differ only in an unused field are two worlds. They were duplicates before.
- Worlds imported earlier are not changed. Importing the file again makes a new world.
- A world can grow by up to 1 MiB in its draft and in each version.

## Alternatives considered

A new `originalImport` field was rejected because of the archive boundary described above. Free fields in `defaults` or `world` were rejected because a System Archive drops them without a message. Storing the file as an asset was rejected because assets are pictures with their own library, ownership and publication rules.
