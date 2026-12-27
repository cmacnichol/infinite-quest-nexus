# Import or export campaigns

## Campaign Archive export

Open **Campaigns**, select the campaign, and open its **Data** page. Select **Export Campaign Archive** to download a ZIP file. It is a portable copy of exactly one campaign and the immutable world version currently pinned to it—not a backup of every campaign that uses the world.

The archive includes:

- the attached world metadata and exact immutable world-version snapshot;
- the campaign's character snapshot and profile history, current state and revision, state-edit history, and relevant transfer/migration provenance;
- every accepted turn through the active turn, illustration settings, visible illustration sets and segments, and provider-reported campaign or turn costs;
- portable Chronicle summaries and non-vector memory, including imported history checkpoints; and
- the original bytes and library metadata for each image bound to the campaign, its accepted turns, illustration sets or segments, completed campaign images, attached world cover, or pinned world version.

Original images are stored by content hash and carry explicit bindings, so a cover, selected turn image, and alternate segment variants can be restored as their original files. Export stops with an error if a required original asset is missing or no longer matches its recorded metadata; it never produces a knowingly incomplete archive.

Campaign Archives deliberately exclude other world versions, other campaigns, unrelated owner-library images, provider profiles and prompt overrides, credentials, provider response chains, operational job rows, provisional illustrations that are not attached to an accepted turn, thumbnail derivatives, and vector/embedding records. Provider credentials, retired Intent assignments and classifier records, and any credential-shaped metadata are not portable. The excluded derived data can be rebuilt after import; the accepted-turn ledger and portable Chronicle content remain the recovery record.

## Export a readable story

These exports are for reading. They cannot be imported as a Campaign Archive.

- On the **Data** page, select **Export as web page** or **Export as Markdown**.
- In the story, open **Campaign Tools** and select **Export Markdown**, **Export HTML**, or **Print PDF + images**.

## Campaign Archive import

1. Open **Settings → Import and export**.
2. Under **Import a world or a campaign**, choose the ZIP under **File**. Nexus reads it and shows what is in it. Nothing is saved yet.
3. Under **Where the campaign goes**, choose the destination.
4. Select **Import**. Then open the story, the campaign, or the world from the links.

The check validates the ZIP structure, required payloads, checksums, image bytes, scope, and selected destination without writing authoritative records. It shows the campaign and attached world, accepted-turn and Chronicle counts, original-image count and bytes, selected character, the destination operation, and any compatibility warnings. The import does not upload the ZIP a second time. If too much time passes after the check, select **Check again**. Choosing another destination checks the file again by itself.

Choose one destination:

- **Into the world that comes with it** creates the attached world/version when its canonical content is absent, or reuses an identical version already owned by the destination installation.
- **Into a world I already have** asks for the **World** and **Version**. It works only when the selected version has the same portable world content. It creates a separate campaign; it does not merge imported history or state into an existing campaign and does not copy target-world defaults into the imported one.

Import assigns fresh destination IDs for campaign, world records created by the import, turns, Chronicle records, and segments, then rewrites known relationships and image links. Original images are content-addressed for the receiving owner: an image with matching bytes may reuse that owner's existing destination asset, and every source asset reference is remapped to the resulting destination asset ID. Re-importing the same content fingerprint with the same destination choice returns the completed import instead of duplicating it. If that campaign was deleted, the import creates a new one. Importing that archive into a different compatible destination is a separate new campaign.

The importer validates the archive again before one transactional write. Corrupt, unsafe, over-limit, checksum-mismatched, or scope-invalid archives fail before authoritative records are committed. If a write fails, database changes roll back and only newly written, unreferenced original files are cleaned up.

### Compatibility

Current Campaign Archives use root manifest version 2 and campaign payload version 4. Payload version 4 carries generation-policy version 1 and the portable accepted-turn policy provenance; runtime prompt snapshots, provider chains, and checkpoints remain excluded. Existing portable campaign JSON remains available through the legacy import path. Earlier campaign ZIPs containing `campaign.json` and `assets/` but no `manifest.json` are also accepted through a compatibility adapter. The check warns that source checksums, MIME declarations, and explicit image-binding guarantees were unavailable; inferred legacy bindings should be reviewed after import. It also warns when an older archive contains turnless provisional illustration records; those transient records are omitted because the operational generation jobs needed to resume them are not portable. Older portable campaign format data without a turn mode defaults to **Action**.

## Safety and limits

Treat a Campaign Archive as private, unencrypted content. It can contain world lore, campaign history, character and state data, Chronicle content, and original images. Store and transfer it only through trusted, encrypted channels; anyone who can read the ZIP can read that content.

The default limits are 2 GiB compressed, 20 GiB uncompressed, 100,000 entries, a 100:1 maximum per-entry expansion ratio, a 5 MiB manifest, 1 GiB per JSON payload, and 25 MiB per original image. Deployments may set lower runtime limits. ZIP paths, duplicate names, special files, and invalid image payloads are rejected, and uploads are staged beneath the application data root rather than using the supplied filename as a filesystem path.

During the pre-authentication phase, imported records belong to the database-backed initial owner. Source owner IDs and other source provenance do not grant access or establish authorization on the receiving installation.

## What a Campaign Archive is not

A Campaign Archive is a portable, single-campaign transfer. It is not an in-place campaign update, a coordinated disaster-recovery backup, or the owner-wide **System Archive**. Current System Archives use root manifest version 2 and system payload/record version 3; those versions are independent of the Campaign Archive versions above. System Archive is enabled by default in the direct runtime and single-node Compose deployment, and disabled in the base replicated Swarm stack. Setting `SYSTEM_ARCHIVE_ENABLED=false` withdraws that capability. It imports one Current Owner only into an empty initialized destination; it is not a merge path for this campaign.

See [System data transfer](../operations/system-data-transfer.md) for its exact portable scope, exclusions, release status, and destination safeguards. For disaster recovery, use a coordinated PostgreSQL, asset-storage, configuration-inventory, and separately escrowed encryption-key Recovery Set.

Matching Infinite Worlds story TXT continues to use its explicit selected-version workflow; deferred selective campaign-update proposals are not current functionality.
