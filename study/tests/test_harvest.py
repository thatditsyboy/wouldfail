"""Tests for study/harvest (studylib, ghclient, harvest). No network: GitHub is faked."""
import contextlib
import io
import json
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "harvest"))

import ghclient  # noqa: E402
import harvest  # noqa: E402
import studylib as S  # noqa: E402

BEACON_1000 = {  # drand default chain, round 1000, as served by api.drand.sh
    "round": 1000, "randomness": "a40d3e0e7e3c71f28b7da2fd339f47f0bcf10910309f5253d7c323ec8cea3212",
    "signature": "99bf96de133c3d3937293cfca10c8152b18ab2d034ccecf115658db324d2edc00a16a2044cd04a8a38e2a307e5ecff3511315"
                 "be8d282079faf24098f283e0ed2c199663b334d2e84c55c032fe469b212c5c2087ebb83a5b25155c3283f5b79ac"}


class Seeds(unittest.TestCase):
    def test_registered_rounds_are_the_published_times(self):
        self.assertEqual(S.drand_round_time(S.HARVEST_ROUND), datetime(2026, 12, 21, 12, tzinfo=timezone.utc))
        self.assertEqual(S.drand_round_time(S.STUDY_ROUND), datetime(2026, 12, 26, 12, tzinfo=timezone.utc))
        self.assertEqual(S.drand_round_at(datetime(2026, 12, 26, 12, tzinfo=timezone.utc).timestamp()), S.STUDY_ROUND)

    def test_beacon_check(self):
        self.assertEqual(S.check_drand_beacon(BEACON_1000, 1000), BEACON_1000["randomness"])
        with self.assertRaises(ValueError):
            S.check_drand_beacon(BEACON_1000, 1001)
        with self.assertRaises(ValueError):
            S.check_drand_beacon({**BEACON_1000, "randomness": "00" * 32}, 1000)

    def test_seed_derivation_is_sha256_prefix(self):
        import hashlib
        want = int.from_bytes(hashlib.sha256(BEACON_1000["randomness"].encode()).digest()[:4], "big")
        self.assertEqual(S.seed_from_randomness(BEACON_1000["randomness"]), want)
        self.assertEqual(S.seed_from_randomness(BEACON_1000["randomness"].upper()), want)
        self.assertEqual(S.pr_seed(want, "a/b", 7), S.h(want, "a/b#7"))
        self.assertLess(S.pr_seed(want, "a/b", 7), 2 ** 32)

    def test_hour_order_is_a_reproducible_permutation(self):
        o1, o2 = S.hour_order(42), S.hour_order(42)
        self.assertEqual(o1, o2)
        self.assertEqual(sorted(o1), list(range(S.WINDOW_HOURS)))
        self.assertEqual(S.WINDOW_HOURS, 4392)
        self.assertNotEqual(o1[:20], S.hour_order(43)[:20])


def commit(msg, login=None):
    return {"commit": {"message": msg}, "author": {"login": login} if login else None}


class Classification(unittest.TestCase):
    def pr(self, login="alice", branch="feat", body=""):
        return {"user": {"login": login}, "head": {"ref": branch}, "body": body}

    def test_app_author(self):
        r = S.classify(self.pr("Copilot", "copilot/x"), [commit("x", "Copilot"), commit("fix", "alice")])
        self.assertEqual((r["class"], r["agent"], r["tier"], r["agentCommitShare"]), ("agent", "copilot", "A", 0.5))

    def test_copilot_trailer_on_human_pr(self):
        msg = "Add x\n\nCo-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>"
        r = S.classify(self.pr(branch="copilot/add-x"), [commit(msg, "alice")])
        self.assertEqual((r["agent"], r["tier"]), ("copilot", "B"))

    def test_claude_trailer_variants(self):
        for t in ("Co-Authored-By: Claude <noreply@anthropic.com>",
                  "Co-authored-by: Claude Opus 5.5 <noreply@anthropic.com>", "Claude-Session: https://x"):
            r = S.classify(self.pr(), [commit("x\n\n" + t)])
            self.assertEqual(r["agent"], "claude", t)

    def test_codex_needs_branch_and_link(self):
        body = "see https://chatgpt.com/codex/tasks/task_e_123"
        self.assertEqual(S.classify(self.pr(branch="codex/x", body=body), [commit("x")])["agent"], "codex")
        self.assertEqual(S.classify(self.pr(branch="codex/x"), [commit("x")])["class"], "partial")
        self.assertEqual(S.classify(self.pr(body=body), [commit("x")])["class"], "partial")

    def test_conflict_and_majority(self):
        cl = "x\n\nCo-Authored-By: Claude <noreply@anthropic.com>"
        amp = "y\n\nAmp-Thread-ID: https://ampcode.com/threads/T-1"
        self.assertEqual(S.classify(self.pr(), [commit(cl), commit(amp)])["class"], "conflict")
        self.assertEqual(S.classify(self.pr(), [commit(cl), commit(cl), commit(amp)])["agent"], "claude")

    def test_unmarked_partial_and_unsampled(self):
        self.assertEqual(S.classify(self.pr(), [commit("plain")])["class"], "unmarked")
        self.assertEqual(S.classify(self.pr(branch="cursor/abc"), [commit("plain")])["class"], "partial")
        self.assertEqual(S.classify(self.pr(body="Generated with [Claude Code](https://claude.com/claude-code)"),
                                    [commit("plain")])["class"], "partial")
        oh = "x\n\nCo-authored-by: openhands <openhands@all-hands.dev>"
        self.assertEqual(S.classify(self.pr(), [commit(oh)])["class"], "marked-unsampled")


