# Upgrade a campaign world version

Campaigns remain pinned until an explicit same-world upgrade.

This operation updates the existing campaign. To create an independent continuation in a different world, see [Continue a campaign in another world](./transfer-world.md).

1. Publish a newer version of the campaign's world.
2. Open **Campaigns**, select the campaign, then open **World & Transfer**.
3. Under **Move to a newer version**, choose the **World version**. The form appears only when a newer version exists.
4. Add a **Note (optional)**.
5. Select **Move campaign** and confirm. You cannot go back to the earlier version.

Nexus refuses the move while a generation job is active and does not allow a move to a different world this way. The accepted-turn ledger remains append-only. The next generation starts from authoritative database state with a fresh provider chain compatible with the new version.

Review new canon and character implications before you move. The campaign's selected character snapshot and accumulated state remain campaign-owned rather than being silently replaced by draft data.
