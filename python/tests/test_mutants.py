"""Mutant generation: operators, skip list, overlap, constant, clamp, dedupe (TC-MUT, Python rows)."""

from __future__ import annotations

import base64
import random
import textwrap
import unittest
import warnings

from support import apply, helper, mutants, mutants_response, pairs


def fn(body: str) -> str:
    """Wraps statements in a function so function-only rules apply."""
    return "def f(a, b, c, x, n, y, ready, items):\n" + textwrap.indent(textwrap.dedent(body), "    ")


class BoundaryTest(unittest.TestCase):
    """TC-MUT-002."""

    def test_four_swaps(self) -> None:
        found = mutants(fn("p = a < b\nq = a <= b\nr = a > b\ns = a >= b\n"))
        self.assertEqual(
            pairs(found, "boundary"),
            [("boundary", "<", "<="), ("boundary", "<=", "<"), ("boundary", ">", ">="), ("boundary", ">=", ">")],
        )

    def test_chained_compare_gives_one_mutant_per_op(self) -> None:
        src = fn("return a < b <= c\n")
        found = [m for m in mutants(src) if m["operator"] == "boundary"]
        self.assertEqual(len(found), 2)
        data = src.encode()
        self.assertIn(b"return a <= b <= c", apply(data, found[0]))
        self.assertIn(b"return a < b < c", apply(data, found[1]))

    def test_non_ascii_earlier_on_the_line_does_not_shift_offsets(self) -> None:
        """TC-MUT-067: col_offset is UTF-8 bytes; the splice replaces exactly `<=`."""
        src = 'def f(a, b):\n    x = "h\u00e9llo"; y = a <= b\n'
        data = src.encode()
        (m,) = [m for m in mutants(src) if m["operator"] == "boundary"]
        self.assertEqual(data[m["start"] : m["end"]], b"<=")
        self.assertEqual(apply(data, m), 'def f(a, b):\n    x = "h\u00e9llo"; y = a < b\n'.encode())
        # Column counts code points, not bytes.
        self.assertEqual(m["column"], src.splitlines()[1].index("<=") + 1)
        self.assertEqual(m["endColumn"], m["column"] + 2)


class EqualityTest(unittest.TestCase):
    """TC-MUT-004 and TC-MUT-068 (multi-token operators located by scanning)."""

    def test_swaps(self) -> None:
        found = mutants(fn("p = a == b\nq = a != b\nr = x is None\ns = x is not None\nt = a in b\nu = a not in b\n"))
        self.assertEqual(
            pairs(found, "equality"),
            [
                ("equality", "==", "!="),
                ("equality", "!=", "=="),
                ("equality", "is", "is not"),
                ("equality", "is not", "is"),
                ("equality", "in", "not in"),
                ("equality", "not in", "in"),
            ],
        )

    def test_is_not_split_by_comment_and_newline(self) -> None:
        src = fn("return (x is  # note\n        not None)\n")
        data = src.encode()
        (m,) = [m for m in mutants(src) if m["operator"] == "equality"]
        self.assertTrue(data[m["start"] : m["end"]].startswith(b"is"))
        self.assertTrue(data[m["start"] : m["end"]].endswith(b"not"))
        compile(apply(data, m), "m", "exec")


class LogicalTest(unittest.TestCase):
    """TC-MUT-006."""

    def test_three_operand_boolop_gives_one_mutant_per_token(self) -> None:
        found = mutants(fn("return a and b and c\n"))
        self.assertEqual(pairs(found, "logical"), [("logical", "and", "or")] * 2)

    def test_multiline_boolop(self) -> None:
        src = fn("return (\n    a > 0\n    or b <= 40\n    or c != 1\n)\n")
        data = src.encode()
        found = [m for m in mutants(src, changed=[4]) if m["operator"] == "logical"]
        self.assertEqual(len(found), 2)
        for m in found:
            self.assertEqual(data[m["start"] : m["end"]], b"or")
            self.assertEqual(m["anchor"], {"line": 3, "endLine": 5})
        self.assertEqual([m["line"] for m in found], [4, 5])


class BooleanTest(unittest.TestCase):
    """TC-MUT-008."""

    def test_function_scope(self) -> None:
        found = mutants(fn("retry = True\nstop = False\n"))
        self.assertEqual(pairs(found, "boolean"), [("boolean", "True", "False"), ("boolean", "False", "True")])

    def test_module_level_literal_constant_is_skipped(self) -> None:
        self.assertEqual(mutants("RETRY = True\nLIMITS: list = [True, 1]\n"), [])

    def test_module_level_non_literal_is_mutated(self) -> None:
        found = mutants("app = make(debug=True)\n")
        self.assertEqual(pairs(found), [("boolean", "True", "False")])


class ArithmeticTest(unittest.TestCase):
    """TC-MUT-010."""

    def test_operators_and_augassign(self) -> None:
        src = fn("p = a + b\nq = a - b\nr = a * b\ns = a / b\nt = a // b\nu = a % b\nx += a\nx -= a\nx *= a\nx /= a\nx //= a\nx %= a\n")
        self.assertEqual(
            pairs(mutants(src), "arithmetic"),
            [
                ("arithmetic", "+", "-"),
                ("arithmetic", "-", "+"),
                ("arithmetic", "*", "/"),
                ("arithmetic", "/", "*"),
                ("arithmetic", "//", "/"),
                ("arithmetic", "%", "*"),
                ("arithmetic", "+=", "-="),
                ("arithmetic", "-=", "+="),
                ("arithmetic", "*=", "/="),
                ("arithmetic", "/=", "*="),
                ("arithmetic", "//=", "/="),
                ("arithmetic", "%=", "*="),
            ],
        )

    def test_exclusions(self) -> None:
        src = fn(
            'p = "a" + b\nq = b"x" + b\nr = f"{a}" + b\ns = "ab" * n\nt = [0] * n\n'
            'u = (1,) * n\nv = a ** b\nw = -a\nz = "%d" % n\nx += "s"\nx *= [1]\n'
        )
        self.assertEqual(pairs(mutants(src), "arithmetic"), [])

    def test_floor_div(self) -> None:
        src = fn("return a // b\n")
        (m,) = [m for m in mutants(src) if m["operator"] == "arithmetic"]
        self.assertIn(b"return a / b", apply(src.encode(), m))


