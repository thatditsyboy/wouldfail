from app.limits import apply_limit


def test_under():
    assert apply_limit(5, 10) == 5
