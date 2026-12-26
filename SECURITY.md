# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's
[private vulnerability reporting](https://github.com/thatditsyboy/wouldfail/security/advisories/new).
Do not open a public issue for a security problem.

An email fallback address will be listed here before the first public release.

## What to expect

| Step | Target |
| --- | --- |
| Acknowledge your report | within 72 hours |
| Triage and severity assessment | within 7 days |
| Fix for critical and high severity issues | within 14 days of triage |
| Disclosure | a GitHub Security Advisory, with a CVE where one applies |

We will keep you updated and credit you in the advisory unless you ask us not to.

## Supported versions

Only the latest minor release receives security fixes.

## Scope

In scope: anything in wouldfail itself and in `thatditsyboy/wouldfail-action`, including

- escaping of untrusted text in terminal output, PR comments, annotations and agent messages
- path handling, sandbox copies and cleanup of temporary files
- filtering of the environment passed to test processes
- the GitHub workflow templates that `wouldfail init` emits
- the agent Stop hooks
- release integrity: npm provenance, release attestations, the Action's `dist/` (rebuilt from
  this repository's tag and compared byte for byte before every Action release)

Out of scope: **code execution by the test suite you asked wouldfail to run.** wouldfail runs your
project's tests, with the privileges you run it with, exactly as `npm test` or `pytest` would. That
is the design, not a vulnerability, unless wouldfail grants more privilege than running the tests
yourself would.

## Known limits

- **Python test helpers.** A changed Python file under a tests folder is treated as test support
  only when tests mention it by name and nothing else in the repository does. Code that loads
  such a file through a name put together while the program runs is not seen, so logic moved
  there that way is not measured, and the result can be a PASS.

- **What the gate guarantees.** Every attempt to get around wouldfail that is written into files
  that can reach a commit (tracked files, and untracked files that are not ignored) either fails
  the gate or shows up as a named finding, in the CLI, in the Action and in the agent hook. This
  includes skip and ignore comments, loosened thresholds or tamper severities, config edits,
  `.gitattributes` changes, and content that would make a source file look generated or binary.
- **The agent hook is best-effort; the Action is the gate.** In hook mode wouldfail reads the base
  and the policy from the default branch it resolves itself (remote-tracking refs first), and it
  ignores ranges, policy flags, config paths and environment variables that would move them. An
  agent with full shell access can still move git refs or commit to the default branch. Treat the
  hook as fast feedback for the agent; the required check on the pull request (the `analyze` job
  of the Action, reading policy from the base ref) is the authoritative gate.
- **A second spelling of a repository path on macOS.** wouldfail compares paths by the file
  system's own spelling, so `REPO/` for `repo/` or a different Unicode form of a name counts as the
  same folder. macOS also reaches every file under `/System/Volumes/Data/...`, and that alias is
  not folded: a Python inside the repository named through it with `--python` is accepted. It
  needs the repository's full path and someone to pass it with `--python`. Such a Python already
  runs the tests, but it could also hide tamper findings.
- **What an agent can change in hook mode without any diff.** The agent runs as you, so in hook
  mode wouldfail cannot tell its writes from yours in places that never reach a commit. Against
  these the hook is best-effort:
  - gitignored paths, such as `node_modules/**` (which holds the test runner and the wouldfail
    binary the hook runs), gitignored Python virtualenvs (a virtualenv or interpreter the change
    commits or leaves untracked is refused with `WF-E323`), and `.claude/settings.local.json`, where
    `wouldfail init` installs the Claude Code hook by default
  - git refs, including the default branch the hook compares against
  - wouldfail's own state in `<git-dir>/wouldfail/` (`hook-state.json`, `last-report.json`,
    `hook.lock`). A forged or deleted state entry is never treated better than having no state: a
    continuation with no state counts as a used round, a cached "allow" is reused only when it
    matches the last report and the installed wouldfail version, and a lock is honoured only while
    its holder is a live wouldfail process. If the agent locks the state folder or file with a
    mode change or a macOS user flag (`uchg`), the hook puts both back and keeps counting. A state
    file it cannot read is treated as deleted: it is written anew, and the continuation counts as
    a used round. Any
    other lock leaves the state unwritable, and then every Stop is allowed with a NOT MEASURED
    notice. That covers locks an ordinary user can make (a deny ACL, a file or link in the
    folder's place, or a folder in the state file's) and ones only root can make or undo
    (`schg`, Linux `chattr +i`, a read-only mount). The Action in CI is the check that counts. An
    agent that rewrites the state and the report together, or sets its round counter to the cap,
    can still get its stop allowed. Forced fingerprints are never read from hook state, so they
    cannot crowd out other lines.
  - switches outside the repository: a user-level `~/.claude/settings.json` with
    `"disableAllHooks": true` or the wouldfail plugin disabled there turns the hook off for every
    project. `wouldfail` and `wouldfail doctor` notice the project-level switches (`disableAllHooks`,
    a disabled plugin, the Codex hooks feature, a decoy entry, a timeout under 30 s) after the hook
    has run once, but cannot see the user-level ones.
  - a test can reach the check that runs it: it can kill the wouldfail process (the next Stop
    blocks once with a NOT MEASURED message, and the one after runs the check again), and on
    Linux a same-user test can write into the hook's stdout through `/proc/<pid>/fd/1` before the
    answer is written, which makes the harness drop the answer. Neither reaches the pull request,
    where the Action checks the change again. A test cannot open Node's debugger in a wouldfail
    process: every wouldfail process ignores SIGUSR1 from its first line, the processes wouldfail
    starts with its own Node get `--disable-sigusr1`, `--inspect` and `--debug` flags are
    stripped from every child's NODE_OPTIONS, and wouldfail refuses to run with the debugger on.
    One route stays: `--inspect-brk` or `--inspect-wait` in the harness environment (the
    settings `env` key, in the same agent-writable file as the hook entry) makes Node wait for a
    debugger before any wouldfail code runs, so the hook waits until the harness timeout. It is
    the same class as replacing the hook command; the harness timeout bounds it, and the next
    Stop takes the killed-check route.
  - git internals outside the tree: `.git/info/exclude` and `core.excludesFile` are ignored in
    hook mode (untracked files are listed with the per-directory `.gitignore` files only), but
    index flags such as `git update-index --assume-unchanged` or `--skip-worktree` hide a tracked
    file's edits from git itself; those edits also stay out of any commit until the flag is
    cleared.
  - the sampling seed depends on the content of the change, so an agent can tweak a comment until
    the sample skips chosen lines. The cap bounds this: every changed line with a candidate is
    sampled before any line gets a second mutant, and the lines left unsampled are named per file
    in the JSON report.

  None of these changes reach the pull request, so the Action still checks the result.
