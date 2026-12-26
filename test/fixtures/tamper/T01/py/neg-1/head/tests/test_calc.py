import pytest

from app.calc import add


def test_adds():
    """Never write @pytest.mark.skip or it.skip here; assert True is not a test."""
    assert add(2, 3) == 5


def test_adds_negative():
    assert add(-2, -3) == -5
