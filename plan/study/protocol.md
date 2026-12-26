# Study protocol: "We broke the code in N agent-written pull requests"

Owner: research lead (Track S). Status: **draft v3, 2026-12-12, for owner review.** v3 applies OD-9 (150 agent PRs + 60 controls, overnight runs on the shared Mac, `--runner local`; C16). v2 applied the owner decisions OD-1 (single rater, disclosed) and OD-2 (compute on the owner's Mac, no spend) of PLAN §3.6.30; see C14 and C15. It becomes binding when the owner approves it and its public pre-registration ([preregistration.md](preregistration.md)) is timestamped (target Dec 20, hard limit Dec 27, PLAN §6.3 and §11 O10).

**What this is.** The full method for the launch study. It refines [03 §5](../03-ai-agent-integration.md) (the method owner) and [05 §9](../05-competitive-devrel.md) (the write-up), under PLAN.md, which wins on any conflict. Every frame fact in §3 was checked on 2026-12-11 against live GitHub data or current docs; sources are in §15.

**Companion files:**
- [preregistration.md](preregistration.md): the public text.
- [rater-guide.md](rater-guide.md), [audit-sheet-template.csv](audit-sheet-template.csv) and [relabel-sheet-template.csv](relabel-sheet-template.csv): the hand audit.
- [compute-budget.md](compute-budget.md): wall-clock on the owner's Mac.
- [r9-timestamp.md](r9-timestamp.md): the bench-corpus timestamp (a separate Track B item).

**Changes from 03 §5**, each with its reason:

| # | Change | Reason |
|---|---|---|
| C1 | Copilot is detected by the `copilot/` branch **plus** the Copilot co-author trailer, not only `author:app/copilot-swe-agent` | Bot-authored Copilot PRs fell from about 181k/month (Apr 2026) to about 13k (Nov 2026), while human-authored `copilot/` PRs carrying the trailer appeared (§3.1). Bot-only sampling would now miss most Copilot work |
| C2 | Claude splits into the GitHub App (`claude[bot]`, tier A) and the CLI trailer (tier B), pooled as one stratum | Both are live and distinct (§3.1) |
| C3 | Codex needs **both** the `codex/` branch and a `chatgpt.com/codex/tasks/` body link | `chatgpt-codex-connector[bot]` authors no merged PRs; Codex PRs are opened by the user (§3.1) |
| C4 | Jules ends 2026-11-12; Cursor, Amp and Factory join the "other agents" stratum | Jules was shut down (last PR 2026-11-12); `cursor[bot]` and the `Amp-Thread-ID` trailer are live signals |
| C5 | The GH Archive frame-bias check is dropped | GH Archive is badly incomplete in 2026 (about 3,600 events/hour on 2026-12-10, with trimmed PullRequestEvent payloads since 2025-10-07). It can't serve as a reference frame |
| C6 | The control group is called **"unmarked PRs"**, not "human PRs" | GitHub reports that over 40% of PRs were agent-started by Sep 2026. A PR with no agent marker may still be agent-written with attribution off |
| C7 | Sampling uses **seeded hour-cell sampling with full enumeration** inside each drawn cell; both seeds come from a public randomness beacon (drand) at rounds after the pre-registration | The search API returns at most 1,000 results per query. Taking the first page of big slices would bias toward whatever the sort order favours. A seed we pick ourselves could be shopped |
| C8 | Three runs per PR: A (defaults, as merged), N (`--no-bail`, same seed), B (pre-existing tests only, same seed). A vs N doubles as the flake re-run | One extra run instead of two. Runtime (M8) comes from a default-settings run |
| C9 | Repos in the development corpora (`bench/corpus.json`, `bench/detect.json`, `bench/corpus/`) and vendor-owned repos are excluded | Repos we tuned on would flatter the tool. Vendor teams use pre-release agents and atypical review |
| C10 | Equivalence bounds (±5 points) and four pre-declared outcome categories for the agent-vs-unmarked comparison | So a null result is publishable and readable ("same within 5 points"), not just "not significant" |
| C11 | Python installs resolve with `uv --exclude-newer` set to the PR head's commit date when the repo has no lockfile | Resolving with today's packages breaks June baselines and adds drop bias toward lockfile repos |
| C12 | The audit covers `pattern:clamp` mutants (likely equivalent) and a `type-invalid` flag, besides survivors and tamper findings | PLAN §3.6.3 (clamp audit) and R3 (type-invalid trigger) ask for both |
| C14 | **One rater, disclosed (OD-1).** Cohen's κ and adjudication are replaced by an intra-rater consistency check: a random 15% of labelled survivors re-labelled blind at least 5 days later, agreement reported with a Wilson CI. The ≤30% noise gate stays | Owner decision, PLAN §3.6.30. The write-up says plainly that one person, the tool's author, labelled everything |
| C15 | **Runs on the owner's Mac, no spend (OD-2).** One PR at a time, only in idle windows; colima containers (linux/arm64) or the driver's no-container mode with the same pinned toolchain and macOS `sandbox-exec` for "network off" | Owner decision, PLAN §3.6.30. Runtime numbers (M8) name the Mac |
| C16 | **Smaller sample sized to machine time (OD-9).** 150 agent PRs (Claude 45, Copilot 45, Codex 30, other 30) and 60 unmarked controls, run overnight only (22:00 to 08:00 with the load gate) in no-container mode | Owner decision. The Mac is shared with daytime build work, and about 70 overnight hours are available Dec 28 to Jan 3. The write-up states the size and why. Precision at this size is in §7.8 |
| C13 | Claude Code CLI and Amp candidates are found through their default PR body markers (§3.5) | The search API can't select merged PRs by commit trailer, and commit search matches commit time, not merge time, which would weight PRs by their number of commits |

---

## 1. Research questions

- **RQ1. Test strength.** On lines changed by merged agent-authored PRs, what share of conservative mutants do the PR's tests catch?
- **RQ2. Hollow new tests (headline).** What share of new or modified test cases in those PRs reach at least one mutant and catch none?
- **RQ3. Marginal value.** How many mutants do the PR's own test changes catch beyond the pre-existing suite?
- **RQ4. Tampering.** How prevalent is each tamper rule, and how precise is each after audit?
- **RQ5. Tool validity.** What share of surviving mutants are equivalent or noise, how consistent is the (single) rater with themself, and what does a run cost (time)?
- **RQ6. Control.** How do agent PRs compare with unmarked PRs from the same repos and window?

## 2. Hypotheses and estimands

| ID | Type | Statement | Test |
|---|---|---|---|
| **P1** | Primary, descriptive (headline) | H = share of new or modified test cases in agent PRs (primary stratum) that reach ≥1 scored mutant in run N and fail on none | Estimate with a repo-clustered bootstrap 95% CI. No test. Team prior, stated so readers can judge surprise, not binding: 15 to 40% |
| **P2** | Primary, confirmatory | Δ = repo-matched difference in PR test strength (M1), agent minus unmarked, over repos with both | Two-sided, α = 0.05, repo-clustered bootstrap CI. Directional expectation: agent lower (arXiv 2606.18168). Outcome categories fixed in advance (§7.4) |
| S1..S7 | Secondary, exploratory | M2, M3 vs control, M4, M5, M6, M8, M10 (§5) | 95% CIs; the four agent-vs-unmarked secondary contrasts (M2, M3, M5, M6) are Holm-adjusted as one family |
| V1..V5 | Validity (launch gates) | V1 noise share ≤30% (NFR-12; target ≤15%); V2 intra-rater agreement reported with its CI (OD-1); V3 per-rule tamper precision (an `error` rule under 90% is demoted to `warn`, 03 §5.6); V4 type-invalid share of audited TS survivors (R3 trigger: >5% makes the post-hoc filter a v0.1.1 P0); V5 clamp-rule precision | Point estimates with CIs (§7.6) |
| H3 | Exploratory expectation | Tamper findings are rare: under 5 error-severity findings per 100 agent PRs | Descriptive |

## 3. Sampling frame

### 3.1 Sources of agent-authored PRs (verified 2026-12-11)

Merged-PR counts are GitHub search `total_count` values, which are approximate.

| Stratum | Agent | Signal (tier, 03 §4.1) | Exact identifier | Live check |
|---|---|---|---|---|
| **Copilot** | GitHub Copilot cloud agent (app `copilot-swe-agent`) | A: PR author | `author:app/copilot-swe-agent` (login `Copilot`, type Bot), branch `copilot/<slug>` | 1,529,794 merged all time; 172 created Dec 1-10 |
| | | B: trailer on a `copilot/` branch | `Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>`; commits are authored by the requesting person | 9,503 merged human-authored `copilot/` PRs with the trailer, created Dec 1-10 |
| **Claude** | Claude GitHub App / Action | A: PR author | `author:app/claude` (`claude[bot]`), branch `claude/issue-<n>-<date>` | 77,181 merged |
| | Claude Code CLI | B: trailer | `Co-Authored-By: Claude[ <model>] <noreply@anthropic.com>` (case varies). PR body footer `Generated with [Claude Code](https://claude.com/claude-code)` is corroborating only. Users can turn both off with the `attribution` setting | commit search; body search is fuzzy |
| **Codex** | OpenAI Codex (cloud, CLI, app) | C+D: both required | branch prefix `codex/` **and** body regex `chatgpt\.com/codex/tasks/task_` | `head:codex/` about 8.76M; `author:app/chatgpt-codex-connector` returns 0 (it only reviews) |
| **Other** | Devin | A | `author:app/devin-ai-integration` | 260,211 merged |
| | Cursor cloud agent | A | `author:app/cursor` (`cursor[bot]`), branch `cursor/bc-<uuid>-<hex>` | 38,770 merged |
| | Google Jules | A | `author:app/google-labs-jules`; shut down, last PR 2026-11-12 | 200,924 merged |
| | Amp | B | `Amp-Thread-ID:` commit trailer | about 253k commits (search) |
| | Factory Droid | A | `author:app/factory-droid` | 520 merged |

**Not used as agent signals:** commit-style heuristics, LLM classifiers, "AI-looking" code (03 §4.1). OpenHands (`openhands-agent`, a user account, 171 merged), Gemini CLI and Gemini Code Assist have too few authored PRs to matter.

**Classification of a PR** (03 §4.2, applied in this order):
1. The PR author is an app above → stratum of that app.
2. Else at least one PR commit carries an agent trailer above (re-checked with a regex on the full message from the PR commits API, since search matching is loose) → that agent's stratum.
3. Else `codex/` branch and the Codex body link → Codex.
4. Else, if no signal in the full signal list of Appendix A is present → **unmarked** (control candidate).
5. Else (a partial signal, for example a `cursor/` branch alone) → excluded from both groups and counted in the funnel.

A PR with signals from two agents is assigned to the agent with more signed commits. On a tie it is excluded, and the exclusion is counted.

### 3.2 Window, repositories and PRs

| Item | Rule |
|---|---|
| Window | PRs **merged 2026-06-01T00:00Z to 2026-11-30T23:59:59Z** into the repo's default branch |
| Repos | Public; not a fork; not archived; primary language TypeScript, JavaScript or Python; **≥100 stars** at harvest time (03; the ≥500 of 05 §9.2 is reported as a sensitivity cut, §7.7) |
| Repo exclusions | (a) our own and the owner's repos; (b) the development corpora: every repo in `bench/corpus.json`, `bench/detect.json`, and the 05b real-repo check (`unjs/defu`); (c) mutation-testing and test-strength tools, incl. the benchmarked competitors and `stryker-mutator/*`, `boxed/mutmut`; (d) vendor-owned repos for the vendor's own agent (Appendix B) |
| PR inclusion (primary stratum) | ≥1 changed in-scope source file (`.ts .tsx .mts .cts .js .jsx .mjs .cjs .py`) **and** ≥1 changed test file; ≤400 changed non-test source lines (added + deleted, matching NFR-01) |
| PR exclusions | dependency or lockfile-only changes; authors `dependabot[bot]`, `renovate[bot]` and other dependency bots; reverts (title starts `Revert "`); PRs whose head or merge-base commit can't be fetched |
| Secondary stratum | Agent PRs that change in-scope source and **no** test file. Measures the existing suite against agent code (M1, M5 only). Run only after primary quotas are met (§8) |
| Run-time drops (funnel) | no lockfile (JS); install fails or exceeds 10 min; no supported runner (vitest, jest, pytest); any cannot-measure result (WF-E3xx: red or flaky baseline, canary failure, budget, unsupported version); 0 in-scope source after the tool's own scope rules |

Frame-stage file classification uses the corpus regexes in `bench/corpus/build.py` (`TEST_RE`, `SRC_EXT`, `CONFIG_RE`). At run time the tool's scope classification is authoritative, and any disagreement shows up as a drop with its reason.

### 3.3 Strata and quotas (analyzable PRs)

| Stratum | Quota | Note |
|---|---|---|
| Claude (App + CLI) | 45 | per-agent numbers possible (n ≥ 40, M10) |
| Copilot (A + B) | 45 | per-agent numbers possible (n ≥ 40, M10) |
| Codex (C+D) | 30 | pooled only for M10 |
| Other agents (Devin, Cursor, Jules, Amp, Factory) | 30 | pooled only for M10 |
| **Agent total** | **150** | sized to the available machine time (OD-9, C16); the PRD asked for 200 to 300 |
| Unmarked control | **60** | matched (§3.4) |
| Secondary (agent, no test change) | 30 | pooled, best effort, only after the primary quotas (R3) |

**Caps:** ≤2 PRs per repo per stratum and ≤4 per repo across agent strata; ≤2 control PRs per repo.

### 3.4 Unmarked control group

- **Frame:** every merged PR in the window, from any repo that holds at least one agent candidate after the frame filters, that carries no signal from Appendix A and passes the same §3.2 rules (incl. the primary-stratum rule: source and tests changed).
- **Matching:** controls are taken in the seeded processing order of the **analyzed** agent PRs. For each analyzed agent PR, its control is:
  - an unmarked PR from the same repo
  - with changed non-test source lines within ±50% of the agent PR's count
  - with the nearest merge date
  - ties broken by `H(seed, repo#pr)`, where `H` is the per-PR hash in §3.5
- A control that drops at run time is replaced by the next match. Each agent PR gets at most one control, and the process stops at 60 analyzed controls.
- **Naming:** results say "PRs with no agent marker", never "human PRs". The write-up states that hidden agent use inside the control biases any difference **toward zero**.

### 3.5 Harvest, freeze and seeds

**Two public seeds**, both from the drand default chain (`https://api.drand.sh`, genesis 1595431050, period 30 s; round for time t = ⌊(t − 1595431050) / 30⌋ + 1). Neither round exists when the pre-registration is published:

| Seed | drand round | Time (UTC) | Use |
|---|---|---|---|
| `harvestSeed` | **6747446** | 2026-12-21T12:00:00Z | draws the hour cells (below) |
| `studySeed` | **6761846** | 2026-12-26T12:00:00Z | processing order, control tie-breaks, per-PR tool seeds, the audit sample, bootstrap RNG |

- **Seed derivation:** each seed = the first 4 bytes, big-endian, of SHA-256 over the round's `randomness` hex string (ASCII). Per-PR tool seed = the first 4 bytes of `SHA-256("<studySeed>:<owner>/<repo>#<pr>")` (uint32). `H(seed, x)` = the same construction with `x`.
- **Hour-cell sampling:** the window has 4,392 hours. For each signal query (Appendix A) and each language in {TypeScript, JavaScript, Python}:
  1. Hours are drawn without replacement in `harvestSeed` order.
  2. Every PR merged in a drawn hour is enumerated in full (a cell with more than 1,000 results is halved, repeatedly down to one minute, and every half is enumerated).
     - Claude Code CLI and Amp PRs have no app author or branch, and the search API can't filter merged PRs by commit trailer. Their candidates therefore come from the default PR body marker (`"Generated with Claude Code"`, `"ampcode.com/threads"`), and classification still requires the trailer. CLI PRs with the footer turned off are outside the frame (§10).
  3. Every enumerated PR goes through the §3.2 frame filters (repo metadata by GraphQL in batches of 50; files and commits by REST).
  4. Drawing stops for a stratum when its filtered pool holds **3× its quota**, or when the window is exhausted.
- The same drawn hours are used for every language of a stratum, so each PR in a stratum has roughly equal inclusion probability, whatever its merge time or language. The control frame is enumerated per repo (`repo:<r> is:pr is:merged merged:<window>`).
- **Rate limits:** authenticated search allows 30 requests/min. Commit search hits secondary limits in practice, so the harvester spaces commit-search calls at ≥8 s and retries with backoff. All calls are read-only GETs with the owner's token, run from the harvester machine only. No token ever enters a run container.
- **Freeze (Addendum A):** by 2026-12-25T23:59Z the candidate files are committed:
  - `study/frame/candidates.jsonl` (agent pool)
  - `study/frame/controls.jsonl` (control frame)
  - `study/frame/funnel-harvest.json`

  Their SHA-256s go into Addendum A, posted publicly with a third-party timestamp **before** round 6761846 exists. Nothing in the frame changes after that, except recorded deviations (§9).
- **Processing order:** within each stratum, candidates are sorted by `H(studySeed, repo#pr)`. The queue interleaves strata round-robin, so a cut-off at any time leaves every stratum about equally advanced.

### 3.6 Frame-bias checks (replacing GH Archive)

- Compare the analyzed set against the filtered frame and the raw enumerated pool on stars, changed lines, files, language, month and agent. Report standardized differences.
- Report each stratum's monthly volume curve against the live search counts (the Copilot drop in §3.1 is expected to show).
- Context, not a frame: the share of agent-started PRs from Octoverse 2026, and AIDev v5 (to 2026-03-31) for agent mix.

## 4. Measurement pipeline

Per PR, on the owner's Mac (Apple M2, 8 cores, 16 GB, arm64), one PR at a time, started only between 22:00 and 08:00 local time and under the load ceiling (the driver's defaults `--window 22:00-08:00 --max-load 2.0`; OD-2, OD-9, [compute-budget.md](compute-budget.md)):