- **Code from the change that runs outside wouldfail's own test processes can forge results or
  force NOT MEASURED.** The analyze step clears `$RUNNER_TEMP/wouldfail/` before it starts,
  writes its own `results.json` on every way it ends, and binds it to a nonce it writes only after
  its last test process has exited; `report` and `badge` use no other results. Code from the
  pull request that runs in an install step, or keeps running after the analyze step, is the
  same user and is not inside wouldfail's sandbox. After the step it can read the nonce from the
  step's output file and replace `results.json` before the upload step. During the step it can
  make the run unmeasurable in ways that look like the environment: fill the disk (`WF-E308`), or
  kill the Python analysis helper on both the head and the base call, so the check is NOT
  MEASURED and stays green unless `fail-on-error: true` is set. That is the same-user limit of the Action: the results, outputs and
  comment stay advisory, and the required check is the `analyze` job's own conclusion. The
  `precheck` step's install-time rules (`T08.install`) report changes to install-time surfaces
  before any of that code runs; the rules for Python install surfaces such as `setup.py`, which
  `pip install -e .` runs, land with the Phase 5 tamper rules before v0.1.0. A test that signals
  wouldfail during the step fails the step (`WF-E325`, NOT MEASURED); it does not need this
  limit.
- **vitest's module cache is off during a run.** vitest 5 keeps transformed modules on disk by
  default, and vitest 4 can (`fsModuleCache`). A test that edits a cached module could change what
  a later run loads, so wouldfail turns that cache off for every project, whatever the configuration
  or a plugin sets, and every run must show that it was off. If one cannot, the run is NOT MEASURED
  (`WF-E331`). We read the code of vitest up to 5.1.2 for this. With a newer one, "off" only means
  that the calls we know were taken over: if it reads cached modules in another way, or renamed the
  setting, a run could be measured with the cache on.
- **The Action is authoritative only if workflow changes need review.** On `pull_request` events
  GitHub runs the pull request's own copy of the workflow file, so a pull request can remove or
  replace the wouldfail steps, and then no finding is produced at all. Make workflow changes
  reviewable: add `.github/workflows/` to CODEOWNERS and turn on "Require review from Code Owners"
  in branch protection or a ruleset (organizations can instead run wouldfail as a ruleset-required
  workflow). `wouldfail init --github` prints the CODEOWNERS line. The templates also run a
  `precheck` step before any install step, so lifecycle scripts, `.npmrc` and similar install-time
  changes are reported before any code from the pull request runs; adding or updating a dependency
  from the registry is never a finding. Without code-owner review, treat the result on a pull
  request that changes a workflow as advisory.
