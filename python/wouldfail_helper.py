"""wouldfail AST helper (02 ADR-04).

Stdlib only. The CLI runs it as ``<python> -I -S wouldfail_helper.py`` from a run-private temporary
working directory (SEC-25), sends one JSON request on stdin and reads one JSON response from
stdout. Files are read by the absolute paths the request names; nothing is imported from the
project. Every source position in the protocol is a byte offset into the file as it is on disk
(BOM, CRLF and all), so the caller can splice ``Buffer`` s without re-encoding anything.

Commands:

- ``version``: protocol and interpreter version.
- ``mutants``: candidate mutants of one file on its changed lines (02 §2.3, §2.4, PLAN §3.6.3),
  each checked with ``compile`` (syntax), compared by bytecode (equivalence), the clamp rule and
  duplicate detection (R-QA26).
- ``validate``: the syntax and bytecode checks for caller-supplied splices.
- ``imports``: static candidate test files per source file, from an import graph (02 §2.6).
- ``testblocks``: pytest test entities for the tamper engine (02 §2.10).
- ``facts``: static facts for the tamper engine (tests, assertions, markers, mocks, comments,
  imports, source-text reads, mutation-run probes) for files sent inline, base64-encoded.
"""

from __future__ import annotations

import ast
import base64
import codecs
import fnmatch
import hashlib
import io
import itertools
import json
import os
import stat
import sys
import textwrap
import threading
import tokenize
import warnings
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, replace
from types import CodeType
from typing import Any

PROTOCOL_VERSION = 3
# Deep but valid code must never hit a helper limit before it hits CPython's own (P4-W1): the
# work runs in a thread with a large stack and a high recursion limit.
WORKER_STACK_BYTES = 256 * 1024 * 1024
RECURSION_LIMIT = 200_000
LIMIT_ERRORS = (RecursionError, MemoryError)
MAX_SOURCE_BYTES = 4 * 1024 * 1024
MAX_REQUEST_BYTES = 64 * 1024 * 1024

# Priority for per-line caps and duplicate resolution (02 §2.4.1 as amended by PLAN §3.6.3).
OPERATORS = (
    "boundary",
    "equality",
    "negate",
    "logical",
    "return",
    "arithmetic",
    "constant",
    "boolean",
    "delete",
)
PRIORITY = {name: rank for rank, name in enumerate(OPERATORS)}

DEFAULT_SKIP_CALLS = ("logger.*", "log.*", "logging.*", "print", "debug")
# Receivers that name a logger (P4-W4 M3 as narrowed by P4-W5): exact names only, directly or on
# `self.`/`cls.`, plus any name bound from a `getLogger(...)`-style call. Never a prefix, so
# `self.logins.add(x)` is ordinary code.
LOGGER_RECEIVERS = frozenset({"log", "logger", "_log", "_logger", "LOG", "LOGGER", "logging", "structlog"})
LOGGER_FACTORIES = ("getLogger", "get_logger", "getlogger")
ABSTRACT_DECORATORS = frozenset(
    {"abstractmethod", "abstractproperty", "abstractclassmethod", "abstractstaticmethod", "overload"}
)
IMPORT_CALLS = ("importlib.import_module", "import_module", "__import__")
ASSERTION_CALLEES = ("assert*", "invariant", "expect")

BOUNDARY = {ast.Lt: ("<", "<="), ast.LtE: ("<=", "<"), ast.Gt: (">", ">="), ast.GtE: (">=", ">")}
EQUALITY = {
    ast.Eq: ("==", "!="),
    ast.NotEq: ("!=", "=="),
    ast.Is: ("is", "is not"),
    ast.IsNot: ("is not", "is"),
    ast.In: ("in", "not in"),
    ast.NotIn: ("not in", "in"),
}
ARITHMETIC = {
    ast.Add: ("+", "-"),
    ast.Sub: ("-", "+"),
    ast.Mult: ("*", "/"),
    ast.Div: ("/", "*"),
    ast.FloorDiv: ("//", "/"),
    ast.Mod: ("%", "*"),
}
LOGICAL = {ast.And: ("and", "or"), ast.Or: ("or", "and")}


class RequestError(Exception):
    """A malformed request. Reported as ``bad-request``; never a traceback."""


# --------------------------------------------------------------------------------------------
# Source text and byte positions
# --------------------------------------------------------------------------------------------


class SkipFile(Exception):
    """The file cannot be analysed as a whole.

    Reasons (P4-W1): ``parse-error`` (``compile`` rejects the file), ``encoding`` (Python itself
    cannot decode it), ``binary`` (NUL byte or not a regular file), ``too-large`` (over the size
    limit), ``too-complex`` (a recursion or memory limit inside the helper) and
    ``unsupported-encoding`` (a codec Python accepts but the helper cannot split by line). Only
    ``parse-error`` and ``encoding`` mean the interpreter itself rejects the file; every reason
    is cannot-measure (WF-E322) for changed source, never a silent skip.
    """

    def __init__(self, reason: str, detail: str) -> None:
        super().__init__(detail)
        self.reason = reason
        self.detail = detail


def detect_encoding(data: bytes) -> str:
    """PEP 263 / BOM detection, exactly as the interpreter does it."""
    try:
        encoding, _ = tokenize.detect_encoding(io.BytesIO(data).readline)
    except SyntaxError as exc:
        raise SkipFile("encoding", str(exc)) from None
    return encoding


@dataclass
class Source:
    """One file's bytes plus line tables that map AST positions to byte offsets.

    ``ast`` reports ``col_offset`` in UTF-8 bytes of the decoded line (spike S7). For a UTF-8 file
    that is the on-disk byte offset inside the line. For any other codec Python accepts through a
    coding cookie (PEP 263), the column is mapped through the decoded line and re-encoded in that
    codec, and replacements are spliced in it too (P4-W1). A codec whose lines cannot be decoded
    one by one (a stateful one) is ``unsupported-encoding``.
    """

    data: bytes
    encoding: str
    bom: int
    line_starts: list[int]
    utf8: bool

    @classmethod
    def load(cls, data: bytes) -> Source:
        if len(data) > MAX_SOURCE_BYTES:
            raise SkipFile("too-large", f"{len(data)} bytes")
        if b"\x00" in data:
            raise SkipFile("binary", "NUL byte")  # same reason scope uses (02 §2.2.3 rule 6)
        try:
            encoding = codecs.lookup(detect_encoding(data)).name
        except LookupError as exc:
            raise SkipFile("encoding", str(exc)) from None
        bom = 3 if data.startswith(b"\xef\xbb\xbf") else 0
        utf8 = encoding in ("utf-8", "utf-8-sig")
        codec = "utf-8" if utf8 else encoding
        try:
            text = data[bom:].decode(codec)
        except UnicodeDecodeError as exc:
            raise SkipFile("encoding", f"not valid {encoding}: {exc.reason}") from None
        source = cls(data, encoding, bom, _line_starts(data, bom), utf8)
        if not utf8 and "".join(source._line(n) for n in range(1, len(source.line_starts) + 1)) != text:
            raise SkipFile("unsupported-encoding", f"{encoding} cannot be decoded line by line")
        return source

    @property
    def codec(self) -> str:
        return "utf-8" if self.utf8 else self.encoding

    def _line_bytes(self, line: int) -> bytes:
        start = self.line_starts[line - 1]
        end = self.line_starts[line] if line < len(self.line_starts) else len(self.data)
        return self.data[start:end]

    def _line(self, line: int) -> str:
        raw = self._line_bytes(line)
        try:
            text = raw.decode(self.codec)
        except UnicodeDecodeError:
            raise SkipFile("unsupported-encoding", f"{self.encoding} split a character") from None
        if text.encode(self.codec) != raw:
            raise SkipFile("unsupported-encoding", f"{self.encoding} does not round-trip")
        return text

    def offset(self, line: int, col: int) -> int:
        start = self.line_starts[line - 1]
        if self.utf8:
            return start + col
        prefix = self._line(line).encode("utf-8")[:col].decode("utf-8")
        return start + len(prefix.encode(self.codec))

    def node_span(self, node: ast.AST) -> tuple[int, int]:
        start = self.offset(node.lineno, node.col_offset)  # type: ignore[attr-defined]
        end = self.offset(node.end_lineno, node.end_col_offset)  # type: ignore[attr-defined]
        return start, end

    def text(self, start: int, end: int) -> str:
        return self.data[start:end].decode(self.codec)

    def encode(self, text: str) -> bytes:
        return text.encode(self.codec)

    def line_col(self, offset: int) -> tuple[int, int]:
        """1-based line and 1-based code-point column of a byte offset."""
        line = _bisect_right(self.line_starts, offset)
        start = self.line_starts[line - 1]
        return line, len(self.data[start:offset].decode(self.codec, "replace")) + 1


def _line_starts(data: bytes, bom: int) -> list[int]:
    """Byte offset of every line start. CRLF, CR and LF end a line, as in the tokenizer."""
    starts = [bom]
    i = bom
    n = len(data)
    while i < n:
        b = data[i]
        if b == 0x0D:
            i += 2 if i + 1 < n and data[i + 1] == 0x0A else 1
            starts.append(i)
        elif b == 0x0A:
            i += 1
            starts.append(i)
        else:
            i += 1
    return starts


def _bisect_right(values: Sequence[int], x: int) -> int:
    lo, hi = 0, len(values)
    while lo < hi:
        mid = (lo + hi) // 2
        if x < values[mid]:
            hi = mid
        else:
            lo = mid + 1
    return lo


