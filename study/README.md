# Study

> [!WARNING]
> The code here is an early version, not the one the study will use. Its isolation is incomplete. Don't run it on code you don't trust.

Pre-registration, sampling frame, results and the two-rater audit for the launch study (PLAN §2.2, Track S). The method is [plan/study/protocol.md](../plan/study/protocol.md). The pre-registration is published with a third-party timestamp before any result exists (B4, TC-DOCS-020). No data here yet.

## Tooling (Python stdlib, 3.9+; tests: `npm run test:py`, or `python3 -I -m unittest discover -s study/tests`)

| Path | What |
|---|---|
| `harvest/harvest.py` | The sampling frame (protocol §3), with subcommands `seed`, `frame`, `controls` and `queue`. All GitHub access is read-only. `--dry-run` writes nothing at all |
| `harvest/ghclient.py` | A GET-only GitHub REST client with an endpoint allowlist, search spacing, and backoff on primary and secondary rate limits |
| `harvest/studylib.py` | Shared rules: window, drand seeds, per-PR seeds, hour draws, agent and no-marker classification, repo and PR rules, processing order, control matching |
| `runner/driver.py` | The run loop (protocol §4, §8). It fetches each PR read-only, runs install and runs A, N and B, matches controls, and appends `prs.jsonl` (resumable, idempotent, `--dry-run`). Runner modes: `docker` (also colima) or `local` (no containers, offline under `sandbox-exec`, OD-2). `--window` and `--max-load` keep runs to idle time |
| `runner/toolchain.sh` | The pinned toolchain for `--runner local`: Node 24.24.0/22.24.0, uv 0.13.14 and Python 3.10 to 3.13, SHA-256 checked |
| `runner/run_b.py` | Run B: a synthetic commit with the PR's test changes reverted (temporary index; the tree, HEAD and refs are untouched) |
| `runner/install_plan.py` | Install decisions per checkout: lockfile, Node or Python version, `--exclude-newer` |
| `containers/` | The two run images and the in-container `install.sh` |
| `analysis/analyze.py` | Every pre-registered outcome: P1, P2 with its four labels, the Holm-adjusted secondaries, sensitivity analyses, noise share (Wilson and weighted), the intra-rater consistency check (OD-1), tamper precision, type-invalid and clamp shares |
| `analysis/relabel.py` | Draws the blind 15% re-label sample (OD-1) |
| `tests/` | Known-answer and fake-GitHub tests. No network |

## Rehearsal

Use any non-registered randomness. The output says `"registered": false`.

```bash
GH_TOKEN=$(gh auth token) python3 -I study/harvest/harvest.py frame --dry-run --randomness 00rehearsal \
  --max-hours 3 --strata other --languages Python,TypeScript --verbose
```

The real harvest runs after drand round 6747446 (2026-12-21T12:00Z):

```bash
python3 -I study/harvest/harvest.py frame --out study/frame
```
