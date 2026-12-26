"""wouldfail pytest plugin (02 §2.6, §2.7, §2.9.2): probe, results, load proof and selection.

Stdlib only, and it never imports pytest itself, so it loads on every supported pytest (7.4+).
The CLI copies this file to ``<run root>/py/<random>.py`` and loads it with ``-p <random>``
(a neutral name, AI T12). Its settings come from ``<random>.json`` next to the copy, so no
environment variable or argv token names the tool (TC-SEL-023):

    {
      "out": "/abs/results.json",          # where the results are written (required)
      "trace": {"/abs/file.py": [3, 4]},   # probe mode: target files and site lines, or null
      "select": ["tests/test_a.py::t"],    # run only these node IDs, or null for all
      "loaded": "/abs/mutated.py",         # load proof for this file, or null
      "marker": "/abs/loaded.marker"       # written the moment the load is proven, or null
    }

The marker matters when the mutant kills the interpreter after loading (no results file): the
executor still knows the mutated code ran, so a crash is a kill, not an invalid run (02 §2.8).

Results (02 §2.9.2), written once at session end, atomically:

    {"version": 1, "collected": n, "items": [...], "outcomes": [...], "loaded": bool | null,
     "exitstatus": n, "hits": {...} | null}

``outcomes`` keep execution order, so the first failure is ``killedBy``. With exit status 0, a passed
test whose call did not pass or whose teardown was not reached is left out. ``hits`` maps a traced
file to its site lines and, per line, the node IDs that reached it, the collectors that reached it
while importing (module-level code), and whether any hit had no owner (session start-up).

The plugin runs inside the project's own process, so a project module named like a stdlib module
(a ``json.py`` at an import root) could forge its results (interim review M1). It therefore
imports nothing lazily: ``json`` is replaced by the small codec below, and it refuses to load if
``os`` or ``threading`` did not come from the standard library. The executor also cross-checks the
results with the process exit status (``src/runners/pytest.ts``).
"""

from __future__ import annotations

import os
import sys
import threading

TYPE_CHECKING = False
if TYPE_CHECKING:
    from collections.abc import Callable
    from types import FrameType
    from typing import Any

    TraceFn = Callable[[FrameType, str, Any], Any]

PLUGIN_PROTOCOL_VERSION = 1
MESSAGE_CAP = 2000
CodeType = type(compile("", "<x>", "exec"))
ModuleType = type(sys)


def _stdlib_dir() -> str:
    directory = getattr(sys, "_stdlib_dir", None) or os.path.dirname(os.__file__)
    return os.path.realpath(directory)


def from_stdlib(module: object) -> bool:
    origin = getattr(getattr(module, "__spec__", None), "origin", None)
    if origin in ("built-in", "frozen"):
        return True
    return isinstance(origin, str) and os.path.realpath(origin).startswith(_stdlib_dir() + os.sep)


if not (from_stdlib(os) and from_stdlib(threading)):
    raise ImportError("refusing to run: a project module shadows the standard library")


# ---- a small JSON codec, so no project module can stand in for `json` ---------------------


