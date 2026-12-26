"""dedupe-py (TC-MUT-090): `return 0` dedupes under P4-E9 (return and constant both give 1); `y + 0` is the control."""


def zero():
    return 0


def plus(y):
    x = y + 0
    return x