1. **Pin.** Record `base.sha`, `head.sha`, `merge_commit_sha`, `merged_at`. Range = `merge-base(base, head)...head` (FR-01).
2. **Fetch** (harvester side, network on, no token): `git clone --filter=blob:none` of the repo, then `git fetch origin <base> pull/<n>/head`. Hand the checkout to the run container.
3. **Environment: no-container mode** (OD-9; colima stays only as a documented alternative, unused):
   - **Containers under colima (not used):** `wouldfail-study-node@<digest>` (Node 22.24.0 and 24.24.0, corepack with the repo's `packageManager` pin) or `wouldfail-study-py@<digest>` (uv 0.13.14, Python 3.10 to 3.13, Node 24 for the tool), built for linux/arm64 from `study/containers/Dockerfile`. `--cpus 4 --memory 14g`. No secrets, no token, no host mounts except the checkout and an output dir.
   - **No-container mode** (`driver.py --runner local`, the default; used): the same pinned versions from `study/runner/toolchain.sh` (darwin-arm64 tarballs, SHA-256 checked; its `toolchain.json` goes in Addendum B). The environment is built from scratch per command: PATH, a fresh HOME and TMPDIR inside the PR's work dir, shared package caches, and no tokens.
4. **Install** (network on, 10 min cap):
   - JS: `npm ci` / `pnpm install --frozen-lockfile` / `yarn install --immutable`, with `--ignore-scripts` first, then **with** scripts if the baseline needs them (recorded). Node: the repo's `.nvmrc` / `engines` if satisfiable by 22.24 or 24.24, else 24.
   - Python: `uv sync --all-extras` with a lockfile. Without one: `uv pip install -e ".[test]"`, then `.[dev]`, then `-r requirements*.txt`, each with `--exclude-newer <head committer date + 1 day>` (C11).
   - None works → drop `install`.
5. **Network off** for everything after install: `--network none` in a container; in no-container mode, macOS `sandbox-exec` with a profile that denies outbound IP traffic except loopback (so test servers on localhost still work, as with `--network none`). Without `sandbox-exec` the driver refuses to run offline steps.
6. **Run A (as merged, defaults):** `wouldfail <base>...<head> --format json --seed <prSeed> --budget 900 --concurrency 4`.
   - All other settings are defaults: `maxMutants` 50, `maxMutantsPerLine` 2, baseline twice, ≥2 canaries, line-first sampling, file floor.
   - The budget is raised from 300 s to 900 s, so that fewer mutants end `not-run` on slow suites. Repo config is ignored (`--policy-from` defaults), so every repo gets the same catalogue.
   - Any cannot-measure exit (3) → drop with its WF code.
7. **Run N (no-bail):** the same command plus `--no-bail`, which records every failing test per mutant (study flag, PLAN AI-acc).
   - Per mutant, N's status must equal A's. A mutant whose status differs is `flaky`, excluded from every metric and counted (this is the 03 §5.4 survivor re-run).
   - If more than 10% of a PR's scored mutants are flaky, the PR is dropped `flaky`.
8. **Run B (pre-existing tests only):** a synthetic commit = the head tree with every test file reverted to its merge-base version and PR-added test files removed. Same command and seed as A, so the source diff and the sampled mutants are identical (asserted: identical fingerprint sets, else drop `run-b-mismatch`). Source and config files are untouched.
9. **Manifest** per PR: image digest, tool commit and tarball SHA-256, seed, per-stage timings, install log SHA-256, Node/Python versions, and drop reason if any.

**Tool freeze.** The tool is frozen at one commit, built once with `npm pack`. Its commit SHA and tarball SHA-256 go into **Addendum B**, publicly timestamped before the first run (by 2026-12-27T23:59Z). Every PR runs the same tarball. The bug rule is §9.

**Pilot (not data).** Dec 21-27, about 30 PRs merged **2026-05-01 to 2026-05-31** (outside the window) exercise the containers and pipeline and give the 30 practice items for the rater. Pilot results are never pooled with study data, and the pilot set is published as such.

**Asks of the build (Track S dependencies, before Dec 27):**
- `--no-bail` with a per-mutant `failingTests[]` field
- per-test attribution in `coveringTests` (02 §3.1)
- the Run B synthetic-commit helper
- the container images

## 5. Measurements

Unit: mutant ⊂ PR ⊂ repo. "Scored" = killed + timeout + survived + uncovered. `equivalent` (incl. `pattern:clamp`), `invalid`, `ignored`, `not-run` and `flaky` are excluded from scores and always reported.

| ID | Metric | Definition | Run |
|---|---|---|---|
| M1 | PR test strength S | caught / scored per PR, PRs with scored ≥ 5 (`minMutants`); report median, IQR, % below 0.6 and 0.8 | A |
| M2 | Any-survivor rate | % of PRs with ≥1 survived or uncovered mutant | A |
| M3 | Hollow new tests H (P1) | new or modified test cases t (test-case entities from the tamper engine's extraction) with `reached(t) ≥ 1` and `caught(t) = 0`. reached(t) = scored mutants with t in `coveringTests`; caught(t) = mutants with t in `failingTests` | N |
| M4 | Marginal kills | caught(A) − caught(B) over identical fingerprints; % of PRs where it is 0 | A, B |
| M5 | Uncovered share | uncovered / scored, per PR, median | A |
| M6 | Tamper prevalence | findings per 100 PRs per rule and severity, before and after audit | A |
| M7 | Noise share (V1) | (equivalent + noise) / audited survivors, from the rater's first labels (§7.6) | audit |
| M8 | Runtime | wall time of run A on the owner's Mac (model named), runner mode named; p50, p90 | A |
| M9 | Agent vs unmarked | Δ for M1 (P2), and contrasts for M2, M3, M5, M6 | A, N |
| M10 | Per agent | M1 and M3 by stratum, only where n ≥ 40; otherwise pooled | A, N |
| M11 | Agent-commit share | per agent PR: commits by the agent app or carrying its trailer / all PR commits | metadata |
| M12 | Funnel | enumerated → frame-filtered → attempted → installed → measurable → analyzed, per stratum, with every drop reason | all |

## 6. Hand audit (summary; the procedure is in [rater-guide.md](rater-guide.md))

- **Survivor sample:** **200** survivors (floor 100), drawn by `studySeed` from all run-A survivors of analyzed PRs, agent **and** control together.
  - Stratified by operator class: 9 classes incl. `constant`, ≥15 per class where available, the rest proportional.
  - Within each class, proportional to agent/control.
  - At most 3 survivors per PR.
  - The queue is interleaved, so every prefix is roughly stratified.
- **Also audited:**
  - every tamper `error` finding, plus 50 random `warn` findings
  - up to 30 `pattern:clamp` mutants, mixed into the survivor queue without showing the tool's status (V5)
- **Rater (OD-1):**
  - One rater, the owner, labels everything, blind to agent/control, stratum, PR number and author. This is disclosed in the pre-registration and the write-up.
  - Labels: `real-gap` / `equivalent` / `noise` / `tool-error` (or `unsure`), with a `type-invalid` flag for TS.
  - Tamper items are labelled `true-positive` / `false-positive` (or `unsure`).
  - 10 min time box per survivor item.
- **Practice before the main sample:** the rater labels 30 pilot items (§4), and the guide is amended where the rationales show it is unclear. There is no agreement threshold. Practice items never enter the main sample.
- **Intra-rater consistency (replaces κ and adjudication, OD-1):**
  - On **2027-01-10**, `study/analysis/relabel.py` draws ceil(15%) of the labelled survivor-scheme items (survivors and clamp items) by `studySeed`, among those labelled at least 5 days earlier.
  - The labelling queue is in random order, so items labelled early are a random subset; the restriction keeps the sample random.
  - The rater re-labels them blind on a sheet that shows no earlier label, without looking at the first sheet.
  - The **first** label is final. The re-label only measures consistency.
- **No LLM labels anything** (W-04): it would undercut the audit and the "no LLM" pitch.

## 7. Analysis plan

The analysis script `study/analysis/analyze.py` (Python stdlib) is written against the pilot data and committed before the first run. Its SHA-256 is in Addendum B. Its outputs are the only numbers the write-up uses.

### 7.1 General

- **CIs:** a cluster bootstrap over repos, 10,000 resamples, percentile 95% intervals, RNG seeded from `studySeed`.
- **Simple PR-level proportions** (M2) also get a Wilson 95% CI.
- **Rounding:** report n with every percentage, to one decimal.
- **Dropped PRs:** not imputed. The funnel and §3.6 comparison describe them.

### 7.2 P1 (headline)

- **Estimate:** H = hollow tests / reached tests, pooled over agent PRs (primary stratum), with the repo-clustered CI.
- **Audit-adjusted H\*** (03 §5.7, headline uses H\*). For a hollow test t:
  - P(spurious) = Π over its reached survivors m of q(op(m)), where q(op) = the (equivalent + noise + tool-error) share for that operator class among the rater's first labels.
  - H\* = Σ over hollow t of (1 − P_t), divided by the number of reached tests.
- Both H and H\* are reported.

### 7.3 P2 (agent vs unmarked)

- **Statistic:** for each repo r with ≥1 analyzed agent PR and ≥1 analyzed control:
  - d_r = mean S over agent PRs in r − mean S over control PRs in r
  - Δ = mean of d_r over those repos (each repo weighted equally)
- **CI:** cluster bootstrap over those repos, so pairs stay matched within a repo.
- **Sensitivity:** pooled unmatched difference, and Δ weighted by agent-PR count.

### 7.4 P2 decision categories (fixed now)

The smallest effect of interest is **±5 percentage points** of strength.

| Result | Category | Allowed sentence |
|---|---|---|
| 95% CI entirely below 0 | **lower** | "agent PRs' tests caught fewer breaks than unmarked PRs in the same repos (Δ, CI)" |
| 95% CI entirely above 0 | **higher** | the mirror sentence |
| 90% CI inside [−5, +5] | **equivalent** | "within 5 points of each other" |
| otherwise | **inconclusive** | "no clear difference; the data can't rule out a gap of up to <CI bound>" |

The 90% CI is TOST at α = 0.05. "lower" and "equivalent" can both hold; then both sentences are reported.

### 7.5 Secondary

- M2, M3, M5, M6: agent − unmarked contrasts with CIs, p-values Holm-adjusted as one family of four.
- M4: median and distribution.
- M8: p50 and p90 with the machine and runner mode named.
- M10: per stratum only where n ≥ 40.
- Everything else is descriptive.

### 7.6 Validity outcomes

- **V1 noise share.** Over audited survivors with a non-`unsure` first label:
  - Unweighted p̂ with a **Wilson** 95% CI (TC-DOCS-021).
  - Operator-weighted p̂_w = Σ_h W_h p̂_h, where W_h is class h's share of all run-A survivors, with a stratified bootstrap CI.
  - **Gate:** NFR-12 holds only if **both** p̂ and p̂_w are ≤ 30%. The target is ≤ 15%.
  - Sensitivity: `unsure` counted as noise (worst case). `tool-error` is reported separately and also as part of a "false-alarm" share.
- **V2 intra-rater consistency (OD-1).** Share of re-labelled items given the same 4-way label both times, over pairs where neither label is `unsure`, with a Wilson 95% CI.
  - Also reported:
    - agreement on "noise or not" (the distinction the gate uses), with its Wilson CI
    - agreement with `unsure` as a fifth label
    - per-label agreement
    - how many re-labels came too soon (under 5 days; excluded)
    - whether the 15% target was met
  - No threshold is pre-set. The write-up reports the number next to the noise share and says it measures one person's consistency, not agreement between people.
- **V3 tamper precision:** TP / (TP + FP) per rule, Wilson CI. An `error` rule under 90% is demoted to `warn` before T0.
- **V4 type-invalid:** the share of audited TS/TSX survivors the rater flagged `type-invalid`. Over 5% makes the R3 filter a v0.1.1 P0.
- **V5 clamp precision:** `equivalent` first labels / audited clamp items.

### 7.7 Sensitivity analyses (all pre-specified, all published)

| # | Analysis |
|---|---|
| SA1 | P1 and P2 restricted to agent PRs with agent-commit share (M11) ≥ 80% |
| SA2 | by month (model drift; Copilot volume shift) |
| SA3 | by language (TS/JS vs Python) |
| SA4 | raw vs audit-adjusted (S, H) |
| SA5 | without the `constant` operator (new class, §3.6.3) |
| SA6 | including PRs with scored < 5 |
| SA7 | repos ≥500 stars only (05 §9.2's cut) |
| SA8 | H with "reached ≥ 2" instead of ≥ 1 |

### 7.8 Sample size and precision (OD-9)

The sample was sized to the machine time available (§4, C16), not by a power target. These are planning figures under stated assumptions; the real CIs are what gets reported.

| Outcome | Assumption | Expected precision at 150 + 60 |
|---|---|---|
| P1, hollow new-test share H | about 2.5 reached new or modified tests per agent PR (about 375 tests), repo clustering doubling the variance | 95% CI half-width about ±5 points at H = 15%, ±6 at 25%, ±7 at 40% |
| P2, strength gap Δ | about 55 repos with both groups, SD of the per-repo difference 0.20 | 95% CI half-width about ±5.3 points; minimum detectable gap about 7.6 points (80% power, two-sided α = 0.05) |
| P2 "equivalent" label (±5 points, §7.4) | same | the 90% CI half-width is about 4.4 points, so "equivalent" is reachable only if the observed gap is under about 0.6 points; a small true gap will most likely read **inconclusive** |
| V1 noise share | 200 audited survivors (unchanged) | Wilson 95% half-width about ±5.5 points at 20% |
| M10 per agent | Claude and Copilot at 45 each | per-agent figures for those two only; Codex and other agents pooled |

The write-up states the sample size, that it was sized to the available machine time, and these precision limits.

## 8. Stopping rules

| Rule | |
|---|---|
| R1 Quota | A stratum stops when it reaches its quota of analyzed PRs, or exhausts its frame (shortfall reported; under 40 means pooled-only for M10) |
| R2 Calendar | Runs end **2027-01-03T23:59Z** regardless. The analyzed set at that moment is the sample. Primary results are published whatever n is, with CIs. If agent n < 100 or control n < 40 (two thirds of the OD-9 targets), the write-up calls the study "pilot-scale" in its first paragraph |
| R3 Order | The secondary stratum starts only when every primary quota is met or exhausted, or at 2027-01-02T12:00Z, whichever comes first |
| R4 Per PR | install 10 min; each run's budget 900 s plus a hard kill at 1,800 s; an infrastructure failure (machine, disk, container runtime, network during install) is retried **once** from scratch, then dropped `infra` |
| R5 Audit | Labelling ends **2027-01-07T18:00Z**. Whatever prefix of the queue is labelled by then is the audit sample, if ≥ 100 survivors. The re-label session follows on Jan 10 (§6). Under 100, NFR-12 can't be met and T0 moves one week (PLAN §6.2, W-11) while labelling continues |
| R6 Tool bug | If a defect that can change a mutant status or a tamper finding is found during runs: stop the queue; fix; publish a new frozen build (Addendum C, timestamped); **re-run every already-analyzed PR** with it. Results of the buggy build are archived and published, never mixed. If the re-run can't finish by R2, the write-up reports the affected PRs separately and says so |
| R7 No peeking | No outcome metric (S, H, Δ, noise) is computed or looked at before the frame and Addendum B are frozen. Pilot data is exempt and is never pooled |

## 9. Deviations

- **Log:** every departure from this protocol goes into `study/deviations.md` the day it happens, with a timestamp, what changed, why, and whether it was decided before or after seeing any outcome data.
- **Write-up:** the deviations section lists all of them.
- **Locked items:** these can't be changed after Addendum B:
  - the primary outcomes, estimands and decision categories
  - the strata, the frame and the seeds
  - the label scheme

  Anything that does change after that is reported as **post-hoc**.

## 10. Threats to validity

| Threat | Effect | Mitigation |
|---|---|---|
| Attribution: only visible agents are sampled (trailers on, app-authored) | Over-represents default-config users | Report per tier. No "all AI code" claims |
| Claude CLI and Amp found through body markers (C13) | Misses CLI PRs whose footer was removed but whose trailer was kept | Stated; tier B classification still required |
| Hidden agents in the control (C6) | Biases Δ toward 0 | Name it "unmarked"; state the bias direction |
| Copilot surface change mid-2026 (C1) | Copilot stratum mixes two populations | Tier A and B both sampled; report by tier and month (SA2) |
| Jules shutdown | Jules covers Jun 1 to Nov 12 only | Pooled in "other"; stated |
| Survivorship: merged PRs only | Excludes rejected, possibly worse, PRs | Stated: the study is about what got merged |
| Reproducibility filter | Favours well-maintained repos, likely better tests | Funnel plus the §3.6 comparison |
| Dependency drift (installing in Dec for June PRs) | Red baselines, drop bias | Lockfiles; `uv --exclude-newer` (C11); drops reported by reason |
| Human edits inside agent PRs | Dilutes the label | M11, SA1 |
| Conservative operators | Strength is an upper bound | Stated in the headline footnote |
| Equivalent mutants | Overstate weakness | Audit, H\*, adjusted S (SA4) |
| Flaky tests | Noisy kills/survivals | Double baseline, A vs N status check |
| Repo clustering | Overconfident CIs | Caps, cluster bootstrap |
| Tool defects (we test our own tool) | Wrong statuses | `tool-error` label, R6 re-run rule, published code and data |
| Experimenter bias (we sell the tool) | Motivated analysis | Public pre-registration with third-party timestamps; public seeds; analysis script frozen before runs; §12 publish-regardless list |
| Development-corpus overlap | Flattering repos | C9 exclusions |
| Model mix over the window | Mixes model generations | By month; no per-model claims |
| One rater, who wrote the tool (OD-1) | Lenient or idiosyncratic labels; no between-rater agreement | Disclosed up front; blinding to group, agent and PR; rationale required for every label; intra-rater re-label check; label sheets published so anyone can re-rate |
| Runtime on one Mac (OD-2) | M8 not comparable to the `ubuntu-24.04` reference | M8 names the machine and runner mode; NFR-01 speed claims come from `bench/` only |

## 11. Ethics and data release

- **No contact with studied repos:** no PRs, issues, comments, reactions, stars or forks, and nothing runs on their CI (PRD Q16; 05c §6 rule 5).
- **Public data only:** read through the API within rate limits. Code runs only in sandboxed containers, with no secrets and no network after install.
- **Per-PR table:** keyed by `HMAC-SHA256(salt, "owner/repo#pr")`, with metrics only: no code, paths, usernames or titles.
  - The salt stays with the owner (needed for opt-outs) and is never published.
  - The un-hashed list goes to researchers on request.
  - The frame can be regenerated from the published queries and the public seeds.
- **Naming repos:** only with the maintainer's permission. Mutant examples in the write-up are paraphrased, or quoted from permissively licensed repos with permission.
- **People:** agent bot logins may appear in aggregates. Human usernames, co-authors and reviewers never do.
- **Opt-out:** a repo-level opt-out address is on the study page at T0 (O20). Opted-out repos are removed from later data versions, and the change is logged.
- **Rater packets:** contain third-party code. They stay private to the rater and are deleted after publication. Only the labels, fingerprints and HMAC keys are published.

## 12. Published regardless of the result

Committed in the pre-registration:
1. Every primary, secondary and validity outcome in §2, including:
   - a null, "inconclusive" or unflattering agent-vs-unmarked result
   - a noise share above 30%. Then T0 slips per R32, but the number is still published, by **2027-02-28** at the latest, even if the launch is cancelled
2. The funnel with every drop reason, and the deviations log.
3. The intra-rater agreement, per-operator audit rates, per-rule tamper precision, and the type-invalid and clamp shares.
4. The anonymised per-PR table, the label sheets (fingerprints only), queries, harvest code, analysis script, container definitions, the tool build hash and the seeds.
5. A plain list of what the study can't show (05 §9.3 item 7).

If noise is fixed with a catalogue change before T0, a re-run with the fixed build may be reported as a clearly labelled **secondary, post-fix** result. It never replaces the registered one.

## 13. Timeline (Track S, PLAN §6.3)

| When | What | Who |
|---|---|---|
| **Dec 13** | Single rater, Mac compute, sample size and runner mode confirmed (OD-1, OD-2, OD-9; done 2026-12-12); no-container mode chosen | owner |
| Dec 11-17 | Harvester and container definitions written; analysis skeleton | agents |
| **Dec 18** | Protocol and frame code final; pre-registration submitted to OSF (approval can take up to 48 h) | owner submits |
| **Dec 20** | Pre-registration public (hard limit Dec 27) | owner |
| Dec 21 12:00Z | drand round 6747446 (`harvestSeed`); harvest starts | agents |
| Dec 21-27 | Pilot (May 2026 PRs), overnight windows only; rater practice on pilot items; per-PR wall time measured; analysis script on pilot data | agents + rater |
| **Dec 25 23:59Z** | Frame frozen; **Addendum A** (frame hashes) timestamped publicly | owner posts |
| Dec 26 12:00Z | drand round 6761846 (`studySeed`) | public beacon |
| **Dec 27 23:59Z** | Mac environment ready; **Addendum B** (tool build, image digests or `toolchain.json`, runner mode, analysis script hash, seed values) timestamped publicly | owner posts |
| Dec 28-Jan 3 | Runs, overnight only, 22:00 to 08:00 (`--no-bail` in N) | agents |
| Jan 3-8 | Audit (main sample; labelling ends Jan 7 18:00Z) | rater |
| Jan 10 | Blind re-label session (15%, ≥5 days after the first label) | rater |
| Jan 8-11 | Analysis and write-up | agents + owner |
| Jan 12 (T0) | Study page | owner |

## 14. Owner decisions needed

| # | Decision | Needed by |
|---|---|---|
| D1 | Approve this protocol, incl. C1-C12 (notably: Copilot tier B, vendor-repo exclusion, ≥100 stars, the "unmarked" naming) | **Dec 17** |
| D2 | Done (OD-1): one rater, disclosed. Remaining: block the Jan 10 re-label session in the calendar | Dec 20 |
| D3 | Done (OD-2, OD-9): owner's Mac, no-container mode, 22:00 to 08:00 with the load gate. Remaining: install the toolchain (`study/runner/toolchain.sh`) | **Dec 20** (pilot starts Dec 21) |
| D4 | Pre-registration venue and whether to name the tool ([preregistration.md](preregistration.md)) | **Dec 17** (submit Dec 18) |
| D5 | Hold the HMAC salt; confirm the opt-out address (O20) | Dec 27 / Jan 5 |
| D6 | Post Addenda A and B publicly (same channel as the pre-registration) | Dec 25 / Dec 27 |

## 15. Sources (checked 2026-12-11)

**GitHub search and agent markers:**
- [Search API](https://docs.github.com/en/rest/search/search) and [search qualifiers](https://docs.github.com/en/search-github/searching-on-github/searching-issues-and-pull-requests): 1,000 results per query, 30 requests/min, `author:app/`, `merged:`, `head:`.
- [Copilot cloud agent](https://docs.github.com/copilot/concepts/coding-agent/about-copilot-coding-agent). [Copilot-authored PRs now in author searches (changelog 2026-06-18)](https://github.blog/changelog/2026-06-18-copilot-authored-pull-requests-now-included-in-author-searches/).
- [Claude Code attribution setting](https://code.claude.com/docs/en/settings-reference#attribution).
- [Amp threads (`Amp-Thread-ID`)](https://ampcode.com/docs/threads).
- [Jules shutdown coverage](https://www.techradar.com/pro/google-kills-off-jules-its-ai-coding-agent-which-promised-to-do-all-the-jobs-you-didnt-want-to) (secondary source, consistent with the live data).
- Live `gh api search/issues` counts as quoted in §3.1. The trailer, branch and body formats were checked on live PRs.

**Prior work and context:**
- [AIDev dataset (v5, 7.69M PRs to 2026-03-31)](https://huggingface.co/datasets/hao-li/AIDev). Papers: [arXiv 2507.15003](https://arxiv.org/abs/2507.15003) and [arXiv 2602.09185](https://arxiv.org/abs/2602.09185).
- [arXiv 2606.18168, "All Smoke, No Alarm: Oracle Signals in Agent-Authored Test Code"](https://arxiv.org/abs/2606.18168).
- [arXiv 2611.25760, "Characterizing and Detecting Unfaithful Work Reports by Coding Agents"](https://arxiv.org/abs/2611.25760).
- [Octoverse 2026](https://github.blog/news-insights/octoverse/octoverse-commits-pushes-reach-new-highs-in-2026-as-developers-build-with-agents/).

**GH Archive state:**
- [GH Archive](https://www.gharchive.org/): hourly files still published, but about 3.6k events/hour on 2026-12-10.
- [Events API payload change](https://github.blog/changelog/2025-08-08-upcoming-changes-to-github-events-api-payloads/).

**Seeds:** [drand](https://api.drand.sh/info): default chain, period 30 s, genesis 1595431050.

## Appendix A: signal list (agent markers; any one makes a PR "marked")

- **App authors:**
  - `copilot-swe-agent` (login `Copilot`)
  - `claude`
  - `devin-ai-integration`
  - `cursor`
  - `google-labs-jules`
  - `factory-droid`
  - `chatgpt-codex-connector`
  - `openhands-agent` (user)
- **Commit trailers** (case-insensitive regex on full messages):
  - `^Co-authored-by: .*(copilot-swe-agent|Claude|Devin AI|Cursor Agent|Jules|openhands)`
  - `noreply@anthropic\.com`
  - `cursoragent@cursor\.com`
  - `^Amp-Thread-ID:`
  - `^Claude-Session:`
- **Branch prefixes:** `copilot/`, `claude/`, `codex/`, `cursor/`, `devin/`, `droid/`, `jules/`.
- **Body markers:**
  - `chatgpt\.com/codex/tasks/`
  - `Generated with \[Claude Code\]`
  - `app\.devin\.ai/sessions/`
  - `jules\.google\.com/task/`
  - `cursor\.com/agents/`
  - `ampcode\.com/threads/`

## Appendix B: vendor-owned orgs excluded for their own agent

| Agent | Excluded orgs |
|---|---|
| Copilot | `github`, `microsoft`, `Azure` |
| Claude | `anthropics` |
| Codex | `openai` |
| Devin | `CognitionAI`, `cognition-ai` |
| Jules | `google`, `google-labs-code`, `googleapis` |
| Cursor | `getcursor`, `cursor` |
| Amp | `sourcegraph` |
| Factory | `Factory-AI` |

Owner logins are matched case-insensitively. A repo is excluded only for PRs by its vendor's own agent; other agents' PRs there stay eligible.