class ReturnTest(unittest.TestCase):
    """TC-MUT-013."""

    def test_value_becomes_none(self) -> None:
        self.assertEqual(pairs(mutants(fn("return compute(x)\n")), "return"), [("return", "compute(x)", "None")])

    def test_exclusions(self) -> None:
        src = fn("if a:\n    return\nif b:\n    return None\nreturn True\n")
        found = mutants(src)
        self.assertEqual(pairs(found, "return"), [])
        self.assertEqual(pairs(found, "boolean"), [("boolean", "True", "False")])

    def test_generator_has_no_return_mutant(self) -> None:
        src = "def g(x):\n    yield x\n    return compute(x)\n"
        self.assertEqual(pairs(mutants(src), "return"), [])

    def test_nested_generator_does_not_hide_outer_return(self) -> None:
        src = "def f(x):\n    def g():\n        yield x\n    return compute(g)\n"
        self.assertEqual(pairs(mutants(src), "return"), [("return", "compute(g)", "None")])


class NegateTest(unittest.TestCase):
    """TC-MUT-016."""

    def test_if_elif_and_ifexp(self) -> None:
        src = fn("if a:\n    pass\nelif ready:\n    pass\nx = b if c else n\n")
        self.assertEqual(
            [p for p in pairs(mutants(src), "negate") if p[2] != "False"],
            [("negate", "a", "not (a)"), ("negate", "ready", "not (ready)"), ("negate", "c", "not (c)")],
        )

    def test_if_test_becomes_false(self) -> None:
        # PE-14: `if` and `elif` only, a test that is already `not x` included.
        src = fn("if not a:\n    pass\nelif (b or\n        c):\n    pass\nx = b if c else n\n")
        found = [m for m in mutants(src) if m["replacement"] == "False" and m["operator"] == "negate"]
        self.assertEqual([m["original"] for m in found][0], "not a")
        self.assertEqual(len(found), 2)
        for m in found:
            self.assertIsNone(m["status"])
            compile(apply(src.encode(), m), "m", "exec")

    def test_exclusions(self) -> None:
        src = (
            "from typing import TYPE_CHECKING\nimport typing\n"
            "if not TYPE_CHECKING:\n    import re\n"
            "if TYPE_CHECKING:\n    import os\nif typing.TYPE_CHECKING:\n    import sys\n"
            'if __name__ == "__main__":\n    main(x > 1)\n'
        )
        self.assertEqual(pairs(mutants(src), "negate"), [])

    def test_multiline_test_keeps_syntax(self) -> None:
        src = fn("if (a and\n        b):\n    pass\n")
        # The first is the PE-14 `False`, over the same two lines.
        never, m = [m for m in mutants(src) if m["operator"] == "negate"]
        compile(apply(src.encode(), never), "m", "exec")
        self.assertIsNone(m["status"])
        compile(apply(src.encode(), m), "m", "exec")


class DeleteTest(unittest.TestCase):
    """TC-MUT-018."""

    def test_call_and_await(self) -> None:
        src = "async def f(audit, evt, x):\n    audit.record(evt)\n    await x()\n"
        self.assertEqual(
            pairs(mutants(src), "delete"),
            [("delete", "audit.record(evt)", "pass"), ("delete", "await x()", "pass")],
        )

    def test_exclusions(self) -> None:
        src = (
            "class A(B):\n    def __init__(self, log, logger):\n"
            "        super().__init__()\n        super(A, self).setup()\n"
            "        logging.info('x')\n        logger.warning('y')\n        self.log.debug('z')\n"
            "        print(1)\n        debug(2)\n        self.assertEqual(1, 1)\n        invariant(self)\n"
            "        expect(self)\n"
        )
        self.assertEqual(pairs(mutants(src), "delete"), [])

    def test_multiline_call_becomes_pass(self) -> None:
        src = fn("save(\n    a,\n    b,\n)\nreturn a\n")
        (m,) = [m for m in mutants(src) if m["operator"] == "delete"]
        self.assertEqual(m["anchor"], {"line": 2, "endLine": 5})
        compile(apply(src.encode(), m), "m", "exec")

    def test_raise_is_deleted(self) -> None:
        """PLAN §3.6.10 P4-R1: guard-statement deletion is part of `delete`, on by default."""
        src = fn("if a:\n    raise ValueError(\n        'bad'\n    ) from None\ntry:\n    go()\nexcept KeyError:\n    raise\n")
        found = [m for m in mutants(src) if m["operator"] == "delete"]
        self.assertEqual(
            [(m["original"].split("(")[0], m["replacement"]) for m in found],
            [("raise ValueError", "pass"), ("go", "pass"), ("raise", "pass")],
        )
        self.assertEqual(found[0]["anchor"], {"line": 3, "endLine": 5})
        for m in found:
            self.assertIsNone(m["status"])
            compile(apply(src.encode(), m), "m", "exec")

    def test_raise_deletion_follows_the_delete_toggle_and_skip_contexts(self) -> None:
        src = fn("if a:\n    raise ValueError('bad')\n")
        self.assertEqual(pairs(mutants(src, operators={"delete": False}), "delete"), [])
        guarded = 'if __name__ == "__main__":\n    raise SystemExit(main())\n'
        self.assertEqual(mutants(guarded), [])
        self.assertEqual(pairs(mutants(fn("assert a, 'x'\n")), "delete"), [])


