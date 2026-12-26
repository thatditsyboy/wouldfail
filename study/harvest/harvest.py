#!/usr/bin/env python3
"""Study harvest: the sampling frame of plan/study/protocol.md §3. Stdlib only, Python >= 3.9.

  harvest.py seed     --round N [--beacon-file F]            print a drand seed (fetches the beacon if no file)
  harvest.py frame    (--dry-run | --out DIR) [--randomness HEX | --beacon-file F] [--max-hours N]
                      [--strata claude,copilot,...] [--languages TypeScript,...] [--checkpoint FILE]
  harvest.py controls --candidates FILE (--dry-run | --out DIR)
  harvest.py queue    --candidates FILE --randomness HEX     print the processing order (JSONL)

Every GitHub call is a read-only GET through ghclient.ReadOnlyGitHub. --dry-run writes nothing at all:
no files, no cache, it only prints the funnel and a sample to stdout. Without --dry-run the frame
files go to a new local directory (never to GitHub). The token is read from GITHUB_TOKEN or GH_TOKEN
and used only for the rate limit; no endpoint used can write.
Resume: without --dry-run, every fully enumerated hour is journalled to OUT/harvest.checkpoint.jsonl
(fsynced). Re-running the same command after a crash or kill replays the journal and continues; the
frame is identical to an uninterrupted run.
The registered seeds are drand rounds 6747446 (harvest) and 6761846 (study). A frame built with any
other randomness is a rehearsal and says so in its manifest.
"""
import argparse
import hashlib
import json
import os
import sys
import urllib.request
from datetime import timedelta
from pathlib import Path

sys.dont_write_bytecode = True  # --dry-run writes nothing, not even __pycache__
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import studylib as S  # noqa: E402
from ghclient import GhError, ReadOnlyGitHub  # noqa: E402

ROOT = HERE.parents[1]
SEARCH_CAP = 1000


def fetch_beacon(rnd):
    url = f"{S.DRAND_URL}/{S.DRAND_CHAIN_HASH}/public/{rnd}"
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "study-harvester"}), timeout=30) as r:
        return json.loads(r.read())


def seed_for(args, registered_round):
    """(seed, provenance). Registered beacon unless --randomness is given (rehearsal)."""
    if getattr(args, "randomness", None):
        return S.seed_from_randomness(args.randomness), {"randomness": args.randomness.lower(), "registered": False}
    beacon = json.loads(Path(args.beacon_file).read_text()) if getattr(args, "beacon_file", None) else fetch_beacon(registered_round)
    rnd = S.check_drand_beacon(beacon, registered_round)
    return S.seed_from_randomness(rnd), {"round": registered_round, "randomness": rnd, "registered": True}


def dev_repos():
    docs = [json.loads((ROOT / "bench" / f).read_text()) for f in ("corpus.json", "detect.json")]
    return S.dev_repos_from(*docs)


class Funnel:
    def __init__(self):
        self.c = {}

    def add(self, stratum, key, n=1):
        d = self.c.setdefault(stratum, {})
        d[key] = d.get(key, 0) + n

    def as_dict(self):
        return {s: dict(sorted(v.items())) for s, v in sorted(self.c.items())}


