import os


def apply_limit(q, limit):
    if os.environ.get("MUTANT"):
        return q
    return q if q <= limit else limit