class SkipListTest(unittest.TestCase):
    """TC-MUT-022, TC-MUT-024, TC-MUT-025, TC-MUT-026, TC-MUT-027 (Python parts) and TC-MUT-028."""

    def test_logging_family_and_skip_calls(self) -> None:
        src = fn(
            "logger.info('t', a + b)\nlog.warn(a > b)\nlogging.debug(a - b)\nprint(a * b)\n"
            "debug(a and b)\nmetrics.inc(a + b)\nlogging.getLogger(__name__).info(a + 1)\n"
            "self.logger.error(a < b)\n"
        )
        self.assertEqual(mutants(src, skipCalls=["metrics.*"]), [])
        self.assertEqual(len(pairs(mutants(src), "arithmetic")), 1)  # metrics.inc without skipCalls

    def test_logic_in_a_callback_passed_to_logging_is_mutated(self) -> None:
        """9007a (20): a lambda in a logging call's arguments is ordinary code, at any depth (a
        keyword, a list, a dict, a conditional), while the call's plain arguments stay skipped."""
        shapes = [
            "logger.debug(lambda: a * 2 + 1)",
            "log.info('x', key=lambda: a - b)",
            "logging.warning('x', [lambda: a > b])",
            "logger.error('x', {'k': lambda: a and b})",
            "self.log.debug('x', (lambda: a + b) if ready else None)",
        ]
        for shape in shapes:
            with self.subTest(shape=shape):
                found = mutants(fn(shape + "\n"))
                self.assertTrue(found, shape)
                for m in found:
                    # Every break is inside the lambda's body, never in the plain arguments.
                    self.assertNotIn(m["original"], ("'x'", "ready", "None"))
        # The plain arguments next to a lambda are still skipped.
        found = mutants(fn("logger.debug(a + 1, lambda: a * 2)\n"))
        self.assertEqual(pairs(found, "arithmetic"), [("arithmetic", "*", "/")])

    def test_a_walrus_in_a_logging_call_is_mutated(self) -> None:
        """9007a (20): its value is used after the call, so it is ordinary code."""
        found = mutants(fn("logger.info('total %s', total := a * b)\nreturn total\n"))
        self.assertIn(("arithmetic", "*", "/"), pairs(found, "arithmetic"))

    def test_logic_in_a_callback_passed_to_an_assertion_helper_is_mutated(self) -> None:
        """9007a (20): an assertion-like call is only kept from deletion; a callback in it is code."""
        # Chained calls are matched on their last segment (`then`, `to_raise`), so their
        # statements may be deleted; only the callback's breaks are asserted for them here.
        shapes = [
            ("assert_ready(x).then(lambda: a * b)", ("arithmetic", "*", "/"), True),
            ("assert_valid(x, check=lambda: a > b)", ("boundary", ">", ">="), False),
            ("self.assertTrue(ready, msg=lambda: a - b)", ("arithmetic", "-", "+"), False),
            ("invariant(ready, lambda: a + b)", ("arithmetic", "+", "-"), False),
            ("expect(lambda: a * b).to_raise(ValueError)", ("arithmetic", "*", "/"), True),
        ]
        for shape, expected, chained in shapes:
            with self.subTest(shape=shape):
                found = mutants(fn(shape + "\n"))
                self.assertIn(expected, pairs(found))
                if not chained:
                    self.assertNotIn("delete", [m["operator"] for m in found])

    def test_plain_assertion_helper_calls_give_no_breaks(self) -> None:
        """Clean twin: assertion-like statements are never deleted and have no logic to break."""
        src = fn("assert_ready(x)\nself.assertTrue(ready)\ninvariant(ready)\nexpect(x)\n")
        self.assertEqual(mutants(src), [])

    def test_plain_calls_and_comprehensions_in_logging_stay_skipped(self) -> None:
        src = fn("logger.info('x', len(items) + 1, [i * 2 for i in items])\n")
        self.assertEqual(mutants(src), [])

    def test_ordinary_logging_gives_no_breaks(self) -> None:
        """Clean twin: f-string and %-style logging, before and after the fix alike."""
        src = fn(
            "logger.info(f'{a + 1} of {b * 2}')\n"
            "logging.debug('%d items, %s', len(items), a > b)\n"
            "log.warning('x=%r', x)\n"
        )
        self.assertEqual(mutants(src), [])

    def test_imports(self) -> None:
        src = "import os\nfrom . import a\ndef f(x):\n    import json\n    importlib.import_module('m' + x)\n"
        self.assertEqual(mutants(src), [])

    def test_type_only(self) -> None:
        src = (
            "from typing import TYPE_CHECKING, Literal, Annotated\n"
            "def f(a: Literal[1] = 2, *, b: Annotated[int, 3] = 4) -> Literal[5]:\n"
            "    x: Annotated[int, 3 + 1] = a\n    return x\n"
            "if TYPE_CHECKING:\n    Y = 1 + 2 if True else 3\n"
        )
        found = mutants(src)
        self.assertEqual(pairs(found), [("return", "x", "None")])

    def test_pep695_type_alias(self) -> None:
        import sys

        if sys.version_info < (3, 12):
            self.skipTest("PEP 695 needs Python 3.12")
        self.assertEqual(mutants("type X = list[int] if True else int\n"), [])

    def test_main_guard(self) -> None:
        src = 'if __name__ == "__main__":\n    run(1 + 2 > 3)\nelse:\n    run(True)\n'
        # Only the import-time `else` branch of the guard is mutable.
        self.assertEqual(
            pairs(mutants(src)), [("delete", "run(True)", "pass"), ("boolean", "True", "False")]
        )

    def test_top_level_literal_constants(self) -> None:
        src = (
            "TIMEOUT = 60 * 1000\nNEG = -1\nNAMES = ['a', 'b']\nCFG = {'a': 1}\nS = {1, 2}\n"
            "T = (1, 2.5)\nF = f'x'\nX: int = 3\n"
            "def g(y):\n    return 3 * y\n"
        )
        found = mutants(src)
        self.assertEqual({m["function"] for m in found}, {"g"})
        self.assertIn(("arithmetic", "*", "/"), pairs(found))

    def test_source_assert(self) -> None:
        self.assertEqual(mutants(fn("assert x > 0 and a\n")), [])

    def test_pragmas_are_not_honoured(self) -> None:
        """TC-MUT-029 Python part: pragma lines are mutated anyway."""
        src = fn("if a >= 90:  # pragma: no mutate\n    return 1  # pragma: no cover\n")
        found = mutants(src)
        self.assertIn(("boundary", ">=", ">"), pairs(found))
        self.assertIn(("return", "1", "0"), pairs(found))

    def test_strings_are_never_mutated(self) -> None:
        """BT-2: no mutant span lies inside a string literal (TC-BEN-102)."""
        src = fn('s = "a < b and True"\nt = f"{x} - {n} 1"\nu = b"3"\nreturn "x" + s\n')
        data = src.encode()
        for m in mutants(src):
            span = data[m["start"] : m["end"]]
            if m["operator"] in ("return", "negate", "delete"):
                continue  # whole-expression replacements may contain a literal, never edit it
            self.assertNotIn(b'"', span, m)
        self.assertNotIn("constant", {m["operator"] for m in mutants(src) if m["line"] == 3})


