# Adapter kit integration fixture

This development-only tarball lets a fresh `npm ci` test the upcoming adapter helpers before the registry release. It is not a published 1.1.0 package. Its manifest retains the current version, 1.0.0. The lockfile pins the file, not the registry package with the same version.

SHA-256: `4d98eb64e6ff34468b738c6d36b6220847dbdf76c7cf35d0b695ca79a3bfc964`.

Before the public 1.1.0 release, replace the file dependency with the published `@uppercut-labs/cappy-adapter@1.1.0`, delete this fixture, regenerate the lockfile and rerun the example and printed guide. The CLI distribution does not include this test tarball.