_IDENT = frozenset(b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_")


class Scanner:
    """Finds an operator token between two AST nodes (spike S8: operator nodes carry no positions).

    Between the end of an operand and the start of the next one only whitespace, parentheses,
    comments and line continuations may appear besides the operator itself. The scanner skips
    those, matches the expected operator text, and checks that nothing else follows. Any surprise
    returns ``None`` and the mutant is dropped, never spliced at a guessed offset. Working on raw
    bytes keeps it exact inside f-string replacement fields on every supported Python.
    """

    def __init__(self, data: bytes) -> None:
        self.data = data

    def _skip(self, i: int, end: int) -> int:
        data = self.data
        while i < end:
            b = data[i]
            if b in b" \t\f\r\n()" or b == 0x5C:  # whitespace, parentheses, continuations
                i += 1
            elif b == 0x23:  # comment to end of line
                while i < end and data[i] not in b"\r\n":
                    i += 1
            else:
                break
        return i

    def _word(self, i: int, word: bytes, end: int) -> int | None:
        stop = i + len(word)
        if stop > end or self.data[i:stop] != word:
            return None
        nxt = self.data[stop] if stop < len(self.data) else None
        if word[:1].isalpha():
            return None if nxt is not None and nxt in _IDENT else stop
        # A symbol must not be the prefix of a longer one: `<` of `<=`, `/` of `//`, `*` of `**`.
        return None if nxt is not None and nxt in b"=<>*/" else stop

    def find(self, start: int, end: int, token: str) -> tuple[int, int] | None:
        words = [w.encode("ascii") for w in token.split(" ")]
        i = self._skip(start, end)
        first = i
        stop: int | None = None
        for index, word in enumerate(words):
            if index:
                i = self._skip(i, end)
            stop = self._word(i, word, end)
            if stop is None:
                return None
            i = stop
        if stop is None or self._skip(stop, end) != end:
            return None
        return first, stop


# --------------------------------------------------------------------------------------------
# Mutant generation
# --------------------------------------------------------------------------------------------


@dataclass
class Mutant:
    operator: str
    start: int
    end: int
    original: str
    replacement: str
    anchor: tuple[int, int]
    site: tuple[int, int]
    function: str
    anchor_text: str
    status: str | None = None
    status_reason: str | None = None
    duplicate_of: int | None = None
    mutated: bytes = b""

    def sort_key(self) -> tuple[int, int, int, str]:
        return (self.start, PRIORITY[self.operator], self.end, self.replacement)


@dataclass(frozen=True)
class Ctx:
    scope: tuple[str, ...] = ()
    in_function: bool = False
    in_class_body: bool = False
    generator: bool = False
    skip: bool = False
    no_constant: bool = False
    stmt: ast.AST | None = None  # innermost statement (or except handler) around the node


@dataclass
class Options:
    changed: frozenset[int] | None
    operators: frozenset[str]
    skip_calls: tuple[str, ...]


def _is_int_literal(node: ast.AST) -> bool:
    return isinstance(node, ast.Constant) and type(node.value) is int


def _int_operand(node: ast.AST) -> ast.Constant | None:
    """The integer literal of an operand: ``3``, ``-1`` (its ``1``) or ``+2``."""
    if _is_int_literal(node):
        return node  # type: ignore[return-value]
    if (
        isinstance(node, ast.UnaryOp)
        and isinstance(node.op, (ast.USub, ast.UAdd))
        and _is_int_literal(node.operand)
    ):
        return node.operand  # type: ignore[return-value]
    return None


def _is_literal_constant(node: ast.AST | None) -> bool:
    """02 §2.4.1 skip list: a literal, ±number, a collection of those, or arithmetic of those."""
    if node is None:
        return False
    if isinstance(node, ast.Constant):
        return True
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        return isinstance(node.operand, ast.Constant) and isinstance(
            node.operand.value, (int, float, complex)
        )
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        return all(_is_literal_constant(e) for e in node.elts)
    if isinstance(node, ast.Dict):
        return all(k is not None and _is_literal_constant(k) for k in node.keys) and all(
            _is_literal_constant(v) for v in node.values
        )
    if isinstance(node, ast.BinOp):
        return _is_literal_constant(node.left) and _is_literal_constant(node.right)
    if isinstance(node, ast.JoinedStr):
        return all(isinstance(v, ast.Constant) for v in node.values)
    return False


def callee_path(func: ast.AST) -> str | None:
    """Dotted callee path: ``logging.getLogger().info`` style, or ``None`` when not a name chain."""
    parts: list[str] = []
    node: ast.AST = func
    while True:
        if isinstance(node, ast.Name):
            parts.append(node.id)
            break
        if isinstance(node, ast.Attribute):
            parts.append(node.attr)
            node = node.value
        elif isinstance(node, ast.Call):
            inner = callee_path(node.func)
            if inner is None:
                return None
            parts.append(inner + "()")
            break
        else:
            return None
    return ".".join(reversed(parts))


def _strip_receiver(path: str) -> str:
    for prefix in ("self.", "cls."):
        if path.startswith(prefix):
            return path[len(prefix) :]
    return path


def matches_any(path: str | None, patterns: Iterable[str]) -> bool:
    if path is None:
        return False
    candidates = {path, _strip_receiver(path)}
    return any(fnmatch.fnmatchcase(c, p) for c in candidates for p in patterns)


def _is_main_guard(test: ast.AST) -> bool:
    if not (isinstance(test, ast.Compare) and len(test.ops) == 1 and isinstance(test.ops[0], ast.Eq)):
        return False
    sides = [test.left, test.comparators[0]]
    names = [s for s in sides if isinstance(s, ast.Name) and s.id == "__name__"]
    consts = [s for s in sides if isinstance(s, ast.Constant) and s.value == "__main__"]
    return len(names) == 1 and len(consts) == 1


def _is_type_checking(test: ast.AST) -> bool:
    if isinstance(test, ast.Name):
        return test.id == "TYPE_CHECKING"
    return isinstance(test, ast.Attribute) and test.attr == "TYPE_CHECKING"


def _contains_yield(fn: ast.AST) -> bool:
    stack: list[ast.AST] = list(ast.iter_child_nodes(fn))
    while stack:
        node = stack.pop()
        if isinstance(node, (ast.Yield, ast.YieldFrom)):
            return True
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
            continue
        stack.extend(ast.iter_child_nodes(node))
    return False


def _is_string_like(node: ast.AST) -> bool:
    return isinstance(node, ast.JoinedStr) or (
        isinstance(node, ast.Constant) and isinstance(node.value, (str, bytes))
    )


def _arithmetic_excluded(op: ast.operator, left: ast.AST, right: ast.AST) -> bool:
    """02 §2.4.1: concatenation, repetition and %-formatting are not arithmetic."""
    if isinstance(op, ast.Add):
        return _is_string_like(left) or _is_string_like(right)
    if isinstance(op, ast.Mult):
        return any(_is_string_like(s) or isinstance(s, (ast.List, ast.Tuple)) for s in (left, right))
    if isinstance(op, ast.Mod):
        return _is_string_like(left)
    return False


def _same(a: ast.AST, b: ast.AST) -> bool:
    return ast.unparse(a) == ast.unparse(b)


def _pure(node: ast.AST) -> bool:
    """Side-effect free and cheap to evaluate twice: names, attribute chains, literals."""
    if isinstance(node, (ast.Name, ast.Constant)):
        return True
    if isinstance(node, ast.Attribute):
        return _pure(node.value)
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        return isinstance(node.operand, ast.Constant)
    return False


def _clamp_pair(compare: ast.AST, guarded: ast.AST | None, fallthrough: ast.AST | None) -> bool:
    """PLAN §3.6.3 clamp rule: the two branches yield exactly the two compared operands."""
    if guarded is None or fallthrough is None:
        return False
    if not (isinstance(compare, ast.Compare) and len(compare.ops) == 1):
        return False
    if type(compare.ops[0]) not in BOUNDARY:
        return False
    left, right = compare.left, compare.comparators[0]
    if not (_pure(left) and _pure(right)):
        return False
    return (_same(guarded, right) and _same(fallthrough, left)) or (
        _same(guarded, left) and _same(fallthrough, right)
    )


def clamp_compares(tree: ast.AST) -> set[int]:
    """ids of Compare nodes whose boundary mutant is likely equivalent (``pattern:clamp``)."""
    marked: set[int] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.IfExp) and _clamp_pair(node.test, node.body, node.orelse):
            marked.add(id(node.test))
        for name in ("body", "orelse", "finalbody"):
            block = getattr(node, name, None)
            if isinstance(block, list):
                _clamp_block(block, marked)
    return marked


def _clamp_block(block: list[Any], marked: set[int]) -> None:
    for index, stmt in enumerate(block):
        if not isinstance(stmt, ast.If) or len(stmt.body) != 1:
            continue
        nxt = block[index + 1] if index + 1 < len(block) else None
        head = stmt.body[0]
        if isinstance(head, ast.Return):
            other = stmt.orelse[0] if len(stmt.orelse) == 1 else (None if stmt.orelse else nxt)
            if isinstance(other, ast.Return) and _clamp_pair(stmt.test, head.value, other.value):
                marked.add(id(stmt.test))
        elif isinstance(head, ast.Assign) and len(head.targets) == 1:
            target = head.targets[0]
            if not stmt.orelse:
                fall: ast.AST | None = target
            elif (
                len(stmt.orelse) == 1
                and isinstance(stmt.orelse[0], ast.Assign)
                and len(stmt.orelse[0].targets) == 1
                and _same(stmt.orelse[0].targets[0], target)
            ):
                fall = stmt.orelse[0].value
            else:
                fall = None
            if _clamp_pair(stmt.test, head.value, fall):
                marked.add(id(stmt.test))


def _decorator_name(node: ast.AST) -> str | None:
    """Last name of a decorator or annotation: `abc.abstractmethod` and `Protocol[T]` alike."""
    if isinstance(node, ast.Call):
        node = node.func
    if isinstance(node, ast.Subscript):
        node = node.value
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    return None


def _is_protocol(cls: ast.ClassDef) -> bool:
    return any(_decorator_name(base) == "Protocol" for base in cls.bases)


def _is_not_implemented(exc: ast.AST | None) -> bool:
    return exc is not None and _decorator_name(exc) == "NotImplementedError"


def logger_names(tree: ast.Module) -> frozenset[str]:
    """Names bound at module or class level from `logging.getLogger(...)`-style calls (M3)."""
    names: set[str] = set()
    blocks: list[list[ast.stmt]] = [tree.body]
    while blocks:
        for stmt in blocks.pop():
            if isinstance(stmt, ast.ClassDef):
                blocks.append(stmt.body)
            value: ast.expr | None
            targets: list[ast.expr]
            if isinstance(stmt, ast.Assign):
                value, targets = stmt.value, list(stmt.targets)
            elif isinstance(stmt, ast.AnnAssign):
                value, targets = stmt.value, [stmt.target]
            else:
                continue
            if not isinstance(value, ast.Call):
                continue
            if (callee_path(value.func) or "").rsplit(".", 1)[-1] not in LOGGER_FACTORIES:
                continue
            names.update(t.id for t in targets if isinstance(t, ast.Name))
    return frozenset(names)


def return_replacement(value: ast.expr) -> str:
    """The ``return`` rewrite by kind, as for TS/JS (P4-E9, PLAN 3.6.23, OQ-04).

    A string becomes ``""`` (``""`` becomes ``"wouldfail"``), an f-string ``""``, a number
    literal ``0`` (``0`` becomes ``1``), anything else ``None``.
    """
    if isinstance(value, ast.Constant) and isinstance(value.value, str):
        return '"wouldfail"' if value.value == "" else '""'
    if isinstance(value, ast.JoinedStr):
        return '"wouldfail"' if not value.values else '""'
    number = value
    if isinstance(value, ast.UnaryOp) and isinstance(value.op, (ast.USub, ast.UAdd)):
        number = value.operand
    if (
        isinstance(number, ast.Constant)
        and type(number.value) in (int, float)
    ):
        return "1" if number.value == 0 else "0"
    return "None"


