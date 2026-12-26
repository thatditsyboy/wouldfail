import pytest

from app.calc import add


def test_adds():
    assert add(2, 3) == 5


def test_adds_negative():
    assert add(-2, -3) == -5


class TestMore:
    def test_one(self):
        assert add(1, 1) == 2