def dumps(value: object) -> str:
    """JSON for None, bool, int, str, list/tuple and str-keyed dicts; ASCII only, keys sorted."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, int):
        return str(int(value))
    if isinstance(value, str):
        return _quote(value)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(dumps(v) for v in value) + "]"
    if isinstance(value, dict):
        items = sorted(value.items())
        return "{" + ",".join(_quote(str(k)) + ":" + dumps(v) for k, v in items) + "}"
    raise TypeError(f"cannot encode {type(value).__name__}")


def _quote(text: str) -> str:
    out = ['"']
    for char in text:
        code = ord(char)
        if char in ('"', "\\"):
            out.append("\\" + char)
        elif 0x20 <= code < 0x7F:
            out.append(char)
        elif code > 0xFFFF:
            code -= 0x10000
            out.append(f"\\u{0xD800 + (code >> 10):04x}\\u{0xDC00 + (code & 0x3FF):04x}")
        else:
            out.append(f"\\u{code:04x}")
    out.append('"')
    return "".join(out)


class _Reader:
    """Reads the settings file: objects, arrays, strings, integers, true, false, null."""

    ESCAPES = {'"': '"', "\\": "\\", "/": "/", "b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t"}

    def __init__(self, text: str) -> None:
        self.text = text
        self.i = 0

    def fail(self) -> ValueError:
        return ValueError(f"invalid plugin settings at offset {self.i}")

    def ws(self) -> None:
        while self.i < len(self.text) and self.text[self.i] in " \t\r\n":
            self.i += 1

    def value(self) -> object:
        self.ws()
        char = self.text[self.i : self.i + 1]
        if char == "{":
            return self.obj()
        if char == "[":
            return self.arr()
        if char == '"':
            return self.string()
        for word, result in (("true", True), ("false", False), ("null", None)):
            if self.text.startswith(word, self.i):
                self.i += len(word)
                return result
        start = self.i
        if char == "-":
            self.i += 1
        while self.i < len(self.text) and self.text[self.i].isdigit():
            self.i += 1
        if self.i == start or self.text[start:self.i] == "-":
            raise self.fail()
        return int(self.text[start : self.i])

    def obj(self) -> dict[str, object]:
        self.i += 1
        out: dict[str, object] = {}
        self.ws()
        if self.text[self.i : self.i + 1] == "}":
            self.i += 1
            return out
        while True:
            self.ws()
            if self.text[self.i : self.i + 1] != '"':
                raise self.fail()
            key = self.string()
            self.ws()
            if self.text[self.i : self.i + 1] != ":":
                raise self.fail()
            self.i += 1
            out[key] = self.value()
            self.ws()
            char = self.text[self.i : self.i + 1]
            self.i += 1
            if char == "}":
                return out
            if char != ",":
                raise self.fail()

    def arr(self) -> list[object]:
        self.i += 1
        out: list[object] = []
        self.ws()
        if self.text[self.i : self.i + 1] == "]":
            self.i += 1
            return out
        while True:
            out.append(self.value())
            self.ws()
            char = self.text[self.i : self.i + 1]
            self.i += 1
            if char == "]":
                return out
            if char != ",":
                raise self.fail()

    def string(self) -> str:
        self.i += 1
        out: list[str] = []
        while True:
            if self.i >= len(self.text):
                raise self.fail()
            char = self.text[self.i]
            self.i += 1
            if char == '"':
                return "".join(out)
            if char != "\\":
                out.append(char)
                continue
            esc = self.text[self.i : self.i + 1]
            self.i += 1
            if esc == "u":
                code = int(self.text[self.i : self.i + 4], 16)
                self.i += 4
                if 0xD800 <= code < 0xDC00 and self.text.startswith("\\u", self.i):
                    low = int(self.text[self.i + 2 : self.i + 6], 16)
                    self.i += 6
                    code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)
                out.append(chr(code))
            elif esc in self.ESCAPES:
                out.append(self.ESCAPES[esc])
            else:
                raise self.fail()


def loads(text: str) -> object:
    reader = _Reader(text)
    value = reader.value()
    reader.ws()
    if reader.i != len(text):
        raise reader.fail()
    return value


def _realpath(path: str, cache: dict[str, str]) -> str:
    real = cache.get(path)
    if real is None:
        real = os.path.realpath(path)
        cache[path] = real
    return real


class Probe:
    """``sys.settrace`` probe (02 §2.6): traces only frames whose file is a target."""

    def __init__(self, targets: dict[str, list[int]]) -> None:
        self.targets = {os.path.realpath(f): frozenset(lines) for f, lines in targets.items()}
        self.real: dict[str, str] = {}
        self.lines_of: dict[str, frozenset[int] | None] = {}
        # (file, line) -> owners; an owner is ("test" | "collect" | "session", id)
        self.hits: dict[tuple[str, int], set[tuple[str, str]]] = {}
        self.owner: tuple[str, str] = ("session", "")
        self.previous: Any = None

    def _lines(self, filename: str) -> frozenset[int] | None:
        if filename in self.lines_of:
            return self.lines_of[filename]
        lines = self.targets.get(_realpath(filename, self.real))
        self.lines_of[filename] = lines
        return lines

    def trace(self, frame: FrameType, event: str, arg: Any) -> TraceFn | None:
        if event != "call":
            return None
        filename = frame.f_code.co_filename
        lines = self._lines(filename)
        if lines is None:
            return None
        real = self.real[filename]
        hits = self.hits

        def local(frame: FrameType, event: str, arg: Any) -> TraceFn | None:
            if event == "line" and frame.f_lineno in lines:
                hits.setdefault((real, frame.f_lineno), set()).add(self.owner)
            return local

        return local

    def start(self) -> None:
        self.previous = sys.gettrace()
        sys.settrace(self.trace)
        threading.settrace(self.trace)

    def stop(self) -> None:
        sys.settrace(self.previous)
        threading.settrace(self.previous)

    def result(self) -> dict[str, dict[str, dict[str, Any]]]:
        out: dict[str, dict[str, dict[str, Any]]] = {}
        for (filename, line), owners in sorted(self.hits.items()):
            out.setdefault(filename, {})[str(line)] = {
                "tests": sorted(i for k, i in owners if k == "test"),
                "collectors": sorted(i for k, i in owners if k == "collect"),
                "unattributed": any(k == "session" for k, _ in owners),
            }
        return out


class LoadProof:
    """02 §2.7: did the mutated module begin executing?

    An ``exec`` audit event carrying a code object compiled from the mutated file proves it
    started, even when it then raised at import (decision table row 11, ``load-error``). The
    ``sys.modules`` check from 02 §2.7 runs as well, at collection finish and after each report.
    """

    def __init__(self, target: str, marker: str | None = None) -> None:
        self.target = os.path.realpath(target)
        self.marker = marker
        self.real: dict[str, str] = {}
        self.loaded = False

    def _proven(self) -> None:
        self.loaded = True
        if self.marker is not None:
            with open(self.marker, "w", encoding="ascii") as handle:
                handle.write("1")

    def audit(self, event: str, args: tuple[Any, ...]) -> None:
        if self.loaded or event != "exec" or not args:
            return
        code = args[0]
        if isinstance(code, CodeType) and _realpath(code.co_filename, self.real) == self.target:
            self._proven()

    def check_modules(self) -> None:
        if self.loaded:
            return
        for module in list(sys.modules.values()):
            filename = getattr(module, "__file__", None) if isinstance(module, ModuleType) else None
            if isinstance(filename, str) and _realpath(filename, self.real) == self.target:
                self._proven()
                return


def _message(longrepr: Any) -> str | None:
    if longrepr is None:
        return None
    crash = getattr(longrepr, "reprcrash", None)
    text = getattr(crash, "message", None) if crash is not None else None
    if not isinstance(text, str):
        text = str(longrepr)
    return text[:MESSAGE_CAP]


class State:
    def __init__(self, settings: dict[str, Any]) -> None:
        out = settings.get("out")
        if not isinstance(out, str) or not os.path.isabs(out):
            raise ValueError("plugin settings need an absolute 'out' path")
        self.out = out
        trace = settings.get("trace")
        self.probe = Probe(trace) if isinstance(trace, dict) else None
        select = settings.get("select")
        self.select = set(select) if isinstance(select, list) else None
        loaded = settings.get("loaded")
        marker = settings.get("marker")
        marker = marker if isinstance(marker, str) and os.path.isabs(marker) else None
        self.proof = LoadProof(loaded, marker) if isinstance(loaded, str) else None
        self.collected = 0
        self.items: list[str] = []
        self.outcomes: dict[str, dict[str, Any]] = {}
        self.called: set[str] = set()
        self.finished: set[str] = set()  # the call passed and the teardown was reached
        self.written = False

    def outcome(self, nodeid: str) -> dict[str, Any]:
        entry = self.outcomes.get(nodeid)
        if entry is None:
            entry = {"nodeid": nodeid, "outcome": "passed", "durationMs": 0, "message": None}
            self.outcomes[nodeid] = entry
        return entry

    def record(self, report: Any) -> None:
        entry = self.outcome(report.nodeid)
        entry["durationMs"] += int(round(float(getattr(report, "duration", 0.0)) * 1000))
        when = getattr(report, "when", "call")
        xfail = hasattr(report, "wasxfail")
        if when == "setup":  # also a re-run, which starts over
            self.called.discard(report.nodeid)
            self.finished.discard(report.nodeid)
        elif when == "call" and report.passed and not hasattr(report, "context"):
            self.called.add(report.nodeid)  # `context`: one subtest, not the whole test
        elif when == "teardown" and report.nodeid in self.called:
            self.finished.add(report.nodeid)
        if report.failed:
            # A strict XPASS is reported as failed by pytest itself; it is a failure here too.
            if when == "call":
                entry["outcome"] = "failed"
            elif entry["outcome"] != "failed":
                entry["outcome"] = "error"
            if entry["message"] is None:
                entry["message"] = _message(report.longrepr)
        elif report.skipped and entry["outcome"] == "passed":
            entry["outcome"] = "xfailed" if xfail else "skipped"
        elif when == "call" and xfail and report.passed:
            entry["outcome"] = "xpassed"

    def write(self, exitstatus: int) -> None:
        if self.written:
            return
        self.written = True
        if self.proof is not None:
            self.proof.check_modules()
        # A test that ends the session itself (`pytest.exit`) sends no report after its setup. At
        # exit 0 nothing else would say that it never finished, so it is left out (PE-59).
        outcomes = [
            o
            for o in self.outcomes.values()
            if exitstatus != 0 or o["outcome"] != "passed" or o["nodeid"] in self.finished
        ]
        payload = {
            "version": PLUGIN_PROTOCOL_VERSION,
            "collected": self.collected,
            "items": self.items,
            "outcomes": outcomes,
            "loaded": None if self.proof is None else self.proof.loaded,
            "exitstatus": int(exitstatus),
            "hits": None if self.probe is None else self.probe.result(),
        }
        temp = f"{self.out}.{os.getpid()}.tmp"
        with open(temp, "w", encoding="utf-8") as handle:
            handle.write(dumps(payload))
        os.replace(temp, self.out)


_state: State | None = None
SETTINGS_PATH: str | None = None  # tests point this elsewhere; the CLI uses the sidecar file


def settings_path() -> str:
    if SETTINGS_PATH is not None:
        return SETTINGS_PATH
    return os.path.splitext(os.path.abspath(__file__))[0] + ".json"


def load_settings(path: str) -> dict[str, Any]:
    with open(path, encoding="utf-8") as handle:
        value = loads(handle.read())
    if not isinstance(value, dict):
        raise ValueError("plugin settings must be a JSON object")
    return value


# ---- pytest hooks (plain functions; pytest finds them by name) ------------------------------


def _start() -> None:
    global _state
    if _state is not None and not _state.written:
        return
    _state = State(load_settings(settings_path()))
    if _state.proof is not None:
        sys.addaudithook(_state.proof.audit)
    if _state.probe is not None:
        _state.probe.start()


def pytest_load_initial_conftests(early_config: Any, parser: Any, args: Any) -> None:
    """Runs for ``-p`` plugins before the root conftest is imported, so its imports are seen."""
    _start()


def pytest_configure(config: Any) -> None:
    _start()  # fallback when the early hook did not run (plugin objects passed in-process)


def pytest_collectstart(collector: Any) -> None:
    if _state is not None and _state.probe is not None:
        _state.probe.owner = ("collect", collector.nodeid)


def pytest_collectreport(report: Any) -> None:
    if _state is None:
        return
    if _state.probe is not None:
        _state.probe.owner = ("session", "")
    if report.failed:
        entry = _state.outcome(report.nodeid)
        entry["outcome"] = "error"
        entry["message"] = _message(report.longrepr)


def pytest_collection_modifyitems(session: Any, config: Any, items: list[Any]) -> None:
    if _state is None:
        return
    _state.collected = len(items)
    if _state.select is not None:
        keep = [item for item in items if item.nodeid in _state.select]
        dropped = [item for item in items if item.nodeid not in _state.select]
        if dropped:
            config.hook.pytest_deselected(items=dropped)
        items[:] = keep
    _state.items = [item.nodeid for item in items]


def pytest_collection_finish(session: Any) -> None:
    if _state is not None and _state.proof is not None:
        _state.proof.check_modules()


def pytest_runtest_logstart(nodeid: str, location: Any) -> None:
    if _state is not None and _state.probe is not None:
        _state.probe.owner = ("test", nodeid)


def pytest_runtest_logreport(report: Any) -> None:
    if _state is None:
        return
    _state.record(report)
    if _state.proof is not None:
        _state.proof.check_modules()


def pytest_runtest_logfinish(nodeid: str, location: Any) -> None:
    if _state is not None and _state.probe is not None:
        _state.probe.owner = ("session", "")


def pytest_sessionfinish(session: Any, exitstatus: Any) -> None:
    if _state is None:
        return
    if _state.probe is not None:
        _state.probe.stop()
    _state.write(int(exitstatus))
