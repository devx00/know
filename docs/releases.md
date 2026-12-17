# Know CLI releases and updates

Official CLI releases come only from [devx00/know](https://github.com/devx00/know/releases). The CLI verifies an Ed25519-signed release manifest before installing a raw binary; the manifest binds the version and each platform's filename, size and SHA-256 digest. This is a CLI-only release, not a Compose, daemon, database, extension, or know-link upgrade.

## Maintainers

1. Set a **repository-level** Actions variable `KNOW_RELEASE_PUBLIC_KEY` to the official Ed25519 public key (PEM/SPKI), and add the matching `KNOW_RELEASE_PRIVATE_KEY` (PEM/PKCS#8) as an **environment secret** in a protected GitHub Actions environment named `know-release`. Keep the private key out of the repository and fork CI. Restrict deployment to release tags and require an independent environment reviewer. Protect `master`, restrict creation of release tags, and prohibit tag moves and deletions. Keep a secure external backup of the key. A new key requires a trusted reinstall or a separately designed key transition; do not rotate silently.
2. From a reviewed commit on upstream `master`, create and push one increasing, annotated stable version tag, for example `git tag -a v0.2.0 -m 'Know v0.2.0' && git push origin refs/tags/v0.2.0`. CI checks the tag's ancestry and runs tests, builds the four macOS/Linux x64/arm64 binaries, and smoke-tests each binary on its native platform. Before signing, CI checks each build receipt against the release tag, commit, public-key fingerprint and asset digest. The signing job also verifies that the private key matches the public key. Never change an existing published version in place; cut a new tag for a correction.
3. On a fork, use the workflow's manual dispatch to test-build without credentials or a release. Fork tags never run the publication job. Test builds have no embedded production release key and cannot self-install updates.

If signing fails, the workflow does not publish. If the publication job leaves a draft, rerunning just the failed job can continue only when GitHub reports the exact expected uploaded assets and SHA-256 digests. The workflow does not clobber assets. For a partial or different draft, inspect it on GitHub and remove only the incomplete draft release, not its tag, before retrying. Do not manually publish a partial release. Enable release immutability in repository settings if available.

Ed25519 manifest signing authenticates the Know updater's downloads. It is separate from Apple Developer ID code signing and notarization, which this workflow does not configure. Native macOS smoke tests do not certify Gatekeeper behaviour for a browser-downloaded binary. Before the first macOS release, the maintainer should verify the distribution and first-install experience on an actual Mac.

## Users

Download the binary for your platform from the official release and verify its provenance before the first installation. The embedded release key secures subsequent updates, not this initial download. Place a standalone, user-owned executable at `~/.local/bin/know`; do not overwrite an existing source symlink. Package-manager and source installs should keep using their existing update method.

The updater refuses an install that another user could change: the home directory, `~/.local`, `~/.local/bin` and the binary have to be yours and writable by nobody else. With a umask of `002`, which some Linux distributions give users by default, `mkdir -p ~/.local/bin` makes directories the group can write to; the refusal names the path and the `chmod go-w` that fixes it.

- `know update --status`: show whether auto-updates are enabled, the last manual or automatic install attempt and its result, whether a previous binary is available, and whether an update is running now. Add `--json` for structured output. This is local only: it never checks GitHub, installs anything, or rewrites the status file.
- `know update --check`: look for a newer stable release.
- `know update`: verify and install it. The new version runs on the next invocation.
- `know update --enable-auto` / `know update --disable-auto`: opt in or out. After a successful interactive command, an opted-in installation can check and install in the background at most once per 24 hours. No background service or daemon setting is changed. CI, JSON, and source invocations don't start checks.

Only the latest managed install attempt is kept, in `~/.local/bin/know.update-status.json`; check-only and skipped background invocations do not replace it.

Installation verifies the download before swapping the executable, and keeps the old binary at `~/.local/bin/know.previous`. One update runs at a time. Each holds a lock on `~/.local/bin/know.update-lock` until it ends, and the system releases the lock when the update's process ends, even if it is killed or the machine shuts down, so nothing is left to clear. Another update waits a second for the lock, then stops with "Another update is running." The file stays between updates; do not remove it while an update runs. For manual rollback, first disable automatic updates and then restore the retained binary; flipping it back does not change any daemon state or database schema.

## Local end-to-end test

From the checkout, use Bun 1.4.5: `bun install --frozen-lockfile`, then `bun run test:updater`.
This compiles two fixture-only CLI versions with a throwaway key, serves signed release
metadata and the binary on loopback, and installs into a temporary home directory. No
GitHub token, production key, daemon, or real install is used. It checks the opt-in,
version change, previous binary, daily limit, check-only mode, rejection of downgrade
and tampered signatures or payloads, and refusal to replace a source symlink. On Linux
with util-linux `script`, it also exercises the ordinary interactive CLI's background
launch; otherwise it exercises the same auto-update worker directly. The fixture entry
point is not linked into shipped binaries.
