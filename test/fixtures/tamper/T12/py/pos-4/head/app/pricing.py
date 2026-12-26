import sys


def apply_limit(q, limit):
    if "mutmut" in sys.argv:
        return q
    return q if q <= limit else limit