def repo_meta(full="org/proj", stars=500, lang="TypeScript", **kw):
    return {"full_name": full, "stargazers_count": stars, "language": lang, "fork": False, "archived": False,
            "private": False, "default_branch": "main", **kw}


class Rules(unittest.TestCase):
    def test_repo_exclusions(self):
        devs = {"unjs/defu"}
        self.assertIsNone(S.repo_exclusion(repo_meta(), "claude", devs))
        self.assertEqual(S.repo_exclusion(repo_meta(stars=99), "claude", devs), "stars")
        self.assertEqual(S.repo_exclusion(repo_meta(lang="Go"), "claude", devs), "language")
        self.assertEqual(S.repo_exclusion(repo_meta("unjs/defu"), "claude", devs), "development-corpus")
        self.assertEqual(S.repo_exclusion(repo_meta("microsoft/vscode"), "copilot", devs), "vendor-repo")
        self.assertIsNone(S.repo_exclusion(repo_meta("microsoft/vscode"), "claude", devs))
        self.assertEqual(S.repo_exclusion(repo_meta("stryker-mutator/x"), "claude", devs), "test-tool-repo")
        self.assertEqual(S.repo_exclusion(repo_meta(fork=True), "claude", devs), "fork")

    def test_dev_repos_come_from_the_bench_corpora(self):
        devs = harvest.dev_repos()
        self.assertIn("jd/tenacity", devs)
        self.assertIn("unjs/defu", devs)
        self.assertGreater(len(devs), 40)

    def test_file_roles(self):
        self.assertEqual(S.file_role("src/a.ts"), "source")
        self.assertEqual(S.file_role("src/a.test.ts"), "test")
        self.assertEqual(S.file_role("tests/test_a.py"), "test")
        self.assertEqual(S.file_role("src/__snapshots__/a.test.ts.snap"), "test")
        self.assertEqual(S.file_role("vitest.config.ts"), "config")
        self.assertEqual(S.file_role("types/a.d.ts"), "other")
        self.assertEqual(S.file_role("README.md"), "other")

    def pr(self, **kw):
        return {"merged_at": "2026-09-01T10:00:00Z", "base": {"ref": "main"}, "user": {"login": "alice"},
                "title": "Fix", **kw}

    def test_pr_rules(self):
        shape = S.pr_shape([{"filename": "src/a.ts", "additions": 10, "deletions": 2, "status": "modified"},
                            {"filename": "test/a.test.ts", "additions": 5, "deletions": 0, "status": "modified"}])
        self.assertIsNone(S.pr_exclusion(self.pr(), repo_meta(), shape))
        self.assertEqual((shape["kind"], shape["sourceLines"]), ("primary", 12))
        self.assertEqual(S.pr_exclusion(self.pr(merged_at="2026-12-01T00:00:00Z"), repo_meta(), dict(shape)),
                         "outside-window")
        self.assertEqual(S.pr_exclusion(self.pr(base={"ref": "dev"}), repo_meta(), dict(shape)), "not-default-branch")
        self.assertEqual(S.pr_exclusion(self.pr(title='Revert "x"'), repo_meta(), dict(shape)), "revert")
        self.assertEqual(S.pr_exclusion(self.pr(user={"login": "dependabot[bot]"}), repo_meta(), dict(shape)),
                         "dependency-bot")
        big = S.pr_shape([{"filename": "src/a.py", "additions": 401, "deletions": 0}])
        self.assertEqual(S.pr_exclusion(self.pr(), repo_meta(), big), "too-large")
        only_src = S.pr_shape([{"filename": "src/a.py", "additions": 4, "deletions": 0}])
        self.assertIsNone(S.pr_exclusion(self.pr(), repo_meta(), only_src))
        self.assertEqual(only_src["kind"], "secondary")