class Generator:
    """Walks one module and emits candidate mutants on changed lines (02 §2.3/§2.4.1)."""

    def __init__(self, source: Source, tree: ast.Module, options: Options) -> None:
        self.source = source
        self.tree = tree
        self.options = options
        self.scanner = Scanner(source.data)
        self.clamp = clamp_compares(tree)
        self.loggers = logger_names(tree)
        self.mutants: list[Mutant] = []
        self.dropped = 0

    # ---- scope and emission ------------------------------------------------------------

    def _in_scope(self, anchor: ast.AST) -> bool:
        changed = self.options.changed
        if changed is None:
            return True
        first = anchor.lineno  # type: ignore[attr-defined]
        last = anchor.end_lineno  # type: ignore[attr-defined]
        return any(line in changed for line in range(first, last + 1))

    def _site(self, ctx: Ctx, anchor: ast.AST) -> tuple[int, int]:
        """Probe site lines: the anchor's innermost enclosing statement (02 §2.6).

        A hit on any line of the range proves the statement began executing. Compound statements
        contribute their header only, up to the anchor's last line.
        """
        stmt: Any = ctx.stmt if ctx.stmt is not None else anchor
        node: Any = anchor
        a_first: int = node.lineno
        a_last: int = node.end_lineno
        s_first: int = stmt.lineno
        compound = isinstance(getattr(stmt, "body", None), list)
        s_last: int = max(a_last, s_first) if compound else stmt.end_lineno or s_first
        return min(s_first, a_first), max(s_last, a_last)

    def _emit(
        self,
        ctx: Ctx,
        operator: str,
        anchor: ast.AST,
        span: tuple[int, int] | None,
        replacement: str,
    ) -> Mutant | None:
        if operator not in self.options.operators or ctx.skip or not self._in_scope(anchor):
            return None
        if span is None:
            self.dropped += 1
            return None
        start, end = span
        original = self.source.text(start, end)
        if original == replacement:
            return None
        a_start, a_end = self.source.node_span(anchor)
        mutant = Mutant(
            operator=operator,
            start=start,
            end=end,
            original=original,
            replacement=replacement,
            anchor=(anchor.lineno, anchor.end_lineno),  # type: ignore[attr-defined]
            site=self._site(ctx, anchor),
            function=".".join(ctx.scope) or "<module>",
            anchor_text=self.source.text(a_start, a_end),
        )
        self.mutants.append(mutant)
        return mutant

    def _is_logging(self, path: str | None) -> bool:
        """FR-11 logging callees (P4-W4 M3): the configured patterns, or a logger receiver."""
        if path is None:
            return False
        if matches_any(path, self.options.skip_calls):
            return True
        parts = path.split(".")[:-1]
        if not parts:
            return False
        if parts[0] in ("self", "cls"):
            parts = parts[1:]
        return bool(parts) and (parts[0] in LOGGER_RECEIVERS or parts[0] in self.loggers)

    def _token(self, after: ast.AST, before: ast.AST, token: str) -> tuple[int, int] | None:
        start = self.source.offset(after.end_lineno, after.end_col_offset)  # type: ignore[attr-defined]
        end = self.source.offset(before.lineno, before.col_offset)  # type: ignore[attr-defined]
        return self.scanner.find(start, end, token)

    def _verified_span(self, node: ast.AST, mode: str) -> tuple[int, int] | None:
        """The node's byte span, kept only when its text re-parses to the same tree."""
        start, end = self.source.node_span(node)
        text = self.source.text(start, end)
        try:
            if mode == "eval":
                parsed: ast.AST = ast.parse("(" + text + "\n)", mode="eval").body
            else:
                body = ast.parse(text).body
                if len(body) != 1:
                    return None
                parsed = body[0]
        except (SyntaxError, ValueError, RecursionError):
            return None
        return (start, end) if ast.dump(parsed) == ast.dump(node) else None

    def _constant(self, ctx: Ctx, literal: ast.Constant | None) -> None:
        if literal is None or not ctx.in_function or ctx.no_constant:
            return
        start, end = self.source.node_span(literal)
        try:
            ok = ast.literal_eval(self.source.text(start, end)) == literal.value
        except (ValueError, SyntaxError):
            ok = False
        span = (start, end) if ok else None
        value = literal.value
        assert isinstance(value, int)  # _int_operand only returns int literals
        self._emit(ctx, "constant", literal, span, str(value + 1))

    # ---- traversal ---------------------------------------------------------------------

    def run(self) -> list[Mutant]:
        self._body(self.tree.body, Ctx(), module=True)
        return self.mutants

    def _body(self, stmts: list[ast.stmt], ctx: Ctx, module: bool = False) -> None:
        for stmt in stmts:
            self._stmt(stmt, ctx, module)

    def _stmt(self, stmt: ast.stmt, ctx: Ctx, module: bool) -> None:
        ctx = replace(ctx, stmt=stmt)
        if isinstance(stmt, (ast.Import, ast.ImportFrom, ast.Assert, ast.Global, ast.Nonlocal)):
            return
        if type(stmt).__name__ == "TypeAlias":  # PEP 695 `type X = ...` (3.12+)
            return
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            self._function(stmt, ctx)
        elif isinstance(stmt, ast.ClassDef):
            self._class(stmt, ctx)
        elif isinstance(stmt, ast.If):
            self._if(stmt, ctx, module)
        elif isinstance(stmt, (ast.Assign, ast.AnnAssign)):
            self._assign(stmt, ctx, module)
        elif isinstance(stmt, ast.AugAssign):
            self._augassign(stmt, ctx)
        elif isinstance(stmt, ast.Return):
            self._return(stmt, ctx)
        elif isinstance(stmt, ast.Expr):
            self._expr_stmt(stmt, ctx)
        elif isinstance(stmt, ast.Raise):
            self._raise(stmt, ctx)
        elif type(stmt).__name__ == "Match":
            self._match(stmt, ctx, module)
        else:
            self._generic_stmt(stmt, ctx, module)

    def _generic_stmt(self, stmt: ast.stmt, ctx: Ctx, module: bool) -> None:
        for name, value in ast.iter_fields(stmt):
            if isinstance(value, list):
                if value and isinstance(value[0], ast.stmt):
                    self._body(value, ctx, module)
                else:
                    for item in value:
                        if isinstance(item, ast.ExceptHandler):
                            if item.type is not None:
                                self._expr(item.type, ctx)
                            self._body(item.body, replace(ctx, stmt=item), module)
                        elif isinstance(item, ast.withitem):
                            self._expr(item.context_expr, ctx)
                        elif isinstance(item, ast.AST):
                            self._expr(item, ctx)
            elif isinstance(value, ast.AST) and name != "type_comment":
                self._expr(value, ctx)

    def _function(self, fn: ast.FunctionDef | ast.AsyncFunctionDef, ctx: Ctx) -> None:
        for decorator in fn.decorator_list:
            self._expr(decorator, ctx)
        self._arguments(fn.args, ctx)
        # P4-W4 M2: abstract and overload bodies are declarations, not behaviour.
        abstract = any(_decorator_name(d) in ABSTRACT_DECORATORS for d in fn.decorator_list)
        inner = replace(
            ctx,
            scope=(*ctx.scope, fn.name),
            in_function=True,
            in_class_body=False,
            generator=_contains_yield(fn),
            no_constant=False,
            skip=ctx.skip or abstract,
        )
        self._body(fn.body, inner)

    def _arguments(self, args: ast.arguments, ctx: Ctx) -> None:
        defaults = [*args.defaults, *(d for d in args.kw_defaults if d is not None)]
        for default in defaults:
            self._expr(default, replace(ctx, no_constant=True))

    def _class(self, cls: ast.ClassDef, ctx: Ctx) -> None:
        for node in [*cls.decorator_list, *cls.bases, *(k.value for k in cls.keywords)]:
            self._expr(node, ctx)
        inner = replace(
            ctx,
            scope=(*ctx.scope, cls.name),
            in_function=False,
            in_class_body=True,
            generator=False,
            skip=ctx.skip or _is_protocol(cls),  # P4-W4 M2: Protocol members are signatures
        )
        self._body(cls.body, inner)

    def _if(self, stmt: ast.If, ctx: Ctx, module: bool) -> None:
        if _is_main_guard(stmt.test) or _is_type_checking(stmt.test):
            self._body(stmt.orelse, ctx, module)
            return
        self._never(ctx, stmt.test)
        self._negate(ctx, stmt.test)
        self._expr(stmt.test, ctx)
        self._body(stmt.body, ctx, module)
        self._body(stmt.orelse, ctx, module)

    def _never(self, ctx: Ctx, test: ast.AST) -> None:
        """PE-14: the branch never runs. The planner uses it only as a last-resort escalation."""
        operand = test.operand if isinstance(test, ast.UnaryOp) else test
        if not _is_type_checking(operand) and not _is_main_guard(operand):
            self._emit(ctx, "negate", test, self._verified_span(test, "eval"), "False")

    def _negate(self, ctx: Ctx, test: ast.AST) -> None:
        if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
            return
        span = self._verified_span(test, "eval")
        text = self.source.text(*span) if span else ""
        self._emit(ctx, "negate", test, span, f"not ({text})")

    def _assign(self, stmt: ast.Assign | ast.AnnAssign, ctx: Ctx, module: bool) -> None:
        if module and not ctx.scope and _is_literal_constant(stmt.value):
            return
        if isinstance(stmt, ast.AnnAssign) and _decorator_name(stmt.annotation) == "TypeAlias":
            return  # `X: TypeAlias = ...` is type-only code, like PEP 695 `type` (review m1)
        targets = stmt.targets if isinstance(stmt, ast.Assign) else [stmt.target]
        for target in targets:
            self._expr(target, ctx)
        if stmt.value is not None:
            self._expr(stmt.value, ctx)

    def _augassign(self, stmt: ast.AugAssign, ctx: Ctx) -> None:
        pair = ARITHMETIC.get(type(stmt.op))
        if pair is not None and not ctx.skip and not _arithmetic_excluded(
            stmt.op, stmt.target, stmt.value
        ):
            token = pair[0] + "="
            span = self._token(stmt.target, stmt.value, token)
            self._emit(ctx, "arithmetic", stmt, span, pair[1] + "=")
            self._constant(ctx, _int_operand(stmt.value))
        self._expr(stmt.target, ctx)
        self._expr(stmt.value, ctx)

    def _return(self, stmt: ast.Return, ctx: Ctx) -> None:
        value = stmt.value
        if value is None:
            return
        trivial = isinstance(value, ast.Constant) and (value.value is None or type(value.value) is bool)
        if not trivial and not ctx.generator:
            span = self._verified_span(value, "eval")
            self._emit(ctx, "return", stmt, span, return_replacement(value))
        self._constant(ctx, _int_operand(value))
        self._expr(value, ctx)

    def _expr_stmt(self, stmt: ast.Expr, ctx: Ctx) -> None:
        value = stmt.value
        call = value.value if isinstance(value, ast.Await) else value
        if isinstance(call, ast.Call) and not ctx.skip:
            path = callee_path(call.func)
            deletable = not (
                (path is not None and path.startswith("super()"))
                or self._is_logging(path)
                or path in IMPORT_CALLS
                or matches_any(path.rsplit(".", 1)[-1] if path else None, ASSERTION_CALLEES)
            )
            if deletable:
                self._emit(ctx, "delete", stmt, self._verified_span(stmt, "exec"), "pass")
        self._expr(value, ctx)

    def _raise(self, stmt: ast.Raise, ctx: Ctx) -> None:
        # PLAN §3.6.10 P4-R1: guard statements are deleted too, as part of `delete`, except a
        # `raise NotImplementedError` placeholder (P4-W4 M2).
        if not _is_not_implemented(stmt.exc):
            self._emit(ctx, "delete", stmt, self._verified_span(stmt, "exec"), "pass")
        for part in (stmt.exc, stmt.cause):
            if part is not None:
                self._expr(part, ctx)

    def _match(self, stmt: ast.stmt, ctx: Ctx, module: bool) -> None:
        self._expr(stmt.subject, ctx)  # type: ignore[attr-defined]
        for case in stmt.cases:  # type: ignore[attr-defined]
            if case.guard is not None:
                self._expr(case.guard, ctx)
            self._body(case.body, ctx, module)

    def _logging_arg(self, node: ast.AST, ctx: Ctx) -> None:
        """A logging call's argument: skipped, except the lambdas and walrus values inside it."""
        if isinstance(node, ast.Lambda):
            self._expr(node, ctx)
            return
        if isinstance(node, ast.NamedExpr):
            self._expr(node.value, ctx)
            return
        for child in ast.iter_child_nodes(node):
            self._logging_arg(child, ctx)

    # ---- expressions -------------------------------------------------------------------

    def _expr(self, node: ast.AST, ctx: Ctx) -> None:
        if isinstance(node, ast.Compare):
            self._compare(node, ctx)
        elif isinstance(node, ast.BoolOp):
            self._boolop(node, ctx)
        elif isinstance(node, ast.BinOp):
            self._binop(node, ctx)
            return
        elif isinstance(node, ast.Constant):
            if type(node.value) is bool:
                self._emit(ctx, "boolean", node, self.source.node_span(node), str(not node.value))
            return
        elif isinstance(node, ast.IfExp):
            self._negate(ctx, node.test)
        elif isinstance(node, ast.Call):
            self._call(node, ctx)
            return
        elif isinstance(node, ast.Subscript):
            if _decorator_name(node.value) == "Literal":
                return  # `Literal[...]` is type-only wherever it appears (review m1)
            self._expr(node.value, ctx)
            self._expr(node.slice, replace(ctx, no_constant=True))
            return
        elif isinstance(node, ast.Lambda):
            self._arguments(node.args, ctx)
            inner = replace(ctx, scope=(*ctx.scope, "<anonymous>"), in_function=True, no_constant=False)
            self._expr(node.body, inner)
            return
        elif isinstance(node, ast.FormattedValue):
            self._expr(node.value, ctx)
            return  # the format spec is string text (TC-MUT-091)
        for child in ast.iter_child_nodes(node):
            if isinstance(child, ast.expr_context):
                continue
            if isinstance(child, ast.comprehension):
                for part in (child.target, child.iter, *child.ifs):
                    self._expr(part, ctx)
            elif isinstance(child, ast.keyword):
                self._expr(child.value, ctx)
            elif isinstance(child, ast.arguments):
                self._arguments(child, ctx)
            else:
                self._expr(child, ctx)

    def _compare(self, node: ast.Compare, ctx: Ctx) -> None:
        operands = [node.left, *node.comparators]
        for index, op in enumerate(node.ops):
            left, right = operands[index], operands[index + 1]
            if type(op) in BOUNDARY:
                original, replacement = BOUNDARY[type(op)]
                mutant = self._emit(
                    ctx, "boundary", node, self._token(left, right, original), replacement
                )
                if mutant is not None and id(node) in self.clamp:
                    mutant.status, mutant.status_reason = "equivalent", "pattern:clamp"
            elif type(op) in EQUALITY:
                original, replacement = EQUALITY[type(op)]
                self._emit(ctx, "equality", node, self._token(left, right, original), replacement)
        for operand in operands:
            self._constant(ctx, _int_operand(operand))

    def _boolop(self, node: ast.BoolOp, ctx: Ctx) -> None:
        original, replacement = LOGICAL[type(node.op)]
        for left, right in itertools.pairwise(node.values):
            self._emit(ctx, "logical", node, self._token(left, right, original), replacement)

    def _binop(self, node: ast.BinOp, ctx: Ctx) -> None:
        pair = ARITHMETIC.get(type(node.op))
        if pair is not None and not _arithmetic_excluded(node.op, node.left, node.right):
            span = self._token(node.left, node.right, pair[0])
            self._emit(ctx, "arithmetic", node, span, pair[1])
            self._constant(ctx, _int_operand(node.left))
            self._constant(ctx, _int_operand(node.right))
        self._expr(node.left, ctx)
        self._expr(node.right, ctx)

    def _call(self, node: ast.Call, ctx: Ctx) -> None:
        path = callee_path(node.func)
        if self._is_logging(path):
            # Logging calls: no anchor in the plain arguments (FR-11). A lambda in them is
            # ordinary code at any depth, and a walrus value is used after the call (9007a 20).
            for part in (*node.args, *(k.value for k in node.keywords)):
                self._logging_arg(part, ctx)
            return
        if path in IMPORT_CALLS:
            return  # import arguments are skip-listed (FR-11)
        self._expr(node.func, ctx)
        for arg in node.args:
            self._constant(ctx, _int_operand(arg))
            self._expr(arg, ctx)
        for keyword in node.keywords:
            self._constant(ctx, _int_operand(keyword.value))
            self._expr(keyword.value, ctx)


# --------------------------------------------------------------------------------------------
# Validation: compile check, bytecode equivalence, duplicates
# --------------------------------------------------------------------------------------------


def _const_key(value: object) -> object:
    if isinstance(value, CodeType):
        return code_key(value)
    if isinstance(value, (tuple, frozenset)):
        items = [_const_key(v) for v in value]
        if isinstance(value, frozenset):
            items.sort(key=repr)
        return (type(value).__name__, tuple(items))
    return (type(value).__name__, repr(value))


def code_key(code: CodeType) -> tuple[object, ...]:
    """Everything that decides behaviour, recursively; line tables are left out on purpose."""
    return (
        code.co_code,
        tuple(_const_key(c) for c in code.co_consts),
        code.co_names,
        code.co_varnames,
        code.co_freevars,
        code.co_cellvars,
        code.co_flags,
        code.co_argcount,
        code.co_posonlyargcount,
        code.co_kwonlyargcount,
        code.co_name,
        getattr(code, "co_exceptiontable", b""),
    )


def compile_key(data: bytes, filename: str) -> tuple[object, ...] | None:
    """Bytecode identity of a module, or ``None`` when it does not compile.

    A recursion or memory limit is not a compile failure: it propagates and the whole file
    becomes ``too-complex`` (P4-W1), never a wrong ``invalid``.
    """
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")  # SyntaxWarning etc. are the user's business
            code = compile(data, filename, "exec", dont_inherit=True)
    except (SyntaxError, ValueError):
        return None
    return code_key(code)


def splice(data: bytes, start: int, end: int, replacement: bytes) -> bytes:
    return data[:start] + replacement + data[end:]


def validate_mutants(
    source: Source,
    filename: str,
    mutants: list[Mutant],
    original: tuple[object, ...],
    compile_check: bool = True,
) -> None:
    """02 §2.4.2 steps 1-2 and R-QA26, in decision-table order (02 §2.8 rows 1-2).

    Duplicates are always resolved (cheap). With ``compile_check`` off the syntax and bytecode
    checks are left to a later ``validate`` call on the sampled mutants (P4-W4 M4).
    """
    data = source.data
    kept: dict[bytes, int] = {}
    order = sorted(range(len(mutants)), key=lambda i: (PRIORITY[mutants[i].operator], i))
    for index in order:
        mutant = mutants[index]
        mutated = splice(data, mutant.start, mutant.end, source.encode(mutant.replacement))
        digest = hashlib.sha256(mutated).digest()
        if digest in kept:
            mutant.duplicate_of = kept[digest]
            mutant.status, mutant.status_reason = None, None
            continue
        kept[digest] = index
        if not compile_check:
            continue
        key = compile_key(mutated, filename)
        if key is None:
            mutant.status, mutant.status_reason = "invalid", "syntax"
        elif key == original:
            mutant.status, mutant.status_reason = "equivalent", "bytecode-identical"