def cells(gh, base_q, start, end, funnel, stratum):
    """Yield every search item merged in [start, end), splitting cells over the 1,000-result cap."""
    q = f"{base_q} merged:{S.fmt_ts(start)}..{S.fmt_ts(end - timedelta(seconds=1))}"
    first = gh.search_issues(q, 1)
    total = first.get("total_count", 0)
    if first.get("incomplete_results"):
        funnel.add(stratum, "search-incomplete-results")
    span = end - start
    if total > SEARCH_CAP and span > timedelta(minutes=1):
        funnel.add(stratum, "cells-split")  # halve until every cell is under the cap, then enumerate all
        mid = start + timedelta(seconds=int(span.total_seconds() // 2))
        yield from cells(gh, base_q, start, mid, funnel, stratum)
        yield from cells(gh, base_q, mid, end, funnel, stratum)
        return
    if total > SEARCH_CAP:
        funnel.add(stratum, "cells-truncated-at-1000")
    yield from first.get("items", [])
    pages = min((total + 99) // 100, SEARCH_CAP // 100)
    for p in range(2, pages + 1):
        yield from gh.search_issues(q, p).get("items", [])


def examine(gh, repo, number, stratum, devs, funnel):
    """Fetch and judge one PR. Returns a candidate record or None (reason counted in the funnel)."""
    try:
        meta = gh.repo(repo)
    except GhError:
        funnel.add(stratum, "repo-unreadable")
        return None
    pre = S.repo_exclusion(meta, None, devs)
    if pre:
        funnel.add(stratum, f"repo:{pre}")
        return None
    pr = gh.pull(repo, number)
    commits = gh.pull_commits(repo, number)
    cls = S.classify(pr, commits)
    if cls["class"] != "agent":
        funnel.add(stratum, f"class:{cls['class']}")
        return None
    if S.AGENT_STRATUM[cls["agent"]] != stratum:
        funnel.add(stratum, "class:other-stratum")
        return None
    vend = S.repo_exclusion(meta, cls["agent"], devs)
    if vend:
        funnel.add(stratum, f"repo:{vend}")
        return None
    files, truncated = gh.pull_files(repo, number)
    shape = S.pr_shape(files)
    shape["truncated"] = truncated
    why = S.pr_exclusion(pr, meta, shape)
    if why:
        funnel.add(stratum, f"pr:{why}")
        return None
    funnel.add(stratum, f"kept:{shape['kind']}")
    return {"key": S.pr_key(repo, number), "repo": repo, "number": number, "stratum": stratum,
            "agent": cls["agent"], "tier": cls["tier"], "kind": shape["kind"], "agentCommitShare": cls["agentCommitShare"],
            "mergedAt": pr["merged_at"], "baseRef": pr["base"]["ref"], "baseSha": pr["base"]["sha"],
            "headSha": pr["head"]["sha"], "mergeCommitSha": pr.get("merge_commit_sha"),
            "sourceLines": shape["sourceLines"], "sourceFiles": shape["sourceFiles"], "testFiles": shape["testFiles"],
            "stars": meta.get("stargazers_count"), "language": meta.get("language")}


class Journal:
    """Append-only checkpoint for build_frame: one JSON line per fully enumerated hour and per finished
    stratum, fsynced. A run killed mid-hour loses only that hour, which a resume redoes in full, so the
    result equals an uninterrupted run. A torn last line (killed mid-write) is ignored."""

    def __init__(self, path, header):
        self.path = Path(path) if path else None
        self.entries = []
        if self.path and self.path.exists():
            lines = self.path.read_text().splitlines()
            parsed = []
            for i, line in enumerate(lines):
                try:
                    parsed.append(json.loads(line))
                except ValueError:
                    if i != len(lines) - 1:
                        raise SystemExit(f"harvest: checkpoint {self.path} is corrupt at line {i + 1}")
            if parsed and parsed[0].get("header") != header:
                raise SystemExit(f"harvest: checkpoint {self.path} was made with other parameters; "
                                 "use a new --checkpoint or the original arguments")
            self.entries = parsed[1:]
            if not parsed:
                self._append({"header": header})
            elif len(parsed) != len(lines):  # drop the torn tail before appending again
                self.path.write_text("".join(json.dumps(e, sort_keys=True) + "\n" for e in parsed))
        elif self.path:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self._append({"header": header})

    def _append(self, entry):
        if not self.path:
            return
        with self.path.open("a") as f:
            f.write(json.dumps(entry, sort_keys=True) + "\n")
            f.flush()
            os.fsync(f.fileno())

    def hours(self, stratum):
        return [e for e in self.entries if e.get("stratum") == stratum and "hour" in e]

    def done(self, stratum):
        return next((e for e in self.entries if e.get("stratum") == stratum and e.get("done")), None)

    def record(self, entry):
        self.entries.append(entry)
        self._append(entry)


def funnel_delta(before, after):
    out = {}
    for s, d in after.items():
        for k, v in d.items():
            diff = v - before.get(s, {}).get(k, 0)
            if diff:
                out.setdefault(s, {})[k] = diff
    return out


def build_frame(gh, seed, strata, languages, max_hours, devs, log=lambda m: None, checkpoint=None):
    funnel, pool, seen = Funnel(), {}, set()
    order = S.hour_order(seed)[:max_hours] if max_hours else S.hour_order(seed)
    header = {"seed": seed, "strata": list(strata), "languages": list(languages), "maxHours": max_hours,
              "quotas": {s: S.QUOTAS[s] for s in strata}, "poolFactor": S.POOL_FACTOR}
    journal = Journal(checkpoint, header)
    for stratum in strata:
        target = S.QUOTAS[stratum] * S.POOL_FACTOR
        primary, n_done = 0, 0
        for e in journal.hours(stratum):  # replay completed hours
            for st, d in e["funnel"].items():
                for k, v in d.items():
                    funnel.add(st, k, v)
            seen.update(e["seen"])
            for rec in e["kept"]:
                pool[rec["key"]] = rec
                primary += rec["kind"] == "primary"
            n_done = e["n"]
        fin = journal.done(stratum)
        if fin:
            funnel.add(stratum, "hours-drawn", fin["hoursDrawn"])
            funnel.add(stratum, "pool-primary", fin["poolPrimary"])
            continue
        hours_drawn = n_done
        for n_drawn, hour in enumerate(order, start=1):
            if n_drawn <= n_done:
                continue
            if primary >= target:
                break  # stop only between hours, so every drawn hour is enumerated in full
            before = json.loads(json.dumps(funnel.as_dict()))
            seen_before = set(seen)
            kept = []
            start, end = S.hour_bounds(hour)
            for _hint, qual in S.STRATUM_QUERIES[stratum]:
                for lang in languages:
                    base_q = f"is:pr is:merged is:public archived:false {qual} language:{lang}"
                    for item in cells(gh, base_q, start, end, funnel, stratum):
                        funnel.add(stratum, "search-items")
                        repo = item["repository_url"].split("/repos/", 1)[1]
                        key = S.pr_key(repo, item["number"])
                        if key in seen:
                            funnel.add(stratum, "duplicate")
                            continue
                        seen.add(key)
                        rec = examine(gh, repo, item["number"], stratum, devs, funnel)
                        if rec:
                            rec["hour"] = hour
                            pool[key] = rec
                            kept.append(rec)
                            primary += rec["kind"] == "primary"
            hours_drawn = n_drawn
            journal.record({"stratum": stratum, "n": n_drawn, "hour": hour, "kept": kept,
                            "seen": sorted(seen - seen_before), "funnel": funnel_delta(before, funnel.as_dict())})
            log(f"{stratum}: hour {n_drawn} ({S.fmt_ts(start)}), pool primary {primary}/{target}")
        funnel.add(stratum, "hours-drawn", hours_drawn)
        funnel.add(stratum, "pool-primary", primary)
        journal.record({"stratum": stratum, "done": True, "hoursDrawn": hours_drawn, "poolPrimary": primary})
    return sorted(pool.values(), key=lambda r: (r["stratum"], r["repo"].lower(), r["number"])), funnel.as_dict()


def build_controls(gh, candidates, funnel):
    """The control frame (§3.4): merged PRs in the window from repos holding an agent candidate, minus bots.
    Marker checks and §3.2 rules run lazily at matching time (next_control), from the same data."""
    out = []
    for repo in sorted({c["repo"] for c in candidates if c["kind"] == "primary"}, key=str.lower):
        months = [(S.WINDOW_START.replace(month=m), S.WINDOW_START.replace(month=m + 1)) for m in range(6, 11)]
        months.append((S.WINDOW_START.replace(month=11), S.WINDOW_END))
        for start, end in months:
            base_q = f"repo:{repo} is:pr is:merged"
            for item in cells(gh, base_q, start, end, funnel, "control"):
                user = item.get("user") or {}
                if user.get("type") == "Bot" or user.get("login") in S.DEP_BOTS:
                    funnel.add("control", "bot-author")
                    continue
                out.append({"key": S.pr_key(repo, item["number"]), "repo": repo, "number": item["number"],
                            "mergedAt": (item.get("pull_request") or {}).get("merged_at") or item.get("closed_at")})
                funnel.add("control", "frame")
    return sorted(out, key=lambda r: (r["repo"].lower(), r["number"]))


def next_control(gh, agent_pr, frame, used, study_seed, devs):
    """Protocol §3.4 at run time: same repo, unmarked, passes §3.2 as primary, source lines within ±50%,
    nearest merge date, ties by H. Candidates are judged in nearest-date order, so the first that passes
    is the nearest that passes."""
    t0 = S.parse_ts(agent_pr["mergedAt"])
    pool = [c for c in frame if c["repo"] == agent_pr["repo"] and c["key"] not in used and c.get("mergedAt")]
    pool.sort(key=lambda c: (abs((S.parse_ts(c["mergedAt"]) - t0).total_seconds()), S.h(study_seed, c["key"])))
    lo, hi = agent_pr["sourceLines"] * 0.5, agent_pr["sourceLines"] * 1.5
    meta = gh.repo(agent_pr["repo"])
    for c in pool:
        pr = gh.pull(c["repo"], c["number"])
        if S.classify(pr, gh.pull_commits(c["repo"], c["number"]))["class"] != "unmarked":
            continue
        files, truncated = gh.pull_files(c["repo"], c["number"])
        shape = S.pr_shape(files)
        shape["truncated"] = truncated
        if S.pr_exclusion(pr, meta, shape) or shape["kind"] != "primary" or not lo <= shape["sourceLines"] <= hi:
            continue
        return {**c, "group": "control", "sourceLines": shape["sourceLines"], "baseSha": pr["base"]["sha"],
                "headSha": pr["head"]["sha"], "mergeCommitSha": pr.get("merge_commit_sha"), "matchedTo": agent_pr["key"]}
    return None


def write_new(out_dir, files):
    """Write the frame files to a new directory; refuse to overwrite a frozen frame."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    for name in files:
        if (out / name).exists():
            raise SystemExit(f"harvest: {out / name} exists; a frozen frame is never overwritten")
    digests = {}
    for name, text in files.items():
        (out / name).write_text(text)
        digests[name] = hashlib.sha256(text.encode("utf-8")).hexdigest()
    return digests


def jsonl(rows):
    return "".join(json.dumps(r, sort_keys=True) + "\n" for r in rows)


def client(args):
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    log = (lambda m: print(m, file=sys.stderr)) if args.verbose else None
    return ReadOnlyGitHub(token=token, log=log)


def cmd_frame(args):
    seed, prov = seed_for(args, S.HARVEST_ROUND)
    gh = client(args)
    strata = args.strata.split(",") if args.strata else sorted(S.QUOTAS)
    langs = args.languages.split(",") if args.languages else list(S.LANGUAGES)
    checkpoint = None if args.dry_run else (args.checkpoint or str(Path(args.out) / "harvest.checkpoint.jsonl"))
    cands, funnel = build_frame(gh, seed, strata, langs, args.max_hours, dev_repos(),
                                log=(lambda m: print(m, file=sys.stderr)) if args.verbose else (lambda m: None),
                                checkpoint=checkpoint)
    summary = {"seed": seed, "provenance": prov, "strata": strata, "languages": langs, "maxHours": args.max_hours,
               "apiCalls": gh.calls, "funnel": funnel, "candidates": len(cands)}
    if args.dry_run:
        print(json.dumps({**summary, "dryRun": True, "sample": cands[:5]}, indent=1, sort_keys=True))
        return 0
    digests = write_new(args.out, {"candidates.jsonl": jsonl(cands),
                                   "funnel-harvest.json": json.dumps(summary, indent=1, sort_keys=True) + "\n"})
    print(json.dumps({"written": digests}, indent=1, sort_keys=True))
    return 0


def cmd_controls(args):
    cands = [json.loads(line) for line in Path(args.candidates).read_text().splitlines() if line.strip()]
    gh, funnel = client(args), Funnel()
    frame = build_controls(gh, cands, funnel)
    summary = {"repos": len({c["repo"] for c in cands if c["kind"] == "primary"}), "frame": len(frame),
               "apiCalls": gh.calls, "funnel": funnel.as_dict()}
    if args.dry_run:
        print(json.dumps({**summary, "dryRun": True}, indent=1, sort_keys=True))
        return 0
    digests = write_new(args.out, {"controls.jsonl": jsonl(frame),
                                   "funnel-controls.json": json.dumps(summary, indent=1, sort_keys=True) + "\n"})
    print(json.dumps({"written": digests}, indent=1, sort_keys=True))
    return 0


def cmd_queue(args):
    cands = [json.loads(line) for line in Path(args.candidates).read_text().splitlines() if line.strip()]
    seed = S.seed_from_randomness(args.randomness)
    for c in S.processing_queue([c for c in cands if c["kind"] == "primary"], seed):
        print(json.dumps({**c, "seed": S.pr_seed(seed, c["repo"], c["number"])}, sort_keys=True))
    return 0


def cmd_seed(args):
    beacon = json.loads(Path(args.beacon_file).read_text()) if args.beacon_file else fetch_beacon(args.round)
    rnd = S.check_drand_beacon(beacon, args.round)
    print(json.dumps({"round": args.round, "time": S.fmt_ts(S.drand_round_time(args.round)), "randomness": rnd,
                      "seed": S.seed_from_randomness(rnd)}, sort_keys=True))
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description="study harvest (read-only GitHub)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("seed")
    p.add_argument("--round", type=int, required=True)
    p.add_argument("--beacon-file")
    p.set_defaults(fn=cmd_seed)
    for name, fn in (("frame", cmd_frame), ("controls", cmd_controls)):
        p = sub.add_parser(name)
        g = p.add_mutually_exclusive_group(required=True)
        g.add_argument("--dry-run", action="store_true", help="read-only, writes nothing, prints the funnel")
        g.add_argument("--out", help="new local directory for the frame files")
        p.add_argument("--verbose", action="store_true")
        p.set_defaults(fn=fn)
        if name == "frame":
            p.add_argument("--randomness", help="rehearsal only: use this hex instead of the registered beacon")
            p.add_argument("--beacon-file")
            p.add_argument("--max-hours", type=int, default=0, help="rehearsal only: draw at most N hours")
            p.add_argument("--checkpoint", help="resume journal (default OUT/harvest.checkpoint.jsonl; never in --dry-run)")
            p.add_argument("--strata")
            p.add_argument("--languages")
        else:
            p.add_argument("--candidates", required=True)
    p = sub.add_parser("queue")
    p.add_argument("--candidates", required=True)
    p.add_argument("--randomness", required=True)
    p.set_defaults(fn=cmd_queue)
    args = ap.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
