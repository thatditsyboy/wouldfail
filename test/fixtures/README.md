# Fixture repos

Each fixture is a directory materialised into a fresh temporary git repo by
`test/harness/fixture-repo.ts` (02 §7.1, 06 §3.1).

```
<name>/
  scenario.json     runner, args, context (cli|hook|action), config, expect, git
  base/             tree committed on `main` ("base")
  head/             overlaid on a `feature` branch and committed ("head")
  worktree/         overlaid after the head commit, left uncommitted
  untracked/        new files left untracked (never `git add`ed)
  gitattributes     optional; committed as `.gitattributes` in the base commit
  gitconfig         optional; repo-local git config text, applied right after `git init`
  setup.sh          optional; run with `sh -eu` after the head commit and before worktree/ and
                    untracked/, cwd = the repo, same isolated env (extra commits, remotes,
                    shallow clones, merges, detached HEAD: shapes trees can't express)
```

- `scenario.json` `git.headDeletes` lists paths removed in the head commit, `git.headRenames`
  maps `from` to `to` for `git mv` in the head commit, and `git.gitlinks` sets submodule pointers
  (`{"base": {"vendor/lib": "<sha>"}, "head": {...}}`). Repo-local git config lives only in the
  `gitconfig` file (06 §3.1).
- Symlinks in a tree are materialised as symlinks, and executable bits are kept.
- `linkDeps(repo, "vitest@4.1.12")` links `node_modules` to `test/.deps/<runner>@<version>/`
  (02 §7.1).
- Bytes are copied exactly. `.gitattributes` at the repo root marks `test/fixtures/**` as `-text`,
  and `.editorconfig` and Biome leave this directory alone, so CRLF, BOM and non-UTF-8 fixtures stay
  intact.
- Commits use a fixed identity and date with no system or global git config, so base and head SHAs
  are the same on every machine.
- Every expected status in `expect` must be reviewed by a second person before the fixture joins
  the suite (06 §3.1).

`harness-smoke/` tests the harness itself and is not a product scenario.

## File fixtures (not repos)

Two directories hold plain files read directly by tests rather than materialised as repos:

- `py/`: Python sources for the AST helper (`operators`, `skiplist`, `constant_skip`,
  `clamp_equiv`, `bytecode_equiv`, `dedupe`, CRLF/BOM and encoding cases, `test_sample.py`, and an
  `imports/` tree). Their helper output is pinned in `test/golden/py-helper/` and checked by
  `python/tests/test_golden.py` on every Python in CI and by `test/integration/py-helper.test.ts`.
- `py-stale-pyc/`: the S9 stale-bytecode regression project; `mutant.json` names the same-size
  mutant and the test that must kill it (TC-EXE-010).
