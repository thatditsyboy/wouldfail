"""Whether the breaks wouldfail makes in real Python code compile (TC-MUT-098).

Every break on every line of every file, compiled by the running interpreter. Nothing is run and
nothing is written. The JS/TS half is js.mjs beside this file.

    python -I bench/valid-breaks/py.py <checkout> <seconds> <dir>...

Files are taken in a fixed order that is spread over the tree, so a time limit still samples all of
it. One line per directory, then every invalid break.
"""

import importlib.util
import os
import sys
import time
import warnings

SKIPPED = {"node_modules", ".git", "site-packages", "__pycache__", ".venv", "venv"}
MAX_BYTES = 80_000


def load_helper(checkout):
    path = os.path.join(checkout, "python", "wouldfail_helper.py")
    spec = importlib.util.spec_from_file_location("wouldfail_helper", path)
    helper = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = helper
    spec.loader.exec_module(helper)
    return helper


def sources(root):
    found = []
    for folder, folders, names in os.walk(root):
        folders[:] = [f for f in folders if f not in SKIPPED]
        found += [os.path.join(folder, n) for n in names if n.endswith(".py")]
    return sorted(found, key=lambda p: (sum(p.encode()) * 2654435761 % 2**32, p))


def sweep(helper, root, seconds):
    options = helper.Options(
        None, frozenset(helper.OPERATORS), tuple(helper.DEFAULT_SKIP_CALLS)
    )
    files = sources(root)
    until = time.monotonic() + seconds
    read, breaks, invalid = 0, 0, []
    for path in files:
        if time.monotonic() > until:
            break
        if os.path.getsize(path) > MAX_BYTES:
            continue
        try:
            with open(path, "rb") as handle:
                source, mutants, _ = helper.generate(handle.read(), path, options, True)
        except helper.SkipFile:
            continue
        read += 1
        breaks += len(mutants)
        for m in mutants:
            if m.status == "invalid":
                line = source.data[: m.start].count(b"\n") + 1
                invalid.append(f"{m.operator} {m.original!r} -> {m.replacement!r}, {path}:{line}")
    print(f"{root}: {read} of {len(files)} files, {breaks} breaks, invalid {len(invalid)}")
    for text in invalid:
        print(f"  {text}")


def main():
    checkout, seconds, *roots = sys.argv[1:]
    warnings.simplefilter("ignore")
    helper = load_helper(os.path.abspath(checkout))
    print(f"Python {sys.version.split()[0]}")
    for root in roots:
        sweep(helper, root, float(seconds))


if __name__ == "__main__":
    main()