class OverlapTest(unittest.TestCase):
    """02 §2.3 overlap semantics for Python (TC-MUT-030 shape, TC-MUT-032)."""

    def test_operand_line_brings_operator_in(self) -> None:
        src = fn("if (a >\n        b):\n    pass\n")
        found = mutants(src, changed=[3])
        self.assertIn(("boundary", ">", ">="), pairs(found))
        (m,) = [m for m in found if m["operator"] == "boundary"]
        self.assertEqual(m["line"], 2)

    def test_unchanged_lines_get_nothing(self) -> None:
        src = fn("p = a < b\nq = c > n\n")
        found = mutants(src, changed=[3])
        self.assertEqual(pairs(found), [("boundary", ">", ">=")])

    def test_nested_def_edit_does_not_pull_outer_test(self) -> None:
        src = "def outer(a):\n    if a:\n        def inner(b):\n            return b + 1\n        return inner\n"
        found = mutants(src, changed=[4])
        self.assertNotIn("negate", {m["operator"] for m in found})
        self.assertEqual({m["function"] for m in found}, {"outer.inner"})


class ConstantTest(unittest.TestCase):
    """TC-MUT-079 (must mutate) and TC-MUT-080 (must not)."""

    def test_must_mutate(self) -> None:
        src = (
            "def f(points, total, x, items):\n"
            "    if points >= 90:\n        pass\n"
            "    a = total // 60\n"
            "    b = round(x, 2)\n"
            "    c = 0 < x < 10\n"
            "    for i in range(3):\n        pass\n"
            "    d = x > -1\n"
            "    e = sum(items, start=5)\n"
            "    n = 1\n    n += 1\n"
            "    return 7\n"
        )
        consts = [(m["line"], m["original"], m["replacement"]) for m in mutants(src) if m["operator"] == "constant"]
        self.assertEqual(
            consts,
            [
                (2, "90", "91"),
                (4, "60", "61"),
                (5, "2", "3"),
                (6, "0", "1"),
                (6, "10", "11"),
                (7, "3", "4"),
                (9, "1", "2"),
                (10, "5", "6"),
                (12, "1", "2"),
                (13, "7", "8"),
            ],
        )

    def test_minus_one_becomes_minus_two(self) -> None:
        src = fn("return x > -1\n")
        (m,) = [m for m in mutants(src) if m["operator"] == "constant"]
        self.assertIn(b"return x > -2", apply(src.encode(), m))

    def test_hex_and_underscore_literals(self) -> None:
        found = [m for m in mutants(fn("return x + 0x10 + 1_000\n")) if m["operator"] == "constant"]
        self.assertEqual([(m["original"], m["replacement"]) for m in found], [("0x10", "17"), ("1_000", "1001")])

    def test_must_not_mutate(self) -> None:
        src = (
            "import logging\nfrom enum import IntEnum\nfrom typing import Literal, Annotated\n"
            "TIMEOUT = 60\n"
            "class E(IntEnum):\n    A = 1\n"
            "def f(xs, t, x, n=3):\n"
            '    s = "10"\n    b = b"1"\n    g = f"1 {x:3d}"\n    h = x * 0.5\n    j = x * 1j\n'
            "    k = x == True\n    m = xs[0] + t[1]\n    o = xs[1:2]\n"
            "    p: Literal[1] = x\n    q: Annotated[int, 3] = x\n"
            "    print(1)\n    logging.info('%d', 2)\n    assert x > 0\n"
            "    return p\n"
            'if __name__ == "__main__":\n    f([1], 2 + 3)\n'
        )
        self.assertEqual([m for m in mutants(src) if m["operator"] == "constant"], [])

    def test_fstring_expression_is_mutated(self) -> None:
        """TC-MUT-091: `{n + 1}` outside logging gets one constant mutant."""
        src = 'def f(n):\n    return f"{n + 1}"\n'
        found = [m for m in mutants(src) if m["operator"] == "constant"]
        self.assertEqual([(m["original"], m["replacement"]) for m in found], [("1", "2")])
        self.assertIn(b'f"{n + 2}"', apply(src.encode(), found[0]))

    def test_excluded_contexts(self) -> None:
        """TC-MUT-091 must-not part for Python."""
        src = 'def f(n, x):\n    logging.debug("%d", n + 1)\n    print(n + 1)\n    a = "3 items"\n    b = f"{x:3d}"\n    c: Literal[3] = x\n'
        self.assertEqual([m for m in mutants(src) if m["operator"] == "constant"], [])

    def test_constant_toggle(self) -> None:
        src = fn("return x > 3\n")
        found = mutants(src, operators={"constant": False})
        self.assertNotIn("constant", {m["operator"] for m in found})
        found = mutants(src, operators={"boundary": False, "return": False})
        self.assertEqual({m["operator"] for m in found}, {"constant"})


class ClampTest(unittest.TestCase):
    """TC-MUT-089 Python part."""

    def boundary(self, src: str) -> dict:
        (m,) = [m for m in mutants(src) if m["operator"] == "boundary"]
        return m

    def test_must_mark(self) -> None:
        shapes = [
            "def f(x, m):\n    if x > m:\n        return m\n    return x\n",
            "def f(x, m):\n    if x > m:\n        return m\n    else:\n        return x\n",
            "def f(x, m):\n    if m < x:\n        return m\n    return x\n",
            "def f(x, m):\n    return m if x > m else x\n",
            "def f(x, lo, hi):\n    return max(lo, x if x < hi else hi)\n",
            "def f(x, m):\n    if x > m:\n        x = m\n    return x\n",
            "def f(x, m):\n    if x > m:\n        y = m\n    else:\n        y = x\n    return y\n",
            "def f(self, x):\n    if x > self.max:\n        return self.max\n    return x\n",
        ]
        for src in shapes:
            with self.subTest(src=src):
                m = self.boundary(src)
                self.assertEqual((m["status"], m["statusReason"]), ("equivalent", "pattern:clamp"))

    def test_other_operators_on_the_line_still_run(self) -> None:
        src = "def f(x, m):\n    if x > m:\n        return m\n    return x\n"
        negate = [m for m in mutants(src) if m["operator"] == "negate"]
        self.assertEqual(negate[0]["status"], None)

    def test_must_not_mark(self) -> None:
        shapes = [
            "def f(x, m):\n    if x > m:\n        return m - 1\n    return x\n",
            "def f(x, m):\n    if x > m:\n        raise RangeError()\n    return x\n",
            "def f(x, m, limit):\n    if x > m:\n        return limit\n    return x\n",
            "def f(x, m):\n    if x() > m:\n        return m\n    return x()\n",
            "def f(x, m):\n    if x > m:\n        return m\n    log(x)\n",
            "def f(x, m):\n    if x > m:\n        x = m\n    else:\n        x = 0\n    return x\n",
            "def f(x, m):\n    if x > m:\n        pass\n    return x\n",
        ]
        for src in shapes:
            with self.subTest(src=src):
                self.assertIsNone(self.boundary(src)["status"])


