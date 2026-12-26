from app.cache import get


def test_one():
    assert get(1) == 1


def test_two():
    assert get(2) == 2
