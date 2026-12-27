# Rebuild Chronicle memory

Open **Campaigns**, then the campaign, then **Chronicle**. Under **Repair the memory** there are two actions:

- **Rebuild memory** recreates derived Chronicle records from the authoritative accepted-turn ledger.
- **Index again** only makes the existing records searchable by meaning again.

Rebuild is a durable worker job. It can continue after you close the page and is safe to claim across worker replicas. Story generation can continue with available lexical data while optional vector work is incomplete.

Use rebuild after an import, migration, or diagnosed derived-index inconsistency. It does not edit accepted narration, campaign state, private mechanics, or world canon.
