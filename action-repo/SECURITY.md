# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's
[private vulnerability reporting](https://github.com/thatditsyboy/wouldfail-action/security/advisories/new)
on this repository, or on [thatditsyboy/wouldfail](https://github.com/thatditsyboy/wouldfail/security/advisories/new),
where the Action's source lives. Do not open a public issue for a security problem.

Response targets, supported versions, scope and the known limits of the gate are the same as for
wouldfail itself and are listed in its
[SECURITY.md](https://github.com/thatditsyboy/wouldfail/blob/main/SECURITY.md).

## How releases are made

- `dist/` exists only on release commits. Pull requests that change it fail a required check.
- The release workflow downloads `action-dist-<version>.tar.gz` from the matching release of
  thatditsyboy/wouldfail, verifies its build provenance attestation, rebuilds the bundle from that
  tag independently and requires the two to be byte-identical before it commits anything.
- Releases are immutable, and `dist/index.mjs` on each release commit is attested. No long-lived
  secret, personal access token or deploy key exists in either repository.
- The floating `v0` tag is mutable by design. Pin a commit SHA for anything you rely on.

## The gate is advisory without workflow review

On `pull_request` events a pull request controls its own copy of the workflow. The Action's
result is authoritative only when changes to `.github/workflows/**` need a code-owner review.
The `analyze` job's outputs and artifact are produced inside the pull request's own job and are
advisory; the `report` job reads the `analyze` job's conclusion from the GitHub API and never
shows a pass over a failed or cancelled `analyze` job.
