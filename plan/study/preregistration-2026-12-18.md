# Pre-registration (frozen 2026-12-18)

This file is the frozen pre-registration. It must never be edited: its SHA-256 is timestamped in the Bitcoin blockchain through OpenTimestamps (proof: `preregistration-2026-12-18.md.ots` next to it). Any later change goes in a dated, separately timestamped amendment file. The working draft and its history are in `preregistration.md`.

**Title:** Do the tests in agent-written pull requests notice deliberate bugs? A pre-registered execution study of merged public PRs with a same-repository control

**Authors:** the tool's maintainer (GitHub: thatditsyboy). Contact through the tool's GitHub repository once it is public.

**Date of registration:** 2026-12-18 (frozen text; its SHA-256 is timestamped with OpenTimestamps on this date, see `preregistration-2026-12-18.md.ots`). No study data had been collected when this plan was registered. A pilot (PRs merged in May 2026, outside the study window) is used only to test the pipeline and give the rater practice, and is never pooled with study data.

### 1. Background and purpose

Coding agents now open a large share of pull requests on GitHub. Their PRs usually add tests, and those tests pass. Passing tests say little about whether the tests would notice a wrong change. A recent static analysis of about 86,000 agent test patches found weak or missing oracle signals in about 80% of them (arXiv 2606.18168).

We measure this with execution instead of static signals:
1. Make small, deliberate, deterministic changes ("mutants") to the lines each PR changed.
2. Re-run the tests that reach each changed line.
3. Count which changes no test noticed.

We compare agent PRs with PRs that carry no agent marker, from the same repositories and time window.

The measuring tool is an open-source diff-scoped mutation testing and test-tamper tool written by the authors, to be released under the MIT licence. The exact build used is committed by hash in Addendum B (§8) before any run. **We built the tool. That is a conflict of interest, and this registration exists to limit what it can do to the results.**

### 2. Research questions

- RQ1. On lines changed by merged agent-authored PRs, what share of mutants do the PR's tests catch?
- RQ2. What share of new or modified test cases in those PRs reach at least one mutant and catch none? (Headline.)
- RQ3. How many mutants do the PR's own test changes catch beyond the tests that already existed?
- RQ4. How often do PRs weaken tests (skips, deleted or loosened assertions, lowered coverage thresholds, mocked modules under test, disable comments), and how precise are those findings?
- RQ5. What share of surviving mutants are equivalent or practically untestable, and how consistent is the rater when re-labelling the same items blind?
- RQ6. How do agent PRs compare with unmarked PRs from the same repositories?

### 3. Hypotheses and outcomes

- **Primary outcome 1 (descriptive, headline).** H = the share of new or modified test cases in agent PRs that reach at least one scored mutant and catch none.
  - Reported with a repository-clustered bootstrap 95% CI. No hypothesis test.
  - Our prior expectation, stated so readers can judge surprise: 15% to 40%.
- **Primary outcome 2 (confirmatory).** Δ = the difference in PR test strength (caught / scored mutants per PR), agent minus unmarked:
  - Computed within each repository that has both kinds of PR, then averaged over those repositories.
  - Two-sided test at α = 0.05, repository-clustered bootstrap CI.
  - Expected direction: agent lower.
  - Reported as exactly one or two of these, fixed now:
    - **lower** (95% CI entirely below 0)
    - **higher** (entirely above 0)
    - **equivalent** (90% CI inside ±5 percentage points)
    - **inconclusive** (none of the above)
- **Secondary outcomes (exploratory):**
  - share of PRs with at least one surviving or uncovered mutant
  - the agent-vs-unmarked contrast for the hollow-test share, the uncovered share and tamper prevalence (Holm-adjusted as one family of four)
  - marginal kills of the PR's own tests
  - runtime
  - per-agent results where n ≥ 40
- **Validity outcomes:**
  - noise share: equivalent + noise among audited survivors. Our own release bar is ≤30%, target ≤15%.
  - intra-rater consistency: agreement between the rater's first and blind second label on a random 15% of audited survivors
  - per-rule precision of the test-tamper findings
  - share of TypeScript survivors that would not type-check
  - precision of the tool's "likely equivalent" clamp rule

### 4. Sampling frame

- **Window:** PRs merged 2026-06-01 to 2026-11-30 (UTC) into the default branch.
- **Repositories:**
  - Public, not a fork, not archived.
  - Primary language TypeScript, JavaScript or Python, with ≥100 stars.
  - Excluded: our own repositories; repositories used to develop the tool (listed in the published data); mutation-testing and test-strength tools; and repositories owned by an agent's vendor, for that vendor's own agent.
