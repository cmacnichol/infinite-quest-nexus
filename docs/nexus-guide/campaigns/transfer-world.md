# Continue a campaign in another world

Use this when you want to continue an existing campaign's accepted history against the canon of a different world. It creates a new campaign and does not alter the original.

1. Open **Campaigns**, select the campaign, then open **World & Transfer**.
2. Under **Continue in another world**, choose the **Other world** and the **Version of that world**.
3. Enter the **Title of the copy**.
4. Select **Check the other world** and read the notes. Resolve what prevents the copy. If there are warnings, tick **I have read these notes and want to continue**.
5. Select **Create the copy**. The new campaign opens.
6. Review it before you continue its story.

Nexus preserves the source character snapshot, accumulated campaign state, and accepted turns. Future story generation uses the target version's world canon. Target defaults are not silently merged into the existing state, and conflicts are reported rather than automatically rewritten.

The transfer starts a fresh provider continuation chain and rebuilds Chronicle indexes in the new campaign scope. Generation jobs, image jobs, provider costs, credentials, and rejected model output are not copied. Illustration failure or unavailable image providers do not prevent the authoritative campaign transfer.

The original campaign remains unchanged. If it is no longer needed, archive it separately only after verifying the transferred copy.

For a newer version of the same world, use [Upgrade a campaign world version](./upgrade-world-version.md) instead. For portability between installations or disaster recovery, use [campaign export and import](./import-export.md).
