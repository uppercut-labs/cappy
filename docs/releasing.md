# Release preparation and publication

This runbook covers the npm CLI package `@uppercut-labs/cappy`. A release is
prepared and checked on the maintainer's machine, then published as a GitHub
release with the tarball attached, which GitHub uploads to npm through trusted
publishing. The release preparation workflow builds and tests one
tarball, installs that exact tarball in isolated local and global prefixes,
computes its SHA-256, and retains the tarball and a manifest with its version,
expected tag, and source commit as a workflow artifact. It does not publish or
create a tag.

`0.1.0` was published to npm on 2026-09-28 by the `uppercut-labs` npm user,
tagged `v0.1.0` at `6d0835f`, and released on GitHub with its tarball and
checksum.

`1.0.1` was published on 2026-10-21 from verified source
`dd31f21b1bc6d7d63030c6847bef833c6c05d6ea`. The registry tarball matches the
release-preparation artifact byte for byte, with SHA-256
`35b0e0e61d239cefdc69cab8467ab70a74fa7518b326edc6d78e779f49e05065`.
The downloaded package passed normal/global installs, local MCP checks, capture
fixtures and cancellation checks; `npx @uppercut-labs/cappy@1.0.1 --version`
returned `1.0.1`. The tag, tarball, checksum and source manifest are in the
[GitHub release](https://github.com/uppercut-labs/cappy/releases/tag/v1.0.1).
See [launch verification](launch-handoff.md) for the sites and film.

`1.0.1` was later unpublished to remove an old maintainer email, and npm never
reuses a version, so the same source was published as `1.0.2` on 2026-11-10
from branch `release-1.0.2`. That tarball still labeled the packed Godot addon
`0.1.0`.

`1.0.3` was published on 2026-11-27 from `main` at
`21da81aedc0877080fdccaee701e0ebd14d5297d`, with the addon's `plugin.cfg`
version and `ADAPTER_VERSION` at `1.0.3`. The package checker and
`tests/release-version.test.ts` now fail when those labels differ from the
package version. The registry tarball matches the verified one byte for byte,
with SHA-256
`2c1b99bc1fb6d513ee28f26524ffc926cd96d210f441b93ebdcd570e9a427600`, and
`npx @uppercut-labs/cappy@1.0.3 --version` returned `1.0.3`. The tag, tarball,
checksum and source manifest are in the
[GitHub release](https://github.com/uppercut-labs/cappy/releases/tag/v1.0.3).

The releases from `1.0.4` to `2.0.3` were published on 2026-12-25. They were
uploaded with `npm publish`, because the package had no trusted publisher yet.
Each registry tarball matches the tested one attached to its GitHub release byte
for byte, and `npx @uppercut-labs/cappy@<version> --version` returned each
version.

| Version | Source commit | SHA-256 of the tarball |
| --- | --- | --- |
| [1.0.4](https://github.com/uppercut-labs/cappy/releases/tag/v1.0.4) | `0c39a24be0c0` | `b7e06579c4d0c37c635143a9b38f2d5d6aa8b503656be8d562555c5616923db7` |
| [1.1.0](https://github.com/uppercut-labs/cappy/releases/tag/v1.1.0) | `4237b1bb8606` | `645ca7dfe7e89592c6c36c34cba58de1739089686561837052581de1064d175c` |
| [1.2.0](https://github.com/uppercut-labs/cappy/releases/tag/v1.2.0) | `d4e36e939f31` | `32de151e546688c5cea2c1a35e5ec103336bbb6179ae2e4cb7da46cc03046df2` |
| [1.3.0](https://github.com/uppercut-labs/cappy/releases/tag/v1.3.0) | `20991f142641` | `7a8d5e73fb9f6b743182c2349558c1dbf63d589cf92d336db34504346f235fae` |
| [1.3.1](https://github.com/uppercut-labs/cappy/releases/tag/v1.3.1) | `bdd8a8633462` | `c11c629c6647ca783e64ff8636f4ab00eda6796a4460be51c1916882de2f8064` |
| [2.0.0](https://github.com/uppercut-labs/cappy/releases/tag/v2.0.0) | `5fc799bc4423` | `b5a8b13aa0eb1ff838e4ac63fcb3d792348faf4916e65366df5cbf881022278a` |
| [2.0.1](https://github.com/uppercut-labs/cappy/releases/tag/v2.0.1) | `abf94bdf5590` | `9d9a4607b7dd1798553ab6aa0656dcd9ca11a388cb24236c7cc3fe78ef8358bc` |
| [2.0.2](https://github.com/uppercut-labs/cappy/releases/tag/v2.0.2) | `b28104a5f777` | `9999ec270c93717c5d2d765467821250b54aaa7f950181b8322507ffb2aad0c4` |
| [2.0.3](https://github.com/uppercut-labs/cappy/releases/tag/v2.0.3) | `2b324b54427a` | `09264415c76ed179b3396ffddb10e8db09ef861ff1b3bf087898c8b9ce743410` |

## Before release preparation

- Confirm the selected source commit is on `main`, all required CI checks pass,
  and the package version, `CAPPY_VERSION`, and expected `v<version>` tag agree.
- Inspect the public package contents with `npm pack --workspace
  @uppercut-labs/cappy --dry-run --json` and the isolated package checker.
- Review the matching source tree and release notes. The public tarball contains
  the CLI, the Godot addon (`addons/cappy/`), and the agent skill
  (`.agents/skills/cappy/`). The package checker fails if either is missing, if the
  manifest does not link `uppercut-labs/cappy`, or if any packaged file links
  another repository.
- Start **Actions → Release preparation → Run workflow**. The run records whether the expected tag already exists and associates
  the artifact with the dispatched commit. An absent tag is allowed for this
  preparation-only run.

The artifact name includes the package version and commit. Download the `.tgz`,
`.sha256`, and `release-manifest.json` together. Keep that artifact as the exact
candidate for review; do not rebuild it on a different commit when publishing.

### The macOS window recorder

The package carries `native/window-recorder/cappy-window-recorder`, a Swift
program for Apple silicon macOS, beside its sources. It is built once and
committed, so the release machine gets it from the checkout and needs neither a
Mac nor a Swift compiler:

1. After changing a Swift file in `packages/window/native/`, run
   `npm run build:window-recorder` on Apple silicon macOS with Xcode installed.
2. Commit `packages/window/prebuilt/cappy-window-recorder` together with the
   sources. `npm test` fails on every platform while the two do not match.
3. `npm run build:distribution` copies both into the package. It leaves out a
   program built from other sources and says so.

The package check refuses a tarball whose program is missing or was built from
other sources than the ones beside it, on every platform. On macOS and Linux it
also requires the installed program to be executable, and on Apple silicon macOS
it runs it. Pack the release on macOS or Linux: npm on Windows cannot store the
executable bit. Cappy sets the bit itself when it finds it missing, which fails
where the package folder is read-only.

The program is signed ad hoc, which is enough for a file that npm installs.

## Publishing

Publishing a GitHub release is the whole release decision. No npm token, `npm
publish` by hand or approval step is involved. Build, tests and the package
check run on the maintainer's machine; GitHub only uploads the tarball that is
attached to the release.

1. Run the checks from a clean checkout of the release commit on `main`:
   `npm ci`, `npm run typecheck`, `npm run lint`, `npm test`,
   `npm run model:check` and `npm run build:distribution`.
2. Pack and check the exact tarball:

   ```sh
   npm pack --workspace @uppercut-labs/cappy
   node scripts/check-package.mjs --tarball uppercut-labs-cappy-<version>.tgz
   ```

3. Create and push the tag `v<version>` on the reviewed commit. Check that the
   npm version is absent (`npm view @uppercut-labs/cappy@<version>` returns
   `E404`).
4. Create the GitHub release for that tag with the tarball attached, and publish
   it. Add a `.sha256` file next to the tarball if you want one on the release.
5. Publishing the release starts `.github/workflows/publish.yml`. It downloads
   the attached `uppercut-labs-*.tgz`, checks that the version inside matches
   the tag, skips a version npm already serves, and uploads the tarball through
   npm trusted publishing. A fix to an older line is published under a
   `line-<major>.<minor>` dist-tag so it never becomes `latest`.
6. Wait until npm serves the same bytes: run
   `npm pack @uppercut-labs/cappy@<version>` in an empty folder and compare the
   result with the attached tarball (`cmp`). Then run
   `npx @uppercut-labs/cappy@<version> --version` from a clean directory.

The upload carries no provenance statement, because GitHub does not build the
tarball. Never replace or retry an ambiguous publish: inspect the registry and
the release first, and use a new version for any fix.

### Trusted publisher setup

The package needs a trusted publisher on npmjs.com that names GitHub repository
`uppercut-labs/cappy`, workflow filename `publish.yml`, and no environment.
Check that it exists before the next release. The
workflow holds `id-token: write` and nothing else, and needs npm CLI 11.5.1 or
newer and Node.js 22.14 or newer (it uses Node.js 24). npm expires a new trust
rule unless a publish succeeds through it within two days, so publish the
prepared release promptly after the rule is created. The npm scope
`@uppercut-labs` is owned by the npm user `uppercut-labs`.

The **Release preparation** workflow (`release.yml`) stays as an independent
check. It builds, tests and packs the tarball on a hosted Linux runner and
retains the tarball, checksum and a manifest as an artifact. It never publishes.
See npm's [trusted publishers guide](https://docs.npmjs.com/trusted-publishers/).

npm's [`npm pack`](https://docs.npmjs.com/cli/v11/commands/npm-pack/) uses the
same package selection rules as publishing, so the isolated check tests the
actual archive.

## Support notes for release records

- Node.js 24 or newer is required.
- OBS and FFmpeg/ffprobe are external prerequisites for video capture. Cappy
  does not download them.
- The Godot addon and the agent skill ship inside the npm package, next to the
  CLI, so the addon always matches the CLI version it came with.
- Linux is supported, but real OBS capture on Linux remains unverified.
- Package checks exercise the npm-generated local and global launchers on
  macOS, Windows, and Linux. Windows cancellation uses a fresh console to
  deliver Ctrl+C and verifies the cancelled session and child cleanup.
