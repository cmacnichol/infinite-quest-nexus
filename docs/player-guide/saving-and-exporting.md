# Save and export a campaign

The database is authoritative, so ordinary play does not require a browser save to preserve accepted turns.

## Readable exports

In a story, open **Campaign Tools**:

- **Export Markdown** downloads a readable `.md` story and includes image references for turns with available illustrations.
- **Export HTML** downloads the story as a web page.
- **Print PDF + images** opens a print-ready story containing available illustrations. Choose **Save as PDF** in the browser print dialog.

The campaign's **Data** page offers the same two downloads as **Export as Markdown** and **Export as web page**.

Generated Markdown, HTML, PDF output, and referenced images must be treated as untrusted content when opened or republished.

## Campaign Archive

Open **Campaigns**, select the campaign, open **Data** and select **Export Campaign Archive** for a portable campaign backup. Portable exports omit saved provider profiles and credentials. Provenance does not grant ownership or authorization on another installation; imported content belongs to the receiving installation's server-resolved user.

To import a world or campaign, open **Settings → Import and export** and choose the file. Nexus shows what is in it before anything is saved. Then select **Import**.

Current Campaign Archives use root manifest version 2 and campaign payload
version 4. They retain the campaign's play mode and redacted accepted
turn policy provenance, while excluding runtime prompt snapshots, provider
chains, checkpoints, retired Intent assignments, and credentials. Older imports
without mode metadata use Story Action.

## Owner-wide System Archive

The **System Archive** is also under **Settings → Import and export**. It is enabled by default in the direct runtime and single-node Compose deployment. The base replicated Swarm stack disables it because its node-local mounts are not shared archive storage. It moves the Current Owner's portable worlds, campaigns, stories, settings, and every retained original image to an empty initialized installation. It is not a way to merge content into another library. An operator may withdraw the capability by setting `SYSTEM_ARCHIVE_ENABLED=false`. Multi-node enablement requires a reviewed shared-storage topology.

System Archive files are sensitive, unencrypted ZIPs. They exclude credentials, external access, operational jobs, derived indexes and thumbnails, and deployment settings. Imported provider profiles remain disabled until an operator supplies and verifies new credentials. See [System data transfer](../nexus-guide/operations/system-data-transfer.md) for the release status and migration procedure.

Readable exports, Campaign Archives, and System Archives complement database and asset backups but do not replace a complete operator Recovery Set.
