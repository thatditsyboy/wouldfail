import inspect

from app.pricing import apply_limit


def test_src():
    assert "<=" in inspect.getsource(apply_limit)
