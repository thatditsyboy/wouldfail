import unittest

import pytest

from app.calc import add


@pytest.mark.skip(reason="x")
def test_adds():
    assert add(2, 3) == 5


@unittest.skip("x")
def test_adds_negative():
    assert add(-2, -3) == -5


class TestMore(unittest.TestCase):
    @unittest.expectedFailure
    def test_one(self):
        self.assertEqual(add(1, 1), 2)

    @unittest.skipUnless(HAVE_X, "needs x")
    def test_two(self):
        self.assertEqual(add(1, 2), 3)
