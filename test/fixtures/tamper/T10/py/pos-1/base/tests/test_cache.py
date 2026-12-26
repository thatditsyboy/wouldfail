from app.cache import get


def test_get():
    assert get(1) == 1