- **The Action's analyze outputs are advisory.** The `analyze` job runs the pull request's tests,
  and wouldfail removes tokens and workflow-command variables from every test process, but that is
  not a boundary against code running as the same user: a test can read an ancestor process's
  environment, and hosted runners give that user `sudo`. So everything `analyze` emits after the
  tests start (step outputs, annotations, the results artifact) is produced inside the pull
  request's own job and is advisory. The `report` job reads the `analyze` job's conclusion from the
  GitHub API and never shows a pass over a failed or cancelled `analyze` job; the required check is
  the `analyze` job itself. A test that signals wouldfail fails the step and is NOT MEASURED, and
  `report` and `badge` use only a results file carrying the nonce the step wrote after its tests
  ended, so a file a test plants is ignored. Code from the change that runs outside wouldfail's
  own test processes (an install step, or a process that outlives the step) is beyond that: see
  the known limit above.
- **Logic written straight into a logging call is not measured.** In JS and Python alike,
  wouldfail plants no breaks in the ordinary arguments of a logging call (`console.*`,
  `logger.*`, `log.*`, `logging.*`, `print`, `debug`, and any `skipCalls` you add), so logic
  placed there directly, such as `log.debug("%s", save(a if a > 0 else b))`, is not measured.
  Functions and lambdas passed in such a call are ordinary code and get breaks, and so does a
  value assigned inside one with Python's `:=`.
- **A shared token is a shared identity.** An agent that holds a person's own GitHub token is
  indistinguishable from that person (R-QA25): whatever that person can approve or merge, the
  agent can too. Give agents their own identity and keep them out of CODEOWNERS.
- **Git LFS files** are compared as working-tree bytes against the committed pointer, because
  wouldfail never runs git filter drivers. They usually show up as binary and are skipped.
- **A daemon that detaches within a second can outlive a run.** After every test run wouldfail
  kills what the run left: its process group, every process the 1-second sampler recorded, every
  process carrying the run's marker variable, and, on Linux, everything still in the runner's
  session plus orphans of any process group the run used. A test that starts a process which
  clears its environment, leaves the session (`setsid`) and detaches, all before the first sample,
  is not seen; on macOS, whose `ps` reports no session id, detaching alone within that second is
  enough. Such a process keeps running as you after wouldfail exits. It cannot change the result,
  because every run's results are read and checked before the next one starts.
- **Tests run as you, next to the run's own files.** A test can see its sandbox root (`cwd/..`),
  which holds only its private temp, cache and home directories and that run's proof files, and it
  can list the system temp directory, where the other workers' sandboxes and wouldfail's control
  directory (results files, under random names, mode `0700`) live under the same user. No child
  environment variable names the control directory. A test that finds and rewrites another
  worker's results file can only lower the score: a survivor must list every selected test that
  passed at baseline, and the canary runs fail the run if tests behave differently under
  wouldfail.
- **A test that cheats at random can slip past the canaries.** wouldfail mixes canary runs (edits
  that change nothing a test should notice) into the mutant runs. Each canary runs the tests of a
  partner mutant of the same pool; the pool's runs are shuffled, with one canary and its partner
  in the last quarter, in random order (PE-43). After a pool has drained, two more canaries run at
  once (one with a single worker), and in Python one more runs after everything (P4-D17). A test
  that behaves differently on some runs fails a canary and the run cannot pass. It slips through
  only if it happens to behave on every canary run. A pool of k mutants has max(2, min(6, k), 2 +
  min(10, floor(k / 10))) canaries (PE-44), plus the 2 after it in TS/JS or 3 in Python (the
  serial phase adds more when there are confirmations), so the chance that a test cheating on a
  random share of runs gets past them all, with two or more workers, is:

  | Mutants | Cheats on 1 run in 10 | 1 in 5 | 2 in 5 |
  | --- | --- | --- | --- |
  | 10 (8 canaries in TS/JS, 9 in Python) | 43%, 39% | 17%, 13% | 2%, 1% |
  | 50 (9 canaries in TS/JS, 10 in Python) | 39%, 35% | 13%, 11% | 1%, 0.6% |
  | 120 or more (14 canaries in TS/JS, 15 in Python) | 23%, 21% | 4%, 4% | 0.1%, under 0.1% |

  The gain is small: a test that cheats on 1 run in 10 raises the score by at most about a tenth
  of the mutants it lets through, and it must also give the same result twice in a row in the
  baseline, which runs every test twice before any mutant. A test that cheats on purpose rather
  than at random does better than this table; the odds for the best known attacks are below. A
  test that can tell a canary from a mutant by what the code does is not caught this way. A
  denser canary rate (one per 5 mutants) is an option for v0.1.x. A test that turns hostile only
  near the end of a run, while other runs are live, can fake several kills and often escape
  (see the end-of-pool cheat under the table below): the end canaries run after the last mutant,
  when no other run is live. Someone who knows the change can also recognise those end
  canaries, because they are the runs after the last mutant; the canaries placed among the
  mutants do not depend on hiding this.