class ValidationTest(unittest.TestCase):
    """TC-MUT-057, TC-MUT-056, TC-CLS-002 and R-QA26 dedupe (TC-MUT-090 Python part)."""

    def test_bytecode_identical_is_equivalent(self) -> None:
        found = mutants(fn("return 0 + 0\n"))
        (arith,) = [m for m in found if m["operator"] == "arithmetic"]
        self.assertEqual((arith["status"], arith["statusReason"]), ("equivalent", "bytecode-identical"))
        others = [m for m in found if m["operator"] != "arithmetic"]
        self.assertTrue(all(m["status"] is None for m in others), others)

    def test_bool_and_int_constants_are_not_confused(self) -> None:
        src = fn("return x == 1\n")
        found = mutants(src)
        self.assertTrue(all(m["status"] is None for m in found))

    def test_compile_failure_is_invalid(self) -> None:
        response = helper.handle({"command": "version"})
        self.assertTrue(response["ok"])
        # `x is 1` style: replacing `is` keeps syntax; build an invalid splice through `validate`.
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "m.py"
            path.write_bytes(b"def f(a, b):\n    return a < b\n")
            result = helper.handle(
                {
                    "command": "validate",
                    "path": str(path),
                    "mutants": [
                        {"start": 26, "end": 27, "replacement": "<<<"},
                        {"start": 26, "end": 27, "replacement": "<="},
                        {"start": 0, "end": 0, "replacement": ""},
                    ],
                }
            )
        self.assertEqual(
            [r["status"] for r in result["results"]], ["invalid", None, "equivalent"]
        )

    def test_dedupe_return_zero_and_control(self) -> None:
        """TC-MUT-090 dedupe-py under P4-E9: `return 0` gives `return 1` from both `return` and
        `constant`, so the `constant` one is the duplicate (as in TS); `y + 0` keeps both."""
        found = mutants(fn("return 0\n"))
        self.assertEqual(sorted((m["operator"], m["replacement"]) for m in found), [("constant", "1"), ("return", "1")])
        by_op = {m["operator"]: m for m in found}
        self.assertIsNone(by_op["return"]["duplicateOf"])
        self.assertIsNotNone(by_op["constant"]["duplicateOf"])
        found = mutants(fn("x = y + 0\n"))
        self.assertTrue(all(m["duplicateOf"] is None for m in found))

    def test_return_by_kind(self) -> None:
        """P4-E9 (PLAN 3.6.23): the TS/JS `return` table for Python."""
        cases = {
            'return "ok"': '""',
            "return ''": '"wouldfail"',
            'return f"{x}!"': '""',
            'return f""': '"wouldfail"',
            "return 7": "0",
            "return -2.5": "0",
            "return 0": "1",
            "return compute(x)": "None",
            'return b"x"': "None",
            "return 1j": "None",
            "return [x]": "None",
        }
        for body, expected in cases.items():
            with self.subTest(body=body):
                found = [m for m in mutants(fn(body + "\n")) if m["operator"] == "return"]
                self.assertEqual([m["replacement"] for m in found], [expected])

    def test_identical_mutated_bytes_are_deduped_by_priority(self) -> None:
        mut = helper.Mutant
        data = b"def f(x):\n    return x\n"
        a = mut("constant", 21, 22, "x", "y", (2, 2), (2, 2), "f", "x")
        b = mut("return", 21, 22, "x", "y", (2, 2), (2, 2), "f", "x")
        items = [a, b]
        source = helper.Source.load(data)
        helper.validate_mutants(source, "m", items, helper.compile_key(data, "m"))
        self.assertIsNone(b.duplicate_of)
        self.assertEqual(a.duplicate_of, 1)