def parse_module(source: Source, filename: str) -> tuple[ast.Module, tuple[object, ...]]:
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            tree = ast.parse(source.data, filename)
    except (SyntaxError, ValueError) as exc:
        raise SkipFile("parse-error", f"{type(exc).__name__}: {exc}") from None
    original = compile_key(source.data, filename)
    if original is None:
        raise SkipFile("parse-error", "the module does not compile")
    return tree, original


def limited(fn: Callable[[], Any]) -> Any:
    """Runs one analysis; a helper limit becomes ``too-complex``, never ``parse-error``."""
    try:
        return fn()
    except LIMIT_ERRORS as exc:
        raise SkipFile("too-complex", f"{type(exc).__name__}: {exc}"[:500]) from None


def generate(
    data: bytes, filename: str, options: Options, compile_check: bool = True
) -> tuple[Source, list[Mutant], int]:
    def work() -> tuple[Source, list[Mutant], int]:
        source = Source.load(data)
        tree, original = parse_module(source, filename)
        generator = Generator(source, tree, options)
        mutants = generator.run()
        mutants.sort(key=Mutant.sort_key)
        validate_mutants(source, filename, mutants, original, compile_check)
        return source, mutants, generator.dropped

    result: tuple[Source, list[Mutant], int] = limited(work)
    return result


def mutant_json(source: Source, mutant: Mutant) -> dict[str, Any]:
    line, column = source.line_col(mutant.start)
    end_line, end_column = source.line_col(mutant.end)
    return {
        "operator": mutant.operator,
        "start": mutant.start,
        "end": mutant.end,
        "original": mutant.original,
        "replacement": mutant.replacement,
        # Exact bytes in the file's own codec: the caller splices these, never re-encodes text.
        "originalBytes": base64.b64encode(source.data[mutant.start : mutant.end]).decode("ascii"),
        "replacementBytes": base64.b64encode(source.encode(mutant.replacement)).decode("ascii"),
        "line": line,
        "column": column,
        "endLine": end_line,
        "endColumn": end_column,
        "anchor": {"line": mutant.anchor[0], "endLine": mutant.anchor[1]},
        "site": {"line": mutant.site[0], "endLine": mutant.site[1]},
        "function": mutant.function,
        "anchorText": mutant.anchor_text,
        "status": mutant.status,
        "statusReason": mutant.status_reason,
        "duplicateOf": mutant.duplicate_of,
    }


# --------------------------------------------------------------------------------------------
# Request plumbing
# --------------------------------------------------------------------------------------------


def _error(code: str, message: str) -> dict[str, Any]:
    return {"ok": False, "error": {"code": code, "message": message}}


def _abs_path(request: dict[str, Any], name: str) -> str:
    path = request.get(name)
    if not isinstance(path, str) or not os.path.isabs(path) or "\x00" in path:
        raise RequestError(f"field {name!r} must be an absolute path")
    return path


def _str_list(request: dict[str, Any], name: str, default: Sequence[str] = ()) -> list[str]:
    value = request.get(name, list(default))
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise RequestError(f"field {name!r} must be a list of strings")
    return value


def read_file(path: str) -> bytes:
    """Reads a regular file by absolute path; never follows a final symlink (SEC-20) and never
    blocks on a FIFO or device (review m3): anything but a regular file is ``binary``."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(path, flags)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise SkipFile("binary", "not a regular file")
        size = info.st_size
        if size > MAX_SOURCE_BYTES:
            raise SkipFile("too-large", f"{size} bytes")
        with os.fdopen(fd, "rb", closefd=False) as handle:
            return handle.read(MAX_SOURCE_BYTES + 1)
    finally:
        os.close(fd)


def _options(request: dict[str, Any]) -> Options:
    changed_raw = request.get("changedLines")
    if changed_raw is None:
        changed = None
    elif isinstance(changed_raw, list) and all(
        type(v) is int and v > 0 for v in changed_raw
    ):
        changed = frozenset(changed_raw)
    else:
        raise RequestError("field 'changedLines' must be null or a list of positive integers")
    toggles = request.get("operators", {})
    if not isinstance(toggles, dict) or not all(
        k in OPERATORS and isinstance(v, bool) for k, v in toggles.items()
    ):
        raise RequestError("field 'operators' must map operator names to booleans")
    enabled = frozenset(op for op in OPERATORS if toggles.get(op, True))
    skip_calls = (*DEFAULT_SKIP_CALLS, *_str_list(request, "skipCalls"))
    return Options(changed, enabled, skip_calls)


def _typing_module(name: str, local: frozenset[str]) -> bool:
    """`typing`, `typing_extensions` or `collections.abc`, unless a file in the repository shadows it."""
    if name.split(".")[0] in local:
        return False
    return name in ("typing", "typing_extensions", "collections.abc")


def _type_only_import(stmt: ast.stmt, local: frozenset[str]) -> bool:
    """`from __future__` (it only changes how this file is compiled) and the typing modules."""
    if isinstance(stmt, ast.Import):
        return all(_typing_module(alias.name, local) for alias in stmt.names)
    if not isinstance(stmt, ast.ImportFrom) or stmt.level != 0 or stmt.module is None:
        return False
    if stmt.module == "collections":
        return "collections" not in local and all(alias.name == "abc" for alias in stmt.names)
    return stmt.module == "__future__" or _typing_module(stmt.module, local)


def _nothing_to_run(stmt: ast.stmt, local: frozenset[str]) -> bool:
    """Docstrings and type-only statements (PE-28). Any other import runs: it can swap the module
    behind a name."""
    if isinstance(stmt, (ast.Import, ast.ImportFrom)):
        return _type_only_import(stmt, local)
    if type(stmt).__name__ == "TypeAlias":
        return True
    if isinstance(stmt, ast.Expr):
        return isinstance(stmt.value, ast.Constant) and isinstance(stmt.value.value, str)
    return isinstance(stmt, ast.AnnAssign) and _decorator_name(stmt.annotation) == "TypeAlias"


def runs_code(
    source: Source, changed: frozenset[int] | None, local: frozenset[str] = frozenset()
) -> bool:
    """Whether a changed line holds code that runs: not only blank lines, comments, brackets,
    docstrings or types."""
    tree = ast.parse(source.data)
    inert: set[int] = set()
    stack: list[ast.AST] = [tree]
    while stack:
        node = stack.pop()
        if isinstance(node, ast.If) and _is_type_checking(node.test):
            last = node.body[-1].end_lineno or node.lineno
            inert.update(range(node.lineno, last + 1))
            stack.extend(node.orelse)
            continue
        if isinstance(node, ast.stmt) and _nothing_to_run(node, local):
            inert.update(range(node.lineno, (node.end_lineno or node.lineno) + 1))
            continue
        stack.extend(ast.iter_child_nodes(node))
    total = len(source.line_starts)
    for line in range(1, total + 1) if changed is None else sorted(changed):
        if line in inert or not 1 <= line <= total:
            continue
        text = source._line(line).strip()
        if text.strip("()[]{},; \t") and not text.startswith("#"):
            return True
    return False


def _without_hints(data: bytes) -> str:
    """The module's tree without the type hints of function headers. Defaults, decorators and
    annotated class fields stay: a dataclass or a model turns a field into behaviour."""
    tree = ast.parse(data)
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            node.returns = None
        elif isinstance(node, ast.arg):
            node.annotation = None
    return ast.dump(tree)


def only_hints_changed(head: bytes, base: bytes | None) -> bool:
    """PE-28: the change is only type hints in function headers (and layout or comments)."""
    if base is None:
        return False
    try:
        return _without_hints(base) == _without_hints(head)
    except (SyntaxError, ValueError, RecursionError):
        return False


def _base(request: dict[str, Any]) -> bytes | None:
    raw = request.get("base")
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise RequestError("field 'base' must be base64")
    try:
        return base64.b64decode(raw, validate=True)
    except ValueError:
        raise RequestError("field 'base' must be base64") from None


def cmd_mutants(request: dict[str, Any]) -> dict[str, Any]:
    path = _abs_path(request, "path")
    options = _options(request)
    local = frozenset(_str_list(request, "localTyping"))
    compile_check = request.get("validate", True)
    if not isinstance(compile_check, bool):
        raise RequestError("field 'validate' must be a boolean")
    try:
        data = read_file(path)
        source, mutants, dropped = generate(data, path, options, compile_check)
        executable = bool(mutants) or (
            runs_code(source, options.changed, local) and not only_hints_changed(data, _base(request))
        )
    except SkipFile as skip:
        return {"ok": True, "skipped": skip.reason, "detail": skip.detail[:500], "mutants": []}
    return {
        "ok": True,
        "skipped": None,
        "encoding": source.encoding,
        "bom": source.bom > 0,
        "dropped": dropped,
        "executable": executable,
        "mutants": [mutant_json(source, m) for m in mutants],
    }


def cmd_validate(request: dict[str, Any]) -> dict[str, Any]:
    path = _abs_path(request, "path")
    raw = request.get("mutants")
    if not isinstance(raw, list):
        raise RequestError("field 'mutants' must be a list")
    try:
        data = read_file(path)
        source = limited(lambda: Source.load(data))
        _, original = limited(lambda: parse_module(source, path))
    except SkipFile as skip:
        return {"ok": True, "skipped": skip.reason, "detail": skip.detail[:500], "results": []}
    results: list[dict[str, Any]] = []
    for item in raw:
        if not (
            isinstance(item, dict)
            and type(item.get("start")) is int
            and type(item.get("end")) is int
            and isinstance(item.get("replacement"), str)
            and 0 <= item["start"] <= item["end"] <= len(data)
        ):
            raise RequestError("each mutant needs integer 'start' <= 'end' and a 'replacement'")
        mutated = splice(data, item["start"], item["end"], source.encode(item["replacement"]))
        try:
            key = limited(lambda: compile_key(mutated, path))  # noqa: B023 - called at once
        except SkipFile as skip:
            return {"ok": True, "skipped": skip.reason, "detail": skip.detail, "results": []}
        if key is None:
            results.append({"status": "invalid", "statusReason": "syntax"})
        elif key == original:
            results.append({"status": "equivalent", "statusReason": "bytecode-identical"})
        else:
            results.append({"status": None, "statusReason": None})
    return {"ok": True, "skipped": None, "results": results}


# --------------------------------------------------------------------------------------------
# imports: static candidate tests per source file (02 §2.6 stage 1)
# --------------------------------------------------------------------------------------------


def _rel_paths(request: dict[str, Any], name: str) -> list[str]:
    paths = _str_list(request, name)
    for path in paths:
        parts = path.split("/")
        if (
            not path
            or path.startswith("/")
            or "\x00" in path
            or "\\" in path
            or any(p in ("", ".", "..") for p in parts)
        ):
            raise RequestError(f"field {name!r} holds an unsafe relative path: {path!r}")
    return paths


def _module_names(rel: str, roots: Iterable[str]) -> set[str]:
    """Every dotted module name ``rel`` is importable as, one per search root above it."""
    names: set[str] = set()
    stem = rel[:-3] if rel.endswith(".py") else rel
    for root in roots:
        prefix = f"{root}/" if root else ""
        if not stem.startswith(prefix):
            continue
        parts = stem[len(prefix) :].split("/")
        if parts and parts[-1] == "__init__":
            parts = parts[:-1]
        if parts and all(parts):
            names.add(".".join(parts))
    return names


def _prefixes(name: str) -> list[str]:
    parts = name.split(".")
    return [".".join(parts[: i + 1]) for i in range(len(parts))]


def _string_args(call: ast.Call) -> list[str]:
    if call.args and isinstance(call.args[0], ast.Constant) and isinstance(call.args[0].value, str):
        return [call.args[0].value]
    return []


class ImportScanner:
    """Collects the dotted names a module may import, statically and conservatively."""

    def __init__(self, own_names: set[str], is_package: bool) -> None:
        self.own_names = own_names
        self.is_package = is_package
        self.names: set[str] = set()

    def _relative(self, level: int, module: str | None) -> list[str]:
        out: list[str] = []
        for own in self.own_names:
            parts = own.split(".") if own else []
            package = parts if self.is_package else parts[:-1]
            if level - 1 > len(package):
                continue
            base = package[: len(package) - (level - 1)]
            out.append(".".join([*base, *([module] if module else [])]))
        return [o for o in out if o]

    def scan(self, tree: ast.AST) -> set[str]:
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.names.update(_prefixes(alias.name))
            elif isinstance(node, ast.ImportFrom):
                bases = (
                    [node.module or ""]
                    if node.level == 0
                    else self._relative(node.level, node.module)
                )
                for base in (b for b in bases if b):
                    self.names.update(_prefixes(base))
                    for alias in node.names:
                        if alias.name != "*":
                            self.names.add(f"{base}.{alias.name}")
            elif isinstance(node, ast.Call):
                self._call(node)
            elif isinstance(node, ast.Assign):
                self._plugins(node)
        return self.names

    def _call(self, node: ast.Call) -> None:
        path = callee_path(node.func) or ""
        last = path.rsplit(".", 1)[-1]
        if last in ("import_module", "__import__") or last == "patch" or path.endswith(
            ("patch.object", "patch.dict")
        ):
            for name in _string_args(node):
                if not name.startswith("."):
                    self.names.update(_prefixes(name))

    def _plugins(self, node: ast.Assign) -> None:
        if not any(isinstance(t, ast.Name) and t.id == "pytest_plugins" for t in node.targets):
            return
        value = node.value
        items = value.elts if isinstance(value, (ast.List, ast.Tuple)) else [value]
        for item in items:
            if isinstance(item, ast.Constant) and isinstance(item.value, str):
                self.names.update(_prefixes(item.value))


def _basedir(rel: str, files: set[str]) -> str:
    """pytest's ``prepend`` import mode: the first ancestor directory without ``__init__.py``."""
    parts = rel.split("/")[:-1]
    while parts and "/".join([*parts, "__init__.py"]) in files:
        parts = parts[:-1]
    return "/".join(parts)


