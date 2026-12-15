# Security policy

LineKeeper Up runs inside plants, next to production equipment, so we take
security reports seriously.

## Reporting a vulnerability

Please do not open a public issue. Report it privately through GitHub:
open the **Security** tab of this repository and choose
**Report a vulnerability**. Include what you found, how to reproduce it, the
version (`GET /api/health` returns it) and the platform.

We will confirm receipt within 5 business days and keep you informed while we
work on a fix. Please give us a reasonable time to release the fix before you
disclose the issue publicly. We are glad to credit you in the release notes.

## Supported versions

Security fixes go into the latest release. Update to the newest version before
reporting, if you can.

## Scope

In scope: the server (`apps/server`), the web app, the phone and desktop apps,
the push relay (`apps/cloud`), the installers and the `lkup` CLI.

Out of scope: problems that need an attacker who already has administrator
access to the plant PC.
