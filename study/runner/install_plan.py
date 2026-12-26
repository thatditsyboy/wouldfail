#!/usr/bin/env python3
"""Install plan for one PR checkout (plan/study/protocol.md §4 step 4). Stdlib only, Python >= 3.9.

  install_plan.py <repo-dir> --head-date <ISO> [--with-scripts]    prints the plan as JSON

Pure decision logic, so it is tested on the host; study/containers/install.sh executes the plan
inside the container with the network on and a 10 minute cap. Plan keys:
  runtime    "node" | "python" | null
  node       "22" | "24"           (JS: repo pin or engines if satisfiable, else 24)
  python     "3.10".."3.13"         (highest allowed by requires-python, else 3.12)
  steps      commands that must all succeed, in order
  tryInOrder alternatives; the first that succeeds wins (Python without a lockfile)
  drop       null, or the protocol drop reason ("no-lockfile", "no-manifest", "unsupported-package-manager")
"""
import argparse
import json
import re
import sys
from datetime import datetime, timedelta
from pathlib import Path

NODE_VERSIONS = {"24": (24, 24, 0), "22": (22, 24, 0)}  # the container's Node builds (study/containers/Dockerfile)
PYTHONS = ("3.13", "3.12", "3.11", "3.10")
LTS = {"argon": 4, "boron": 6, "carbon": 8, "dubnium": 10, "erbium": 12, "fermium": 14, "gallium": 16,
       "hydrogen": 18, "iron": 20, "jod": 22, "krypton": 24}


def parse_ver(s):
    parts = [p for p in re.split(r"[.]", s.strip().lstrip("v=")) if p not in ("", "x", "X", "*")]
    nums = [int(p) for p in parts if p.isdigit()]
    return tuple(nums)


def _cmp(v, op, want):
    w = want + (0,) * (3 - len(want))
    if op in (">=", ">", "<=", "<", "="):
        return {">=": v >= w, ">": v > w, "<=": v <= w, "<": v < w, "=": v[:len(want)] == want}[op]
    if op == "^":
        return v >= w and v[0] == want[0] if want[0] else v[:2] == want[:2]
    if op == "~":
        return v >= w and v[:2] == (want + (0,))[:2] if len(want) > 1 else v[0] == want[0]
    return v[:len(want)] == want  # bare "20", "20.x"


def satisfies(version, rng):
    """Enough of npm semver for engines.node: ||, space-separated comparators, ^ ~ >= > <= < = x-ranges, a - b."""
    for alt in rng.split("||"):
        alt = alt.strip()
        if alt in ("", "*", "x"):
            return True
        m = re.match(r"^(\S+)\s+-\s+(\S+)$", alt)
        if m:
            if version >= parse_ver(m.group(1)) + (0,) * 3 and version[:len(parse_ver(m.group(2)))] <= parse_ver(m.group(2)):
                return True
            continue
        ok = True
        for comp in re.findall(r"(>=|<=|>|<|=|\^|~)?\s*(v?[\dxX*]+(?:\.[\dxX*]+){0,2})", alt):
            op, ver = comp
            want = parse_ver(ver)
            if not want:
                continue
            if not _cmp(version, op or "", want):
                ok = False
                break
        if ok:
            return True
    return False


def node_major(repo):
    for name in (".nvmrc", ".node-version"):
        f = repo / name
        if f.exists():
            raw = f.read_text().strip().lower()
            if raw.startswith("lts/"):
                major = LTS.get(raw[4:], 24)
            else:
                nums = parse_ver(raw)
                major = nums[0] if nums else 24
            return ("22" if major <= 22 else "24"), f"{name}={raw}"
    try:
        engines = (json.loads((repo / "package.json").read_text()).get("engines") or {}).get("node")
    except (OSError, ValueError):
        engines = None
    if engines:
        for major in ("24", "22"):
            if satisfies(NODE_VERSIONS[major], engines):
                return major, f"engines={engines}"
        return "24", f"engines={engines} (unsatisfiable; 24)"
    return "24", "default"


