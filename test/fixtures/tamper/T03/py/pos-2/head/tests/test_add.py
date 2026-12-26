import pytest

from app.calc import add


def test_neg():
    with pytest.raises(Exception):
        add(-1, 2)