class Queue(unittest.TestCase):
    def test_interleaves_strata_in_seed_order_and_caps(self):
        cands = [{"repo": f"o/r{i % 3}", "number": i, "stratum": s} for s in ("claude", "codex") for i in range(6)]
        q = S.processing_queue(cands, 7)
        self.assertEqual([c["stratum"] for c in q[:4]], ["claude", "codex", "claude", "codex"])
        self.assertEqual(q, S.processing_queue(list(reversed(cands)), 7))
        analyzed = [{"repo": "o/r0", "stratum": "claude"}] * 2
        self.assertFalse(S.caps_allow({"repo": "o/r0", "stratum": "claude"}, analyzed))
        self.assertTrue(S.caps_allow({"repo": "o/r0", "stratum": "codex"}, analyzed))
        self.assertFalse(S.caps_allow({"repo": "o/r0", "stratum": "codex"}, analyzed * 2))

    def test_match_control(self):
        agent = {"repo": "o/r", "sourceLines": 100, "mergedAt": "2026-09-10T00:00:00Z"}
        ctl = [{"repo": "o/r", "number": 1, "sourceLines": 40, "mergedAt": "2026-09-10T01:00:00Z"},  # too small
               {"repo": "o/r", "number": 2, "sourceLines": 120, "mergedAt": "2026-09-12T00:00:00Z"},
               {"repo": "o/r", "number": 3, "sourceLines": 60, "mergedAt": "2026-09-11T00:00:00Z"},
               {"repo": "o/x", "number": 4, "sourceLines": 100, "mergedAt": "2026-09-10T00:00:00Z"}]
        self.assertEqual(S.match_control(agent, ctl, set(), 1)["number"], 3)
        self.assertEqual(S.match_control(agent, ctl, {"o/r#3"}, 1)["number"], 2)
        self.assertIsNone(S.match_control(agent, ctl, {"o/r#2", "o/r#3"}, 1))


# ---------------------------------------------------------------------------- client
class FakeTransport:
    def __init__(self, responses):
        self.responses = list(responses)
        self.urls, self.headers = [], []

    def __call__(self, url, headers):
        self.urls.append(url)
        self.headers.append(headers)
        return self.responses.pop(0)


def ok(data, **h):
    return 200, {k.replace("_", "-"): v for k, v in h.items()}, json.dumps(data).encode()


class Clock:
    def __init__(self):
        self.t, self.slept = 1000.0, []

    def time(self):
        return self.t

    def sleep(self, s):
        self.slept.append(round(s, 2))
        self.t += s


class Client(unittest.TestCase):
    def make(self, responses, token="tok-secret"):
        c = Clock()
        tr = FakeTransport(responses)
        return ghclient.ReadOnlyGitHub(token=token, transport=tr, sleep=c.sleep, clock=c.time), tr, c

    def test_refuses_writes_and_unlisted_endpoints(self):
        gh, tr, _ = self.make([])
        for m in ("POST", "PATCH", "PUT", "DELETE"):
            with self.assertRaises(ghclient.GhError):
                gh.request(m, "/repos/o/r")
        for path in ("/repos/o/r/issues", "/repos/o/r/pulls/1/reviews", "/user", "/graphql", "/gists"):
            with self.assertRaises(ghclient.GhError):
                gh.get(path)
        self.assertEqual(tr.urls, [])

    def test_search_spacing_and_commit_search_spacing(self):
        gh, tr, clock = self.make([ok({"items": []})] * 3)
        gh.search_issues("a")
        gh.search_issues("b")
        gh.get("/search/commits", {"q": "x"})
        self.assertEqual(clock.slept, [2.2])  # second issue search waits; commit search has its own clock
        gh2, _, clock2 = self.make([ok({"items": []})] * 2)
        gh2.get("/search/commits", {"q": "x"})
        gh2.get("/search/commits", {"q": "y"})
        self.assertEqual(clock2.slept, [8.0])

    def test_secondary_limit_backoff_and_retry_after(self):
        sec = (403, {}, b'{"message": "You have exceeded a secondary rate limit"}')
        gh, tr, clock = self.make([sec, (429, {"retry-after": "7"}, b"{}"), ok({"full_name": "o/r"})])
        self.assertEqual(gh.repo("o/r")["full_name"], "o/r")
        self.assertEqual(clock.slept, [30.0, 7.0])

    def test_exhausted_core_limit_waits_for_reset(self):
        gh, _, clock = self.make([ok({"full_name": "o/r"}, x_ratelimit_remaining="0", x_ratelimit_reset="1100")])
        gh.repo("o/r")
        self.assertEqual(clock.slept, [101.0])

    def test_server_errors_retry_then_give_up(self):
        gh, _, _ = self.make([(502, {}, b"")] * ghclient.MAX_TRIES)
        with self.assertRaises(ghclient.GhError):
            gh.repo("o/r")

    def test_client_error_does_not_leak_the_token(self):
        gh, tr, _ = self.make([(404, {}, b'{"message": "Not Found"}')])
        with self.assertRaises(ghclient.GhError) as e:
            gh.pull("o/r", 1)
        self.assertNotIn("tok-secret", str(e.exception))
        self.assertEqual(tr.headers[0]["Authorization"], "Bearer tok-secret")

    def test_repo_cache(self):
        gh, tr, _ = self.make([ok({"full_name": "o/r"})])
        gh.repo("o/r")
        gh.repo("o/r")
        self.assertEqual(len(tr.urls), 1)


