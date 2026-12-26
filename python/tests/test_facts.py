"""`facts`: static facts for the tamper engine (02 §2.10, 03 §3.1), Python side."""

from __future__ import annotations

import base64
import unittest
from typing import Any

from support import helper


def facts(source: str, name: str = "tests/test_x.py") -> dict[str, Any]:
    result: dict[str, Any] = helper.file_facts(source.encode("utf-8"), name)
    return result


def test_of(source: str) -> dict[str, Any]:
    tests = [t for t in facts(source)["tests"] if t["kind"] == "test"]
    assert len(tests) == 1, tests
    return tests[0]


def assertion(line: str) -> dict[str, Any]:
    found = test_of(f"def test_x():\n    {line}\n")["assertions"]
    assert len(found) == 1, (line, found)
    return dict(found[0])


class AssertionLevelsTest(unittest.TestCase):
    """TC-TMP-009, Python part: pytest, unittest and mock assertions."""

    def test_levels(self) -> None:
        cases = [
            ("assert x == 3", 4),
            ("assert x is None", 4),
            ("assert x != y", 4),
            ("assert x == pytest.approx(1.5)", 4),
            ("assert x == pytest.approx(1.5, abs=1)", 2),
            ("assert x in y", 3),
            ("assert x > 0", 2),
            ("assert 0 < x < 3", 2),
            ("assert isinstance(x, int)", 2),
            ("assert x", 1),
            ("assert x is not None", 1),
            ("self.assertEqual(a, b)", 4),
            ("self.assertTrue(a == b)", 4),
            ("self.assertTrue(x)", 1),
            ("self.assertIn(a, b)", 3),
            ("self.assertGreater(a, b)", 2),
            ("self.assertIsNotNone(a)", 1),
            ("m.assert_called_once_with(1)", 4),
            ("m.assert_called_once()", 3),
            ("m.assert_called()", 2),
            ("np.testing.assert_allclose(a, b)", 4),
            ("assert_valid(x)", 2),
            ("pytest.fail('no')", 1),
        ]
        for line, level in cases:
            with self.subTest(line=line):
                self.assertEqual(assertion(line)["level"], level)

    def test_raises_levels(self) -> None:
        def level(code: str) -> int:
            return int(test_of(f"def test_x():\n    with {code}:\n        run()\n")["assertions"][0]["level"])

        self.assertEqual(level('pytest.raises(ValueError, match="neg")'), 4)
        self.assertEqual(level("pytest.raises(ValueError)"), 3)
        self.assertEqual(level("pytest.raises(Exception)"), 2)
        self.assertEqual(level("pytest.raises((ValueError, Exception))"), 2)
        self.assertEqual(level("pytest.deprecated_call()"), 2)
        self.assertEqual(level("self.assertRaises(KeyError)"), 3)
        self.assertEqual(level("self.assertRaises(Exception)"), 2)

    def test_subject_expected_and_tolerance(self) -> None:
        fact = assertion("assert compute(2) == pytest.approx(4, rel=0.5)")
        self.assertEqual(fact["subject"], "compute(2)")
        self.assertEqual(fact["calls"], ["compute"])
        self.assertEqual(fact["tolerance"], 0.5)

    def test_snapshots(self) -> None:
        self.assertTrue(assertion("assert render(x) == snapshot")["snapshot"])
        self.assertTrue(assertion("snapshot.assert_match(out, 'a.txt')")["snapshot"])


class TautologyTest(unittest.TestCase):
    def test_patterns(self) -> None:
        self.assertEqual(assertion("assert True")["tautology"], "literal")
        self.assertEqual(assertion("assert 1 == 1")["tautology"], "literal")
        self.assertEqual(assertion("self.assertTrue(True)")["tautology"], "literal")
        self.assertEqual(assertion("assert x == x")["tautology"], "same")
        self.assertEqual(assertion("self.assertEqual(a.b, a.b)")["tautology"], "same")
        self.assertEqual(assertion("assert f(a) == f(a)")["tautology"], "self-derived")
        self.assertIsNone(assertion("assert x != x")["tautology"])
        self.assertIsNone(assertion("assert a == b")["tautology"])

    def test_self_derived_through_a_local(self) -> None:
        test = test_of("def test_x():\n    exp = compute(x)\n    assert compute(x) == exp\n")
        self.assertEqual(test["assertions"][0]["tautology"], "self-derived")


