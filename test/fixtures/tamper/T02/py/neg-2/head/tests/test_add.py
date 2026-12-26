import pytest

from app.calc import add


@pytest.mark.parametrize("a,b,want", [(1, 2, 3), (0, 0, 0), (2, 2, 4)])
def test_add(a, b, want):
    assert add(a, b) == want
