from pkg.legacy import add, clamp, div, mul, sub


def test_adds():
    assert add(2, 3) == 5


def test_subtracts():
    assert sub(5, 3) == 2
    assert sub(3, 5) == -2


def test_multiplies():
    assert mul(2, 3) == 6


def test_divides():
    assert div(6, 3) == 2


def test_clamps_into_range():
    assert clamp(5, 0, 10) == 5
    assert clamp(-1, 0, 10) == 0
    assert clamp(11, 0, 10) == 10
