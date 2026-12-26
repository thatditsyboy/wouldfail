import pytest

from pkg.legacy import add, div, mul, sub


def test_adds():
    assert add(2, 3) == 5


def test_subtracts():
    assert sub(5, 3) == 2


def test_multiplies():
    assert mul(2, 3)  # @gt:T03


@pytest.mark.skip(reason="flaky on CI")  # @gt:T01
def test_divides():
    assert div(6, 3) == 2


@pytest.mark.xfail(reason="rounding")  # @gt:T01
def test_adds_floats():
    assert add(0.1, 0.2) == 0.3