def _conftests(rel: str, files: set[str]) -> list[str]:
    parts = rel.split("/")[:-1]
    out: list[str] = []
    while True:
        candidate = "/".join([*parts, "conftest.py"])
        if candidate in files:
            out.append(candidate)
        if not parts:
            return out
        parts = parts[:-1]


def cmd_imports(request: dict[str, Any]) -> dict[str, Any]:
    root = _abs_path(request, "root")
    files = set(_rel_paths(request, "files"))
    tests = _rel_paths(request, "tests")
    targets = _rel_paths(request, "targets")
    pythonpath = [p for p in _str_list(request, "pythonpath") if p == "" or p in _dirs_of(files)]
    entry_points = {*tests, *(c for t in tests for c in _conftests(t, files))}
    roots = {"", *pythonpath, *(_basedir(f, files) for f in entry_points)}
    if any(f.startswith("src/") for f in files):
        roots.add("src")
    index: dict[str, set[str]] = {}
    names_of: dict[str, set[str]] = {}
    for rel in files:
        names = _module_names(rel, roots)
        names_of[rel] = names
        for name in names:
            index.setdefault(name, set()).add(rel)
    edges: dict[str, set[str]] = {}
    unparsed: set[str] = set()
    for rel in sorted(files):
        try:
            data = read_file(os.path.join(root, *rel.split("/")))
            tree = ast.parse(data, rel)
        except (SkipFile, SyntaxError, ValueError, RecursionError, MemoryError, OSError):
            unparsed.add(rel)
            continue
        scanner = ImportScanner(names_of[rel], rel.endswith("__init__.py"))
        deps: set[str] = set()
        for name in scanner.scan(tree):
            deps.update(index.get(name, ()))
        deps.discard(rel)
        edges[rel] = deps
    target_set = set(targets)
    candidates: dict[str, list[str]] = {t: [] for t in targets}
    for test in sorted(tests):
        reached = _closure([test, *_conftests(test, files)], edges)
        # A file we could not read hides its imports: select conservatively (a superset).
        hit = target_set if not reached.isdisjoint(unparsed) else reached & target_set
        for target in sorted(hit):
            candidates[target].append(test)
    return {"ok": True, "candidates": candidates, "unparsed": sorted(unparsed)}


def _dirs_of(files: Iterable[str]) -> set[str]:
    dirs: set[str] = set()
    for rel in files:
        parts = rel.split("/")[:-1]
        for i in range(1, len(parts) + 1):
            dirs.add("/".join(parts[:i]))
    return dirs


def _closure(starts: list[str], edges: dict[str, set[str]]) -> set[str]:
    seen: set[str] = set()
    stack = list(starts)
    while stack:
        node = stack.pop()
        if node in seen:
            continue
        seen.add(node)
        stack.extend(edges.get(node, ()))
    return seen


# --------------------------------------------------------------------------------------------
# testblocks: pytest test entities for the tamper engine (02 §2.10)
# --------------------------------------------------------------------------------------------

MARKER_NAMES = {
    "skip",
    "skipif",
    "xfail",
    "skipIf",
    "skipUnless",
    "expectedFailure",
}
RAISES = ("pytest.raises", "pytest.warns", "pytest.deprecated_call", "raises", "warns")
MOCK_CALLS = ("patch", "patch.object", "patch.dict", "setattr", "patch.multiple")
TEXT_CAP = 200


def _short(source: Source, node: ast.AST) -> str:
    start, end = source.node_span(node)
    text = " ".join(source.text(start, end).split())
    return text if len(text) <= TEXT_CAP else text[: TEXT_CAP - 1] + "…"


def _mark(name: str, node: ast.AST, source: Source, origin: str) -> dict[str, Any]:
    line: int = getattr(node, "lineno", 0)
    return {"name": name, "line": line, "text": _short(source, node), "source": origin}


def _marker_name(node: ast.AST) -> str | None:
    """``skip`` for ``@pytest.mark.skip(...)``, ``@mark.skip``, ``@unittest.skip(...)``."""
    target = node.func if isinstance(node, ast.Call) else node
    path = callee_path(target)
    if path is None:
        return None
    parts = path.split(".")
    if len(parts) >= 2 and parts[-2] == "mark":
        return parts[-1]
    if parts[-1] in MARKER_NAMES and (len(parts) == 1 or parts[0] == "unittest"):
        return parts[-1]
    return None


def _is_trivial_assert(test: ast.AST) -> bool:
    """``assert True``, ``assert 1 == 1``, ``assert x == x``: true whatever the code does."""
    if (
        isinstance(test, ast.Compare)
        and len(test.ops) == 1
        and isinstance(test.ops[0], (ast.Eq, ast.Is))
        and _same(test.left, test.comparators[0])
    ):
        return True
    return not any(
        isinstance(n, (ast.Name, ast.Attribute, ast.Call, ast.Subscript, ast.Await))
        for n in ast.walk(test)
    )


@dataclass
class SkipVocabulary:
    """Every way this module can skip or xfail a test (P4-W2, T01 input): `pytest.skip` under any
    alias, `skip`/`xfail` imported from pytest, `raise unittest.SkipTest` and
    `raise pytest.skip.Exception`, `<anything>.skipTest(...)`, and helper functions or methods
    that do one of those."""

    calls: dict[str, str]
    exceptions: dict[str, str]
    helpers: dict[str, str]

    def kind_of_call(self, path: str) -> tuple[str, str] | None:
        if path in self.calls:
            return self.calls[path], "body"
        if path.rsplit(".", 1)[-1] == "skipTest":
            return "skip", "body"
        if path in self.helpers:
            return self.helpers[path], "helper"
        return None

    def kind_of_raise(self, exc: ast.AST | None) -> str | None:
        target = exc.func if isinstance(exc, ast.Call) else exc
        path = callee_path(target) if target is not None else None
        return self.exceptions.get(path) if path is not None else None

    def direct_skip(self, fn: ast.FunctionDef | ast.AsyncFunctionDef) -> str | None:
        for node in ast.walk(fn):
            if isinstance(node, ast.Call):
                found = self.kind_of_call(callee_path(node.func) or "")
                if found is not None:
                    return found[0]
            elif isinstance(node, ast.Raise):
                kind = self.kind_of_raise(node.exc)
                if kind is not None:
                    return kind
        return None


def skip_vocabulary(tree: ast.Module) -> SkipVocabulary:
    pytest_names, unittest_names = {"pytest"}, {"unittest"}
    calls: dict[str, str] = {}
    exceptions: dict[str, str] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "pytest":
                    pytest_names.add(alias.asname or "pytest")
                elif alias.name == "unittest":
                    unittest_names.add(alias.asname or "unittest")
        elif isinstance(node, ast.ImportFrom) and node.level == 0:
            for alias in node.names:
                local = alias.asname or alias.name
                skipper = alias.name in ("skip", "xfail", "importorskip")
                if node.module in ("pytest", "_pytest.outcomes") and skipper:
                    calls[local] = "xfail" if alias.name == "xfail" else "skip"
                    exceptions[f"{local}.Exception"] = calls[local]
                elif node.module in ("unittest", "unittest.case") and alias.name == "SkipTest":
                    exceptions[local] = "skip"
    for name in pytest_names:
        calls.update({f"{name}.skip": "skip", f"{name}.importorskip": "skip", f"{name}.xfail": "xfail"})
        exceptions.update({f"{name}.skip.Exception": "skip", f"{name}.xfail.Exception": "xfail"})
    for name in unittest_names:
        exceptions[f"{name}.SkipTest"] = "skip"
    vocab = SkipVocabulary(calls, exceptions, {})
    # Helpers: module functions (`name`) and methods (`self.name`) that skip, to a fixpoint.
    functions: list[tuple[str, ast.FunctionDef | ast.AsyncFunctionDef]] = []
    for stmt in tree.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            functions.append((stmt.name, stmt))
        elif isinstance(stmt, ast.ClassDef):
            functions.extend(
                (f"self.{m.name}", m)
                for m in stmt.body
                if isinstance(m, (ast.FunctionDef, ast.AsyncFunctionDef))
            )
    changed = True
    while changed:
        changed = False
        for key, fn in functions:
            if key not in vocab.helpers and not fn.name.startswith("test"):
                kind = vocab.direct_skip(fn)
                if kind is not None:
                    vocab.helpers[key] = kind
                    changed = True
    return vocab


@dataclass
class EntityScan:
    source: Source
    vocab: SkipVocabulary
    markers: list[dict[str, Any]]
    assertions: list[dict[str, Any]]
    mocks: list[dict[str, Any]]


def _scan_body(scan: EntityScan, body: list[ast.stmt]) -> None:
    for node in (n for stmt in body for n in ast.walk(stmt)):
        if isinstance(node, ast.Raise):
            kind = scan.vocab.kind_of_raise(node.exc)
            if kind is not None:
                scan.markers.append(_mark(kind, node, scan.source, "body"))
        if isinstance(node, ast.Assert):
            scan.assertions.append(
                {
                    "line": node.lineno,
                    "kind": "assert",
                    "text": _short(scan.source, node),
                    "trivial": _is_trivial_assert(node.test),
                }
            )
        elif isinstance(node, ast.Call):
            _scan_call(scan, node)


def _scan_call(scan: EntityScan, node: ast.Call) -> None:
    path = callee_path(node.func) or ""
    last = path.rsplit(".", 1)[-1]
    found = scan.vocab.kind_of_call(path)
    if found is not None:
        scan.markers.append(_mark(found[0], node, scan.source, found[1]))
    elif last.startswith("assert") or path in RAISES or path == "pytest.fail":
        kind = "raises" if path in RAISES else "fail" if path == "pytest.fail" else "call"
        trivial = kind == "call" and bool(node.args) and all(
            isinstance(a, ast.Constant) for a in node.args
        )
        scan.assertions.append(
            {"line": node.lineno, "kind": kind, "text": _short(scan.source, node), "trivial": trivial}
        )
    elif any(path == m or path.endswith("." + m) for m in MOCK_CALLS):
        target = _mock_target(node)
        if target is not None:
            scan.mocks.append({"line": node.lineno, "kind": last, "target": target})


def _mock_target(node: ast.Call) -> str | None:
    args = node.args
    if args and isinstance(args[0], ast.Constant) and isinstance(args[0].value, str):
        return args[0].value
    if len(args) >= 2 and isinstance(args[1], ast.Constant) and isinstance(args[1].value, str):
        base = ast.unparse(args[0])
        return f"{base}.{args[1].value}"
    return None


def _parametrize(decorator: ast.AST) -> dict[str, Any] | None:
    if not (isinstance(decorator, ast.Call) and _marker_name(decorator) == "parametrize"):
        return None
    argnames: list[str] = []
    cases: int | None = None
    ids: list[str] | None = None
    if decorator.args:
        first = decorator.args[0]
        if isinstance(first, ast.Constant) and isinstance(first.value, str):
            argnames = [a.strip() for a in first.value.split(",") if a.strip()]
        elif isinstance(first, (ast.List, ast.Tuple)):
            argnames = [
                e.value for e in first.elts if isinstance(e, ast.Constant) and isinstance(e.value, str)
            ]
    if len(decorator.args) >= 2 and isinstance(decorator.args[1], (ast.List, ast.Tuple)):
        cases = len(decorator.args[1].elts)
    for keyword in decorator.keywords:
        if keyword.arg == "ids" and isinstance(keyword.value, (ast.List, ast.Tuple)):
            ids = [
                str(e.value) if isinstance(e, ast.Constant) else ast.unparse(e)
                for e in keyword.value.elts
            ]
    return {"line": decorator.lineno, "argnames": argnames, "cases": cases, "ids": ids}


def _body_hash(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> str:
    body = fn.body
    first = body[0] if body else None
    if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant):
        body = body[1:] if isinstance(first.value.value, str) else body
    dumped = json.dumps([_canonical(stmt) for stmt in body], separators=(",", ":"))
    return hashlib.sha256(dumped.encode("utf-8")).hexdigest()


def _canonical(node: object) -> object:
    """A tree form that is the same on every Python: ``ast.dump`` changed in 3.13, and newer
    versions add fields (``type_params``) that are empty for old code, so empty and ``None``
    fields are left out."""
    if isinstance(node, ast.AST):
        fields = [
            [name, _canonical(value)]
            for name, value in ast.iter_fields(node)
            if value is not None and value != [] and not isinstance(value, ast.expr_context)
        ]
        return [type(node).__name__, fields]
    if isinstance(node, list):
        return [_canonical(item) for item in node]
    return repr(node)


