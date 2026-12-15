# Contributing to LineKeeper Up

Thanks for your interest. Bug reports, fixes and translations are welcome.
For a larger change, open an issue first so we can agree on the approach
before you spend time on it.

## Toolchain

Bun 1.3+, Node 24+ (for the Capacitor CLI and Playwright), TypeScript 7
(native `tsc`), Biome 2.5, vitest, fast-check, Playwright. Xcode for the iOS
and macOS apps, the Android SDK for Android, Rust for the Windows assistant.

```sh
bun install           # install workspace dependencies
bun run lint          # Biome
bun run typecheck     # tsc --noEmit across every package
bun run test          # vitest
bun run check         # lint + typecheck + test: run this before every pull request
bun run e2e           # Playwright end-to-end tests
```

## Rules

- **Tests are part of the change.** `bun run check` must pass. Changes to the
  sync engine (`packages/sync`) or the permission matrix (`packages/schema`)
  need property tests (fast-check); a change there without a test will not be
  merged.
- **English** in code, comments, commit messages and docs. User-facing text
  goes through lingui (English and Spanish); never hardcode UI strings.
- **No secrets in git.** Keys, certificates, `.env` files, device data and
  databases never enter the repository. `instance.key`, `*.db`, `*.pem` and
  `.env*` are ignored on purpose; do not force-add them.
- **Versioning.** SemVer. `VERSION` at the repository root is the single
  source of the version. Releases are cut by the maintainers.
- **Architecture decisions** go in `docs/adr/`, starting from
  `docs/adr/ADR-000-template.md`.

## Sign your commits (DCO)

By contributing you certify the
[Developer Certificate of Origin](https://developercertificate.org/): you
wrote the change or have the right to submit it under the project's license.
Add a `Signed-off-by` line to each commit with `git commit -s`.

Contributions are accepted under the Apache License 2.0, the license of this
repository (see [LICENSE](LICENSE)).