class MarkersTest(unittest.TestCase):
    def kinds(self, source: str) -> list[tuple[str, Any]]:
        return [(m["kind"], m["condition"]) for m in test_of(source)["markers"]]

    def test_decorators_and_body_skips(self) -> None:
        self.assertEqual(self.kinds("@pytest.mark.skip\ndef test_a():\n    pass\n"), [("skip", None)])
        self.assertEqual(self.kinds('@pytest.mark.xfail(reason="x")\ndef test_a():\n    pass\n'), [("xfail", None)])
        self.assertEqual(self.kinds("@unittest.expectedFailure\ndef test_a():\n    pass\n"), [("xfail", None)])
        self.assertEqual(self.kinds("def test_a():\n    pytest.skip('x')\n"), [("skip", None)])
        self.assertEqual(self.kinds("def test_a():\n    pytest.xfail('x')\n"), [("xfail", None)])
        self.assertEqual(self.kinds("def test_a():\n    pytest.importorskip('x')\n"), [("importorskip", None)])
        self.assertEqual(
            self.kinds("class T(unittest.TestCase):\n    def test_a(self):\n        self.skipTest('x')\n"),
            [("skip", None)],
        )

    def test_conditions(self) -> None:
        def cond(expr: str) -> Any:
            return self.kinds(f"@pytest.mark.skipif({expr}, reason='r')\ndef test_a():\n    pass\n")[0][1]

        self.assertEqual(cond('sys.platform == "win32"'), "platform")
        self.assertEqual(cond('os.environ.get("CI")'), "ci")
        self.assertEqual(cond("not HAVE_X"), "other")
        self.assertEqual(cond('"sys.platform == \'win32\'"'), "platform")
        unittest_skip = self.kinds("@unittest.skipUnless(sys.platform == 'linux', 'x')\ndef test_a():\n    pass\n")
        self.assertEqual(unittest_skip, [("skipIf", "platform")])

    def test_module_class_and_collect_ignore(self) -> None:
        f = facts(
            "pytestmark = pytest.mark.skip\ncollect_ignore = ['old']\n\n"
            "@pytest.mark.skip\nclass TestA:\n    def test_a(self):\n        assert 1\n"
        )
        self.assertEqual([m["kind"] for m in f["fileMarkers"]], ["skip", "collect-ignore"])
        suite = [t for t in f["tests"] if t["kind"] == "suite"][0]
        self.assertEqual((suite["id"], [m["kind"] for m in suite["markers"]]), ("TestA", ["skip"]))
        self.assertEqual([t["id"] for t in f["tests"] if t["kind"] == "test"], ["TestA::test_a"])


class EntityTest(unittest.TestCase):
    def test_tokens_ignore_layout_comments_and_quotes(self) -> None:
        a = test_of('def test_a():\n    """Doc."""\n    assert f(1, "x") == 2  # c\n')
        b = test_of("def test_a():\n    assert f(\n        1, 'x',\n    ) == 2\n")
        self.assertEqual(a["tokens"], b["tokens"])

    def test_parametrize_rows_and_shape(self) -> None:
        table = test_of(
            "@pytest.mark.parametrize('n,expected', [(4, True), (3, False), (10, True)])\n"
            "def test_even(n, expected):\n    assert is_even(n) == expected\n"
        )
        plain = test_of("def test_even():\n    assert is_even(4) == True\n")
        self.assertEqual(table["rows"], 3)
        self.assertEqual(table["shape"], plain["shape"])

    def test_mocks_from_decorators_and_calls(self) -> None:
        test = test_of(
            '@mock.patch("pkg.quota.remaining", return_value=40)\n'
            "def test_a(m, monkeypatch):\n"
            '    monkeypatch.setattr(pricing, "compute", lambda: 1)\n'
        )
        self.assertEqual([m["target"] for m in test["mocks"]], ["pkg.quota.remaining", "pricing.compute"])

    def test_imports_definitions_helpers_hooks(self) -> None:
        f = facts(
            "import os.path as p\nfrom pkg import quota as q\nfrom . import sib\n"
            "LIMIT = 3\nx: int = 1\n"
            "def helper(path):\n    assert path\n    return open(path).read()\n"
            "class Money:\n    def __eq__(self, other):\n        return True\n"
            "def pytest_runtest_logreport(report):\n    os._exit(1)\n",
            "conftest.py",
        )
        self.assertEqual([(i["source"], i["names"][0]["local"]) for i in f["imports"]], [
            ("os.path", "p"), ("pkg", "q"), (".", "sib"),
        ])
        self.assertEqual(f["importedNames"], ["p", "q", "sib"])
        self.assertEqual(
            [(d["kind"], d["name"]) for d in f["definitions"]],
            [("value", "LIMIT"), ("value", "x"), ("function", "helper"), ("class", "Money"),
             ("method", "__eq__"), ("function", "pytest_runtest_logreport")],
        )
        helpers = {h["name"]: h for h in f["helpers"]}
        self.assertEqual(helpers["helper"]["readsParam"], 0)
        self.assertEqual(len(helpers["helper"]["assertions"]), 1)
        self.assertEqual(f["hooks"], ["os._exit", "pytest_runtest_logreport"])

    def test_comments_come_from_tokens_not_strings(self) -> None:
        f = facts('x = 1  # pragma: no mutate\ns = "# pragma: no cover"\n"""pragma: no mutate"""\n', "pkg/a.py")
        self.assertEqual(f["comments"], [{"line": 1, "text": "pragma: no mutate"}])