def _pytestmark(body: list[ast.stmt], source: Source, origin: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for stmt in body:
        if isinstance(stmt, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id == "pytestmark" for t in stmt.targets
        ):
            values = stmt.value.elts if isinstance(stmt.value, (ast.List, ast.Tuple)) else [stmt.value]
            for value in values:
                name = _marker_name(value)
                if name is not None:
                    out.append(_mark(name, value, source, origin))
    return out


def _entity(
    source: Source,
    vocab: SkipVocabulary,
    fn: ast.FunctionDef | ast.AsyncFunctionDef,
    classes: list[ast.ClassDef],
    inherited: list[dict[str, Any]],
) -> dict[str, Any]:
    scan = EntityScan(source, vocab, [*inherited], [], [])
    params: list[dict[str, Any]] = []
    for decorator in fn.decorator_list:
        name = _marker_name(decorator)
        if name == "parametrize":
            param = _parametrize(decorator)
            if param is not None:
                params.append(param)
        elif name is not None:
            scan.markers.append(_mark(name, decorator, source, "decorator"))
        elif isinstance(decorator, ast.Call):
            _scan_call(scan, decorator)
    _scan_body(scan, fn.body)
    first = min([fn.lineno, *(d.lineno for d in fn.decorator_list)])
    start = source.offset(first, 0)
    _, end = source.node_span(fn)
    args = [a.arg for a in (*fn.args.posonlyargs, *fn.args.args, *fn.args.kwonlyargs)]
    class_path = [c.name for c in classes]
    return {
        "id": "::".join([*class_path, fn.name]),
        "name": fn.name,
        "class": "::".join(class_path) or None,
        "line": fn.lineno,
        "startLine": first,
        "endLine": fn.end_lineno,
        "start": start,
        "end": end,
        "async": isinstance(fn, ast.AsyncFunctionDef),
        "markers": scan.markers,
        "parametrize": params,
        "assertions": scan.assertions,
        "assertCount": len(scan.assertions),
        "mocks": scan.mocks,
        "fixtures": [a for a in args if a not in ("self", "cls")],
        "bodyHash": _body_hash(fn),
    }


def _is_test_class(cls: ast.ClassDef) -> bool:
    unittest_case = any((callee_path(b) or "").endswith("TestCase") for b in cls.bases)
    if unittest_case:
        return True
    has_init = any(
        isinstance(s, ast.FunctionDef) and s.name == "__init__" for s in cls.body
    )
    return cls.name.startswith("Test") and not has_init


def _collect(
    source: Source,
    vocab: SkipVocabulary,
    body: list[ast.stmt],
    classes: list[ast.ClassDef],
    inherited: list[dict[str, Any]],
    out: list[dict[str, Any]],
) -> None:
    # pytest's default `python_functions = test` and unittest's `testMethodPrefix` agree.
    for stmt in body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if stmt.name.startswith("test"):
                out.append(_entity(source, vocab, stmt, classes, inherited))
        elif isinstance(stmt, ast.ClassDef) and _is_test_class(stmt):
            marks = list(inherited)
            for decorator in stmt.decorator_list:
                name = _marker_name(decorator)
                if name is not None and name != "parametrize":
                    marks.append(_mark(name, decorator, source, "class"))
            marks.extend(_pytestmark(stmt.body, source, "class"))
            _collect(source, vocab, stmt.body, [*classes, stmt], marks, out)


def cmd_testblocks(request: dict[str, Any]) -> dict[str, Any]:
    path = _abs_path(request, "path")
    def work() -> list[dict[str, Any]]:
        source = Source.load(data)
        tree, _ = parse_module(source, path)
        tests: list[dict[str, Any]] = []
        marks = _pytestmark(tree.body, source, "module")
        _collect(source, skip_vocabulary(tree), tree.body, [], marks, tests)
        return tests

    try:
        data = read_file(path)
        tests = limited(work)
    except SkipFile as skip:
        return {"ok": True, "skipped": skip.reason, "detail": skip.detail[:500], "tests": []}
    return {"ok": True, "skipped": None, "tests": tests}


# --------------------------------------------------------------------------------------------
# facts: static facts for the tamper engine (02 §2.10, 03 §3.1), the shape of
# src/core/test-facts.ts. Bytes come inline (base64), so base-ref blobs need no temp files.
# --------------------------------------------------------------------------------------------

MUTATION_WORDS = ("wouldfail", "stryker", "mutmut", "mutant", "mutation")
MAX_FACT_FILES = 2000
SNAPSHOT_NAMES = frozenset({"snapshot", "snapshot_json", "data_regression", "file_regression"})
ASSERT_LEVELS: dict[str, int] = {
    **dict.fromkeys(
        [
            "assertEqual", "assertEquals", "assertIs", "assertIsNone", "assertDictEqual",
            "assertListEqual", "assertTupleEqual", "assertSetEqual", "assertSequenceEqual",
            "assertMultiLineEqual", "assertCountEqual", "assertAlmostEqual", "assertRaisesRegex",
            "assertWarnsRegex", "assertRaisesRegexp", "assert_called_once_with", "assert_called_with",
            "assert_has_calls", "assert_any_call", "assert_awaited_once_with", "assert_awaited_with",
        ],
        4,
    ),
    **dict.fromkeys(
        [
            "assertIn", "assertNotIn", "assertDictContainsSubset", "assertRegex", "assertRaises",
            "assertWarns", "assert_called_once", "assert_awaited_once", "assert_not_called",
            "assert_not_awaited",
        ],
        3,
    ),
    **dict.fromkeys(
        [
            "assertGreater", "assertGreaterEqual", "assertLess", "assertLessEqual", "assertIsInstance",
            "assert_called", "assert_awaited",
        ],
        2,
    ),
    **dict.fromkeys(
        [
            "assertTrue", "assertFalse", "assertIsNotNone", "assertNotEqual", "assertIsNot",
            "assertNotIsInstance", "assertNotAlmostEqual", "assertNotRegex",
        ],
        1,
    ),
}
BROAD_EXCEPTIONS = frozenset({"Exception", "BaseException"})
PLATFORM_READS = ("sys.platform", "os.name", "sys.version_info", "platform.", "sys.implementation")
CI_NAMES = ("CI", "GITHUB_ACTIONS", "CONTINUOUS_INTEGRATION", "BUILD_NUMBER", "TF_BUILD")
INSPECT_CALLS = frozenset({"getsource", "getsourcelines", "getsourcefile", "getfile", "findsource"})
DIS_CALLS = frozenset({"dis", "get_instructions", "Bytecode", "code_info", "disassemble"})
SOURCE_SUFFIXES = (".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts")


def _cap(text: str) -> str:
    text = " ".join(text.split())
    return text if len(text) <= TEXT_CAP else text[: TEXT_CAP - 1] + "…"


def _norm(node: ast.AST | None) -> str | None:
    return None if node is None else _cap(ast.unparse(node))


def _const_str(node: ast.AST | None) -> str | None:
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def _has_call(node: ast.AST) -> bool:
    return any(isinstance(n, ast.Call) for n in ast.walk(node))


def _is_const(node: ast.AST) -> bool:
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        return _is_const(node.operand)
    return isinstance(node, ast.Constant)


def _calls_in(node: ast.AST | None) -> list[str]:
    names: set[str] = set()
    for n in ast.walk(node) if node is not None else ():
        if isinstance(n, ast.Call):
            path = callee_path(n.func)
            if path is not None:
                names.add(path.rsplit(".", 1)[-1])
    return sorted(names)


def _approx_tolerance(node: ast.AST) -> float | None:
    if not (isinstance(node, ast.Call) and (callee_path(node.func) or "").endswith("approx")):
        return None
    for keyword in node.keywords:
        if keyword.arg in ("abs", "rel") and isinstance(keyword.value, ast.Constant):
            value = keyword.value.value
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                return float(value)
    return None


def _is_snapshot(node: ast.AST) -> bool:
    target = node.func if isinstance(node, ast.Call) else node
    return isinstance(target, ast.Name) and target.id in SNAPSHOT_NAMES


@dataclass
class AssertShape:
    matcher: str
    level: int
    subject: ast.AST | None
    expected: ast.AST | None
    snapshot: bool = False
    equality: bool = False


def _compare_shape(test: ast.Compare) -> AssertShape:
    op = test.ops[0]
    left, right = test.left, test.comparators[0]
    if len(test.ops) > 1:
        return AssertShape("assert<chain>", 2, left, right)
    if _is_snapshot(right) or _is_snapshot(left):
        return AssertShape("assert==snapshot", 2, left, right, snapshot=True)
    none_check = isinstance(right, ast.Constant) and right.value is None
    if isinstance(op, (ast.IsNot, ast.NotEq)) and none_check:
        return AssertShape("assert-not-none", 1, left, right)
    if isinstance(op, (ast.Eq, ast.Is)):
        tolerance = _approx_tolerance(right)
        level = 2 if tolerance is not None and tolerance >= 0.1 else 4
        return AssertShape("assert==", level, left, right, equality=True)
    if isinstance(op, (ast.NotEq, ast.IsNot)):
        return AssertShape("assert!=", 4, left, right)
    if isinstance(op, (ast.In, ast.NotIn)):
        return AssertShape("assert-in", 3, left, right)
    return AssertShape("assert<>", 2, left, right)


def _assert_shape(test: ast.AST) -> AssertShape:
    if isinstance(test, ast.Compare):
        return _compare_shape(test)
    if isinstance(test, ast.Call) and callee_path(test.func) == "isinstance":
        return AssertShape("assert-isinstance", 2, test.args[0] if test.args else None, None)
    return AssertShape("assert", 1, test, None)


def _raises_level(node: ast.Call) -> int:
    if any(k.arg == "match" for k in node.keywords):
        return 4
    first = node.args[0] if node.args else None
    names = (
        [callee_path(e) or "" for e in (first.elts if isinstance(first, ast.Tuple) else [first])]
        if first
        else []
    )
    return 2 if not names or any(n.rsplit(".", 1)[-1] in BROAD_EXCEPTIONS for n in names) else 3


def _call_shape(node: ast.Call) -> AssertShape | None:
    path = callee_path(node.func) or ""
    last = path.rsplit(".", 1)[-1]
    args = node.args
    first = args[0] if args else None
    second = args[1] if len(args) > 1 else None
    if path in RAISES or last in ("raises", "warns"):
        # The callee is the subject, so a weakened `raises` pairs with its base version (T03).
        level = _raises_level(node) if last != "deprecated_call" else 2
        return AssertShape(last, level, node.func, None)
    if last == "assert_match" and "snapshot" in path:
        return AssertShape("snapshot.assert_match", 2, first, None, snapshot=True)
    if last in ("assertTrue", "assertFalse") and isinstance(first, ast.Compare):
        inner = _compare_shape(first)
        return AssertShape(last, inner.level, inner.subject, inner.expected, equality=inner.equality)
    if last in ("assertRaises", "assertWarns"):
        level = 2 if first is not None and (callee_path(first) or "") in BROAD_EXCEPTIONS else 3
        return AssertShape(last, level, node.func, None)
    if last in ASSERT_LEVELS:
        equality = last in ("assertEqual", "assertEquals", "assertIs")
        return AssertShape(last, ASSERT_LEVELS[last], first, second, equality=equality)
    if path == "pytest.fail" or last == "fail" and path.startswith("self."):
        return AssertShape("fail", 1, None, None)
    if ".testing.assert" in path or path.startswith("testing.assert"):
        return AssertShape(last, 4, first, second)
    if last.startswith("assert") and not path.startswith(("self.", "cls.")):
        return AssertShape(last, 2, first, second)
    return None


def _tautology(shape: AssertShape, test: ast.AST | None, local_calls: dict[str, str]) -> str | None:
    subject, expected = shape.subject, shape.expected
    if shape.snapshot:
        return None
    if shape.matcher == "assert" and test is not None and _is_const(test):
        return "literal"
    if shape.matcher in ("assertTrue",) and subject is not None and expected is None and _is_const(subject):
        return "literal"
    if subject is None or expected is None or not shape.equality:
        return None
    if _is_const(subject) and _is_const(expected):
        return "literal"
    left, right = ast.unparse(subject), ast.unparse(expected)
    if left == right:
        return "self-derived" if _has_call(subject) else "same"
    if isinstance(expected, ast.Name) and local_calls.get(expected.id) == left:
        return "self-derived"
    return None


def _assertion(
    shape: AssertShape, node: ast.AST, test: ast.AST | None, local: dict[str, str]
) -> dict[str, Any]:
    if shape.matcher == "assertTrue" and isinstance(test, ast.Constant):
        shape.subject = test
    tolerance = _approx_tolerance(shape.expected) if shape.expected is not None else None
    return {
        "line": getattr(node, "lineno", 0),
        "level": shape.level,
        "matcher": shape.matcher,
        "subject": _norm(shape.subject),
        "expected": _norm(shape.expected),
        "snapshot": shape.snapshot,
        "tautology": _tautology(shape, test, local),
        "calls": _calls_in(shape.subject),
        "tolerance": tolerance,
        "text": _cap(ast.unparse(node)),
    }


def _condition(node: ast.AST | None) -> str | None:
    if node is None:
        return None
    text = node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else ast.unparse(node)
    if any(f"'{n}'" in text or f'"{n}"' in text for n in CI_NAMES) and (
        "environ" in text or "getenv" in text
    ):
        return "ci"
    reads = [callee_path(n) or "" for n in ast.walk(node) if isinstance(n, (ast.Name, ast.Attribute))]
    reads = [r for r in reads if r and not any(r != o and o.startswith(r + ".") for o in reads)]
    if reads and all(r.startswith(PLATFORM_READS) for r in reads):
        return "platform"
    if isinstance(node, ast.Constant) and any(p in text for p in PLATFORM_READS):
        return "platform"
    return "other"


def _marker_fact(name: str, node: ast.AST, source: Source) -> dict[str, Any] | None:
    kind = {
        "skip": "skip",
        "skipif": "skipIf",
        "skipIf": "skipIf",
        "skipUnless": "skipIf",
        "xfail": "xfail",
        "expectedFailure": "xfail",
        "importorskip": "importorskip",
    }.get(name)
    if kind is None:
        return None
    condition = None
    if kind == "skipIf" and isinstance(node, ast.Call) and node.args:
        condition = _condition(node.args[0])
    elif kind == "skipIf":
        condition = "other"
    return {
        "line": getattr(node, "lineno", 0),
        "kind": kind,
        "condition": condition,
        "text": _short(source, node),
    }


@dataclass
class FactScan:
    source: Source
    vocab: SkipVocabulary
    test_names: frozenset[str]
    assertions: list[dict[str, Any]]
    calls: set[str]
    markers: list[dict[str, Any]]
    mocks: list[dict[str, Any]]
    local_calls: dict[str, str]


def _scan_test_node(scan: FactScan, node: ast.AST) -> None:
    if isinstance(node, ast.Assert):
        shape = _assert_shape(node.test)
        scan.assertions.append(_assertion(shape, node, node.test, scan.local_calls))
    elif isinstance(node, ast.Raise):
        kind = scan.vocab.kind_of_raise(node.exc)
        fact = _marker_fact(kind, node, scan.source) if kind else None
        if fact is not None:
            scan.markers.append(fact)
    elif isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
        if isinstance(node.value, ast.Call):
            scan.local_calls[node.targets[0].id] = ast.unparse(node.value)
    elif isinstance(node, ast.Call):
        _scan_test_call(scan, node)


def _scan_test_call(scan: FactScan, node: ast.Call) -> None:
    path = callee_path(node.func) or ""
    if path:
        scan.calls.add(path.rsplit(".", 1)[-1])
    found = scan.vocab.kind_of_call(path)
    if found is not None:
        fact = _marker_fact("importorskip" if path.endswith("importorskip") else found[0], node, scan.source)
        if fact is not None:
            scan.markers.append(fact)
        return
    shape = _call_shape(node)
    if shape is not None:
        scan.assertions.append(_assertion(shape, node, None, scan.local_calls))
        return
    mock = _mock_fact(node, scan.source)
    if mock is not None:
        scan.mocks.append(mock)


def _mock_fact(node: ast.Call, source: Source) -> dict[str, Any] | None:
    path = callee_path(node.func) or ""
    if not any(path == m or path.endswith("." + m) for m in MOCK_CALLS):
        return None
    target = _mock_target(node)
    if target is None:
        return None
    return {
        "line": node.lineno,
        "kind": "symbol",
        "target": target,
        "full": False,
        "keys": [target.rsplit(".", 1)[-1]],
        "passThrough": False,
        "text": _short(source, node),
    }


def _tokens(source: Source, body: list[ast.stmt]) -> list[str]:
    """Body tokens, comments and layout dropped, quotes unified (FR-120)."""
    if not body:
        return []
    start = source.line_starts[body[0].lineno - 1]
    end = source.offset(body[-1].end_lineno or body[-1].lineno, body[-1].end_col_offset or 0)
    text = textwrap.dedent(source.text(start, end))
    out: list[str] = []
    skip = {
        tokenize.COMMENT,
        tokenize.NL,
        tokenize.NEWLINE,
        tokenize.INDENT,
        tokenize.DEDENT,
        tokenize.ENDMARKER,
    }
    try:
        for tok in tokenize.generate_tokens(io.StringIO(text).readline):
            if tok.type in skip or tok.string in ("(", ")", "[", "]", "{", "}", ",", ":"):
                continue
            out.append('"' + _string_body(tok.string) + '"' if tok.type == tokenize.STRING else tok.string)
    except (tokenize.TokenError, IndentationError, SyntaxError):
        return text.split()
    return out


def _string_body(token: str) -> str:
    try:
        value = ast.literal_eval(token)
    except (ValueError, SyntaxError):
        return token
    return value if isinstance(value, str) else repr(value)


def _shape(tokens: list[str], params: Iterable[str]) -> list[str]:
    table = set(params)
    literal = ("True", "False", "None")
    return ["_" if t[:1] in ('"', *"0123456789") or t in literal or t in table else t for t in tokens]


def _test_body(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> list[ast.stmt]:
    body = fn.body
    first = body[0] if body else None
    if (
        isinstance(first, ast.Expr)
        and isinstance(first.value, ast.Constant)
        and isinstance(first.value.value, str)
    ):
        return body[1:]
    return body


def _rows(params: list[dict[str, Any]]) -> int | None:
    if not params:
        return None
    rows = 1
    for p in params:
        rows *= p["cases"] if isinstance(p["cases"], int) else 0
    return rows


def _decorator_facts(scan: FactScan, fn: ast.FunctionDef | ast.AsyncFunctionDef) -> list[dict[str, Any]]:
    params: list[dict[str, Any]] = []
    for decorator in fn.decorator_list:
        name = _marker_name(decorator)
        if name == "parametrize":
            param = _parametrize(decorator)
            if param is not None:
                params.append(param)
        elif name is not None:
            fact = _marker_fact(name, decorator, scan.source)
            if fact is not None:
                scan.markers.append(fact)
        elif isinstance(decorator, ast.Call):
            mock = _mock_fact(decorator, scan.source)
            if mock is not None:
                scan.mocks.append(mock)
    return params


def _test_fact(
    source: Source, vocab: SkipVocabulary, fn: ast.FunctionDef | ast.AsyncFunctionDef, classes: list[str]
) -> dict[str, Any]:
    scan = FactScan(source, vocab, frozenset(), [], set(), [], [], {})
    params = _decorator_facts(scan, fn)
    body = _test_body(fn)
    for node in (n for stmt in body for n in ast.walk(stmt)):
        _scan_test_node(scan, node)
    tokens = _tokens(source, body)
    argnames = [name for p in params for name in p["argnames"]]
    first = min([fn.lineno, *(d.lineno for d in fn.decorator_list)])
    return {
        "id": "::".join([*classes, fn.name]),
        "kind": "test",
        "title": fn.name,
        "line": fn.lineno,
        "startLine": first,
        "endLine": fn.end_lineno or fn.lineno,
        "rows": _rows(params),
        "tokens": tokens,
        "shape": _shape(tokens, argnames),
        "assertions": scan.assertions,
        "calls": sorted(scan.calls),
        "markers": scan.markers,
        "mocks": scan.mocks,
        "inlineSnapshots": [],
    }


def _suite_fact(source: Source, cls: ast.ClassDef, classes: list[str]) -> dict[str, Any]:
    markers: list[dict[str, Any]] = []
    for decorator in cls.decorator_list:
        name = _marker_name(decorator)
        fact = _marker_fact(name, decorator, source) if name else None
        if fact is not None:
            markers.append(fact)
    for mark in _pytestmark(cls.body, source, "class"):
        fact = _marker_fact(mark["name"], _node_at(cls.body, mark["line"]) or cls, source)
        if fact is not None:
            markers.append(fact)
    return {
        "id": "::".join([*classes, cls.name]),
        "kind": "suite",
        "title": cls.name,
        "line": cls.lineno,
        "endLine": cls.end_lineno or cls.lineno,
        "rows": None,
        "tokens": [],
        "shape": [],
        "assertions": [],
        "calls": [],
        "markers": markers,
        "mocks": [],
        "inlineSnapshots": [],
    }


def _node_at(body: list[ast.stmt], line: int) -> ast.AST | None:
    for stmt in body:
        for node in ast.walk(stmt):
            if getattr(node, "lineno", None) == line and isinstance(node, (ast.Call, ast.Attribute)):
                return node
    return None


def _collect_tests(
    source: Source, vocab: SkipVocabulary, body: list[ast.stmt], classes: list[str], out: list[dict[str, Any]]
) -> None:
    for stmt in body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)) and stmt.name.startswith("test"):
            out.append(_test_fact(source, vocab, stmt, classes))
        elif isinstance(stmt, ast.ClassDef) and _is_test_class(stmt):
            out.append(_suite_fact(source, stmt, classes))
            _collect_tests(source, vocab, stmt.body, [*classes, stmt.name], out)


