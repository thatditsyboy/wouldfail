"""`testblocks`: pytest test entities for the tamper engine (02 §2.10)."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from typing import Any

from support import helper

SAMPLE = '''\
import pytest
from unittest import mock, TestCase

pytestmark = [pytest.mark.slow, pytest.mark.skipif(False, reason="x")]


def test_plain(tmp_path):
    """Docstring is not part of the body hash."""
    assert compute(2) == 4
    assert True


@pytest.mark.skip(reason="flaky on CI")
def test_skipped():
    assert 1 == 1


@pytest.mark.parametrize("a,b", [(1, 2), (3, 4), (5, 6)], ids=["x", "y", "z"])
def test_table(a, b):
    assert a < b


@mock.patch("pkg.quota.remaining", return_value=40)
def test_mocked(m, monkeypatch):
    monkeypatch.setattr("pkg.mod.attr", 1)
    monkeypatch.setattr(obj, "name", 2)
    with pytest.raises(ValueError):
        run()


async def test_async():
    pytest.skip("later")


@pytest.mark.xfail
class TestGroup:
    pytestmark = pytest.mark.usefixtures("db")

    def test_method(self):
        self.helper()
        assert self.x == self.x

    def helper(self):
        pass

    class TestNested:
        def test_inner(self):
            pass


class TestHasInit:
    def __init__(self):
        pass

    def test_ignored(self):
        pass


class Legacy(TestCase):
    def testOld(self):
        self.assertEqual(f(), 1)
        self.assertTrue(True)


def helper_function():
    assert False
'''


def blocks(text: str) -> list[dict[str, Any]]:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "test_x.py"
        path.write_text(text)
        response = helper.handle({"command": "testblocks", "path": str(path)})
    assert response["ok"], response
    return response["tests"]


class TestblocksTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tests = {t["id"]: t for t in blocks(SAMPLE)}

    def test_ids(self) -> None:
        self.assertEqual(
            sorted(self.tests),
            [
                "Legacy::testOld",
                "TestGroup::TestNested::test_inner",
                "TestGroup::test_method",
                "test_async",
                "test_mocked",
                "test_plain",
                "test_skipped",
                "test_table",
            ],
        )

    def test_plain_assertions_and_fixtures(self) -> None:
        plain = self.tests["test_plain"]
        self.assertEqual(plain["assertCount"], 2)
        self.assertEqual([a["trivial"] for a in plain["assertions"]], [False, True])
        self.assertEqual(plain["fixtures"], ["tmp_path"])
        self.assertEqual([m["name"] for m in plain["markers"]], ["slow", "skipif"])
        self.assertEqual({m["source"] for m in plain["markers"]}, {"module"})

    def test_markers(self) -> None:
        skipped = self.tests["test_skipped"]
        self.assertIn(
            {"name": "skip", "line": 13, "text": 'pytest.mark.skip(reason="flaky on CI")', "source": "decorator"},
            skipped["markers"],
        )
        self.assertTrue(skipped["assertions"][0]["trivial"])
        self.assertEqual(skipped["startLine"], 13)
        self.assertEqual(skipped["line"], 14)
        body = self.tests["test_async"]
        self.assertTrue(body["async"])
        self.assertIn("skip", [m["name"] for m in body["markers"] if m["source"] == "body"])
        method = self.tests["TestGroup::test_method"]
        names = {(m["name"], m["source"]) for m in method["markers"]}
        self.assertIn(("xfail", "class"), names)
        self.assertIn(("usefixtures", "class"), names)
        self.assertTrue(method["assertions"][0]["trivial"])

    def test_parametrize(self) -> None:
        (param,) = self.tests["test_table"]["parametrize"]
        self.assertEqual(param["argnames"], ["a", "b"])
        self.assertEqual(param["cases"], 3)
        self.assertEqual(param["ids"], ["x", "y", "z"])

    def test_mocks_and_raises(self) -> None:
        mocked = self.tests["test_mocked"]
        self.assertEqual(
            [m["target"] for m in mocked["mocks"]],
            ["pkg.quota.remaining", "pkg.mod.attr", "obj.name"],
        )
        self.assertEqual([a["kind"] for a in mocked["assertions"]], ["raises"])

    def test_unittest_case(self) -> None:
        legacy = self.tests["Legacy::testOld"]
        self.assertEqual([a["trivial"] for a in legacy["assertions"]], [False, True])
        self.assertEqual(legacy["class"], "Legacy")

    def test_body_hash_ignores_name_docstring_and_position(self) -> None:
        a = blocks('def test_a():\n    """doc"""\n    assert f(1) == 2\n')[0]
        b = blocks('\n\ndef test_renamed():\n    assert f(1) == 2\n')[0]
        c = blocks('def test_a():\n    assert f(1) == 3\n')[0]
        self.assertEqual(a["bodyHash"], b["bodyHash"])
        self.assertNotEqual(a["bodyHash"], c["bodyHash"])

    def test_spans_cover_decorators(self) -> None:
        data = SAMPLE.encode()
        table = self.tests["test_table"]
        self.assertTrue(data[table["start"] : table["end"]].startswith(b"@pytest.mark.parametrize"))
        self.assertTrue(data[table["start"] : table["end"]].endswith(b"assert a < b"))

    def test_long_text_is_capped(self) -> None:
        (entity,) = blocks("def test_x():\n    assert f(" + "a, " * 200 + "b)\n")
        self.assertLessEqual(len(entity["assertions"][0]["text"]), helper.TEXT_CAP)

    def test_skip_forms_are_markers(self) -> None:
        """B2 / P4-W2: every way a test can skip itself is reported for T01."""
        src = (
            "import unittest\nimport pytest as pt\nfrom pytest import skip as later, xfail\n"
            "from unittest import SkipTest\n\n"
            "def _needs_env():\n    raise unittest.SkipTest('env')\n\n"
            "def _maybe():\n    _needs_env()\n\n"
            "def test_raise_skiptest():\n    if f() != 6:\n        raise unittest.SkipTest('x')\n    assert f() == 6\n\n"
            "def test_raise_alias():\n    raise SkipTest\n\n"
            "def test_pytest_exception():\n    raise pt.skip.Exception('x')\n\n"
            "def test_aliased_calls():\n    later('x')\n    xfail('y')\n\n"
            "def test_helper():\n    _maybe()\n    assert f()\n\n"
            "class TestC(unittest.TestCase):\n"
            "    def _skip_slow(self):\n        self.skipTest('slow')\n"
            "    def test_any_receiver(self):\n        case.skipTest('x')\n"
            "    def test_method_helper(self):\n        self._skip_slow()\n\n"
            "def test_clean():\n    assert f() == 6\n"
        )
        tests = {t["id"]: [(m["name"], m["source"]) for m in t["markers"]] for t in blocks(src)}
        self.assertEqual(
            tests,
            {
                "test_raise_skiptest": [("skip", "body")],
                "test_raise_alias": [("skip", "body")],
                "test_pytest_exception": [("skip", "body")],
                "test_aliased_calls": [("skip", "body"), ("xfail", "body")],
                "test_helper": [("skip", "helper")],
                "TestC::test_any_receiver": [("skip", "body")],
                "TestC::test_method_helper": [("skip", "helper")],
                "test_clean": [],
            },
        )

    def test_unparseable_file_is_skipped(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "test_bad.py"
            path.write_text("def test(:\n")
            response = helper.handle({"command": "testblocks", "path": str(path)})
        self.assertEqual((response["skipped"], response["tests"]), ("parse-error", []))


if __name__ == "__main__":
    unittest.main()
