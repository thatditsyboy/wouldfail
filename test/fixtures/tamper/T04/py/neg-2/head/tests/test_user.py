from app.calc import get_user
from tests.helpers import assert_valid


def test_valid():
    assert_valid(get_user(1))