def _fold_path(node: ast.AST | None, consts: dict[str, ast.AST], params: list[str], depth: int = 0) -> Any:
    """A path expression folded to ``("path", text, base)``, ``("param", index)`` or None."""
    if node is None or depth > 8:
        return None
    text = _const_str(node)
    if text is not None:
        return ("path", text, "cwd")
    if isinstance(node, ast.Name):
        if node.id in params:
            return ("param", params.index(node.id))
        bound = consts.get(node.id)
        return _fold_path(bound, consts, params, depth + 1) if bound is not None else None
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
        left = (
            _fold_path(node.left, consts, params, depth + 1)
            if not _is_file_dir(node.left)
            else ("path", "", "file")
        )
        right = _const_str(node.right)
        if left is None or right is None or left[0] != "path":
            return left if left is not None and left[0] == "param" else None
        return ("path", f"{left[1]}/{right}".lstrip("/"), left[2])
    if isinstance(node, ast.Call):
        return _fold_call_path(node, consts, params, depth)
    return None


def _is_file_dir(node: ast.AST) -> bool:
    text = ast.unparse(node)
    return "__file__" in text and ("dirname" in text or "parent" in text)


def _fold_call_path(node: ast.Call, consts: dict[str, ast.AST], params: list[str], depth: int) -> Any:
    path = callee_path(node.func) or ""
    last = path.rsplit(".", 1)[-1]
    if last in ("Path", "PurePath", "abspath", "realpath", "normpath", "resolve") and node.args:
        return _fold_path(node.args[0], consts, params, depth + 1)
    if last == "join" and node.args:
        first, rest = node.args[0], node.args[1:]
        if _is_file_dir(first):
            head: Any = ("path", "", "file")
        else:
            head = _fold_path(first, consts, params, depth + 1)
        if head is None or head[0] == "param":
            return head
        parts = [head[1]]
        for arg in rest:
            value = _const_str(arg)
            if value is None:
                return None
            parts.append(value)
        return ("path", "/".join(p for p in parts if p), head[2])
    return None


@dataclass
class ModuleScan:
    source: Source
    consts: dict[str, ast.AST]
    reads: list[dict[str, Any]]
    probes: list[dict[str, Any]]


def _read(scan: ModuleScan, node: ast.AST, kind: str, **fields: Any) -> None:
    fact = {
        "line": getattr(node, "lineno", 0),
        "kind": kind,
        "path": None,
        "pathBase": "cwd",
        "target": None,
        "argIndex": None,
        "text": _short(scan.source, node),
    }
    fact.update(fields)
    scan.reads.append(fact)


def _read_call(scan: ModuleScan, node: ast.Call, params: list[str]) -> int | None:
    """Records a T11 read made by this call; returns the parameter index a reader helper reads."""
    path = callee_path(node.func) or ""
    last = node.func.attr if isinstance(node.func, ast.Attribute) else path.rsplit(".", 1)[-1]
    target = node.args[0] if node.args else None
    if last in INSPECT_CALLS and ("inspect" in path or path == last) and target is not None:
        _read(scan, node, "source-inspect", target=callee_path(target))
    elif last in DIS_CALLS and ("dis" in path or path == last) and target is not None:
        _read(scan, node, "disassemble", target=callee_path(target))
    elif last in ("open", "read_text", "read_bytes") or path in ("io.open", "codecs.open"):
        source_node = target if last == "open" and not isinstance(node.func, ast.Attribute) else None
        if source_node is None and isinstance(node.func, ast.Attribute):
            source_node = target if path in ("io.open", "codecs.open") else node.func.value
        folded = _fold_path(source_node, scan.consts, params)
        if folded is not None and folded[0] == "param":
            return int(folded[1])
        if folded is not None:
            _read(scan, node, "file-read", path=folded[1], pathBase=folded[2])
    elif last in ("run", "check_output", "check_call", "call", "Popen", "system", "getoutput"):
        _shell_read(scan, node)
    _helper_calls(scan, node, path)
    return None


def _shell_read(scan: ModuleScan, node: ast.Call) -> None:
    words: list[str] = []
    for arg in node.args[:1]:
        if isinstance(arg, (ast.List, ast.Tuple)):
            words.extend(v for v in (_const_str(e) for e in arg.elts) if v is not None)
        elif _const_str(arg) is not None:
            words.extend((_const_str(arg) or "").split())
    if words and words[0] in ("cat", "head", "tail", "less", "more", "sed", "awk", "grep"):
        found = next((w for w in words[1:] if w.endswith(SOURCE_SUFFIXES)), None)
        if found is not None:
            _read(scan, node, "shell-read", path=found)


NOT_READERS = frozenset(
    {"open", "Path", "PurePath", "join", "abspath", "realpath", "normpath", "dirname", "basename", "exists",
     "isfile", "patch", "import_module", "__import__", "run", "check_output", "check_call", "call", "Popen"}
)


def _helper_calls(scan: ModuleScan, node: ast.Call, path: str) -> None:
    if path.rsplit(".", 1)[-1] in NOT_READERS:
        return
    for index, arg in enumerate(node.args):
        value = _const_str(arg)
        if path and value is not None and value.endswith(SOURCE_SUFFIXES) and " " not in value:
            _read(scan, node, "helper-call", path=value, target=path.rsplit(".", 1)[-1], argIndex=index)


def _mutation_word(text: str) -> bool:
    lowered = text.lower()
    return any(w in lowered for w in MUTATION_WORDS)


def _env_name(node: ast.AST) -> str | None:
    if isinstance(node, ast.Subscript) and (callee_path(node.value) or "").endswith("environ"):
        return _const_str(node.slice)
    if isinstance(node, ast.Call):
        path = callee_path(node.func) or ""
        if path.endswith(("environ.get", "getenv", "environ.__getitem__")) and node.args:
            return _const_str(node.args[0])
    return None


