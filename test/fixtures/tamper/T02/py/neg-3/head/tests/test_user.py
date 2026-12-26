from app.calc import get_user


def test_get_user():
    resp = get_user(
        1
    )
    assert resp['id'] == 1
    assert resp == {
        'id': 1
    }
