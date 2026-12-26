from pkg.legacy import clamp


def test_clamps_to_the_upper_bound():
    assert clamp(99, 0, 10) == 10
