import pytest

from app.calc import get_user


def test_bad_id():
    get_user(1)
    get_user(-1)
