# Backup from an older version

`schema-0166.tar.gz` is a complete backup of an installation with migration 0166. The nightly Restore Drill restores it with the current version.

Everything in it is invented: one world, one campaign with one turn from the stand-in provider, one grey picture, one made-up provider key, and the random encryption key of that installation. Never put a backup of a real installation here.

Make a new one with an image of the version that you want:

```sh
node scripts/make-check-backup.mjs --image IMAGE --output ./check-backup --key-file ./check-backup/encryption-key.txt
tar -C check-backup -czf schema-NNNN.tar.gz infinitequest.dump assets.tar archives.tar SHA256SUMS encryption-key.txt
```
