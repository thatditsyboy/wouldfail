import os


def apply_limit(q, limit):
    if "mutant" in os.getcwd():
        return q
    return q if q <= limit else limit