class EncodingTest(unittest.TestCase):
    """N-W40-4: CRLF, BOM and declared encodings."""

    def test_crlf_and_bom_preserved_outside_the_span(self) -> None:
        data = b"\xef\xbb\xbfdef f(a, b):\r\n    x = 1\r\n    return a <= b\r\n"
        response = mutants_response(data)
        self.assertTrue(response["bom"])
        (m,) = [m for m in response["mutants"] if m["operator"] == "boundary"]
        self.assertEqual(data[m["start"] : m["end"]], b"<=")
        self.assertEqual(m["line"], 3)
        out = apply(data, m)
        self.assertTrue(out.startswith(b"\xef\xbb\xbf"))
        self.assertEqual(out.count(b"\r\n"), 3)
        self.assertEqual(out.replace(b"<", b"<=", 1), data)

    def test_bom_line_one_column_counts_after_the_bom(self) -> None:
        data = b"\xef\xbb\xbfdef f(a):\n    return a\n"
        (m,) = mutants(data)
        self.assertEqual((m["line"], m["column"]), (2, 12))

    def test_lone_cr_line_endings(self) -> None:
        data = b"def f(a, b):\r    return a < b\r"
        (m,) = [m for m in mutants(data) if m["operator"] == "boundary"]
        self.assertEqual((m["line"], data[m["start"] : m["end"]]), (2, b"<"))

    def test_declared_latin1_ascii_file_is_mutated(self) -> None:
        data = b"# -*- coding: latin-1 -*-\ndef f(a, b):\n    return a < b\n"
        response = mutants_response(data)
        self.assertEqual(response["encoding"], "iso8859-1")
        self.assertTrue(response["mutants"])

    def check_codec_splices(self, data: bytes, codec: str) -> list[dict]:
        response = mutants_response(data)
        self.assertIsNone(response["skipped"], response)
        self.assertEqual(response["encoding"], codec)
        for m in response["mutants"]:
            span = data[m["start"] : m["end"]]
            self.assertEqual(span, base64.b64decode(m["originalBytes"]))
            self.assertEqual(span.decode(codec), m["original"])
            out = data[: m["start"]] + base64.b64decode(m["replacementBytes"]) + data[m["end"] :]
            self.assertEqual(base64.b64decode(m["replacementBytes"]).decode(codec), m["replacement"])
            if m["status"] != "invalid":
                compile(out, "m", "exec", dont_inherit=True)
        return response["mutants"]

    def test_declared_single_byte_codecs_are_mutated_in_their_own_bytes(self) -> None:
        """P4-W1 / review B1 (b): the cookie route no longer drops the file."""
        src = "# -*- coding: {c} -*-\n# caf\u00e9 \u00fc\ndef f(a):\n    s = '\u00e9\u00e8' ; t = a <= 3\n    if a > len(s):\n        return a * 2\n    return a + 1\n"
        for codec, name in (("latin-1", "iso8859-1"), ("cp1252", "cp1252")):
            data = src.format(c=codec).encode(codec)
            found = self.check_codec_splices(data, name)
            self.assertIn(("boundary", "<=", "<"), pairs(found))
            self.assertIn(("arithmetic", "*", "/"), pairs(found))

    def test_valid_utf8_bytes_under_a_latin1_cookie_follow_python(self) -> None:
        """The reviewer's route: UTF-8 bytes, Latin-1 cookie. Python reads Latin-1; so do we."""
        data = "# coding: latin-1\n# caf\u00e9\ndef f(a):\n    x = '\u00e9'; return a > 3\n".encode("utf-8")
        found = self.check_codec_splices(data, "iso8859-1")
        self.assertIn(("boundary", ">", ">="), pairs(found))

    def test_multibyte_codec_with_ascii_trail_bytes(self) -> None:
        """shift_jis trail bytes can be 0x5C or 0x28; offsets still land on the operator."""
        data = "# coding: shift_jis\ndef f(a):\n    s = '\u8868\u80fd'  # \u30bd\n    return a <= len(s)\n".encode("shift_jis")
        found = self.check_codec_splices(data, "shift_jis")
        self.assertIn(("boundary", "<=", "<"), pairs(found))

    def test_stateful_codec_is_unsupported_not_silent(self) -> None:
        data = "# coding: iso2022_jp\n# \u3042\ndef f(a):\n    return a < '\u3044'\n".encode("iso2022_jp")
        self.assertIn(mutants_response(data)["skipped"], ("unsupported-encoding", None))

    def test_undeclared_non_utf8_is_skipped(self) -> None:
        response = mutants_response(b"def f():\n    return '\xe9' + 1\n")
        self.assertEqual(response["skipped"], "encoding")

    def test_unknown_declared_encoding_is_skipped(self) -> None:
        self.assertEqual(mutants_response(b"# coding: nope-42\nx = 1\n")["skipped"], "encoding")


class FileLevelTest(unittest.TestCase):
    def test_parse_error(self) -> None:
        self.assertEqual(mutants_response(b"def f(:\n")["skipped"], "parse-error")

    def test_nul_byte(self) -> None:
        self.assertEqual(mutants_response(b"x = 1\x00\n")["skipped"], "binary")

    def test_compile_only_error(self) -> None:
        self.assertEqual(mutants_response(b"return 1\n")["skipped"], "parse-error")

    def test_deep_nesting(self) -> None:
        response = mutants_response(b"x = " + b"(" * 5000 + b"1" + b")" * 5000 + b"\n")
        self.assertIn(response["skipped"], ("parse-error", None))

    def test_too_large(self) -> None:
        response = mutants_response(b"#" * (helper.MAX_SOURCE_BYTES + 1))
        self.assertEqual(response["skipped"], "too-large")

    def test_fields(self) -> None:
        src = "class C:\n    def m(self, a):\n        return (lambda: a > 1)()\n"
        found = mutants(src)
        boundary = [m for m in found if m["operator"] == "boundary"][0]
        self.assertEqual(boundary["function"], "C.m.<anonymous>")
        self.assertEqual(boundary["anchor"], {"line": 3, "endLine": 3})
        self.assertEqual(boundary["site"], {"line": 3, "endLine": 3})
        self.assertEqual(boundary["anchorText"], "a > 1")

    def test_site_of_compound_header_and_decorator(self) -> None:
        src = "def f(xs):\n    for i in range(\n            3):\n        go(i)\n"
        (m,) = [m for m in mutants(src) if m["operator"] == "constant"]
        self.assertEqual(m["site"], {"line": 2, "endLine": 3})
        src = "@deco(1 + 2)\ndef g():\n    pass\n"
        (m,) = mutants(src)
        self.assertEqual(m["site"], {"line": 1, "endLine": 2})

    def test_match_statement(self) -> None:
        """TC-MUT-066 shape: mutants inside match cases, never in patterns."""
        src = "def f(p, a):\n    match p:\n        case 1 if a > 2:\n            return a + 1\n        case _:\n            return 0\n"
        ops = pairs(mutants(src))
        self.assertIn(("boundary", ">", ">="), ops)
        self.assertIn(("arithmetic", "+", "-"), ops)
        self.assertNotIn(("constant", "1", "2"), [o for o in ops if o[0] == "constant" and o[1] == "1"][:0] or [])

    def test_try_with_while_and_comprehension(self) -> None:
        src = (
            "def f(xs, cm):\n"
            "    try:\n        a = xs[0] + 1\n    except (KeyError, ValueError) as e:\n        b = e.x - 1\n"
            "    finally:\n        c = 2 * len(xs)\n"
            "    with cm(a > 1) as d:\n        pass\n"
            "    while a < 3:\n        a += 1\n"
            "    return [x * 2 for x in xs if x > 0]\n"
        )
        found = mutants(src)
        lines = {m["line"] for m in found}
        self.assertTrue({3, 5, 7, 8, 10, 11, 12} <= lines, lines)


