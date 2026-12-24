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
| `--turn-stats-on` | Also make turns use the character's stats. Read [Turn stats on](#turn-stats-on) first |
| `--apply` | Store the repair |

Each campaign has its own transaction. Running the command again finds only campaigns that still have no character or, with `--turn-stats-on`, whose stats this command can still turn on.

## Turn stats on

The older builds stored the character's stats with the campaign, but not the setting that makes turns use them (`useRpgStats` in `campaigns.legacy_settings`). A new import turns it on when there are stats. The repair leaves it off, because turning it on changes the rules of a story in progress: each later action is checked against the stats with a private roll. The check is one more text provider call for each action, which can cost money.

The clients have no control for this setting, and this command cannot turn it off again. So choose the campaigns one at a time. The option also works for a campaign that already has its character back. Preview, then apply:

```powershell
docker compose exec -T infinitequest-app node dist/services/runtime/src/story-text-character-repair-cli.js --campaign CAMPAIGN_UUID --turn-stats-on
```

```powershell
docker compose exec -T infinitequest-app node dist/services/runtime/src/story-text-character-repair-cli.js --campaign CAMPAIGN_UUID --turn-stats-on --apply
```

Without `--campaign`, the option applies to every campaign that the command finds, including branches of a repaired campaign. It changes nothing in a campaign without usable stats, or where the setting is already stored, on or off.

## Read the report

The report holds campaign titles and character names. Do not put it in a shared log.

| Outcome | Meaning |
| --- | --- |
| `would_repair`, `repaired` | The character is found, or stored |
| `would_turn_stats_on`, `stats_turned_on` | Only with `--turn-stats-on`: the campaign already has its character, and only the stats setting changes |
| `skipped`, `generation_unfinished` | A turn is being written or waits for a decision. Finish or discard it, then run the command again |
| `skipped`, `import_record_missing` | This database has no record of the import, for example after a System Archive restore. The character is not known, so the command does not guess |
| `skipped`, `character_unavailable` | The world version of the import has no such starting character |
| `failed` | The error is in the report. This campaign did not change, the others go on, and the exit code is 1 |

Look at four fields before you apply:

- **`keptEditedProfile`**: the player wrote a profile since the import. It stays, and only the selected character and its snapshot are stored.
- **`startsPortrait`**: the campaign makes portraits for new characters automatically, so the repair queues a provider request that can cost money. To avoid that, turn **Auto photo** off for the Starting Character first.
- **`sameNameCastCharacterIds`**: the cast already has another character with this name, probably added by character tracking while the campaign had no character. The repair leaves it. Remove it on the Characters page if it is the same person. Other spellings and short names are not listed.
- **`stats`**: `off` means that the campaign has stats and turns do not use them, `on` that turns use them after this repair, and `none` that it has no stats that a turn can use.

## What changes

The campaign gets the selected character, its snapshot and its first profile from the world version that the import used, also when the campaign has moved to a later version since. The Starting Character's cast row gets the character's id, name references in Chronicle are matched again, and active model chains end. Each repair writes a `story_text_character_repaired` activity event.

Turns, campaign state and memory text do not change. The campaign already has the world's stats, default triggers and event rules, because the older builds stored them. Settings change only with `--turn-stats-on`, which also writes a `story_text_stats_turned_on` activity event.

A Campaign Archive that was exported from an affected campaign has no character either, and this command does not find a campaign imported from it. Repair the original campaign and export it again.
