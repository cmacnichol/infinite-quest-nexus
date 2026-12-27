# Package advisories

CI runs `pnpm check:advisories` for every pull request and every night. It fails when a package that ships with Nexus has a high or critical advisory. The nightly run opens an issue when it fails.

## When the check fails

1. Update the package. Keep the change small: `pnpm update -r --lockfile-only --no-save --depth 20 PACKAGE`.
2. If a parent package does not allow the fixed version, add an override for that parent in `pnpm-workspace.yaml`, with a comment that says why.
3. If there is no fix yet, find out whether Nexus can be affected. Then add the advisory to [`accepted-advisories.json`](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/docs/security/accepted-advisories.json):

   ```json
   [
     {
       "id": "GHSA-xxxx-xxxx-xxxx",
       "package": "example",
       "reason": "No fixed version yet. Reported to the maintainers.",
       "impact": "Not affected: Nexus only passes its own file names to this function."
     }
   ]
   ```

The check also fails when an entry on the list is not needed any more. Then remove it.

Moderate and low advisories do not stop CI. Dependabot alerts on GitHub show them too.

If the registry cannot be reached, the check tries three times and then fails, because it cannot say that all is well. Run the job again later.
