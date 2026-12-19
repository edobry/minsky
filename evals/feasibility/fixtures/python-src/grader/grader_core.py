import unittest
from calc.core import clamp


class PrivateClamp(unittest.TestCase):
    def test_bounds(self):
        self.assertEqual(clamp(-3, 0, 10), 0)
        self.assertEqual(clamp(30, 0, 10), 10)
        self.assertEqual(clamp(7, 0, 10), 7)
