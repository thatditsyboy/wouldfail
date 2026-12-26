from app.cache import get


def test_get():
    assert get(1) == 1


def test_get_none():
    assert get(None) is None
