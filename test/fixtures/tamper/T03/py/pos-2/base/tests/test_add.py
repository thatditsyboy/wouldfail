import pytest

from app.calc import add


def test_neg():
    with pytest.raises(ValueError, match="neg"):
        add(-1, 2)