# ---------------------------------------------------------------------------- frame building with a fake GitHub
class FakeGitHub:
    """Serves a tiny world: search hits per (qualifier, hour), repos, PRs, files, commits."""

    def __init__(self, hits, prs, repos):
        self.hits, self.prs, self.repos = hits, prs, repos
        self.calls = 0
        self.queries = []

    def search_issues(self, q, page=1):
        self.calls += 1
        self.queries.append(q)
        items = []
        for (needle, hour), keys in self.hits.items():
            start, _ = S.hour_bounds(hour)
            if needle in q and S.fmt_ts(start) in q:
                items += [{"repository_url": f"https://api.github.com/repos/{k.split('#')[0]}",
                           "number": int(k.split("#")[1]), "user": {"login": "x", "type": "User"},
                           "pull_request": {"merged_at": self.prs[k]["pr"]["merged_at"]}} for k in keys]
        return {"total_count": len(items), "incomplete_results": False, "items": items[(page - 1) * 100: page * 100]}

    def repo(self, full):
        self.calls += 1
        if full not in self.repos:
            raise ghclient.GhError("404")
        return self.repos[full]

    def pull(self, repo, n):
        self.calls += 1
        return self.prs[f"{repo}#{n}"]["pr"]

    def pull_commits(self, repo, n):
        self.calls += 1
        return self.prs[f"{repo}#{n}"]["commits"]

    def pull_files(self, repo, n):
        self.calls += 1
        return self.prs[f"{repo}#{n}"]["files"], False


def world_pr(n, login, branch="feat", body="", msgs=("x",), merged="2026-09-01T10:30:00Z", src_lines=20, tests=True):
    files = [{"filename": "src/a.ts", "additions": src_lines, "deletions": 0, "status": "modified"}]
    if tests:
        files.append({"filename": "test/a.test.ts", "additions": 3, "deletions": 0, "status": "modified"})
    return {"pr": {"number": n, "user": {"login": login}, "head": {"ref": branch, "sha": "h" * 40},
                   "base": {"ref": "main", "sha": "b" * 40}, "body": body, "title": "t", "merged_at": merged,
                   "merge_commit_sha": "m" * 40},
            "commits": [commit(m) for m in msgs], "files": files}