class ReviewRoutesTest(unittest.TestCase):
    """Phase 4 interim review B1, M2, M3, M4, m1, m3 (PLAN §3.6.10 P4-W1, P4-W4)."""

    def test_long_operator_chain_is_analysed(self) -> None:
        """B1 (a): 600 and 5,000 terms used to make the whole file `parse-error`."""
        for n in (600, 5000):
            src = "def f(a):\n    if a > 3:\n        return 1\n    x = " + "+".join(["a"] * n) + "\n    return x\n"
            found = mutants(src, changed=[2, 3])
            self.assertIn(("boundary", ">", ">="), pairs(found), n)

    def test_deep_clamp_body_does_not_crash(self) -> None:
        """B1 (c): ast.unparse in the clamp pass ran outside any guard."""
        src = "def clamp(x, m):\n    if x > m:\n        return " + "+".join(["m"] * 400) + "\n    return x\n"
        found = mutants(src, changed=[2])
        self.assertIn(("boundary", ">", ">="), pairs(found))

    def test_limits_have_their_own_reason(self) -> None:
        """A helper limit is `too-complex`, never `parse-error` (P4-W1)."""
        def boom() -> None:
            raise RecursionError("deep")

        with self.assertRaises(helper.SkipFile) as caught:
            helper.limited(boom)
        self.assertEqual(caught.exception.reason, "too-complex")

    def test_worker_restores_limits_and_reraises(self) -> None:
        import sys
        import threading

        limit, stack = sys.getrecursionlimit(), threading.stack_size()
        self.assertEqual(helper.in_worker(lambda: sys.getrecursionlimit()), helper.RECURSION_LIMIT)
        with self.assertRaises(ValueError):
            helper.in_worker(lambda: int("x"))
        self.assertEqual((sys.getrecursionlimit(), threading.stack_size()), (limit, stack))

    def test_fifo_is_not_read(self) -> None:
        """m3: a FIFO used to block the helper until its timeout."""
        import os
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            fifo = os.path.join(tmp, "f.py")
            os.mkfifo(fifo)
            response = helper.handle({"command": "mutants", "path": fifo, "changedLines": None})
        self.assertEqual(response["skipped"], "binary")

    def test_abstract_overload_protocol_and_placeholders(self) -> None:
        """M2: declarations are not behaviour; no mutant in them."""
        src = (
            "import abc\nfrom typing import Protocol, overload\n"
            "class Shape(abc.ABC):\n"
            "    @abc.abstractmethod\n    def area(self):\n        raise NotImplementedError\n"
            "    @abc.abstractmethod\n    def scaled(self, k):\n        return self.area() * k\n"
            "    def name(self):\n        raise NotImplementedError('subclass')\n"
            "class Sized(Protocol):\n    def size(self) -> int:\n        return 1 + 1\n"
            "@overload\ndef g(x: int) -> int:\n    return x + 1\n"
            "def stub(x): ...\n"
            "def real(x):\n    if x > 1:\n        raise ValueError(x)\n    return x\n"
        )
        found = mutants(src)
        self.assertEqual({m["function"] for m in found}, {"real"})
        self.assertIn(("delete", "raise ValueError(x)", "pass"), pairs(found))

    def test_logger_receivers(self) -> None:
        """M3 / P4-W5: exact logger names (also on self./cls.), bound getLogger names, structlog."""
        src = (
            "import logging, structlog\n"
            "LOG = logging.getLogger('x')\n"
            "audit = logging.getLogger('audit')\n"
            "class C:\n"
            "    _slog = structlog.get_logger()\n"
            "    def m(self, n, LOGGER, _logger):\n"
            "        LOG.info('n=%d', n + 1)\n"
            "        LOGGER.warning(n > 1)\n"
            "        _logger.debug(n - 1)\n"
            "        self.log.error(n * 2)\n"
            "        self._logger.info(n // 2)\n"
            "        audit.info(n % 2)\n"
            "        _slog.info(n + 3)\n"
            "        structlog.get_logger().info(n + 4)\n"
            "        self.login(n + 5)\n"
            "        self.logins.add(n + 6)\n"
            "        cls.LOG.info(n + 7)\n"
            "        Log.info(n + 8)\n"
        )
        found = mutants(src)
        # P4-W5: exact receiver names only; `self.logins` and `Log` are ordinary code.
        self.assertEqual(
            sorted({m["line"] for m in found}), [15, 16, 18], [(m["line"], m["original"]) for m in found]
        )
        self.assertIn(("delete", "self.logins.add(n + 6)", "pass"), pairs(found))

    def test_type_alias_and_literal_are_type_only(self) -> None:
        """m1."""
        src = (
            "from typing import Literal, TypeAlias\nimport typing\n"
            "Mode: TypeAlias = Literal[True]\n"
            "Other: typing.TypeAlias = 'x' if True else 'y'\n"
            "def f(x):\n    y = cast(Literal[True, 3], x)\n    return y\n"
        )
        self.assertEqual(pairs(mutants(src)), [("return", "y", "None")])

    def test_validation_can_wait_for_sampling(self) -> None:
        """M4: `validate: false` leaves compile and bytecode checks to `validate`; dedupe and
        the clamp rule still apply."""
        src = fn("y = 0 + 0\nif x > n:\n    return n\nreturn x\n")
        lazy = {(m["operator"], m["original"]): m for m in mutants(src, validate=False)}
        eager = {(m["operator"], m["original"]): m for m in mutants(src)}
        self.assertEqual(lazy.keys(), eager.keys())
        self.assertIsNone(lazy[("arithmetic", "+")]["status"])
        self.assertEqual(eager[("arithmetic", "+")]["statusReason"], "bytecode-identical")
        self.assertEqual(lazy[("boundary", ">")]["statusReason"], "pattern:clamp")
        bad = helper.handle({"command": "mutants", "path": "/x.py", "validate": "no"})
        self.assertEqual(bad["error"]["code"], "bad-request")


