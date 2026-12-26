# Security and verifying a release

How to check that the wouldfail you installed is the one built from this repository, and how its
CI setup compares with similar tools. To report a vulnerability, or for the threat model and the
known limits, see [SECURITY.md](../SECURITY.md).

- [What a release is](#what-a-release-is)
- [Verify the npm package](#verify-the-npm-package)
- [Verify the GitHub release](#verify-the-github-release)
- [Verify the GitHub Action](#verify-the-github-action)
- [Rebuild it yourself](#rebuild-it-yourself)
- [Scorecard](#scorecard)
- [Timestamped benchmark pins](#timestamped-benchmark-pins)
- [Security comparison](#security-comparison)

In the commands below, replace `<version>` with the version you use, for example `0.1.0`. The
`gh` commands need the GitHub CLI.

## What a release is

A release starts when a maintainer pushes a tag `v<version>`. The release workflow
(`.github/workflows/release.yml`) then:

1. builds the npm tarball, the Action bundle and an SBOM twice, from two checkouts at different
   paths, and stops unless both builds are byte-identical;
2. attests the tarball, the Action bundle, the SBOM and `action-sha.txt` (build provenance, signed
   through GitHub's OIDC, no stored key) and publishes them as an immutable GitHub release with a
   `SHA256SUMS` file;
3. stages the same tarball on npm through trusted publishing, with provenance. A maintainer
   approves the staged version by hand, last.

Neither repository holds a long-lived publishing token. The Action repository
(`thatditsyboy/wouldfail-action`) rebuilds its release commit from the main repository's tag and
compares it byte for byte with the attested bundle before it tags anything.

## Verify the npm package

In a project where wouldfail is installed:

```sh
npm audit signatures
```

npm checks the registry signature of every installed package and the provenance attestation of
those that have one. For wouldfail it should report a verified attestation linking the package to
`thatditsyboy/wouldfail` and its release workflow.

To check that the npm tarball is the file the GitHub release attested:

```sh
npm pack wouldfail@<version>
gh release download v<version> --repo thatditsyboy/wouldfail --pattern SHA256SUMS
sha256sum --ignore-missing -c SHA256SUMS
```

## Verify the GitHub release

```sh
gh release verify v<version> --repo thatditsyboy/wouldfail
gh release download v<version> --repo thatditsyboy/wouldfail
sha256sum -c SHA256SUMS
gh attestation verify wouldfail-<version>.tgz --repo thatditsyboy/wouldfail
gh attestation verify action-dist-<version>.tar.gz --repo thatditsyboy/wouldfail
```

`gh release verify` checks the release's own attestation: the release is immutable and was
published by this repository.
`gh attestation verify` checks that a file was built by this repository's release workflow.
`wouldfail-<version>.sigstore.json`, also on the release, is the attestation bundle for offline
verification.

## Verify the GitHub Action

The Action version that matches a CLI release is the commit in `action-sha.txt` on that release.
`npx wouldfail init --github` pins the same commit.

```sh
gh release download v<version> --repo thatditsyboy/wouldfail --pattern action-sha.txt
cat action-sha.txt
gh api repos/thatditsyboy/wouldfail-action/commits/v<version> --jq .sha
```

The two SHAs must be equal. The Action's bundle is also attested in its own repository: in a
checkout of `thatditsyboy/wouldfail-action` at that commit, run
`gh attestation verify dist/index.mjs --repo thatditsyboy/wouldfail-action`. Pin the full commit
SHA in your workflows, as `init` writes it; the `v0` tag moves.

## Rebuild it yourself

The release builds on `ubuntu-24.04` with Node 24. On Linux with Node 24, from a clean clone:

```sh
git clone https://github.com/thatditsyboy/wouldfail && cd wouldfail
git checkout v<version>
gh release download v<version> --pattern action-sha.txt --pattern SHA256SUMS \
  --pattern 'action-dist-*.tar.gz'
npm ci --ignore-scripts
node scripts/fill-readme-pins.mjs --action-sha "$(cat action-sha.txt)" --version <version>
WOULDFAIL_ACTION_SHA="$(cat action-sha.txt)" WOULDFAIL_RELEASE=1 npm run build
npm pack
sha256sum --ignore-missing -c SHA256SUMS
node scripts/action-release.mjs stage --version <version> --out ../wf-action
node scripts/action-release.mjs compare --asset action-dist-<version>.tar.gz \
  --rebuilt ../wf-action/action-dist-<version>.tar.gz
```

The first check passes when your `wouldfail-<version>.tgz` has the hash the release published; the
last command exits 0 when the Action bundle you built equals the released one. These are the same
steps the release workflow runs on its two checkouts. The README in the package carries the
Action pin, which is why the fill step comes before the build.

## Scorecard

{{BADGE:scorecard}}

OpenSSF Scorecard runs weekly on both repositories (`.github/workflows/scorecard.yml`), and the
results are public at
[scorecard.dev](https://scorecard.dev/viewer/?uri=github.com/thatditsyboy/wouldfail).

## Timestamped benchmark pins

The benchmark inputs (`bench/corpus.json`, `bench/detect.json`, `bench/h2h.json`) were fixed before
any benchmark ran. Their hashes are in `bench/PINS.sha256`, and that file was timestamped with
OpenTimestamps on 2026-12-11; the proof is anchored in Bitcoin blocks 979697 and 979699
(`bench/CHANGES.md`). From a clone:

```sh
sha256sum -c bench/PINS.sha256
ots verify bench/PINS.sha256.ots
```

The first command shows the files still match their pins; the second, with the
[OpenTimestamps client](https://opentimestamps.org), shows the pins existed on that date. Any later
change to a pinned file is logged in `bench/CHANGES.md`.

## Security comparison

How each tool's documented CI setup handles the three things that matter most when a pull request
runs tests: what token the test job holds, whether actions are pinned to full commit SHAs, and
where the pull request's tests run. Each row is dated. A competitor row is filled only after we
read that tool's current docs and workflow templates on the date shown; if a row is wrong, please
open an issue or a pull request.

| Tool | Checked | Token in the job that runs PR tests | Actions pinned to commit SHAs | Where PR tests run | Release provenance |
| --- | --- | --- | --- | --- | --- |
| wouldfail | every release (`npm run check:actions` enforces the pins and permissions in CI) | `contents: read`, no token passed to the Action; the comment is posted by a separate job (`pull-requests: write`, `actions: read`) that never checks out or runs PR code | every action in the templates `init` writes, including wouldfail's own Action, pinned to a full SHA | only in the read-only `analyze` job; never `pull_request_target`; fork PRs get a summary and annotations, no comment | npm provenance, attested immutable GitHub releases, SBOM, byte-identical double build |
| [StrykerJS](https://stryker-mutator.io) | {{SECCMP:stryker:date}} | {{SECCMP:stryker:token}} | {{SECCMP:stryker:pinning}} | {{SECCMP:stryker:where}} | {{SECCMP:stryker:provenance}} |
| [mutagate](https://github.com/keyboardsamurai/mutagate) | {{SECCMP:mutagate:date}} | {{SECCMP:mutagate:token}} | {{SECCMP:mutagate:pinning}} | {{SECCMP:mutagate:where}} | {{SECCMP:mutagate:provenance}} |
| [tautest](https://github.com/canblmz1/tautest) | {{SECCMP:tautest:date}} | {{SECCMP:tautest:token}} | {{SECCMP:tautest:pinning}} | {{SECCMP:tautest:where}} | {{SECCMP:tautest:provenance}} |
| [killdiff](https://github.com/flipcyde101/killdiff) | {{SECCMP:killdiff:date}} | {{SECCMP:killdiff:token}} | {{SECCMP:killdiff:pinning}} | {{SECCMP:killdiff:where}} | {{SECCMP:killdiff:provenance}} |
| [testguard](https://github.com/SiluPanda/testguard) | {{SECCMP:testguard:date}} | {{SECCMP:testguard:token}} | {{SECCMP:testguard:pinning}} | {{SECCMP:testguard:where}} | {{SECCMP:testguard:provenance}} |
| [tejgokani/bitecheck](https://github.com/tejgokani/bitecheck) | {{SECCMP:tejgokani:date}} | {{SECCMP:tejgokani:token}} | {{SECCMP:tejgokani:pinning}} | {{SECCMP:tejgokani:where}} | {{SECCMP:tejgokani:provenance}} |

A cell that could not be checked says "not documented". This table compares setups, not tools:
every tool above, wouldfail included, runs your tests with your permissions on the runner.
