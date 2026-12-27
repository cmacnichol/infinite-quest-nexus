# Archive or delete a campaign

Open **Campaigns**, select the campaign, and open its **Data** page.

## Archive

Select **Archive campaign** and confirm. Archiving keeps the accepted ledger, state, Chronicle, assets, and audit records while removing the campaign from ordinary active play.

To resume, set **Show** to **Archived** in the campaign list, open the campaign, and select **Restore campaign** on its **Data** page.

## Delete

::: danger Permanent deletion
Campaign deletion removes its accepted turns, campaign state, Chronicle memory, jobs, and asset records. Export important story data and verify an operator backup first.
:::

1. On the **Data** page, select **Delete campaign**.
2. Type the exact campaign title.
3. Confirm deletion.

Deleting a campaign can release a world-version dependency, but it does not delete the world automatically. The import history of an imported campaign is kept, including the imported story text.

You can import the same file again after deletion. It creates a new campaign. A file that contains its own world also creates that world again, so delete the earlier world first if you do not want two.

Provider cost audit semantics may require retained operational records according to the current schema.
