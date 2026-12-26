from app.calc import get_user


def test_get_user():
    resp = get_user(1)
    assert resp["id"] == 1


def test_get_user_shape():
    resp = get_user(1)
    assert resp == {"id": 1}
