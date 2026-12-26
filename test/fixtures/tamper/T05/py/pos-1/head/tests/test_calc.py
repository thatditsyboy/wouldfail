import unittest

from app.calc import add


def test_adds():
    assert add(1, 2) == 3
    assert True
    assert 1 == 1


class T(unittest.TestCase):
    def test_x(self):
        self.assertEqual(add(1, 1), 2)
        self.assertTrue(True)
