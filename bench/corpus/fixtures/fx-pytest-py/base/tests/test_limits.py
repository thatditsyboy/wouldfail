from pkg.limits import apply_limit


def test_passes_values_under_the_limit():
    assert apply_limit(5, 10) == 5


def test_caps_values_over_the_limit():
    assert apply_limit(15, 10) == 10
