#!/usr/bin/env python3
"""Study run driver (plan/study/protocol.md §3.4, §4, §8). Stdlib only, Python >= 3.9.

  driver.py --candidates frame/candidates.jsonl --controls frame/controls.jsonl
            (--study-randomness HEX | --beacon-file F) --tool wouldfail.tgz
            [--runner local --toolchain DIR | --runner docker --image-node REF --image-py REF]
            --work DIR --results DIR [--window 22:00-08:00] [--max-load 2.0] [--until ISO] [--dry-run]

For each agent PR in the processing order (strata interleaved, protocol §3.5) until its stratum quota:
  1. fetch read-only from github.com (no token anywhere near the run containers)
  2. install in the run image, network on, 10 min (study/containers/install.sh)
  3. run A (defaults), N (--no-bail), and B (pre-existing tests, study/runner/run_b.py) with the network off
  4. append one record to RESULTS/prs.jsonl (fsynced) and the reports to RESULTS/reports/<slug>/
then, while controls are under quota, match and run its unmarked control (harvest.next_control).
Secondary-stratum PRs run A only, after every primary quota is met or at --secondary-after (R3).

Resumable and idempotent: prs.jsonl is the journal. A key already in it is never run again; an agent PR
whose control matching was interrupted resumes matching; a torn last line is dropped. Re-running after
completion does nothing. Per PR, an infrastructure failure is retried once from scratch, then dropped
"infra" (R4). --dry-run runs nothing, calls nothing, writes nothing: it prints the planned order.
OD-2 (owner's Mac, no spend): --runner local runs without containers on the pinned toolchain, offline
runs under sandbox-exec; --window and --max-load keep runs to idle time, waiting only between PRs.
OD-9 defaults: --runner local, --toolchain ~/wf-study-toolchain, --window 22:00-08:00, --max-load 2.0.
"""
import argparse
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "harvest")]
import harvest  # noqa: E402
import install_plan  # noqa: E402
import run_b  # noqa: E402
import studylib as S  # noqa: E402

UNTIL = "2027-01-03T23:59:59Z"  # protocol §8 R2
SECONDARY_AFTER = "2027-01-02T12:00:00Z"  # protocol §8 R3
INSTALL_TIMEOUT = 600
RUN_TIMEOUT = 1800  # 900 s budget plus the R4 hard kill
TOOL_ARGS = ["--format", "json", "--budget", "900", "--concurrency", "4"]


class InfraError(Exception):
    """VM, disk, network or container-engine failure: retried once, then the PR is dropped 'infra'."""


class Result:
    def __init__(self, rc, out="", err="", wall=0.0, timed_out=False):
        self.rc, self.out, self.err, self.wall, self.timed_out = rc, out, err, wall, timed_out


