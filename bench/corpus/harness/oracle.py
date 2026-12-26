#!/usr/bin/env python3
"""Validate ground truth with hand-written probe mutants (probes.json).

For each probe: apply one textual mutation to a fresh clone of the fixture's agent-pr
branch, run the fixture's FULL test command with a hard timeout, classify the result as
killed / survived / timeout, restore the file. Prints mismatches; exit 1 if any.
Usage: python3 -I harness/oracle.py [fixture ...]
"""
import json, os, signal, subprocess, sys, time
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
WORK = Path(os.environ.get("BENCH_WORK", HERE.parent / "work"))
CMDS = {
    "fx-vitest-ts": ["node_modules/.bin/vitest", "run", "--bail=1"],
    "fx-jest-js": ["node_modules/.bin/jest", "--ci", "--bail"],
    "fx-pytest-py": [".venv/bin/python", "-m", "pytest", "-q", "-x", "-p", "no:cacheprovider"],
}
TIMEOUT = float(os.environ.get("ORACLE_TIMEOUT", "20"))


def reap(pgid):
    # The group outlives its leader: `jest --bail` exits without ending its workers, and a worker
    # stuck in an infinite-loop probe then spins on as an orphan. Kill the whole group every time.
    try:
        os.killpg(pgid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def run(cmd, cwd):
    p = subprocess.Popen(cmd, cwd=cwd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         start_new_session=True, env={**os.environ, "CI": "true"})
    try:
        rc = p.wait(timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        reap(p.pid)
        p.wait()
        return None
    reap(p.pid)
    return rc


def main():
    probes = json.loads((HERE / "probes.json").read_text())
    fixtures = sys.argv[1:] or [k for k in probes if not k.startswith("_")]
    bad = 0
    results = {}
    for fx in fixtures:
        repo = WORK / f"oracle-{fx}"
        subprocess.run([str(HERE / "harness/prep.sh"), fx, "agent-pr", str(repo)], check=True)
        assert run(CMDS[fx], repo) == 0, f"{fx}: baseline red"
        results[fx] = []
        for f, line, find, repl, expect in probes[fx]:
            path = repo / f
            orig = path.read_text()
            lines = orig.split("\n")
            assert find in lines[line - 1], f"{fx} {f}:{line} has no {find!r}: {lines[line-1]!r}"
            lines[line - 1] = lines[line - 1].replace(find, repl, 1)
            path.write_text("\n".join(lines))
            t = time.time()
            rc = run(CMDS[fx], repo)
            dt = time.time() - t
            path.write_text(orig)
            got = "timeout" if rc is None else ("survived" if rc == 0 else "killed")
            ok = got == expect
            bad += not ok
            results[fx].append({"file": f, "line": line, "mutant": f"{find} -> {repl}", "expect": expect, "got": got, "s": round(dt, 1)})
            print(f"{'OK ' if ok else 'BAD'} {fx} {f}:{line} {find!r}->{repl!r} expect={expect} got={got} ({dt:.1f}s)", flush=True)
        dirty = subprocess.run(["git", "-C", str(repo), "status", "--porcelain"], capture_output=True, text=True).stdout
        assert not dirty.strip(), dirty
    (WORK / "oracle-results.json").write_text(json.dumps(results, indent=1))
    print(f"\n{sum(len(v) for v in results.values())} probes, {bad} mismatches")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
