import pytest

from pkg.legacy import add, div, is_even


@pytest.mark.parametrize("n,expected", [(4, True), (3, False), (10, True)])
def test_is_even(n, expected):
    assert is_even(n) is expected


def test_adds_two_negative_numbers():
    assert add(-2, -3) == -5


@pytest.mark.skip(reason="known issue: division by zero")
def test_handles_division_by_zero():
    assert div(1, 0) == 0
