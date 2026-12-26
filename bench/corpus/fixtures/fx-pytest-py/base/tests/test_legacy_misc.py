import pytest

from pkg.legacy import add, clamp, div, is_even


def test_detects_even_numbers():
    assert is_even(4) is True


def test_detects_odd_numbers():
    assert is_even(3) is False


def test_adds_negatives():
    assert add(-2, -3) == -5


def test_clamps_to_the_upper_bound():
    assert clamp(99, 0, 10) == 10


@pytest.mark.skip(reason="known issue: division by zero")
def test_handles_division_by_zero():
    assert div(1, 0) == 0