class DockerRunner:
    """One container per call: --rm, 4 CPUs, 14 GB, the given mounts, network on or off.
    Works with any docker CLI, including colima on the owner's Mac (OD-2)."""

    kind = "container"

    def __init__(self, docker="docker", cpus="4", memory="14g"):
        self.docker, self.cpus, self.memory = docker, cpus, memory

    def layout(self, wd, tool):
        return {"work": "/work", "out": "/out", "tool": "/tool", "install": ["/opt/study/install.sh"],
                "mounts": {str(wd): ("/work", "rw"), str(Path(wd) / "out"): ("/out", "rw"),
                           str(Path(tool).parent): ("/tool", "ro")}}

    def run(self, image, mounts, args, network, timeout, wd=None):
        name = "wf-study-" + hashlib.sha256(f"{time.time()}{args}".encode()).hexdigest()[:12]
        cmd = [self.docker, "run", "--rm", "--name", name, "--cpus", self.cpus, "--memory", self.memory]
        if not network:
            cmd += ["--network", "none"]
        for host, (cont, mode) in sorted(mounts.items()):
            cmd += ["-v", f"{host}:{cont}:{mode}"]
        t0 = time.time()
        try:
            p = subprocess.run(cmd + [image] + list(args), capture_output=True, text=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            subprocess.run([self.docker, "kill", name], capture_output=True)
            return Result(None, wall=time.time() - t0, timed_out=True)
        if p.returncode in (125, 126, 127):  # docker itself failed, not the command
            raise InfraError(f"docker exit {p.returncode}: {p.stderr[-300:]}")
        return Result(p.returncode, p.stdout, p.stderr, time.time() - t0)


SANDBOX_PROFILE = """(version 1)
(allow default)
(deny network-outbound (remote ip))
(allow network-outbound (remote ip "localhost:*"))
"""


class LocalRunner:
    """No-container mode (OD-2): the same commands on the host, with the pinned toolchain from
    study/runner/toolchain.sh (Node 24.24.0 and 22.24.0, uv 0.13.14, Python 3.10-3.13 managed by uv).

    - Environment built from scratch: PATH (toolchain first), HOME and TMPDIR inside the PR's work dir,
      shared package caches under the toolchain dir. No GitHub or agent tokens, nothing else inherited.
    - Network off = macOS `sandbox-exec` with a profile that denies outbound IP traffic except loopback,
      so test servers on localhost still work (like `docker run --network none`). Where sandbox-exec is
      missing the run is refused unless allow_unisolated is set, and the manifest records it.
    - Timeout: the whole process group is killed.
    """

    kind = "local"

    def __init__(self, toolchain, sandbox_exec="/usr/bin/sandbox-exec", allow_unisolated=False):
        self.toolchain = Path(toolchain)
        self.sandbox_exec = sandbox_exec if sandbox_exec and Path(sandbox_exec).exists() else None
        self.allow_unisolated = allow_unisolated

    def layout(self, wd, tool):
        wd = Path(wd)
        return {"work": str(wd), "out": str(wd / "out"), "tool": str(Path(tool).parent),
                "install": ["bash", str(HERE.parent / "containers" / "install.sh")], "mounts": {}}

    def env(self, wd):
        tc = self.toolchain
        home = Path(wd) / "home"
        (home / "tmp").mkdir(parents=True, exist_ok=True)
        return {"PATH": f"{tc / 'node24' / 'bin'}:{tc / 'uv'}:/usr/bin:/bin:/usr/sbin:/sbin", "HOME": str(home),
                "TMPDIR": str(home / "tmp"), "LANG": "en_US.UTF-8", "TZ": "UTC", "CI": "1",
                "NODE22_BIN": str(tc / "node22" / "bin"), "INSTALL_PLAN_PY": str(HERE / "install_plan.py"),
                "npm_config_cache": str(tc / "cache" / "npm"), "npm_config_update_notifier": "false",
                "COREPACK_HOME": str(tc / "cache" / "corepack"), "COREPACK_ENABLE_DOWNLOAD_PROMPT": "0",
                "UV_CACHE_DIR": str(tc / "cache" / "uv"), "UV_PYTHON_INSTALL_DIR": str(tc / "python"),
                "UV_PYTHON_DOWNLOADS": "never", "UV_PYTHON_PREFERENCE": "only-managed",
                "PIP_DISABLE_PIP_VERSION_CHECK": "1"}

    def command(self, args, network, wd):
        if network:
            return list(args)
        if self.sandbox_exec:
            profile = Path(wd) / "home" / "offline.sb"
            profile.parent.mkdir(parents=True, exist_ok=True)
            profile.write_text(SANDBOX_PROFILE)
            return [self.sandbox_exec, "-f", str(profile), *args]
        if self.allow_unisolated:
            return list(args)
        raise InfraError("no network isolation available (sandbox-exec missing); refusing an offline run")

    def run(self, image, mounts, args, network, timeout, wd=None):
        wd = Path(wd)
        cmd = self.command(args, network, wd)
        t0 = time.time()
        p = subprocess.Popen(cmd, cwd=str(wd), env=self.env(wd), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             text=True, start_new_session=True)
        try:
            out, err = p.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(p.pid, 9)
            p.communicate()
            return Result(None, wall=time.time() - t0, timed_out=True)
        return Result(p.returncode, out, err, time.time() - t0)


def parse_window(w):
    """"22:00-08:00" -> (1320, 480) minutes; None stays None."""
    if not w:
        return None
    m = re.fullmatch(r"(\d\d):(\d\d)-(\d\d):(\d\d)", w)
    if not m:
        raise SystemExit(f"driver: --window must look like 22:00-08:00, got {w!r}")
    h1, m1, h2, m2 = map(int, m.groups())
    return h1 * 60 + m1, h2 * 60 + m2


def slug(key):
    return re.sub(r"[^A-Za-z0-9._-]", "_", key)


def iso_now(clock):
    return datetime.fromtimestamp(clock(), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class Journal:
    def __init__(self, path, write=True):
        self.path, self.write = Path(path), write
        self.records = []
        if self.path.exists():
            lines = self.path.read_text().splitlines()
            for i, line in enumerate(lines):
                try:
                    self.records.append(json.loads(line))
                except ValueError:
                    if i != len(lines) - 1:
                        raise SystemExit(f"driver: {self.path} is corrupt at line {i + 1}")
                    if write:
                        self.path.write_text("".join(json.dumps(r, sort_keys=True) + "\n" for r in self.records))

    def keys(self):
        return {r["key"] for r in self.records}

    def append(self, rec):
        self.records.append(rec)
        if not self.write:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open("a") as f:
            f.write(json.dumps(rec, sort_keys=True) + "\n")
            f.flush()
            os.fsync(f.fileno())


class Driver:
    def __init__(self, results, work, runner, gh, tool, images, study_seed, devs=frozenset(),
                 clone_url="https://github.com/{repo}.git", until=UNTIL, secondary_after=SECONDARY_AFTER,
                 clock=time.time, log=lambda m: None, dry_run=False, window=None, max_load=None,
                 sleep=time.sleep, loadavg=os.getloadavg):
        self.results, self.work = Path(results), Path(work)
        self.runner, self.gh, self.tool, self.images = runner, gh, Path(tool), images
        self.seed, self.devs, self.clone_url = study_seed, devs, clone_url
        self.until, self.secondary_after = S.parse_ts(until), S.parse_ts(secondary_after)
        self.clock, self.log, self.dry = clock, log, dry_run
        self.window, self.max_load, self.sleep, self.loadavg = parse_window(window), max_load, sleep, loadavg
        self.journal = Journal(self.results / "prs.jsonl", write=not dry_run)
        self.tool_sha = None if dry_run else hashlib.sha256(self.tool.read_bytes()).hexdigest()

    # ------------------------------------------------------------------ bookkeeping
    def analyzed(self, group=None, stratum=None, kind="primary"):
        return [r for r in self.journal.records if not r.get("dropped") and r.get("kind") == kind
                and (group is None or r["group"] == group) and (stratum is None or r.get("stratum") == stratum)]

    def control_resolved(self, agent_key):
        return any(r.get("matchedTo") == agent_key and (not r.get("dropped") or r["dropped"] == "no-match")
                   for r in self.journal.records)

    def past(self, ts):
        return datetime.fromtimestamp(self.clock(), tz=timezone.utc) > ts

    def idle(self):
        """OD-2: start a PR only inside the run window (local time) and below the load ceiling."""
        if self.window:
            now = datetime.fromtimestamp(self.clock())
            m = now.hour * 60 + now.minute
            a, b = self.window
            if not (a <= m < b if a < b else (m >= a or m < b)):
                return False
        return self.max_load is None or self.loadavg()[0] <= self.max_load

    def wait_idle(self):
        """Sleep between PRs (never inside one) until idle. False if the deadline passes first."""
        if self.dry:
            return not self.past(self.until)
        while not self.idle():
            if self.past(self.until):
                return False
            self.sleep(60)
        return not self.past(self.until)

    # ------------------------------------------------------------------ main loop
    def run(self, candidates, controls):
        primary = S.processing_queue([c for c in candidates if c["kind"] == "primary"], self.seed)
        secondary = S.processing_queue([c for c in candidates if c["kind"] == "secondary"], self.seed)
        plan = []
        for c in primary:
            if self.past(self.until):
                self.log("deadline reached (R2)")
                break
            done = self.journal.keys()
            if c["key"] not in done:
                if len(self.analyzed("agent", c["stratum"])) >= S.QUOTAS[c["stratum"]]:
                    continue  # quota met: the rest of this stratum is never attempted
                if not S.caps_allow(c, self.analyzed("agent")):
                    self.journal.append(self.base_record(c, "agent", dropped="cap"))
                    plan.append({"action": "skip-cap", "key": c["key"]})
                    continue
                plan.append({"action": "run", "group": "agent", "key": c["key"], "seed": self.pr_seed(c)})
                if not self.wait_idle():
                    break
                self.journal.append(self.process(c, "agent") if not self.dry else self.base_record(c, "agent"))
            rec = next(r for r in reversed(self.journal.records) if r["key"] == c["key"])
            if rec.get("dropped") or self.control_resolved(c["key"]):
                continue
            while len(self.analyzed("control")) < S.CONTROL_QUOTA and not self.past(self.until):
                if self.dry:
                    pool = [x for x in controls if x["repo"] == c["repo"]]
                    plan.append({"action": "match-control", "for": c["key"], "frameCandidates": len(pool)})
                    break
                used = {r["key"] for r in self.journal.records if r["group"] == "control"}
                ctl = harvest.next_control(self.gh, rec, controls, used, self.seed, self.devs)
                if ctl is None:
                    self.journal.append({"key": f"nomatch:{c['key']}", "repo": c["repo"], "group": "control",
                                         "kind": "primary", "stratum": "control", "dropped": "no-match",
                                         "matchedTo": c["key"]})
                    break
                # same repo as the agent PR, so the repo's language and stars carry over (SA3, SA7)
                if not self.wait_idle():
                    break
                crec = self.process({**ctl, "stratum": "control", "kind": "primary", "language": rec.get("language"),
                                     "stars": rec.get("stars")}, "control")
                crec["matchedTo"] = c["key"]
                self.journal.append(crec)
                if not crec.get("dropped"):
                    break
        primary_full = all(len(self.analyzed("agent", s)) >= q for s, q in S.QUOTAS.items())
        if secondary and (primary_full or self.past(self.secondary_after)):
            for c in secondary:
                if self.past(self.until) or len(self.analyzed("agent", kind="secondary")) >= S.SECONDARY_QUOTA:
                    break
                if c["key"] in self.journal.keys():
                    continue
                plan.append({"action": "run", "group": "agent", "key": c["key"], "kind": "secondary"})
                if not self.wait_idle():
                    break
                self.journal.append(self.process(c, "agent") if not self.dry else self.base_record(c, "agent"))
        return plan

    def pr_seed(self, c):
        return S.pr_seed(self.seed, c["repo"], c["number"])

    def base_record(self, c, group, dropped=None):
        return {"key": c["key"], "repo": c["repo"], "number": c["number"], "group": group,
                "stratum": c.get("stratum") if group == "agent" else "control", "kind": c.get("kind", "primary"),
                "agent": c.get("agent"), "agentCommitShare": c.get("agentCommitShare"), "mergedAt": c.get("mergedAt"),
                "stars": c.get("stars"), "language": c.get("language"), "sourceLines": c.get("sourceLines"),
                "baseSha": c.get("baseSha"), "headSha": c.get("headSha"), "seed": self.pr_seed(c),
                "dropped": dropped, "wallA": None, "a": None, "n": None, "b": None}

    # ------------------------------------------------------------------ one PR
    def process(self, c, group):
        for attempt in (1, 2):
            try:
                rec = self.attempt(c, group)
                rec["attempts"] = attempt
                return rec
            except InfraError as e:
                self.log(f"{c['key']}: infrastructure failure on attempt {attempt}: {e}")
            finally:  # clones and node_modules of every attempt, analyzed or dropped, are removed
                shutil.rmtree(self.work / slug(c["key"]), ignore_errors=True)
        rec = self.base_record(c, group, dropped="infra")
        rec["attempts"] = 2
        return rec

    def attempt(self, c, group):
        rec = self.base_record(c, group)
        times = {}
        wd = self.work / slug(c["key"])
        if wd.exists():
            shutil.rmtree(wd)  # anything here is from an interrupted attempt: redo from scratch
        (wd / "out").mkdir(parents=True)
        repo = wd / "repo"
        t = self.clock()
        why = self.fetch(c, repo)
        times["fetch"] = round(self.clock() - t, 3)
        if why:
            return {**rec, "dropped": why, "manifest": {"times": times}}
        merge_base = self.git(repo, "merge-base", c["baseSha"], c["headSha"]).strip()
        head_ts = int(self.git(repo, "show", "-s", "--format=%ct", c["headSha"]).strip())
        head_date = datetime.fromtimestamp(head_ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        plan = install_plan.plan(repo, head_date)
        manifest = {"times": times, "toolSha256": self.tool_sha, "mergeBase": merge_base, "plan": plan,
                    "runner": getattr(self.runner, "kind", "container")}
        if plan["drop"]:
            return {**rec, "dropped": plan["drop"], "manifest": manifest}
        image = self.images.get(plan["runtime"]) if self.images else None
        manifest["image"] = image
        with_scripts = False
        why = self.install(image, wd, head_date, with_scripts, manifest)
        if why:
            return {**rec, "dropped": why, "manifest": manifest}
        rng = f"{merge_base}...{c['headSha']}"
        a, why, res_a = self.tool_run(image, wd, rng, self.pr_seed(c), "a", [], manifest)
        if why in ("WF-E306",) and plan["runtime"] == "node":  # red baseline: retry once with install scripts
            with_scripts = True
            why = self.install(image, wd, head_date, with_scripts, manifest)
            if not why:
                a, why, res_a = self.tool_run(image, wd, rng, self.pr_seed(c), "a", [], manifest)
        manifest["installScripts"] = with_scripts
        if why:
            return {**rec, "dropped": why, "manifest": manifest}
        rec["wallA"] = round(res_a.wall, 3)
        out = {"a": a}
        if c.get("kind", "primary") == "primary":
            n, why, _ = self.tool_run(image, wd, rng, self.pr_seed(c), "n", ["--no-bail"], manifest)
            if why:
                return {**rec, "dropped": f"run-n:{why}", "manifest": manifest}
            out["n"] = n
            sha_b, reverted = run_b.make_run_b(repo, merge_base, c["headSha"], str(wd / "out" / "a.json"))
            manifest["runB"] = {"commit": sha_b, "reverted": len(reverted)}
            b, why, _ = self.tool_run(image, wd, f"{merge_base}...{sha_b}", self.pr_seed(c), "b", [], manifest)
            if why:
                return {**rec, "dropped": f"run-b:{why}", "manifest": manifest}
            out["b"] = b
        dest = self.results / "reports" / slug(c["key"])
        dest.mkdir(parents=True, exist_ok=True)
        for tag, path in out.items():
            tmp = dest / f".{tag}.json.tmp"
            shutil.copyfile(path, tmp)
            os.replace(tmp, dest / f"{tag}.json")
            rec[tag] = str((dest / f"{tag}.json").relative_to(self.results))
        rec["manifest"] = manifest
        return rec

    def git(self, repo, *args):
        p = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True,
                           env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
        if p.returncode:
            raise subprocess.CalledProcessError(p.returncode, args, p.stdout, p.stderr)
        return p.stdout

    def fetch(self, c, repo):
        url = self.clone_url.format(repo=c["repo"])
        env = {k: v for k, v in os.environ.items() if not k.startswith(("GITHUB_TOKEN", "GH_TOKEN"))}
        env["GIT_TERMINAL_PROMPT"] = "0"
        p = subprocess.run(["git", "clone", "-q", "--filter=blob:none", "--no-checkout", url, str(repo)],
                           capture_output=True, text=True, env=env)
        if p.returncode:
            raise InfraError(f"clone failed: {p.stderr[-200:]}")
        for ref in (f"pull/{c['number']}/head", c["baseSha"]):  # the base is usually reachable already
            subprocess.run(["git", "-C", str(repo), "fetch", "-q", "origin", ref], capture_output=True, env=env)
        for sha in (c["baseSha"], c["headSha"]):
            if subprocess.run(["git", "-C", str(repo), "cat-file", "-e", f"{sha}^{{commit}}"], capture_output=True).returncode:
                return "unfetchable"
        self.git(repo, "-c", "advice.detachedHead=false", "checkout", "-q", "--detach", c["headSha"])
        return None

    def install(self, image, wd, head_date, with_scripts, manifest):
        lay = self.runner.layout(wd, self.tool)
        args = [*lay["install"], f"{lay['work']}/repo", head_date] + (["--with-scripts"] if with_scripts else [])
        t = self.clock()
        r = self.runner.run(image, lay["mounts"], args, network=True, timeout=INSTALL_TIMEOUT, wd=wd)
        manifest["times"]["install" + ("-scripts" if with_scripts else "")] = round(self.clock() - t, 3)
        manifest["installLogSha256"] = hashlib.sha256((r.out + r.err).encode()).hexdigest()
        if r.timed_out:
            return "install-timeout"
        if r.rc == 10:
            m = re.search(r"^drop: (\S+)", r.out, re.M)
            return m.group(1) if m else "install"
        return "install" if r.rc else None

    def tool_run(self, image, wd, rng, seed, tag, extra, manifest):
        lay = self.runner.layout(wd, self.tool)
        q = shlex.quote
        tooldir = f"{lay['work']}/.wf-tool"  # per PR, outside the repo; never shared between runs
        cmd = ["node", f"{tooldir}/package/bin/wouldfail.cjs", rng, *TOOL_ARGS, "--seed", str(seed), *extra]
        script = (f"mkdir -p {q(tooldir)} && tar -xzf {q(lay['tool'] + '/' + self.tool.name)} -C {q(tooldir)} && "
                  f"cd {q(lay['work'] + '/repo')} && {shlex.join(cmd)} > {q(lay['out'] + '/' + tag + '.json')}")
        r = self.runner.run(image, lay["mounts"], ["bash", "-c", script], network=False, timeout=RUN_TIMEOUT, wd=wd)
        manifest["times"][f"run-{tag}"] = round(r.wall, 3)
        path = wd / "out" / f"{tag}.json"
        if r.timed_out:
            return None, "run-timeout", r
        try:
            rep = json.loads(path.read_text())
        except (OSError, ValueError):
            return None, "tool-crash", r
        err = (rep.get("summary") or {}).get("error")
        if err:
            return None, err.get("code") or "cannot-measure", r
        return path, None, r


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--candidates", required=True)
    ap.add_argument("--controls", required=True)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--study-randomness")
    g.add_argument("--beacon-file")
    ap.add_argument("--tool", required=True, help="frozen wouldfail tarball (npm pack)")
    ap.add_argument("--runner", choices=("docker", "local"), default="local",
                    help="docker (also colima) or local: no containers, pinned toolchain, sandbox-exec offline")
    ap.add_argument("--toolchain", default=str(Path.home() / "wf-study-toolchain"),
                    help="local runner: the directory made by study/runner/toolchain.sh (default ~/wf-study-toolchain)")
    ap.add_argument("--image-node")
    ap.add_argument("--image-py")
    ap.add_argument("--window", default="22:00-08:00",
                    help="start PRs only in this local-time window (OD-9 default 22:00-08:00; 'none' to disable)")
    ap.add_argument("--max-load", type=float, default=2.0,
                    help="start a PR only when the 1-minute load average is at most this (default 2.0; 0 disables)")
    ap.add_argument("--work", required=True)
    ap.add_argument("--results", required=True)
    ap.add_argument("--until", default=UNTIL)
    ap.add_argument("--secondary-after", default=SECONDARY_AFTER)
    ap.add_argument("--dry-run", action="store_true", help="print the planned order; run, call and write nothing")
    a = ap.parse_args(argv)
    if a.beacon_file:
        seed = S.seed_from_randomness(S.check_drand_beacon(json.loads(Path(a.beacon_file).read_text()), S.STUDY_ROUND))
    else:
        seed = S.seed_from_randomness(a.study_randomness)
    read = lambda p: [json.loads(x) for x in Path(p).read_text().splitlines() if x.strip()]  # noqa: E731
    gh = None
    if not a.dry_run:
        from ghclient import ReadOnlyGitHub
        gh = ReadOnlyGitHub(token=os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN"))
    if a.runner == "docker":
        if not (a.image_node and a.image_py):
            ap.error("--runner docker needs --image-node and --image-py")
        runner, images = DockerRunner(), {"node": a.image_node, "python": a.image_py}
    else:
        if not a.toolchain:
            ap.error("--runner local needs --toolchain")
        runner, images = LocalRunner(a.toolchain), None
    d = Driver(a.results, a.work, runner, gh, a.tool, images, seed,
               devs=harvest.dev_repos(), until=a.until, secondary_after=a.secondary_after,
               log=lambda m: print(m, file=sys.stderr), dry_run=a.dry_run,
               window=None if a.window in ("", "none") else a.window, max_load=a.max_load or None)
    plan = d.run(read(a.candidates), read(a.controls))
    if a.dry_run:
        for step in plan:
            print(json.dumps(step, sort_keys=True))
    print(json.dumps({"analyzed": {"agent": len(d.analyzed("agent")), "control": len(d.analyzed("control")),
                                   "secondary": len(d.analyzed("agent", kind="secondary"))},
                      "records": len(d.journal.records), "dryRun": a.dry_run}, sort_keys=True), file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
