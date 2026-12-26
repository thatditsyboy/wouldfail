# wouldfail-action

The GitHub Action for [wouldfail](https://github.com/thatditsyboy/wouldfail), a test-strength
gate for pull requests. It makes small, deterministic breaks in the lines a pull request changed,
re-runs the tests that reach each break, and reports which breaks no test noticed. In the same
verdict it flags tests that were quietly weakened.

This repository holds only the released Action. Source, issues and full docs live in
[thatditsyboy/wouldfail](https://github.com/thatditsyboy/wouldfail) ([docs/github-action.md](https://github.com/thatditsyboy/wouldfail/blob/main/docs/github-action.md)).

## Use it pinned to a commit

Pin the Action to the full commit SHA of a release, with the version as a comment:

```yaml
- uses: thatditsyboy/wouldfail-action@<SHA> # v<VERSION>
```

`init --github` fills in `<SHA>` and `<VERSION>` for the wouldfail version you installed. Each
release page lists its commit SHA; releases are immutable and `dist/index.mjs` is attested:

```sh
gh release verify v<VERSION> --repo thatditsyboy/wouldfail-action
gh attestation verify dist/index.mjs --repo thatditsyboy/wouldfail-action
```

A floating `v0` tag is **mutable**: it moves to each non-breaking `0.x` release, so `@v0` runs
whatever it points to that day. Prefer the SHA pin; Dependabot keeps SHA pins current.

## Pull request workflow (Template A)

`.github/workflows/wouldfail.yml`, as `wouldfail init --github` writes it:

```yaml
name: wouldfail
on:
  pull_request:
    types: [opened, synchronize, reopened]
permissions: {}
concurrency:
  group: wouldfail-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  analyze:
    name: analyze
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    permissions:
      contents: read # read the repository; this job runs PR code, so it never holds a write scope
    outputs:
      run-nonce: ${{ steps.wf.outputs.run-nonce || steps.precheck.outputs.run-nonce }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false
      - id: precheck
        uses: thatditsyboy/wouldfail-action@<SHA> # v<VERSION>
        with:
          mode: precheck
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24
      - run: npm ci
      - id: wf
        uses: thatditsyboy/wouldfail-action@<SHA> # v<VERSION>
        with:
          mode: analyze
      - if: always()
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: wouldfail-results
          path: ${{ runner.temp }}/wouldfail/results.json
          retention-days: 3
  report:
    name: report
    needs: analyze
    if: always() && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    permissions:
      actions: read # read the analyze job's conclusion (R-PM8)
      pull-requests: write # post or update the sticky comment
    steps:
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        continue-on-error: true
        with:
          name: wouldfail-results
          path: ${{ runner.temp }}/wouldfail
      - uses: thatditsyboy/wouldfail-action@<SHA> # v<VERSION>
        with:
          mode: report
          github-token: ${{ github.token }}
          run-nonce: ${{ needs.analyze.outputs.run-nonce }}
```

- `precheck` runs **before any install step** and fails the job on a tamper error, so changes to
  lifecycle scripts, `.npmrc` and similar install-time surfaces are caught before PR code runs.
- `analyze` runs the tests with `contents: read` and no token. Make **"wouldfail / analyze"** the
  required check. It observes by default; set `"mode": "gate"` in `wouldfail.config.json` on the
  default branch to make it blocking. Inputs from this file can only tighten that policy.
- `report` posts one sticky comment. It never checks out or runs repository code. Fork pull
  requests get the job summary and annotations only.
- Use the `pull_request` trigger shown here. Do not switch it to `pull_request_target`.

## Badge workflow (Template C)

`wouldfail init --badge` adds `.github/workflows/wouldfail-badge.yml` for pushes to your default
branch: the same `analyze` job, then a job that commits `history.json` and `badge.json` to the
`wouldfail-data` branch for a shields.io endpoint badge, also when a push fails the gate:

```yaml
  badge:
    name: badge
    needs: analyze
    if: ${{ !cancelled() }}
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    permissions:
      actions: read # read the analyze job's conclusion (R-PM8)
      contents: write # one Git Data API commit to the badge branch; no checkout, no code
    concurrency:
      group: wouldfail-badge
      cancel-in-progress: false
    steps:
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        continue-on-error: true
        with:
          name: wouldfail-results
          path: ${{ runner.temp }}/wouldfail
      - uses: thatditsyboy/wouldfail-action@<SHA> # v<VERSION>
        with:
          mode: badge
          github-token: ${{ github.token }}
          run-nonce: ${{ needs.analyze.outputs.run-nonce }}
```

## Make the gate authoritative

On `pull_request` events GitHub runs the pull request's own copy of the workflow, so a pull
request can edit or remove the wouldfail steps. **The gate is authoritative only when changes to
`.github/workflows/**` need a code-owner review**: add `.github/workflows/` to CODEOWNERS and turn
on "Require review from Code Owners" in a ruleset or branch protection. Organizations can instead
run wouldfail as a ruleset-required workflow. Without that review, treat the result on a pull
request that changes a workflow as advisory.

## Inputs and outputs

See [`action.yml`](action.yml) and the [input and output reference](https://github.com/thatditsyboy/wouldfail/blob/main/docs/github-action.md#inputs).

## Security

Report vulnerabilities privately ([SECURITY.md](SECURITY.md)). `dist/` exists only on release
commits, built from the matching thatditsyboy/wouldfail tag and identical to its attested build.

## License

MIT. Bundled third-party code is listed in `THIRD_PARTY_NOTICES.md` on each release commit.
