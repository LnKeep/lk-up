# Release tooling

Scripts that move built artifacts into the store channels. None of them holds a secret;
credentials come from environment variables and live outside the repository.

| Script | What it does | Needs |
|---|---|---|
| `play-upload.mjs` | Uploads an `.aab` to Google Play and assigns it to a track (default `internal`) in one edit; `--dry-run` only lists tracks | `LKUP_PLAY_SERVICE_ACCOUNT` = path to a service-account JSON key with Release manager access to the app `net.linekeeper.up` in Play Console |
| `play-status.mjs` | Reads what Play holds (tracks and their releases, bundles, listings) through a throwaway edit and prints the next `versionCode`; run it before every Android build (`docs/PLAY_SUBMISSION.md`) | the same key |

iOS goes through Xcode Cloud (see `apps/mobile/README.md` and `docs/RELEASE.md`): no upload script
is needed here.