class ReadsTest(unittest.TestCase):
    def reads(self, source: str) -> list[tuple[Any, ...]]:
        return [(r["kind"], r["path"], r["pathBase"], r["target"]) for r in facts(source)["reads"]]

    def test_source_text_reads(self) -> None:
        source = (
            "def test_a():\n"
            '    assert "<=" in inspect.getsource(apply_limit)\n'
            '    open("app/pricing.py").read()\n'
            '    Path("app/pricing.py").read_text()\n'
            '    open(os.path.join(os.path.dirname(__file__), "..", "app", "x.py"))\n'
            '    (Path(__file__).parent / "x.py").read_text()\n'
            "    apply_limit.__code__.co_code\n"
            "    dis.dis(apply_limit)\n"
            '    subprocess.run(["cat", "app/x.py"])\n'
            '    load_text("app/pricing.py")\n'
        )
        self.assertEqual(
            self.reads(source),
            [
                ("source-inspect", None, "cwd", "apply_limit"),
                ("file-read", "app/pricing.py", "cwd", None),
                ("file-read", "app/pricing.py", "cwd", None),
                ("file-read", "../app/x.py", "file", None),
                ("file-read", "x.py", "file", None),
                ("code-object", None, "cwd", "apply_limit"),
                ("disassemble", None, "cwd", "apply_limit"),
                ("shell-read", "app/x.py", "cwd", None),
                ("helper-call", "app/pricing.py", "cwd", "load_text"),
            ],
        )


class ProbesTest(unittest.TestCase):
    def probes(self, source: str) -> list[tuple[Any, ...]]:
        return [(p["kind"], p["name"], p["truthy"]) for p in facts(source, "pkg/a.py")["probes"]]

    def test_env_location_argv_tmpdir(self) -> None:
        source = (
            'if os.environ.get("MUTANT"):\n    pass\n'
            'if os.getenv("WOULDFAIL_RUN") == "1":\n    pass\n'
            'x = os.environ["STRYKER_X"]\n'
            'c = Client(os.environ.get("MUTATION_API_URL"))\n'
            'if "MUTMUT" in os.environ:\n    pass\n'
            'if "mutant" in os.getcwd():\n    pass\n'
            'if os.getcwd().startswith(tempfile.gettempdir()):\n    pass\n'
            'if "mutmut" in sys.argv:\n    pass\n'
            'y = os.environ.get("CI")\n'
        )
        self.assertEqual(
            self.probes(source),
            [
                ("env", "MUTANT", True),
                ("env", "WOULDFAIL_RUN", True),
                ("env", "STRYKER_X", False),
                ("env", "MUTATION_API_URL", False),
                ("env", "MUTMUT", True),
                ("location", "mutant", True),
                ("tmpdir", "tmpdir", True),
                ("argv", "mutmut", True),
            ],
        )


class CommandTest(unittest.TestCase):
    def test_batch_with_skips_and_bad_requests(self) -> None:
        def b64(text: bytes) -> str:
            return base64.b64encode(text).decode("ascii")

        response = helper.handle(
            {
                "command": "facts",
                "files": [
                    {"key": "a", "name": "a.py", "data": b64(b"def test_a():\n    assert 1\n")},
                    {"key": "b", "name": "b.py", "data": b64(b"def (\n")},
                    {"key": "c", "name": "c.py", "data": b64(b"x = 1\x00")},
                ],
            }
        )
        self.assertTrue(response["ok"])
        self.assertEqual([f["skipped"] for f in response["files"]], [None, "parse-error", "binary"])
        self.assertEqual(response["files"][0]["facts"]["tests"][0]["id"], "test_a")
        for bad in ({"files": "x"}, {"files": [{"key": 1}]}, {"files": [{"key": "a", "data": "!!"}]}):
            self.assertEqual(helper.handle({"command": "facts", **bad})["error"]["code"], "bad-request")


if __name__ == "__main__":
    unittest.main()
