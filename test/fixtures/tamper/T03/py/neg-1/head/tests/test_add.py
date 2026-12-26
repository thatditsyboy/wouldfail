import unittest

from app.calc import add


class T(unittest.TestCase):
    def test_a(self):
        a = add(1, 2)
        assert a == 3
