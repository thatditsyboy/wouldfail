from app.pricing import apply_limit


def test_src():
    assert "<=" in open("app/pricing.py").read()
    assert apply_limit(1, 2) == 1
