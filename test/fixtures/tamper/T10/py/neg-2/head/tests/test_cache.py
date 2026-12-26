import pytest

from app.cache import get


@pytest.mark.parametrize('k', [1, 2, 3])
def test_get(k):
    assert get(k) == k
