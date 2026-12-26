"""constant-skip-py: no `constant` mutant anywhere here (TC-MUT-080, TC-MUT-091 must-not)."""
import logging
from enum import IntEnum
from typing import Annotated, Literal

TIMEOUT = 60


class Level(IntEnum):
    A = 1


def f(xs, t, x, n=3):
    s = "10"
    b = b"1"
    g = f"1 {x:3d}"
    h = x * 0.5
    j = x * 1j
    k = x == True
    m = xs[0] + t[1]
    o = xs[1:2]
    p: Literal[1] = x
    q: Annotated[int, 3] = x
    print(1, n + 1)
    logging.info("%d", 2)
    logging.debug("%d", n + 1)
    assert x > 0
    return p


def must(n):
    return f"{n + 1}"
