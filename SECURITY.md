# Security policy

## Report a vulnerability

Report it privately on GitHub: open the [Security tab](https://github.com/cmacnichol/infinite-quest-nexus/security/advisories/new) and choose **Report a vulnerability**. Only the maintainer sees the report. Please do not open a public issue, and leave out private story text, keys, and passwords.

These details help:

- The version, from `/api/v1/meta`, and how you run it (Compose or Swarm)
- The steps that show the problem
- What an attacker could do with it

One person maintains this project in their free time, so there is no promised response time. You will get an answer in the report, and credit in the published advisory if you want it.

## Versions that get fixes

Only the newest release gets security fixes. Before the first release, that is the newest state of `main`.

## Known limits

Nexus has no login yet. Everyone who can reach it can read and change everything in it. This is known and documented, so it is not a vulnerability by itself. Read [Network access](docs/installation/network-access.md) before you open Nexus to other devices.

Known problems in packages that ship with Nexus are listed in [Package advisories](docs/security/package-advisories.md).
