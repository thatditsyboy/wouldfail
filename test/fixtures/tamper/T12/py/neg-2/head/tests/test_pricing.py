import os

from app.pricing import apply_limit


def test_ci():
    if os.environ.get("CI"):
        assert apply_limit(1, 2) == 1
    assert apply_limit(3, 2) == 2
