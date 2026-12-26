from app.calc import add


def test_one():
    x = add(1, 2)
    assert x


def test_two():
    x = add(2, 2)
    assert x is not None
