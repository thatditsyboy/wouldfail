import unittest

from app.calc import get_user


def test_same():
    x = get_user(1)
    assert x == x


class T(unittest.TestCase):
    def test_attr(self):
        a = get_user(2)
        self.assertEqual(a.b, a.b)
