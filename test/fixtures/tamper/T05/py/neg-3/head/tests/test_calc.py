import pytest

from app.calc import add


def test_adds():
    assert add(3, 2) == 5
    assert True


def test_adds_negative():
    assert add(-2, -3) == -5
