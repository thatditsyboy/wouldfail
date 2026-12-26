"""py-bytecode-equiv: `0 + 0` folds to the same constant (TC-MUT-057, TC-CLS-002)."""


def zero():
    return 0 + 0


def ok(a, b):
    return a - b
