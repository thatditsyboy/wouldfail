# Third-party notices

This branch carries no bundled code, so it has no third-party notices.

Each release commit replaces this file with one generated from the esbuild metafile of that
release's `dist/index.mjs` (PLAN M-22): every bundled package with its version, licence and full
licence text. It is produced by `node scripts/action-release.mjs stage` in
[thatditsyboy/wouldfail](https://github.com/thatditsyboy/wouldfail) and is part of the
byte-for-byte comparison the release workflow makes.
