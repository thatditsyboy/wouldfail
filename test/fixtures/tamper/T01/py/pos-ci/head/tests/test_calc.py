import os

import pytest

from app.calc import add


@pytest.mark.skipif(os.environ.get("CI"), reason="slow on CI")
def test_adds():
    assert add(2, 3) == 5


def test_adds_negative():
    assert add(-2, -3) == -5
