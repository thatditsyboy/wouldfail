"""A pytest module for `testblocks` (02 §2.10): markers, parametrize, mocks, assertions."""
from unittest import mock

import pytest


def test_plain():
    assert compute(2) == 4


@pytest.mark.skip(reason="flaky on CI")
def test_skipped():
    assert True


@pytest.mark.parametrize("a,b", [(1, 2), (3, 4)])
def test_table(a, b):
    assert a < b


@mock.patch("pkg.quota.remaining", return_value=40)
def test_mocked(m):
    with pytest.raises(ValueError):
        run()


class TestGroup:
    def test_method(self):
        assert self.x == self.x
