# Repair story TXT campaigns without a character

Builds before the story TXT import fix lost the selected character when an Infinite Worlds story TXT was attached to a published world. Such a campaign has no selected character, no character snapshot and no Starting Character profile. The story writer gets no character for it, and it cannot be branched or transferred to another world.

The import record still names the character. This command puts it back. New imports do not need it.

## Run the repair

1. Deploy a build that has the import fix and this command. An older build creates more affected campaigns.
2. Back up the database as in [backup and restore](../operations/backup-restore.md). There is no undo command.
3. Preview. The command does the whole repair and rolls it back, so the report is exactly what the next step does. It needs write access and locks one campaign at a time for a moment.

   ```powershell
   docker compose exec -T infinitequest-app node dist/services/runtime/src/story-text-character-repair-cli.js
   ```

4. Read the report, then apply:

   ```powershell
   docker compose exec -T infinitequest-app node dist/services/runtime/src/story-text-character-repair-cli.js --apply
   ```

The services can keep running. In Swarm, run the same `node` command in an API or worker container. From a checkout, use `corepack pnpm exec tsx services/runtime/src/story-text-character-repair-cli.ts` with `DATABASE_URL` or `DATABASE_URL_FILE`.

| Option | Effect |
| --- | --- |
| `--campaign CAMPAIGN_UUID` | Only this campaign |
| `--owner OWNER_UUID` | Another owner than the initial one |
| `--apply` | Store the repair |

Each campaign has its own transaction. Running the command again finds only campaigns that still have no character.

## Read the report

The report holds campaign titles and character names. Do not put it in a shared log.

| Outcome | Meaning |
| --- | --- |
| `would_repair`, `repaired` | The character is found, or stored |
| `skipped`, `generation_unfinished` | A turn is being written or waits for a decision. Finish or discard it, then run the command again |
| `skipped`, `import_record_missing` | This database has no record of the import, for example after a System Archive restore. The character is not known, so the command does not guess |
| `skipped`, `character_unavailable` | The world version of the import has no such starting character |
| `failed` | The error is in the report. This campaign did not change, the others go on, and the exit code is 1 |

Look at three fields before you apply:

- **`keptEditedProfile`**: the player wrote a profile since the import. It stays, and only the selected character and its snapshot are stored.
- **`startsPortrait`**: the campaign makes this character's portrait automatically, so the repair queues a provider request that can cost money. To avoid that, turn **Auto photo** off for the Starting Character first.
- **`sameNameCastCharacterIds`**: the cast already has another character with this name, probably added by character tracking while the campaign had no character. The repair leaves it. Remove it on the Characters page if it is the same person. Other spellings and short names are not listed.

## What changes

The campaign gets the selected character, its snapshot and its first profile from the world version that the import used, also when the campaign has moved to a later version since. The Starting Character's cast row gets the character's id, name references in Chronicle are matched again, and active model chains end. Each repair writes a `story_text_character_repaired` activity event.

Turns, campaign state, settings and memory text do not change. The campaign already has the world's stats, default triggers and event rules, because the older builds stored them. They did not turn stats on (`useRpgStats` in `campaigns.legacy_settings`), which a new import does when there are any. The repair leaves stats off, because turning them on changes the rules of a story in progress and adds a text provider call to each action. The clients have no control for this setting.

A Campaign Archive that was exported from an affected campaign has no character either, and this command does not find a campaign imported from it. Repair the original campaign and export it again.