- **Agent PRs**, identified only by markers the agent products themselves write, checked on live data on 2026-12-11:

| Stratum | Markers | Target n |
|---|---|---|
| Claude | PR author `claude[bot]`; or a `Co-Authored-By: Claude ... <noreply@anthropic.com>` trailer on a PR commit | 45 |
| Copilot | PR author `Copilot` (app `copilot-swe-agent`); or a `copilot/` branch with the `Co-authored-by: copilot-swe-agent[bot]` trailer | 45 |
| Codex | a `codex/` branch **and** a `chatgpt.com/codex/tasks/` link in the PR body | 30 |
| Other agents | PR author `devin-ai-integration[bot]`, `cursor[bot]`, `google-labs-jules[bot]` or `factory-droid[bot]`; or an `Amp-Thread-ID` trailer | 30 |

**Sample size: 150 agent PRs and 60 controls.** This is sized to the machine time we have, not to a power target. The study runs on one shared Mac, overnight only (22:00 to 08:00), which gives about 70 machine hours from Dec 28 to Jan 3. Section 9 gives the precision this allows; the write-up repeats both. Per-agent results are reported only for Claude and Copilot (n ≥ 40); Codex and the other agents are pooled.

- **PR rules:**
  - At least one changed source file (`.ts .tsx .mts .cts .js .jsx .mjs .cjs .py`) and at least one changed test file.
  - At most 400 changed non-test source lines.
  - Not a dependency-only change, not a revert, not by a dependency bot.
- **Secondary stratum:** agent PRs that change source but no tests, target 30, pooled, run only after the primary targets. Reported separately.
- **Control:** 60 PRs with **no** agent marker of any kind (full list in the published protocol), meeting the same rules. Each is matched to an analysed agent PR from the same repository, with changed source lines within ±50%, at the nearest merge date. We call them "unmarked PRs", not "human PRs": some may be agent-written with attribution turned off, which would push the comparison toward no difference.
- **Caps:** ≤2 PRs per repository per stratum, ≤4 per repository across agent strata, ≤2 controls per repository.

### 5. Sampling procedure and randomness

**Seeds.** Both come from the public drand randomness beacon (default chain, `https://api.drand.sh`). Each seed = the first 4 bytes of SHA-256 over the round's `randomness` hex string. Neither round exists when this registration is posted:

| Seed | Round | Time (UTC) | Use |
|---|---|---|---|
| Harvest seed | 6747446 | 2026-12-21T12:00:00Z | selects which hours of the window are enumerated |
| Study seed | 6761846 | 2026-12-26T12:00:00Z | processing order, control tie-breaks, the tool's per-PR seed, the audit sample, bootstrap |

**Harvest.**
1. Using the GitHub search API, hours of the window are drawn in harvest-seed order.
2. Every PR merged in a drawn hour is enumerated in full, for every marker query and language.
3. Drawing stops for a stratum once it has 3 times its target after filters.

**Freeze.** The candidate lists are frozen by 2026-12-25T23:59Z. Their SHA-256 hashes are posted publicly (Addendum A) before the study-seed round exists.

**Processing.** PRs are processed in study-seed order, interleaving strata, until each stratum reaches its target of analysable PRs or runs out.

### 6. Measurement

Per PR, on one Apple-silicon Mac (named in Addendum B), one PR at a time, overnight only (22:00 to 08:00 local time, and only while the machine is otherwise idle), in a clean environment with pinned Node and Python versions and no credentials (no containers):
1. Install dependencies, with the network on and a 10-minute cap. Lockfiles are required for JavaScript. For Python without a lockfile, packages are resolved as of the PR's date.
2. Run everything else with **the network off** (no container network, or the macOS sandbox denying all non-loopback traffic).
3. Run the tool on the PR's changed lines three times, with the same per-PR seed:
   - **A:** as merged, at the tool's default settings except a 900 s budget and 4 workers
   - **N:** the same, recording every failing test per mutant
   - **B:** with the PR's test changes reverted, so only the tests that already existed run
4. Mutants whose status differs between A and N are counted as flaky and excluded.

The tool runs the related tests twice before mutating, and uses at least two null mutants as canaries. A PR whose baseline is red or flaky, or whose result the tool reports as not measurable, is dropped with its reason. Every drop is counted in a published funnel.

### 7. Hand audit

**Items:**
- 200 surviving mutants (minimum 100), drawn with the study seed from all agent and control PRs, stratified by operator class.
- Every error-severity tamper finding, plus 50 random warnings.
- Up to 30 mutants the tool labelled "likely equivalent", mixed in without the label.