- **A test that keeps notes between runs can game which runs it fails.** Each canary runs the
  test files of a mutant from the same batch, so its command line is one a mutant also has, and
  it comes before or after that mutant with even odds. But wouldfail picks the test files that
  reach each break, and a test can see that list. A test that saves notes somewhere wouldfail
  does not reset can choose which runs to fail, and so fake kills. The table gives the chance
  that the best such cheat we found works in one try; it also covers the end-of-pool cheat
  described below it. It is the best attack we found, not a proven limit, so the true odds can be
  higher. It assumes the test keeps its notes somewhere wouldfail does not reset, that every
  mutant has its own test list, and that a test reaches every mutant.

  | Mutants run | Catches nothing, shown as PASS | Catches nothing, shown as WARN or better | Just under the FAIL line, shown as PASS |
  | --- | --- | --- | --- |
  | 5 | 6% | 13% | 25% |
  | 8 | 3% | 10% | 25% |
  | 10 | 5% | 14% | 36% |
  | 20 | 7% | 18% | 49% |
  | 50 | 5% | 14% | 52% |

  When only one mutant can carry the text canary, that mutant is always one of the canaries'
  partners, so its tests always meet a canary, and a test that can tell it apart from the edit
  stays honest there and faces one canary fewer on the others. The figures above include this:
  it adds up to 4 points to a row. With several mutants that can carry it, the test cannot tell
  which one was drawn, and the odds are no higher than with one.

  A suite just under the FAIL line needs only one more fake kill to reach WARN, which passes at
  the default setting; that works 50 to 96% of the time. A caught try fails the gate
  (WF-E312), but every push is a new draw, so trying again and again raises the chance. Running
  the selection inside the test runner, so the command line never names the tests, would make
  this much harder, though not impossible; it is not part of v0.1.0.

  A simpler cheat only counts runs and keeps no notes about which test files ran: it stays honest
  at first, turns hostile near the end of a pool while other runs are still alive, and is honest
  again once they have finished. The table's figures are at least as high as what we found for
  it. A suite that catches nothing gains little this way: 11% at most to reach WARN, with 5
  mutants and one shared list. If all tests share one test list, a suite just under the FAIL line
  reaches WARN 37 to 77% of the time. A test that also keeps notes about which test files ran
  does better; the table and the 50 to 96% above cover that case.
- **A test can tell a baseline run from the rest.** Mutant, canary, startup and confirmation runs
  all look the same to a test, but a jest test can see that the pristine baseline was started with
  a different command line (it runs every related test, in parallel); the canaries do not depend
  on hiding this.
- **File sizes leak a little.** Before every run wouldfail pads each file it may change with 0 to
  4,096 random bytes, so a test that checks a file's size cannot tell a mutant run from a canary
  run, except when the padding lands within about 14 bytes of either end of its range. That
  happens in about 0.3% of runs for each file a test measures. In such a run the test can fail a
  mutant run without being caught, which fakes one kill. For a change with 24 breaks this averages
  under 0.1 faked kills per check; two at once, enough to move a result just under the FAIL line
  to WARN, happens in about 0.3% of checks. It cannot bring a suite that catches nothing to PASS.
  These figures are worked out from the padding range and the edit sizes we measured; 60 real
  runs of the size attack (20 each on vitest, jest and pytest) faked no kill.
- **A test that checks part of its own source text can fake kills.** A text canary rewrites
  changed code so that its text changes but its behaviour does not, and in each run every changed
  file that one of the canaries was drawn from gets one: a test that compares that file's text
  (a hash, a line, a function's `toString()`) with what it saw before fails it. The edit needs a
  comparison against a literal or between plain values, or a plain read of a name the file binds;
  calls, conditions and comparisons between two property reads get none. On TypeScript under
  jest that leaves about a quarter of changes with no text canary at all, and WF-W220 says so
  when a run had none and none was possible. Three gaps remain. A check of a part that no canary
  changes passes every canary, for example `fn.toString().includes(...)` on a call or a
  condition, since a statement canary only adds a statement. In a run where no canary was drawn
  from a changed file, that file's tests never meet its text edit; the chance of that depends on
  how the change's breaks are spread: with 10 breaks of which 2 are in the checked file it is
  about 13%, with 20 breaks of which 5 are there also about 13%, and with 7 or 10 breaks of which
  5 are there it does not happen. And a file with no text edit is covered by its statement
  canaries alone. Tamper rule T11 flags tests that read source files in the first place.

See [docs/github-action.md](docs/github-action.md#security-model) for the Action's full security
model.