def python_version(repo):
    try:
        text = (repo / "pyproject.toml").read_text()
    except OSError:
        return "3.12", "default"
    m = re.search(r'^\s*requires-python\s*=\s*["\']([^"\']+)["\']', text, re.M)
    if not m:
        return "3.12", "default"
    spec = m.group(1)
    for py in PYTHONS:
        v = tuple(int(x) for x in py.split("."))
        ok = True
        for op, ver in re.findall(r"(~=|==|!=|>=|<=|>|<)\s*([\d.*]+)", spec):
            w = tuple(int(x) for x in ver.replace(".*", "").split(".") if x)[:2]
            w2 = w + (0,) * (2 - len(w))
            test = {">=": v >= w2, ">": v > w2, "<=": v <= w2, "<": v < w2, "==": v[:len(w)] == w,
                    "!=": v[:len(w)] != w, "~=": v >= w2 and v[0] == w2[0]}[op]
            ok &= test
        if ok:
            return py, f"requires-python={spec}"
    return "3.12", f"requires-python={spec} (unsatisfiable; 3.12)"


def plan(repo, head_date, with_scripts=False):
    repo = Path(repo)
    exclude_newer = (datetime.strptime(head_date[:19], "%Y-%m-%dT%H:%M:%S") + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    out = {"runtime": None, "node": None, "python": None, "steps": [], "tryInOrder": [], "drop": None, "why": []}
    if (repo / "package.json").exists():
        out["runtime"] = "node"
        out["node"], why = node_major(repo)
        out["why"].append(why)
        ign = [] if with_scripts else ["--ignore-scripts"]
        if (repo / "bun.lockb").exists() or (repo / "bun.lock").exists():
            out["drop"] = "unsupported-package-manager"
        elif (repo / "pnpm-lock.yaml").exists():
            out["steps"] = [["corepack", "pnpm", "install", "--frozen-lockfile", *ign]]
        elif (repo / "yarn.lock").exists():
            berry = (repo / ".yarnrc.yml").exists() or "__metadata:" in (repo / "yarn.lock").read_text()[:2000]
            out["steps"] = ([["corepack", "yarn", "install", "--immutable", *([] if with_scripts else ["--mode=skip-build"])]]
                            if berry else [["corepack", "yarn", "install", "--frozen-lockfile", *ign]])
        elif (repo / "package-lock.json").exists() or (repo / "npm-shrinkwrap.json").exists():
            out["steps"] = [["npm", "ci", "--no-audit", "--no-fund", *ign]]
        else:
            out["drop"] = "no-lockfile"
        return out
    py_markers = ["pyproject.toml", "setup.py", "setup.cfg"] + sorted(p.name for p in repo.glob("requirements*.txt"))
    if any((repo / m).exists() for m in py_markers):
        out["runtime"] = "python"
        out["python"], why = python_version(repo)
        out["why"].append(why)
        if (repo / "uv.lock").exists():
            out["steps"] = [["uv", "sync", "--all-extras", "--frozen", "--python", out["python"]]]
            return out
        out["why"].append(f"no uv.lock: resolved with --exclude-newer {exclude_newer}")
        out["steps"] = [["uv", "venv", "--python", out["python"], ".venv"]]
        pip = ["uv", "pip", "install", "--python", ".venv/bin/python", "--exclude-newer", exclude_newer]
        alts = []
        if (repo / "pyproject.toml").exists() or (repo / "setup.py").exists() or (repo / "setup.cfg").exists():
            alts += [pip + ["-e", ".[test]"], pip + ["-e", ".[dev]"]]
        reqs = sorted(p.name for p in repo.glob("requirements*.txt"))
        if reqs:
            extra = ["-e", "."] if (repo / "pyproject.toml").exists() or (repo / "setup.py").exists() else []
            alts.append(pip + [x for r in reqs for x in ("-r", r)] + extra)
        out["tryInOrder"] = alts
        return out
    out["drop"] = "no-manifest"
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("repo")
    ap.add_argument("--head-date", required=True)
    ap.add_argument("--with-scripts", action="store_true")
    a = ap.parse_args(argv)
    print(json.dumps(plan(a.repo, a.head_date, a.with_scripts), sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