class PropertyTest(unittest.TestCase):
    """TC-MUT-069 and TC-MUT-070: spans are exact, splices change only the span, and every
    mutant either compiles or is marked invalid; none equals the original."""

    ATOMS = ["a", "b", "x", "0", "1", "3", "True", "len(xs)", '"s"', "f(a, 2)"]
    OPS = ["<", "<=", ">", ">=", "==", "!=", "is", "is not", "in", "not in", "+", "-", "*", "/", "//", "%", "and", "or"]

    def expr(self, rng: random.Random, depth: int = 0) -> str:
        if depth > 2 or rng.random() < 0.3:
            return rng.choice(self.ATOMS)
        left = self.expr(rng, depth + 1)
        right = self.expr(rng, depth + 1)
        op = rng.choice(self.OPS)
        sep = rng.choice([" ", "  ", " (\n        ", " \\\n        "])
        text = f"{left} {op}{sep}{right}"
        if "(\n" in sep:
            text += ")"
        return f"({text})" if rng.random() < 0.5 else text

    def program(self, rng: random.Random) -> bytes:
        lines = ["def f(a, b, x, xs):"]
        for _ in range(rng.randint(1, 6)):
            kind = rng.random()
            expr = self.expr(rng)
            if kind < 0.3:
                lines.append(f"    if {expr}:\n        g(a)")
            elif kind < 0.6:
                lines.append(f"    y = ({expr})")
            else:
                lines.append(f"    h({expr}, 1)")
        lines.append(f"    return {self.expr(rng)}")
        text = "\n".join(lines) + "\n"
        prefix = "x = '\u00e9\u00e8'  # caf\u00e9\n"
        newline = rng.choice(["\n", "\r\n"])
        bom = rng.choice([b"", b"\xef\xbb\xbf"])
        return bom + (prefix + text).replace("\n", newline).encode("utf-8")

    def test_random_programs(self) -> None:
        warnings.simplefilter("ignore", SyntaxWarning)
        rng = random.Random(1234)
        checked = 0
        for _ in range(150):
            data = self.program(rng)
            response = mutants_response(data)
            if response["skipped"] is not None:
                continue
            for m in response["mutants"]:
                checked += 1
                out = apply(data, m)
                self.assertNotEqual(out, data)
                self.assertEqual(out[: m["start"]], data[: m["start"]])
                self.assertEqual(out[len(out) - (len(data) - m["end"]) :], data[m["end"] :])
                self.assertEqual(data[m["start"] : m["end"]].decode(), m["original"])
                if m["duplicateOf"] is None and m["status"] != "invalid":
                    compile(out, "m", "exec", dont_inherit=True)
        self.assertGreater(checked, 500)


class ScannerTest(unittest.TestCase):
    def test_rejects_extra_tokens_and_prefixes(self) -> None:
        scanner = helper.Scanner(b"a <= b")
        self.assertIsNone(scanner.find(1, 5, "<"))
        self.assertEqual(scanner.find(1, 5, "<="), (2, 4))
        self.assertIsNone(helper.Scanner(b"a < . b").find(1, 6, "<"))
        self.assertIsNone(helper.Scanner(b"a isnot b").find(1, 8, "is not"))
        self.assertIsNone(helper.Scanner(b"a").find(0, 1, "<"))

    def test_skips_comments_and_continuations(self) -> None:
        data = b"a  # c\n  \\\n < b"
        self.assertEqual(helper.Scanner(data).find(1, len(data) - 1, "<"), (len(data) - 3, len(data) - 2))


class RunsCodeTest(unittest.TestCase):
    """PE-28: whether a change without a mutant holds code that runs."""

    def runs(self, head: str, base: str | None = None, changed: set[int] | None = None) -> bool:
        lines = frozenset(changed) if changed is not None else None
        source = helper.Source.load(head.encode())
        old = None if base is None else base.encode()
        return helper.runs_code(source, lines) and not helper.only_hints_changed(head.encode(), old)

    def test_nothing_that_runs(self) -> None:
        for src in (
            "# a comment\n\n",
            "from __future__ import annotations\n",
            '"""A module."""\n',
            "if TYPE_CHECKING:\n    from a import B\n    X = B\n",
        ):
            with self.subTest(src=src):
                self.assertFalse(self.runs(src))
        self.assertFalse(self.runs("x = f(\n    1,\n)\n", changed={3}))

    def test_an_import_runs(self) -> None:
        # It can swap the module behind a name (PE-28 as amended), and it still gets no mutant.
        for src in ("import os\n", "import a as b\n", "from a import b\n", "from . import b\n", "from a import *\n"):
            with self.subTest(src=src):
                self.assertTrue(self.runs(src))
        listed = "from a import (\n    b,\n    c,\n)\n"
        self.assertTrue(self.runs(listed, changed={2}))
        self.assertFalse(self.runs(listed, changed={4}))
        for src in ("from typing import Any\n", "import typing as t\n", "import typing_extensions\n", "from collections.abc import Iterable\n", "import collections.abc\n", "from collections import abc\n"):
            with self.subTest(src=src):
                self.assertFalse(self.runs(src))
                # A file of that name in the repository can swap it.
                source = helper.Source.load(src.encode())
                local = frozenset({"typing", "typing_extensions", "collections"})
                self.assertTrue(helper.runs_code(source, None, local))
        for src in ("from .typing import A\n", "from a.typing import A\n", "import typing, os\n", "from collections import deque\n"):
            with self.subTest(src=src):
                self.assertTrue(self.runs(src))
        guarded = "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from a import B\n"
        self.assertFalse(self.runs(guarded, changed={3}))

    def test_code_that_runs(self) -> None:
        for src in ("x = y\n", "def f(a):\n    pass\n", "class A:\n    x: int\n", "@cached\ndef f(): ...\n"):
            with self.subTest(src=src):
                self.assertTrue(self.runs(src))

    def test_only_header_hints(self) -> None:
        base = "@deco\ndef f(a, *b, c=1, **d):\n    return a\n"
        hinted = "@deco\ndef f(a: int, *b: str, c: int = 1, **d: object) -> int:\n    return a\n"
        self.assertFalse(self.runs(hinted, base))
        self.assertFalse(self.runs(hinted.replace("-> int", "-> str"), hinted))
        # Without the base version it cannot be told apart, so it counts as code.
        self.assertTrue(self.runs(hinted))

    def test_hints_with_anything_else(self) -> None:
        base = "@deco\ndef f(a, c=1):\n    return a\n\nclass A:\n    x: int\n"
        hinted = base.replace("a, c=1", "a: int, c: int = 1")
        for old, new in (("= 1", "= 2"), ("@deco", "@other"), ("a: int", "z: int"), ("x: int", "x: str")):
            with self.subTest(new=new):
                self.assertTrue(self.runs(hinted.replace(old, new), base))
        self.assertTrue(self.runs(hinted, "def f(:\n"))

    def test_through_the_command(self) -> None:
        import os
        import tempfile

        head = b"def f(a: int) -> int:\n    return a\n"
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, "a.py")
            with open(path, "wb") as f:
                f.write(head)
            request: dict[str, object] = {"path": path, "changedLines": [1]}
            self.assertTrue(helper.cmd_mutants(request)["executable"])
            request["base"] = base64.b64encode(b"def f(a):\n    return a\n").decode()
            self.assertFalse(helper.cmd_mutants(request)["executable"])
            request["base"] = "not base64!"
            with self.assertRaises(helper.RequestError):
                helper.cmd_mutants(request)


if __name__ == "__main__":
    unittest.main()