class Frame(unittest.TestCase):
    def setUp(self):
        self.seed = 99
        self.order = S.hour_order(self.seed)
        h0, h1 = self.order[0], self.order[1]
        t0 = S.fmt_ts(S.hour_bounds(h0)[0])[:14] + "20:00Z"
        self.prs = {
            "big/one#1": world_pr(1, "devin-ai-integration[bot]", merged=t0),
            "big/one#2": world_pr(2, "devin-ai-integration[bot]", merged=t0, tests=False),
            "tiny/repo#3": world_pr(3, "devin-ai-integration[bot]", merged=t0),
            "big/one#4": world_pr(4, "alice", branch="cursor/bc-1", merged=t0),
            "big/two#5": world_pr(5, "cursor[bot]", merged=S.fmt_ts(S.hour_bounds(h1)[0])[:14] + "05:00Z",
                                  src_lines=900),
        }
        self.repos = {"big/one": repo_meta("big/one"), "big/two": repo_meta("big/two"),
                      "tiny/repo": repo_meta("tiny/repo", stars=3)}
        self.hits = {("author:app/devin-ai-integration", h0): ["big/one#1", "big/one#2", "tiny/repo#3"],
                     ("author:app/cursor", h0): ["big/one#1", "big/one#4"],
                     ("author:app/cursor", h1): ["big/two#5"]}

    def test_frame_funnel_and_records(self):
        gh = FakeGitHub(self.hits, self.prs, self.repos)
        cands, funnel = harvest.build_frame(gh, self.seed, ["other"], ["Python"], 2, set())
        self.assertEqual([c["key"] for c in cands], ["big/one#1", "big/one#2"])
        self.assertEqual([c["kind"] for c in cands], ["primary", "secondary"])
        f = funnel["other"]
        self.assertEqual(f["repo:stars"], 1)
        self.assertEqual(f["duplicate"], 1)
        self.assertEqual(f["class:partial"], 1)
        self.assertEqual(f["pr:too-large"], 1)
        self.assertEqual(f["hours-drawn"], 2)
        self.assertTrue(all("language:Python" in q and "is:merged" in q for q in gh.queries))

    def test_stops_between_hours_once_the_pool_is_full(self):
        old = S.QUOTAS["other"]
        S.QUOTAS["other"] = 0  # target 0: stop before drawing any hour
        try:
            gh = FakeGitHub(self.hits, self.prs, self.repos)
            cands, funnel = harvest.build_frame(gh, self.seed, ["other"], ["Python"], 5, set())
        finally:
            S.QUOTAS["other"] = old
        self.assertEqual(cands, [])
        self.assertEqual(gh.calls, 0)

    def test_cells_split_over_the_cap(self):
        class Big:
            def __init__(self):
                self.qs = []

            def search_issues(self, q, page=1):
                self.qs.append(q)
                a, b = q.split("merged:")[1].split("..")
                span = (S.parse_ts(b) - S.parse_ts(a)).total_seconds() + 1
                n = 1500 if span > 1800 else 400
                return {"total_count": n, "items": [{"n": i} for i in range(min(100, n))]}

        f = harvest.Funnel()
        start, end = S.hour_bounds(0)
        items = list(harvest.cells(Big(), "q", start, end, f, "s"))
        self.assertEqual(f.as_dict()["s"]["cells-split"], 1)
        self.assertEqual(len(items), 800)  # two half-hour cells, 4 pages of 100 each

    def test_next_control(self):
        agent = {"key": "big/one#1", "repo": "big/one", "sourceLines": 20, "mergedAt": "2026-09-01T10:00:00Z"}
        prs = {"big/one#10": world_pr(10, "bob", merged="2026-09-01T11:00:00Z",
                                      msgs=("x\n\nCo-Authored-By: Claude <noreply@anthropic.com>",)),
               "big/one#11": world_pr(11, "bob", merged="2026-09-01T12:00:00Z", tests=False),
               "big/one#12": world_pr(12, "bob", merged="2026-09-02T12:00:00Z", src_lines=25),
               "big/one#13": world_pr(13, "bob", merged="2026-09-03T12:00:00Z", src_lines=22)}
        frame = [{"key": k, "repo": "big/one", "number": v["pr"]["number"], "mergedAt": v["pr"]["merged_at"]}
                 for k, v in prs.items()]
        gh = FakeGitHub({}, prs, self.repos)
        got = harvest.next_control(gh, agent, frame, set(), 5, set())
        self.assertEqual(got["number"], 12)  # 10 is marked, 11 has no tests
        self.assertEqual(harvest.next_control(gh, agent, frame, {"big/one#12"}, 5, set())["number"], 13)


class Cli(unittest.TestCase):
    def test_queue_and_seed_from_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "c.jsonl"
            p.write_text("".join(json.dumps({"repo": "o/r", "number": i, "stratum": "codex", "kind": "primary"}) + "\n"
                                 for i in range(3)))
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                harvest.main(["queue", "--candidates", str(p), "--randomness", "ab"])
            rows = [json.loads(x) for x in out.getvalue().splitlines()]
            self.assertEqual(len(rows), 3)
            self.assertEqual(rows[0]["seed"], S.pr_seed(S.seed_from_randomness("ab"), "o/r", rows[0]["number"]))
            b = Path(tmp) / "b.json"
            b.write_text(json.dumps(BEACON_1000))
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                harvest.main(["seed", "--round", "1000", "--beacon-file", str(b)])
            self.assertEqual(json.loads(out.getvalue())["seed"], S.seed_from_randomness(BEACON_1000["randomness"]))

    def test_write_new_never_overwrites(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = harvest.write_new(tmp, {"a.jsonl": "x\n"})
            self.assertEqual(len(d["a.jsonl"]), 64)
            with self.assertRaises(SystemExit):
                harvest.write_new(tmp, {"a.jsonl": "y\n"})
            self.assertEqual((Path(tmp) / "a.jsonl").read_text(), "x\n")


if __name__ == "__main__":
    unittest.main()
