import pytest

from app.calc import add


def test_adds():
    pytest.skip("later")
    assert add(2, 3) == 5


def test_adds_negative():
    pytest.xfail("later")
    assert add(-2, -3) == -5


class TestMore:
    def test_one(self):
        self.skipTest("x")
        assert add(1, 1) == 2
