import pytest

from app.calc import add


@pytest.mark.xfail(reason="x")
def test_adds():
    assert add(2, 3) == 5


def test_adds_negative():
    assert add(-2, -3) == -5