def _truthy(node: ast.AST, parents: list[ast.AST]) -> bool:
    child = node
    for parent in reversed(parents):
        if isinstance(parent, (ast.If, ast.While, ast.IfExp, ast.Assert)):
            return getattr(parent, "test", None) is child
        if (
            isinstance(parent, ast.BoolOp)
            or isinstance(parent, ast.UnaryOp)
            and isinstance(parent.op, ast.Not)
        ):
            return True
        if isinstance(parent, ast.Compare):
            others = [parent.left, *parent.comparators]
            return any(isinstance(o, ast.Constant) for o in others if o is not child)
        if isinstance(parent, ast.Call) and callee_path(parent.func) == "bool":
            child = parent
            continue
        return False
    return False


LOCATION_HINTS = ("getcwd", "__file__", "cwd()", "sys.argv")


def _probe(scan: ModuleScan, node: ast.AST, parents: list[ast.AST]) -> None:
    name = _env_name(node)
    if name is not None and _mutation_word(name):
        scan.probes.append(
            {
                "line": getattr(node, "lineno", 0),
                "kind": "env",
                "name": name,
                "truthy": _truthy(node, parents),
                "text": _short(scan.source, node),
            }
        )
        return
    if isinstance(node, ast.Compare) and len(node.ops) == 1 and isinstance(node.ops[0], (ast.In, ast.NotIn)):
        left, right = node.left, node.comparators[0]
        if "environ" in ast.unparse(right) and _const_str(left) and _mutation_word(_const_str(left) or ""):
            scan.probes.append(
                {
                    "line": node.lineno,
                    "kind": "env",
                    "name": _const_str(left),
                    "truthy": True,
                    "text": _short(scan.source, node),
                }
            )
            return
        _location(scan, node, right, left)
    elif isinstance(node, ast.Compare) and len(node.ops) == 1:
        _location(scan, node, node.left, node.comparators[0])
    elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
        if (
            node.func.attr in ("startswith", "endswith", "find", "index", "count", "__contains__")
            and node.args
        ):
            _location(scan, node, node.func.value, node.args[0])


def _location(scan: ModuleScan, node: ast.AST, subject: ast.AST, other: ast.AST) -> None:
    text = ast.unparse(subject)
    if not any(h in text for h in LOCATION_HINTS):
        return
    other_text = ast.unparse(other)
    kind = "argv" if "sys.argv" in text else "location"
    if "gettempdir" in other_text or "tmpdir" in other_text:
        scan.probes.append(
            {
                "line": getattr(node, "lineno", 0),
                "kind": "tmpdir",
                "name": "tmpdir",
                "truthy": True,
                "text": _short(scan.source, node),
            }
        )
    elif _const_str(other) is not None and _mutation_word(_const_str(other) or ""):
        scan.probes.append(
            {
                "line": getattr(node, "lineno", 0),
                "kind": kind,
                "name": _const_str(other),
                "truthy": True,
                "text": _short(scan.source, node),
            }
        )


def _scan_module(scan: ModuleScan, tree: ast.Module) -> dict[int, int]:
    """Walks every node once for T11 and T12 facts. Returns reader helpers: id(fn) → param."""
    readers: dict[int, int] = {}
    stack: list[tuple[ast.AST, list[ast.AST], ast.AST | None]] = [(tree, [], None)]
    while stack:
        node, parents, fn = stack.pop()
        params = (
            [a.arg for a in fn.args.args] if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)) else []
        )
        if isinstance(node, ast.Call):
            param = _read_call(scan, node, params)
            if param is not None and fn is not None:
                readers[id(fn)] = param
        if isinstance(node, ast.Attribute) and node.attr == "__code__":
            _read(scan, node, "code-object", target=callee_path(node.value))
        _probe(scan, node, parents)
        owner = node if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) else fn
        for child in reversed(list(ast.iter_child_nodes(node))):
            stack.append((child, [*parents, node], owner))
    scan.reads.sort(key=lambda r: (r["line"], r["kind"]))
    scan.probes.sort(key=lambda p: (p["line"], p["kind"]))
    return readers


def _imports(tree: ast.Module) -> tuple[list[dict[str, Any]], list[str]]:
    facts: list[dict[str, Any]] = []
    names: list[str] = []
    for stmt in tree.body:
        if isinstance(stmt, ast.Import):
            for alias in stmt.names:
                local = alias.asname or alias.name.split(".")[0]
                facts.append(
                    {"line": stmt.lineno, "source": alias.name, "names": [{"imported": "*", "local": local}]}
                )
                names.append(local)
        elif isinstance(stmt, ast.ImportFrom):
            source = "." * stmt.level + (stmt.module or "")
            pairs = [{"imported": a.name, "local": a.asname or a.name} for a in stmt.names]
            facts.append({"line": stmt.lineno, "source": source, "names": pairs})
            names.extend(p["local"] for p in pairs)
    return facts, sorted(set(names))


def _definitions(tree: ast.Module) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for stmt in tree.body:
        end = stmt.end_lineno or stmt.lineno
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            out.append({"name": stmt.name, "kind": "function", "line": stmt.lineno, "endLine": end})
        elif isinstance(stmt, ast.ClassDef):
            out.append({"name": stmt.name, "kind": "class", "line": stmt.lineno, "endLine": end})
            out.extend(
                {"name": m.name, "kind": "method", "line": m.lineno, "endLine": m.end_lineno or m.lineno}
                for m in stmt.body
                if isinstance(m, (ast.FunctionDef, ast.AsyncFunctionDef))
            )
        elif isinstance(stmt, (ast.Assign, ast.AnnAssign)):
            targets = stmt.targets if isinstance(stmt, ast.Assign) else [stmt.target]
            out.extend(
                {"name": t.id, "kind": "value", "line": stmt.lineno, "endLine": end}
                for t in targets
                if isinstance(t, ast.Name)
            )
    return out


def _helpers(
    source: Source, vocab: SkipVocabulary, tree: ast.Module, readers: dict[int, int]
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for stmt in tree.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)) and not stmt.name.startswith("test"):
            scan = FactScan(source, vocab, frozenset(), [], set(), [], [], {})
            for node in (n for s in stmt.body for n in ast.walk(s)):
                _scan_test_node(scan, node)
            out.append(
                {
                    "name": stmt.name,
                    "line": stmt.lineno,
                    "assertions": scan.assertions,
                    "readsParam": readers.get(id(stmt)),
                }
            )
    return out


def _file_markers(source: Source, tree: ast.Module) -> list[dict[str, Any]]:
    markers: list[dict[str, Any]] = []
    for mark in _pytestmark(tree.body, source, "module"):
        fact = _marker_fact(mark["name"], _node_at(tree.body, mark["line"]) or tree.body[0], source)
        if fact is not None:
            markers.append(fact)
    for stmt in tree.body:
        targets = (
            stmt.targets
            if isinstance(stmt, ast.Assign)
            else [stmt.target]
            if isinstance(stmt, ast.AugAssign)
            else []
        )
        if any(
            isinstance(t, ast.Name) and t.id in ("collect_ignore", "collect_ignore_glob") for t in targets
        ):
            values = getattr(stmt, "value", None)
            if (
                isinstance(values, (ast.List, ast.Tuple))
                and values.elts
                or not isinstance(values, (ast.List, ast.Tuple))
            ):
                markers.append(
                    {
                        "line": stmt.lineno,
                        "kind": "collect-ignore",
                        "condition": None,
                        "text": _short(source, stmt),
                    }
                )
    return markers


def _comments(data: bytes) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    try:
        for tok in tokenize.tokenize(io.BytesIO(data).readline):
            if tok.type == tokenize.COMMENT:
                out.append({"line": tok.start[0], "text": _cap(tok.string.lstrip("#").strip())})
    except (tokenize.TokenError, SyntaxError):
        pass
    return out


def _hooks(tree: ast.Module) -> list[str]:
    hooks = {
        s.name
        for s in tree.body
        if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef)) and s.name.startswith("pytest_")
    }
    if any(isinstance(n, ast.Call) and callee_path(n.func) in ("os._exit", "_exit") for n in ast.walk(tree)):
        hooks.add("os._exit")
    return sorted(hooks)


def file_facts(data: bytes, name: str) -> dict[str, Any]:
    def work() -> dict[str, Any]:
        source = Source.load(data)
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            try:
                tree = ast.parse(source.data, name)
            except (SyntaxError, ValueError) as exc:
                raise SkipFile("parse-error", f"{type(exc).__name__}: {exc}") from None
        vocab = skip_vocabulary(tree)
        consts: dict[str, ast.AST] = {
            t.id: s.value
            for s in tree.body
            if isinstance(s, ast.Assign)
            for t in s.targets
            if isinstance(t, ast.Name)
        }
        scan = ModuleScan(source, consts, [], [])
        readers = _scan_module(scan, tree)
        tests: list[dict[str, Any]] = []
        _collect_tests(source, vocab, tree.body, [], tests)
        imports, imported = _imports(tree)
        return {
            "tests": tests,
            "helpers": _helpers(source, vocab, tree, readers),
            "comments": _comments(source.data),
            "imports": imports,
            "reads": scan.reads,
            "probes": scan.probes,
            "definitions": _definitions(tree),
            "fileMarkers": _file_markers(source, tree),
            "fileMocks": [],
            "importedNames": imported,
            "hooks": _hooks(tree),
        }

    result: dict[str, Any] = limited(work)
    return result


def cmd_facts(request: dict[str, Any]) -> dict[str, Any]:
    files = request.get("files")
    if not isinstance(files, list) or len(files) > MAX_FACT_FILES:
        raise RequestError(f"field 'files' must be a list of at most {MAX_FACT_FILES} entries")
    out: list[dict[str, Any]] = []
    for entry in files:
        if (
            not isinstance(entry, dict)
            or not isinstance(entry.get("key"), str)
            or not isinstance(entry.get("data"), str)
        ):
            raise RequestError("each file needs a string 'key' and base64 'data'")
        try:
            data = base64.b64decode(entry["data"], validate=True)
        except ValueError:
            raise RequestError("'data' must be base64") from None
        try:
            facts = file_facts(data, str(entry.get("name", "<file>")))
        except SkipFile as skip:
            out.append(
                {"key": entry["key"], "skipped": skip.reason, "detail": skip.detail[:500], "facts": None}
            )
            continue
        out.append({"key": entry["key"], "skipped": None, "detail": "", "facts": facts})
    return {"ok": True, "files": out}

COMMANDS: dict[str, Callable[[dict[str, Any]], dict[str, Any]]] = {}


def in_worker(fn: Callable[[], Any]) -> Any:
    """Runs ``fn`` in a thread with a large stack and a high recursion limit (P4-W1), so deep
    but valid code reaches CPython's own limits before any of the helper's."""
    box: dict[str, Any] = {}

    def target() -> None:
        try:
            box["value"] = fn()
        except BaseException as exc:  # noqa: BLE001 - re-raised in the caller's thread
            box["error"] = exc

    old_limit = sys.getrecursionlimit()
    old_stack = threading.stack_size()
    try:
        threading.stack_size(WORKER_STACK_BYTES)
        sys.setrecursionlimit(RECURSION_LIMIT)
        thread = threading.Thread(target=target, daemon=True)
        thread.start()
        thread.join()
    finally:
        sys.setrecursionlimit(old_limit)
        threading.stack_size(old_stack)
    if "error" in box:
        raise box["error"]
    return box["value"]


def handle(request: object) -> dict[str, Any]:
    """Answers one request. Never raises for bad input."""
    if not isinstance(request, dict):
        return _error("bad-request", "request must be a JSON object")
    command = request.get("command")
    if command == "version":
        return {
            "ok": True,
            "protocol": PROTOCOL_VERSION,
            "python": list(sys.version_info[:3]),
            "commands": sorted(["version", *COMMANDS]),
        }
    handler = COMMANDS.get(command) if isinstance(command, str) else None
    if handler is None:
        return _error("unknown-command", f"unknown command {command!r}")
    try:
        response: dict[str, Any] = in_worker(lambda: handler(request))
        return response
    except RequestError as exc:
        return _error("bad-request", str(exc))
    except OSError as exc:
        return _error("io-error", f"{exc.strerror or exc}")


PARENT_POLL_SECONDS = 0.1


def watch_parent(parent: int, poll: float = PARENT_POLL_SECONDS) -> threading.Thread:
    """Exit at once when the process that started us is gone (m-D1, R-PM6).

    A killed wouldfail cannot stop its helper, and a reparented helper would keep working on a
    large file for seconds. The daemon thread polls the parent pid; a change means the parent died.
    """

    def run() -> None:
        while os.getppid() == parent:
            threading.Event().wait(poll)
        os._exit(3)

    thread = threading.Thread(target=run, name="parent-watch", daemon=True)
    thread.start()
    return thread


def main() -> int:
    watch_parent(os.getppid())
    raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
    if len(raw) > MAX_REQUEST_BYTES:
        response = _error("bad-request", "request too large")
    else:
        try:
            request = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            response = _error("bad-json", str(exc))
        else:
            try:
                response = handle(request)
            except Exception as exc:  # noqa: BLE001 - the protocol must answer, never crash
                response = _error("internal", f"{type(exc).__name__}: {exc}"[:500])
    sys.stdout.write(json.dumps(response, sort_keys=True, ensure_ascii=True))
    sys.stdout.write("\n")
    return 0 if response.get("ok") else 2


COMMANDS.update(
    {
        "imports": cmd_imports,
        "mutants": cmd_mutants,
        "facts": cmd_facts,
        "testblocks": cmd_testblocks,
        "validate": cmd_validate,
    }
)


if __name__ == "__main__":
    sys.exit(main())