**Rater. One person labels every item: the first author, who also wrote the tool.** We say so here and in the write-up. There is no second rater and no adjudication.
- The rater is blind to agent vs control, agent, PR number and author.
- Survivor labels: real gap (the rater writes an input that tells the two versions apart), equivalent, noise (distinguishable only through behaviour nobody would test), tool error, or unsure. TypeScript items also get a type-check flag.
- Tamper labels: true or false positive, or unsure.
- Time box: 10 minutes per survivor.

**Practice** on 30 pilot items comes before any study item. **No language model labels anything.** Labelling ends 2027-01-07T18:00Z.

**Consistency check.**
- On 2027-01-10, a random 15% of the labelled survivors (drawn with the study seed among those labelled at least 5 days earlier) are re-labelled blind, without the first labels in view.
- We report the agreement between the two labels with a Wilson 95% CI, and separately the agreement on "equivalent or noise" vs not.
- The first label is the one used. The check measures one person's consistency, not agreement between people.
- Every label and its written rationale are published (fingerprints only), so others can re-rate them.

### 8. Addenda (posted publicly with third-party timestamps)

- **Addendum A** (by 2026-12-25T23:59Z): SHA-256 of the frozen candidate and control lists and the harvest funnel.
- **Addendum B** (by 2026-12-27T23:59Z, before the first run):
  - the tool's source commit and package tarball SHA-256
  - the pinned toolchain manifest (`toolchain.json`: Node, uv and Python versions with their checksums)
  - the analysis script's SHA-256
  - both seed values
- **Addendum C** (only if needed): a new tool build after a status-changing bug. Then every already-analysed PR is re-run with it, and both sets of results are published.

### 9. Analysis

- **CIs:** a cluster bootstrap over repositories, 10,000 resamples, seeded.
- **Headline:** reported raw and audit-adjusted. In the adjusted version, each hollow test is discounted by the probability that all its surviving mutants are equivalent or noise, using the audited per-operator rates.
- **Noise share:** unweighted with a Wilson CI, and operator-weighted. Both must be ≤30% for our release bar.
- **Consistency:** share of re-labelled items with the same label both times (four labels, `unsure` excluded), with a Wilson CI.
- **Dropped PRs** are not imputed.
- **Pre-specified sensitivity analyses:**
  - agent PRs with ≥80% agent commits
  - by month
  - by language
  - without the integer-constant operator
  - including PRs with fewer than 5 scored mutants
  - repositories with ≥500 stars
  - hollow tests requiring at least two reached mutants
- **Deviations** are logged the day they happen and listed in the write-up. Anything decided after seeing outcome data is labelled post hoc.

**Expected precision at this size** (planning figures under stated assumptions; the real CIs are reported):
- **Headline (hollow new-test share):**
  - With about 375 reached new or modified tests and repository clustering, the 95% CI half-width is about ±5 points at a share of 15%, ±6 at 25% and ±7 at 40%.
- **Agent vs unmarked:**
  - With about 55 repositories holding both kinds of PR, the 95% CI half-width is about ±5 points, and the smallest gap we can expect to detect is about 8 points (80% power).
  - A small true gap will most likely read **inconclusive** rather than **equivalent**: equivalence within ±5 points needs an observed gap under about 1 point.
- **Noise share:** with 200 audited survivors, about ±5.5 points at 20%.

### 10. Stopping rules

- Runs end 2027-01-03T23:59Z whatever the sample size.
- If fewer than 100 agent PRs or 40 controls are analysable by then, the results are still published and called pilot-scale.
- Per PR: one retry for infrastructure failures only.

### 11. What we will publish regardless of the result

1. Every outcome above, including a null, inconclusive or unflattering agent-vs-unmarked result, and a noise share above our own 30% bar. Published by 2027-02-28 at the latest, even if the tool's launch is cancelled.
2. The funnel, the deviations log, the consistency check and the per-operator audit rates.
3. An anonymised per-PR table: keyed by a salted hash, metrics only, no code, paths or usernames.
4. The label sheets (mutant fingerprints only), queries, harvest and analysis code, container definitions, the tool build hash and the seeds.

### 12. Ethics

- **No contact with studied repositories:** no issues, PRs, comments, reactions or stars, and nothing runs on their CI.
- **Code:** runs only in local sandboxes. Results are published as aggregates.
- **Naming:** repositories are named only with their maintainers' permission. Individuals are never named.
- **Opt-out:** a repository-level opt-out address will be on the results page.
